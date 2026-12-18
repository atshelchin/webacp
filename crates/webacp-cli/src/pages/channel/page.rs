//! Messages from the page: end-to-end keys first, then each JSON-RPC
//! message, answered here or passed to the agent.

use super::*;

/// Requests besides session setup that set how the agent works: what the
/// page puts in their `_meta` does not reach the agent either
/// ([`Channel::page_meta`]).
const CONFIGURES: &[&str] = &["session/set_model", "authenticate", "providers/set"];

impl Channel {
    /// Take `_meta` off a request that starts or sets up a session (or sets
    /// how the agent works): its `webacp` part, the device's own, is
    /// returned; nothing else of it reaches the agent. Agents take settings
    /// there that run commands with no question (Claude Code's
    /// `_meta.claudeCode.options`: stdio MCP servers, hooks, `env`, extra
    /// arguments) or reach folders that are not shared (`additionalRoots`),
    /// which a page may not choose (`docs/PROTOCOL.md` §6).
    pub(super) fn page_meta(&self, method: &str, params: &mut Map<String, Value>) -> Option<Value> {
        let Value::Object(mut meta) = params.remove("_meta")? else {
            return None;
        };
        let webacp = meta.remove("webacp");
        if !meta.is_empty() {
            let keys: Vec<&String> = meta.keys().collect();
            tracing::warn!(
                channel = self.channel(),
                method,
                "dropped `_meta` the page sent: {keys:?}"
            );
        }
        webacp
    }

    pub(super) async fn on_page_message(&mut self, payload: &str) {
        let Ok(message) = serde_json::from_str::<Value>(payload) else {
            tracing::warn!(channel = self.channel(), "dropped a frame that is not JSON");
            return;
        };
        let method = message.get("method").and_then(Value::as_str);
        if method == Some(e2e::OFFER) {
            return self.e2e_offer(&message).await;
        }
        if self.info.account.is_some() && self.admitted.is_none() {
            // Nothing reaches this device from an account's page before the owner's permission.
            tracing::warn!(
                channel = self.channel(),
                "dropped a message from a page not admitted yet"
            );
            if let Some(id) = message.get("id") {
                let id = id.clone();
                self.reply_error(
                    &id,
                    ACCOUNT_REFUSED,
                    "Show the owner's permission first: `_webacp/e2e/offer` with `grant`",
                );
            }
            return;
        }
        if method == Some(e2e::METHOD) {
            let Some(session) = &mut self.e2e else {
                tracing::warn!(
                    channel = self.channel(),
                    "dropped an encrypted frame before any handshake"
                );
                return;
            };
            match session.open(&message["params"]) {
                Ok(inner) => match serde_json::from_str::<Value>(&inner) {
                    Ok(inner) => self.on_page_plain(inner).await,
                    Err(_) => tracing::warn!(
                        channel = self.channel(),
                        "dropped an encrypted frame that is not JSON"
                    ),
                },
                Err(error) => {
                    // Out of order or tampered with: nothing after it can be
                    // trusted, so the channel ends here, on the device. Asking
                    // the relay to close it is not enough: a relay that did
                    // not would go on in the clear, as this page.
                    tracing::warn!(
                        channel = self.channel(),
                        "ending the channel, its encryption broke: {error}"
                    );
                    self.e2e = None;
                    self.admitted = None;
                    self.unlist_page();
                    self.ended = true;
                    let close = proto::Control::Close {
                        channel: self.channel(),
                        reason: Some(format!("end-to-end: {error}")),
                    };
                    let _ = self.out.send(close.frame());
                }
            }
            return;
        }
        if self.e2e.is_some() {
            tracing::warn!(
                channel = self.channel(),
                "dropped a plaintext frame on an encrypted channel"
            );
            return;
        }
        // A program key's channel is always encrypted (§2.10); a page that
        // encrypted once is taken only encrypted (§2.5).
        if self.must_encrypt() {
            if let Some(id) = message.get("id") {
                let id = id.clone();
                let text = if self.program.is_some() {
                    "This device accepts only end-to-end encrypted connections (`_webacp/e2e/offer`)"
                } else if self.cfg.require_e2e {
                    E2E_REQUIRED_TEXT
                } else {
                    "This page encrypted end to end before: this device takes it only encrypted (`_webacp/e2e/offer`)"
                };
                self.reply_error(&id, E2E_REQUIRED, text);
            }
            return;
        }
        self.on_page_plain(message).await;
    }

