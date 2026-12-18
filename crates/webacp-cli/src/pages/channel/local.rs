//! `_webacp/*` requests the device answers itself, and its long jobs
//! (speech, updates).

use super::*;

/// `_webacp/info.features`: what this device can do beyond what its
/// version says, one name each. A capability added later is one more
/// entry here (pages look a name up, in no order).
fn features(tasks: bool, api: bool) -> Vec<&'static str> {
    // Several pages on one agent (`docs/PROTOCOL.md` §3.13).
    let mut features = vec!["terminals"];
    // Scheduled tasks (§3.14), unless this computer's owner turned them off.
    if tasks {
        features.push("tasks");
    }
    // Web Push from the device (§3.15).
    features.push("push");
    // Conditional updates of an existing document (§3.11).
    features.push("workspace-write-if-unchanged");
    // Built-in pure-Rust document extraction (PDF, Word, Excel, PowerPoint).
    features.push("doc-extract");
    // Calls that only give the words back (`_webacp/voice/call {dictate}`, §3.8.1) and the words
    // heard so far while someone talks (`_webacp/voice/partial`).
    features.push("voice-dictate");
    // Words waiting for the agent can be dropped (`_webacp/voice/unqueue`): a permission answered aloud.
    features.push("voice-unqueue");
    // What went into a conversation's context (`_webacp/context`, §3.16).
    features.push("context");
    // Zero-NPM Bun TypeScript app APIs (`workspace::api`).
    if api {
        features.push("app-api");
    }
    features
}

