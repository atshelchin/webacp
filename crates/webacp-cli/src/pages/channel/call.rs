//! A voice call on a channel (`_webacp/voice/*`, `crate::speech::call`,
//! `docs/PROTOCOL.md` §3.8.1).

use super::*;

/// Speech for a call, in the order it was decided.
pub(super) enum Speak {
    Say(Value),
    Stop(String),
}

impl Channel {
    /// `_webacp/voice/*` (§3.8.1).
    pub(super) async fn voice(&mut self, method: &str, params: &Value) -> Result<Value, Refusal> {
        let no_call = || {
            (
                INVALID_PARAMS,
                "No voice call on this channel (`_webacp/voice/call`)".to_string(),
            )
        };
        let effects = match method {
            "_webacp/voice/call" => {
                let session = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or((
                        INVALID_PARAMS,
                        "sessionId: the session to talk in".to_string(),
                    ))?
                    .to_string();
                // A session of the agent this page is on (started, resumed or
                // attached to): so never a scheduled task's run, which no
                // page is on.
                let held = self
                    .with_run(|run| run.sessions.contains(&session))
                    .ok_or((
                        AGENT_UNAVAILABLE,
                        "No agent is running on this channel".to_string(),
                    ))?;
                if !held {
                    return Err((
                        INVALID_PARAMS,
                        format!("No session {session:?} on this channel"),
                    ));
                }
                if self.cfg.speech.languages().is_empty() {
                    return Err((
                        AGENT_UNAVAILABLE,
                        "No speech is installed on this computer (`_webacp/speech/install`)"
                            .to_string(),
                    ));
                }
                let mut effects = Vec::new();
                match self.call.as_mut() {
                    Some(call) if call.session == session => call.settings(params),
                    _ => {
                        if let Some(mut old) = self.call.take() {
                            effects = old.hangup();
                        }
                        tracing::info!(channel = self.channel(), "voice call");
                        self.call = Some(crate::speech::call::Call::new(
                            session,
                            self.channel(),
                            params,
                        ));
                    }
                }
                self.call_effects(effects);
                // Its models loaded now, not at the first words.
                self.cfg
                    .speech
                    .warm(params.get("lang").and_then(Value::as_str))
                    .await;
                return Ok(
                    json!({ "rate": crate::speech::call::silero::RATE, "encoding": "s16le" }),
                );
            }
            "_webacp/voice/hear" => {
                // Audio with no call here: on its way when the call ended, or a page still in a call this
                // device does not have (webacp restarted, the relay put the page back on the channel).
                // Say so, now and then, so a page in a call calls again.
                let Some(call) = self.call.as_mut() else {
                    if self
                        .told_no_call
                        .is_none_or(|at| at.elapsed() >= std::time::Duration::from_secs(2))
                    {
                        self.told_no_call = Some(std::time::Instant::now());
                        self.notify_page(
                            "_webacp/voice/ended",
                            json!({ "reason": "There is no call on this connection" }),
                        );
                    }
                    return Ok(json!({}));
                };
                call.hear(params).map_err(|e| (INVALID_PARAMS, e))?
            }
            "_webacp/voice/tap" => self.call.as_mut().ok_or_else(no_call)?.tap(),
            // The words waiting for the agent's turn to end were an answer the page used (a
            // permission said yes or no to aloud): they are not sent.
            "_webacp/voice/unqueue" => {
                let dropped = self.call.as_mut().ok_or_else(no_call)?.unqueue();
                return Ok(json!({ "dropped": dropped }));
            }
            "_webacp/voice/mute" => {
                let on = params.get("on").and_then(Value::as_bool).unwrap_or(true);
                self.call.as_mut().ok_or_else(no_call)?.mute(on)
            }
            "_webacp/voice/next" => {
                let blocks = params
                    .get("prompt")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                self.call.as_mut().ok_or_else(no_call)?.next(blocks);
                Vec::new()
            }
            "_webacp/voice/hangup" => match self.call.take() {
                Some(mut call) => {
                    tracing::info!(channel = self.channel(), "voice call ended");
                    call.hangup()
                }
                None => Vec::new(),
            },
            _ => return Err((METHOD_NOT_FOUND, format!("Unknown method {method}"))),
        };
        self.call_effects(effects);
        Ok(json!({}))
    }

    /// Carry out what the call decided.
    pub(super) fn call_effects(&mut self, effects: Vec<crate::speech::call::Effect>) {
        use crate::speech::call::Effect;
        for effect in effects {
            match effect {
                Effect::Notify(method, params) => self.notify_page(method, params),
                Effect::Prompt {
                    id,
                    message,
                    hidden,
                } => self.call_prompt(id, message, hidden),
                // `session/cancel`, for the person cutting in: only a turn
                // this connection started is stopped, never another page's.
                Effect::ToAgent(message) => {
                    if let Some(attached) = &self.run
                        && !attached.live.cancel_own(attached.terminal, &message)
                    {
                        tracing::debug!(
                            channel = self.channel(),
                            "a call's cut-in found no turn of its own to stop"
                        );
                    }
                }
                Effect::Say(params) => self.speak(Speak::Say(params)),
                Effect::Stop(stream) => self.speak(Speak::Stop(stream)),
                Effect::Transcribe { turn, wav, lang } => {
                    tracing::debug!(
                        channel = self.channel(),
                        turn,
                        bytes = wav.len(),
                        "a call's turn: hearing its words"
                    );
                    let speech = self.cfg.speech.clone();
                    let push = self.push_tx.clone();
                    tokio::spawn(async move {
                        let words = match speech.transcribe(&wav, lang.as_deref()).await {
                            Ok(w) => {
                                json!({ "turn": turn, "text": w.text, "lang": w.lang, "sound": w.sound })
                            }
                            Err(error) => json!({ "turn": turn, "error": error }),
                        };
                        let _ = push.send((crate::speech::call::WORDS.into(), words));
                    });
                }
            }
        }
    }