    /// `_webacp/e2e/offer`: agree on keys with the page (see `e2e`). A page
    /// that came in as an account also shows the owner's permission for its
    /// key (`grant: {message, signature}`), checked first (§14.3); the offer
    /// itself is signed with that key, so it is the key's holder showing it.
    pub(super) async fn e2e_offer(&mut self, message: &Value) {
        // A new offer replaces the keys: the page offers again whenever the
        // device comes back online, not knowing whether it restarted.
        let mut new_grant = None;
        let mut outcome = match &self.info.key {
            None => Err("this channel has no paired key".to_string()),
            Some(key) => e2e::accept(&self.cfg.identity, key, &message["params"]),
        };
        // A program key: the device holds its grant already (no `grant` in
        // the offer); the offer, signed with the key, is its use.
        if outcome.is_ok()
            && let Some(program) = &self.program
        {
            match crate::device::account::program_still_allowed(&self.cfg.home, program) {
                Ok(()) => {
                    // Its first use is told once, as its making was (§2.10).
                    if let Some(first) =
                        crate::device::account::note_program_use(&self.cfg.home, &program.key)
                    {
                        crate::device::status::notify_desktop(
                            "webacp",
                            &crate::device::account::first_use_notice(&first),
                        );
                    }
                }
                Err(reason) => outcome = Err(reason),
            }
        }
        if outcome.is_ok() && self.info.account.is_some() {
            let params = &message["params"];
            let label = params["label"].as_str().unwrap_or_default();
            let origin = self.info.origin.clone().unwrap_or_default();
            let key = self.info.key.clone().unwrap_or_default();
            match crate::device::account::admit(
                &self.cfg.home,
                &self.cfg.sub3,
                &origin,
                &key,
                params.get("grant"),
                label,
            )
            .await
            {
                Ok((grant, new)) => {
                    if new {
                        new_grant = Some(grant.clone());
                    }
                    self.admitted = Some(grant);
                }
                Err(reason) => {
                    self.admitted = None;
                    self.unlist_page();
                    outcome = Err(reason);
                }
            }
        }
        if let Some(grant) = new_grant {
            tracing::info!(channel = self.channel(), origin = %grant.origin, "a new browser signed in as the owner");
            crate::device::status::notify_desktop(
                "webacp",
                &format!(
                    "{} can now use this computer's agents ({}). Revoke: webacp revoke {}",
                    grant.origin,
                    if grant.label.is_empty() {
                        "a new browser"
                    } else {
                        &grant.label
                    },
                    grant.key.get(..8).unwrap_or(&grant.key)
                ),
            );
        }
        match outcome {
            Ok((session, params)) => {
                // The answer goes in plaintext; everything after it is sealed.
                self.e2e = None;
                self.notify_page(e2e::ACCEPT, params);
                self.e2e = Some(session);
                self.encrypted_once = true;
                tracing::info!(channel = self.channel(), "end-to-end encryption on");
                self.note_encrypted();
            }
            Err(error) => {
                tracing::warn!(
                    channel = self.channel(),
                    "end-to-end offer refused: {error}"
                );
                if let Some(id) = message.get("id") {
                    let id = id.clone();
                    self.reply_error(&id, E2E_REQUIRED, &error);
                } else {
                    self.notify_page("_webacp/e2e/refused", json!({ "reason": error }));
                }
            }
        }
    }

    /// Keep with the pairing that its page encrypted (trust on first use,
    /// §2.5): from then on the device takes the key only encrypted, on any
    /// channel. The other channels of the key hear it (`revoked` rings
    /// whenever the pairings change).
    fn note_encrypted(&self) {
        if self.info.account.is_some() || self.program.is_some() {
            return;
        }
        let Some(key) = self.info.key.as_deref() else {
            return;
        };
        match self.cfg.home.note_encrypted(key) {
            Ok(true) => {
                tracing::info!(
                    channel = self.channel(),
                    "this page encrypted: its key is taken only encrypted from now on"
                );
                let _ = self.cfg.revoked.send(());
            }
            Ok(false) => {}
            Err(e) => tracing::warn!(
                channel = self.channel(),
                "could not note that this page encrypts: {e:#}"
            ),
        }
    }