impl Channel {
    pub(super) async fn local(
        &mut self,
        method: &str,
        mut request: Value,
    ) -> Result<Value, Refusal> {
        let params = &request;
        if method == "_webacp/account" || method.starts_with("_webacp/account/") {
            return self.account_method(method, params).await;
        }
        if method == "_webacp/manage" || method.starts_with("_webacp/manage/") {
            if !self.may_manage() {
                let sites = crate::admin::manage::manager_origins(&self.cfg).join(", ");
                return Err((
                    POLICY_DENIED,
                    format!(
                        "Only {sites} may manage this computer, over an end-to-end encrypted connection"
                    ),
                ));
            }
            let origin = self.info.origin.clone().unwrap_or_default();
            if let Some(action) = method.strip_prefix("_webacp/manage/terminal/") {
                return self.terminal(action, &origin, params);
            }
            return crate::admin::manage::handle(&self.cfg, &origin, method, params).await;
        }
        match method {
            "_webacp/info" => Ok(self.info_answer()),
            // The app's scheduled tasks (`workspace::tasks`).
            "_webacp/tasks"
            | "_webacp/tasks/put"
            | "_webacp/tasks/remove"
            | "_webacp/tasks/run"
            | "_webacp/tasks/seen" => {
                let app = self.own_app()?;
                crate::workspace::tasks::handle(&self.cfg, &app, method, params)
            }
            // This browser's push subscription for the app (`crate::pages::push`).
            "_webacp/push/subscribe" | "_webacp/push/unsubscribe" => {
                let (app, browser) = self.push_target()?;
                let (push, home) = (&self.cfg.push, &self.cfg.home);
                if method == "_webacp/push/subscribe" {
                    push.subscribe(home, &app.name, browser, params)
                } else {
                    push.unsubscribe(home, &app.name, browser, params)
                }
            }
            "_webacp/workspace" => self.open_workspace(),
            // Keep directory and record scans, writes and time waiting on a
            // concurrent writer off the async worker threads. Move the
            // payload rather than cloning the setup or document contents.
            "_webacp/workspace/write"
            | "_webacp/workspace/setup"
            | "_webacp/workspace/files"
            | "_webacp/conversations/read" => {
                let setup = method == "_webacp/workspace/setup";
                let write = method == "_webacp/workspace/write";
                let read = method == "_webacp/conversations/read";
                let folder = setup.then(|| self.open_workspace()).transpose()?;
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                tokio::task::spawn_blocking(move || {
                    use crate::workspace::app;
                    if let Some(mut folder) = folder {
                        folder["files"] = json!(app::apply(&dir, &request)?);
                        Ok(folder)
                    } else if write {
                        app::write(&dir, &request)
                    } else if read {
                        crate::workspace::read(&dir, &request)
                    } else {
                        app::files(&dir, &request)
                    }
                })
                .await
                .map_err(|_| (INVALID_PARAMS, "workspace worker stopped".into()))?
                .map_err(|e| (INVALID_PARAMS, e))
            }
            // What went into a conversation's context: the agent's session
            // file can be large, so off the async worker threads.
            "_webacp/context"
            | "_webacp/context/item"
            | "_webacp/context/sources"
            | "_webacp/context/source"
            | "_webacp/context/review"
            | "_webacp/context/seams"
            | "_webacp/context/search"
            | "_webacp/context/apps"
            | "_webacp/context/conversations" => {
                use crate::context::api::{self, Asker, Refused};
                let full = self.may_manage();
                let apps = self.cfg.apps_dir.clone();
                // Another app's conversations: for a page that may manage
                // this computer only (it is how the person checks an app
                // that would not show its own context truthfully).
                let other = params.get("app").and_then(Value::as_str);
                let lists = matches!(
                    method,
                    "_webacp/context/apps" | "_webacp/context/conversations"
                );
                if (other.is_some() || lists) && !full {
                    let sites = crate::admin::manage::manager_origins(&self.cfg).join(", ");
                    return Err((
                        POLICY_DENIED,
                        format!(
                            "Only {sites} may inspect other apps' conversations on this computer"
                        ),
                    ));
                }
                if method == "_webacp/context/apps" {
                    return tokio::task::spawn_blocking(move || api::apps(&apps))
                        .await
                        .map_err(|_| (INVALID_PARAMS, "context worker stopped".to_string()));
                }
                let dir = match other {
                    Some(app) => api::app_dir(&apps, app)
                        .ok_or((INVALID_PARAMS, format!("No app {app:?} on this computer")))?,
                    None if lists => return Err((INVALID_PARAMS, "`app` is required".to_string())),
                    None => self.workspace().ok_or((
                        INVALID_PARAMS,
                        "This app has no folder yet (`_webacp/workspace`)".to_string(),
                    ))?,
                };
                if method == "_webacp/context/conversations" {
                    return Ok(crate::workspace::list(&dir));
                }
                let home = self.cfg.home.dir().to_path_buf();
                let by = self.info.origin.clone().unwrap_or_default();
                let method = method.to_string();
                tokio::task::spawn_blocking(move || {
                    let asker = Asker {
                        full,
                        home: &home,
                        by: &by,
                    };
                    match method.as_str() {
                        "_webacp/context/item" => api::item(&dir, &request, &asker),
                        "_webacp/context/sources" => api::sources(&dir, &request, &asker),
                        "_webacp/context/source" => api::source(&dir, &request, &asker),
                        "_webacp/context/review" => api::review(&dir, &request, &asker),
                        "_webacp/context/seams" => api::seams(&dir, &request, &asker),
                        "_webacp/context/search" => api::search(&dir, &request, &asker),
                        _ => api::summary(&dir, &request, &asker),
                    }
                })
                .await
                .map_err(|_| (INVALID_PARAMS, "context worker stopped".to_string()))?
                .map_err(|refused| match refused {
                    Refused::Invalid(why) => (INVALID_PARAMS, why),
                    Refused::Denied(why) => (POLICY_DENIED, why),
                })
            }
            "_webacp/conversations" => {
                // `watch`: hear when the list changes (`_webacp/conversations/changed`).
                if let Some(watch) = params.get("watch").and_then(Value::as_bool) {
                    self.watching = watch;
                }
                match self.workspace() {
                    Some(dir) => Ok(crate::workspace::list(&dir)),
                    None => Ok(json!({ "conversations": [] })),
                }
            }
            // A name for a conversation, the same in every browser.
            "_webacp/conversations/rename" => {
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                let named =
                    crate::workspace::rename(&dir, params).map_err(|e| (INVALID_PARAMS, e))?;
                if let (Some((app, ..)), Some(session)) = (self.app(), named["sessionId"].as_str())
                {
                    let _ = self.cfg.lot.changes.send(crate::agents::run::Change {
                        app,
                        session: session.into(),
                        what: "title",
                    });
                }
                Ok(named)
            }
            "_webacp/tools/register" => {
                let tools = request
                    .get_mut("tools")
                    .and_then(Value::as_array_mut)
                    .map(std::mem::take)
                    .unwrap_or_default();
                for tool in &tools {
                    let name = tool.get("name").and_then(Value::as_str).unwrap_or_default();
                    if !valid_tool_name(name) {
                        return Err((
                            INVALID_PARAMS,
                            format!(
                                "Tool name {name:?}: use 1–48 letters, digits and `_`, no `__`, not ending in `_`"
                            ),
                        ));
                    }
                    if !tool.get("inputSchema").is_some_and(Value::is_object) {
                        return Err((
                            INVALID_PARAMS,
                            format!("Tool {name:?} needs an `inputSchema` object"),
                        ));
                    }
                }
                let count = tools.len();
                let instructions = request
                    .get("instructions")
                    .and_then(Value::as_str)
                    .map(|text| text.chars().take(8000).collect::<String>());
                if let Some(attached) = &self.run {
                    attached
                        .live
                        .set_tools(attached.terminal, tools.clone(), instructions.clone());
                }
                self.tools = tools;
                self.instructions = instructions;
                Ok(json!({ "registered": count }))
            }
            "_webacp/resume" => self.resume(params),
            // Another page of this app is on that conversation's agent: be a
            // terminal of it too.
            "_webacp/attach" => self.attach(params),
            "_webacp/queue/remove" | "_webacp/queue/send_now" => {
                let attached = self.run.as_ref().ok_or_else(crate::agents::run::no_agent)?;
                let id = params
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or((INVALID_PARAMS, "`id` is required".to_string()))?;
                match method {
                    "_webacp/queue/remove" => attached.live.queue_remove(id),
                    _ => attached.live.queue_send_now(id),
                }
            }
            // A voice conversation is starting: load the language's models now,
            // not on the first message (§18).
            "_webacp/speech/warm" => {
                let lang = params.get("lang").and_then(Value::as_str);
                Ok(json!({ "warming": self.cfg.speech.warm(lang).await }))
            }
            "_webacp/speech/info" => Ok(self.cfg.speech.info()),
            "_webacp/speech/say" => {
                let channel = self.channel().to_string();
                self.cfg
                    .speech
                    .say(&channel, &self.push_tx, params)
                    .await
                    .map_err(|e| (AGENT_UNAVAILABLE, e))
            }
            "_webacp/speech/stop" => {
                let channel = self.channel().to_string();
                let stream = params.get("stream").and_then(Value::as_str);
                self.cfg.speech.stop(&channel, stream).await;
                Ok(json!({}))
            }
            "_webacp/folders" => super::folders::list(&self.cfg, params),
            "_webacp/folders/create" => super::folders::create(&self.cfg, params),
            "_webacp/roots/add" | "_webacp/roots/remove" | "_webacp/browse" => {
                if !self.may_manage() {
                    return Err((
                        POLICY_DENIED,
                        "Only management pages (`manage_origins`) may browse or change shared folders".into(),
                    ));
                }
                match method {
                    "_webacp/roots/add" => super::folders::add_root(&self.cfg, params),
                    "_webacp/roots/remove" => super::folders::remove_root(&self.cfg, params),
                    _ => super::folders::browse(&self.cfg, params),
                }
            }
            // The page is done with this agent (a new conversation): end it
            // now instead of parking it for a resume.
            // With other pages on it, only this page leaves.
            "_webacp/stop" => {
                let Some(attached) = self.run.take() else {
                    return Ok(json!({ "stopped": false }));
                };
                tracing::info!(
                    channel = self.channel(),
                    run = attached.live.id,
                    "agent stopped by the page"
                );
                self.cfg.status.set_agent(self.channel(), None);
                self.end_call("this page left the agent");
                let (ended, answers) = attached.leave(true);
                // Its prompts that were waiting are answered right after.
                self.after_reply = answers;
                if ended {
                    Ok(json!({ "stopped": true }))
                } else {
                    Ok(json!({ "stopped": true, "ended": false }))
                }
            }
            // Zero-NPM Bun TypeScript App API endpoints (`~/webacp-apps/<app>/api/`).
            "_webacp/api" => {
                let app = self.own_app()?;
                let req: crate::workspace::api::ApiCall = serde_json::from_value(params.clone())
                    .map_err(|e| (INVALID_PARAMS, format!("invalid API call params: {e}")))?;
                let (dir, _) = crate::workspace::ensure(
                    &self.cfg.apps_dir,
                    &app.name,
                    app.origin.as_deref(),
                    &app.label,
                )
                .map_err(|e| (INVALID_PARAMS, format!("cannot open app folder: {e}")))?;
                let res = self
                    .cfg
                    .apis
                    .call(&self.cfg.env, &dir, &app.label, app.origin.as_deref(), req)
                    .await
                    .map_err(|e| (INVALID_PARAMS, e))?;
                serde_json::to_value(res).map_err(|e| {
                    (
                        INVALID_PARAMS,
                        format!("failed to serialize API reply: {e}"),
                    )
                })
            }
            "_webacp/api/list" => {
                let _app = self.own_app()?;
                let bun = crate::workspace::api::find_bun(&self.cfg.env).is_some();
                match self.workspace() {
                    Some(dir) => crate::workspace::api::list_routes(&dir, bun)
                        .map_err(|e| (INVALID_PARAMS, e)),
                    None => Ok(json!({ "available": false, "bun": bun, "routes": [] })),
                }
            }
            // Open a file the agent named, inside the shared folders: the
            // page shows pictures and text, downloads the rest.
            "_webacp/file/read" => self.read_file(request).await,
            "_webacp/file/upload" => self.upload_file(request).await,
            "_webacp/file/extract" => self.extract_file(request).await,
            "_webacp/file/list" => self.list_files(request).await,
            _ => Err((METHOD_NOT_FOUND, format!("Unknown webacp method {method}"))),
        }
    }