    /// A call's turn goes to the agent as this page's prompt: it waits its
    /// turn like any other (`crate::agents::run::Live`), is recorded, and the other
    /// pages on the agent see it. `hidden`: the device's own words, for the
    /// agent only.
    pub(super) fn call_prompt(&mut self, id: String, mut message: Value, hidden: Vec<Value>) {
        // Check page-supplied voice prompt blocks with the same setup-command guard
        // and strip any client-supplied `_meta.webacp` before appending device `hidden`.
        if let Some(text) = crate::agents::guard::refusal(
            "session/prompt",
            message.get("params"),
            self.may_manage(),
        ) {
            tracing::warn!(channel = self.channel(), "refused voice prompt: {text}");
            let effects = self
                .call
                .as_mut()
                .map(|call| call.agent_said(&json!({ "id": id, "error": { "message": text } })))
                .unwrap_or_default();
            self.call_effects(effects);
            return;
        }
        if let Some(prompt) = message
            .pointer_mut("/params/prompt")
            .and_then(Value::as_array_mut)
        {
            prompt
                .iter_mut()
                .for_each(crate::workspace::record::recorded_mark);
            prompt.extend(hidden);
        }
        self.own_prompts.insert(id.clone());
        let passed = match &self.run {
            Some(attached) => attached
                .live
                .pass(attached.terminal, message, None)
                .map(|()| attached.live.waits(attached.terminal, &json!(id))),
            None => Err(crate::agents::run::no_agent()),
        };
        match passed {
            Ok(waits) => {
                if let Some(call) = self.call.as_mut() {
                    call.waiting(waits);
                }
            }
            // It never reached the agent: the turn is over for the call.
            Err((_, text)) => {
                self.own_prompts.remove(&id);
                let effects = self
                    .call
                    .as_mut()
                    .map(|call| call.agent_said(&json!({ "id": id, "error": { "message": text } })))
                    .unwrap_or_default();
                self.call_effects(effects);
            }
        }
    }

    /// A line from this page's run. All of it goes to the page, but the
    /// answers to the device's own prompts (a call's turns); a call hears
    /// what the agent says.
    pub(super) fn run_said(&mut self, line: String) {
        if self.call.is_none() && self.own_prompts.is_empty() {
            return self.send_to_page(&line);
        }
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            return self.send_to_page(&line);
        };
        let own = message.get("method").is_none()
            && message
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| self.own_prompts.remove(id));
        if !own {
            self.send_to_page(&line);
        }
        let Some(call) = self.call.as_mut() else {
            return;
        };
        // Its prompt waited behind another page's turn: has its own begun?
        if message["method"] == "_webacp/turn_started"
            && let (Some(id), Some(attached)) = (call.waits().map(str::to_owned), &self.run)
            && !attached.live.waits(attached.terminal, &json!(id))
        {
            call.waiting(false);
        }
        let effects = call.agent_said(&message);
        self.call_effects(effects);
    }

    /// The call on this channel ends with its agent.
    pub(super) fn end_call(&mut self, reason: &str) {
        if let Some(mut call) = self.call.take() {
            tracing::info!(channel = self.channel(), "voice call ended: {reason}");
            let effects = call.hangup();
            self.call_effects(effects);
            self.notify_page("_webacp/voice/ended", json!({ "reason": reason }));
        }
    }

    /// Speech for the call, said in order by one task of this channel's.
    pub(super) fn speak(&mut self, job: Speak) {
        let speaker = self.speaker.get_or_insert_with(|| {
            let (tx, mut rx) = mpsc::unbounded_channel::<Speak>();
            let speech = self.cfg.speech.clone();
            let push = self.push_tx.clone();
            let channel = self.info.channel.to_string();
            tokio::spawn(async move {
                while let Some(job) = rx.recv().await {
                    match job {
                        Speak::Say(mut params) => {
                            let mut said = speech.say(&channel, &push, &params).await;
                            // The language heard is not one this computer speaks: its default one.
                            if said.is_err() && params.get("lang").is_some() {
                                params.as_object_mut().map(|p| p.remove("lang"));
                                said = speech.say(&channel, &push, &params).await;
                            }
                            if let Err(message) = said {
                                let _ = push.send((
                                    "_webacp/speech/error".into(),
                                    json!({ "stream": params["stream"], "message": message }),
                                ));
                            }
                        }
                        Speak::Stop(stream) => speech.stop(&channel, Some(&stream)).await,
                    }
                }
            });
            tx
        });
        let _ = speaker.send(job);
    }
}