    pub(super) async fn on_page_plain(&mut self, mut message: Value) {
        // Check the current grant before dispatch, including a response to
        // a permission request already visible when the owner revoked access.
        if !self.revalidate() {
            return;
        }
        let id = message.get("id").cloned();
        let Some(method) = message
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            // A response: to our own tool call, or to an agent request.
            let Some(id) = id else { return };
            if let Some(waiter) = id.as_str().and_then(|key| self.tool_calls.remove(key)) {
                let outcome = match (message.get("result"), message.get("error")) {
                    (Some(_), _) => Ok(message["result"].take()),
                    (None, Some(error)) => Err(error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("error")
                        .to_string()),
                    (None, None) => Err("an empty response".to_string()),
                };
                let _ = waiter.send(outcome);
                return;
            }
            if id.as_str().is_some_and(|key| key.starts_with("webacp:")) {
                // A tool call that was cancelled, or answered on another page.
                return;
            }
            // The first page to answer the agent's request counts.
            let _ = self.pass_to_agent(message, None);
            return;
        };

        if method.starts_with("_webacp/") {
            self.list_page();
            let params = message
                .get_mut("params")
                .map(Value::take)
                .unwrap_or_default();
            let outcome = match method.as_str() {
                "_webacp/push/test" => return self.push_test(id, params),
                "_webacp/update" => return self.update(id),
                "_webacp/speech/transcribe" | "_webacp/speech/install" => {
                    return self.speech_job(&method, id, params);
                }
                // Reading aloud is the page's (0.7): a page that still asks uses its own voice.
                "_webacp/speak" => Err((
                    AGENT_UNAVAILABLE,
                    "This computer no longer reads aloud: the page does".into(),
                )),
                name if name.starts_with("_webacp/voice/") => self.voice(name, &params).await,
                name => self.local(name, params).await,
            };
            // Disk I/O may have taken long enough for the grant to change.
            if matches!(
                method.as_str(),
                "_webacp/file/read"
                    | "_webacp/file/upload"
                    | "_webacp/file/extract"
                    | "_webacp/file/list"
                    | "_webacp/api"
                    | "_webacp/api/list"
                    | "_webacp/workspace/files"
                    | "_webacp/conversations/read"
            ) && !self.revalidate()
            {
                return;
            }
            if let Some(id) = &id {
                self.reply(id, outcome);
            }
            for line in std::mem::take(&mut self.after_reply) {
                self.run_said(line);
            }
            return;
        }

        // Only the methods of a conversation reach the agent, and no prompt
        // that would change its setup on this computer (`agents::guard`).
        if let Some(text) =
            crate::agents::guard::refusal(&method, message.get("params"), self.may_manage())
        {
            tracing::warn!(channel = self.channel(), method, "refused: {text}");
            if let Some(id) = id {
                self.reply_error(&id, POLICY_DENIED, &text);
            }
            return;
        }

        // Voice messages and binary resource attachments become local files/words before the agent sees the prompt.
        if method == "session/prompt"
            && self.run.is_some()
            && let Some(params) = message.get_mut("params").and_then(Value::as_object_mut)
        {
            self.voice_messages(params).await;
            self.file_attachments(params);
        }