    /// `_webacp/info`.
    pub(super) fn info_answer(&self) -> Value {
        let mut info = json!({
            "device": self.cfg.device,
            "name": self.cfg.name,
            "version": env!("CARGO_PKG_VERSION"),
            "agents": self.cfg.agents.iter().map(|spec| {
                let mut entry = serde_json::to_value(spec).unwrap_or_default();
                entry["available"] = json!(spec.available(&self.cfg.env.path));
                entry
            }).collect::<Vec<_>>(),
            "roots": self.cfg.roots(),
            "lockRoots": self.cfg.lock_roots || !self.may_manage(),
            // This page may install agents, sign them in, set keys (§16).
            "manage": self.may_manage(),
            "autoUpdate": self.cfg.auto_update,
            "running": self.with_run(|run| run.summary()),
            "parked": self.info.key.as_deref().map(|key| self.cfg.lot.list(key)).unwrap_or_default(),
            "limits": {
                "agents": self.cfg.max_agents, "runningAgents": self.cfg.running.count(),
                "parkSeconds": self.cfg.lot.grace().as_secs(), "maxParked": self.cfg.lot.max(),
                "terminals": crate::agents::run::MAX_TERMINALS, "queued": crate::agents::run::MAX_QUEUED,
            },
            // Speech on this computer (§18): what is installed.
            "speech": { "engine": "webacp-speech", "languages": self.cfg.speech.languages(),
                        // Voice calls (§3.8.1): the page sends its microphone, 16 kHz.
                        "call": { "rate": crate::speech::call::silero::RATE } },
            "workspace": self.workspace(),
            "memory": self.cfg.memory.as_ref().map(|m| json!({
                "updating": m.updating().is_some_and(|dir| Some(dir) == self.workspace()),
            })),
            // Pages can make keys for programs (`_webacp/account/keys/add`, §2.10).
            "programKeys": true,
            "api": { "bun": crate::workspace::api::find_bun(&self.cfg.env).is_some() },
            // What this device can do beyond what its version says.
            "features": features(self.cfg.tasks.enabled, crate::workspace::api::find_bun(&self.cfg.env).is_some()),
        });
        // On a program key's channel: which key it is.
        if let Some(g) = &self.program {
            info["program"] = json!({ "origin": g.origin, "name": g.name, "expires": g.expires });
        }
        info
    }