        let checked = if method == "initialize" {
            // An npm agent this device has not installed yet is installed
            // before it starts (`managed::ready`).
            if self.run.is_none()
                && let Ok(spec) = self.agent_for(&message)
            {
                crate::agents::managed::ready(&self.cfg, spec).await;
            }
            self.initialize(&mut message).map(|()| None)
        } else if self.run.is_none() {
            Err((AGENT_UNAVAILABLE, "No agent is running on this channel: send `initialize` (or `_webacp/resume`) first".into()))
        } else {
            let params = message.get_mut("params").and_then(Value::as_object_mut);
            match (method.as_str(), params) {
                (
                    "session/new" | "session/load" | "session/resume" | "session/fork",
                    Some(params),
                ) => {
                    let known = match method.as_str() {
                        "session/load" | "session/resume" => params
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        _ => None,
                    };
                    let webacp = self.page_meta(&method, params);
                    // `_meta.webacp.continues`: the recorded session this one goes on from (§11.4).
                    let continues = webacp
                        .as_ref()
                        .and_then(|webacp| webacp["continues"].as_str().map(str::to_owned));
                    // `_meta.webacp.bare`: without what is installed for the
                    // agent on this computer (DESIGN.md §20.6). A session
                    // started so is reopened so.
                    let was_bare = || {
                        let session = params.get("sessionId").and_then(Value::as_str)?;
                        let folder = self.workspace()?.join(".webacp/conversations");
                        crate::workspace::record::entry(&folder, session)
                            .filter(|entry| entry["bare"] == true)
                    };
                    let bare = match method.as_str() {
                        "session/new" => webacp.as_ref().is_some_and(|w| w["bare"] == true),
                        _ => was_bare().is_some(),
                    };
                    let checked = self
                        .with_run(|run| {
                            let set = self.session_setup(run, params)?;
                            if bare {
                                let Some(meta) = &run.spec.bare_meta else {
                                    return Err((
                                        INVALID_PARAMS,
                                        format!(
                                            "{} has no way to start without what is installed for it (`bare`)",
                                            run.spec.name
                                        ),
                                    ));
                                };
                                params.insert("_meta".into(), meta.clone());
                            }
                            Ok(set)
                        })
                        .unwrap_or_else(|| Err(crate::agents::run::no_agent()));
                    // Noted with the id the request goes to the agent with:
                    // every session of an app is recorded in its folder,
                    // wherever it works.
                    checked.map(|(workspace, rules)| {
                        let cwd = params.get("cwd").and_then(Value::as_str);
                        self.cwd = cwd.map(PathBuf::from);
                        Some(SetupNote {
                            workspace,
                            rules,
                            known,
                            load: method == "session/load",
                            continues,
                            cwd: cwd.map(str::to_owned),
                            bare,
                        })
                    })
                }
                ("session/set_mode", Some(params)) => {
                    self.page_meta(&method, params);
                    self.check_mode(params.get("modeId").and_then(Value::as_str))
                        .map(|()| None)
                }
                ("session/set_config_option", Some(params)) => {
                    self.page_meta(&method, params);
                    if params.get("configId").and_then(Value::as_str) == Some(MODE_CONFIG_ID) {
                        self.check_mode(params.get("value").and_then(Value::as_str))
                            .map(|()| None)
                    } else {
                        Ok(None)
                    }
                }
                (method, Some(params)) if CONFIGURES.contains(&method) => {
                    self.page_meta(method, params);
                    Ok(None)
                }
                (
                    "session/new"
                    | "session/load"
                    | "session/resume"
                    | "session/fork"
                    | "session/set_mode"
                    | "session/set_config_option",
                    None,
                ) => Err((INVALID_PARAMS, "`params` must be an object".into())),
                (method, None) if CONFIGURES.contains(&method) => {
                    Err((INVALID_PARAMS, "`params` must be an object".into()))
                }
                _ => Ok(None),
            }
        };
        let passed = checked.and_then(|note| {
            if method == "session/prompt" {
                // Only the device leaves blocks out of the record.
                if let Some(prompt) = message
                    .pointer_mut("/params/prompt")
                    .and_then(Value::as_array_mut)
                {
                    prompt
                        .iter_mut()
                        .for_each(crate::workspace::record::recorded_mark);
                }
                if let Some(call) = self.call.as_mut() {
                    call.page_prompt(&message);
                }
            }
            self.pass_to_agent(message, note)
        });
        if let Err((code, text)) = passed {
            tracing::info!(channel = self.channel(), method, "refused: {text}");
            if let Some(id) = id {
                // A call counts the page's prompts in flight: this one is not.
                if method == "session/prompt"
                    && let Some(call) = self.call.as_mut()
                {
                    let effects =
                        call.agent_said(&json!({ "id": id, "error": { "message": text } }));
                    self.call_effects(effects);
                }
                self.reply_error(&id, code, &text);
            }
        }
    }
}