    /// `_webacp/update` → `{updated, version}`: the latest release, now
    /// (then `up` restarts into it and the page reconnects). Refused while
    /// agents of other pages run.
    /// Speech requests that take a while, answered from the background:
    /// `_webacp/speech/transcribe {data, lang?}` → `{text, lang}`;
    /// `_webacp/speech/install {langs}` → `{installed}`, with
    /// `_webacp/speech/progress` on the way.
    pub(super) fn speech_job(&mut self, method: &str, id: Option<Value>, params: Value) {
        let transcribe = method == "_webacp/speech/transcribe";
        if !transcribe && self.program.is_some() {
            if let Some(id) = id {
                self.reply_error(
                    &id,
                    POLICY_DENIED,
                    "Program keys cannot install speech models",
                );
            }
            return;
        }
        let speech = self.cfg.speech.clone();
        let late = self.late_tx.clone();
        let push = self.push_tx.clone();
        tokio::spawn(async move {
            let outcome = if transcribe {
                let data = params.get("data").and_then(Value::as_str).unwrap_or("");
                let lang = params.get("lang").and_then(Value::as_str);
                speech
                    .transcribe(data, lang)
                    .await
                    .map(|w| json!({ "text": w.text, "lang": w.lang }))
                    .map_err(|e| (AGENT_UNAVAILABLE, e))
            } else {
                let langs: Vec<String> = params
                    .get("langs")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|v| v.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let last = std::sync::Mutex::new(0u64);
                let result = speech
                    .install(&langs, &|v| {
                        let done = v["done"].as_u64().unwrap_or(0);
                        let mut last = last.lock().unwrap();
                        if done == 0
                            || done >= *last + 2_000_000
                            || Some(done) == v["total"].as_u64()
                        {
                            *last = done;
                            let _ = push.send(("_webacp/speech/progress".into(), v));
                        }
                    })
                    .await;
                result
                    .map(|()| json!({ "installed": speech.languages() }))
                    .map_err(|e| (AGENT_UNAVAILABLE, e))
            };
            if let Some(id) = id {
                let _ = late.send((id, outcome));
            }
        });
    }

    pub(super) fn update(&mut self, id: Option<Value>) {
        let Some(id) = id else { return };
        if !self.may_manage() {
            self.reply_error(
                &id,
                POLICY_DENIED,
                "Only management pages (`manage_origins`) may update webacp",
            );
            return;
        }
        let others = self
            .cfg
            .running
            .count()
            .saturating_sub(usize::from(self.run.is_some()));
        if others > 0 {
            self.reply_error(&id, POLICY_DENIED, &format!("{others} agent(s) of other pages are running on this computer: update when they are done"));
            return;
        }
        // Other pages on this page's own agent (§3.13) would lose it too.
        let sharing = self.run.as_ref().map_or(0, |attached| {
            attached.live.terminal_count().saturating_sub(1)
        });
        if sharing > 0 {
            self.reply_error(
                &id,
                POLICY_DENIED,
                &format!("{sharing} other page(s) use this agent: update when they are done"),
            );
            return;
        }
        let cfg = self.cfg.clone();
        let late = self.late_tx.clone();
        tokio::spawn(async move {
            let outcome = match crate::admin::update::update_now(&cfg).await {
                Ok(Some(version)) => Ok(json!({ "updated": true, "version": version })),
                Ok(None) => Ok(json!({ "updated": false, "version": env!("CARGO_PKG_VERSION") })),
                Err(error) => Err((AGENT_UNAVAILABLE, format!("Could not update: {error:#}"))),
            };
            let _ = late.send((id, outcome));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_device_says_what_else_it_does() {
        assert_eq!(
            features(true, true),
            [
                "terminals",
                "tasks",
                "push",
                "workspace-write-if-unchanged",
                "doc-extract",
                "voice-dictate",
                "voice-unqueue",
                "context",
                "app-api",
            ]
        );
        assert_eq!(
            features(false, false),
            [
                "terminals",
                "push",
                "workspace-write-if-unchanged",
                "doc-extract",
                "voice-dictate",
                "voice-unqueue",
                "context",
            ]
        );
    }
}
