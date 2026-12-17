//! Starting an agent and its sessions on a channel: `initialize`, session
//! setup, resuming a parked run, attaching to another page's run, voice
//! messages in prompts.

use super::*;

/// Whether `spec` may be switched to `mode` (`denied_modes`).
fn mode_allowed(spec: &crate::agents::AgentSpec, mode: Option<&str>) -> Result<(), Refusal> {
    match mode {
        Some(mode) if spec.denied_modes.iter().any(|m| m == mode) => Err((
            POLICY_DENIED,
            format!("This device does not allow {} in mode {mode:?}", spec.name),
        )),
        _ => Ok(()),
    }
}

fn decode_uri_basename(uri: &str) -> String {
    let tail = uri.rsplit('/').next().unwrap_or("");
    let raw = tail.split(['?', '#']).next().unwrap_or("");
    let mut bytes = Vec::with_capacity(raw.len());
    let src = raw.as_bytes();
    let mut i = 0;
    while i < src.len() {
        if src[i] == b'%'
            && i + 2 < src.len()
            && let (Some(hi), Some(lo)) = (hex_val(src[i + 1]), hex_val(src[i + 2]))
        {
            bytes.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        bytes.push(src[i]);
        i += 1;
    }
    let decoded = String::from_utf8_lossy(&bytes).trim().to_string();
    if decoded.is_empty() {
        "attachment.bin".to_string()
    } else {
        decoded
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

impl Channel {
    /// Voice messages for an agent that does not take audio: heard on this
    /// computer when it has speech recognition (§18.5) and the recording
    /// is WAV, the page told the words (`_webacp/voice/transcript`);
    /// otherwise `crate::speech::voice` saves a file and the block becomes
    /// a note asking the agent to transcribe it (0.7).
    pub(super) async fn voice_messages(&mut self, params: &mut Map<String, Value>) {
        let takes_audio = self
            .with_run(|run| {
                run.init_result
                    .as_ref()
                    .and_then(|init| init.pointer("/agentCapabilities/promptCapabilities/audio"))
                    .and_then(Value::as_bool)
            })
            .flatten()
            .unwrap_or(false);
        if takes_audio {
            return;
        }
        let Some(blocks) = params.get_mut("prompt").and_then(Value::as_array_mut) else {
            return;
        };
        for block in blocks.iter_mut() {
            if block.get("type").and_then(Value::as_str) != Some("audio") {
                continue;
            }
            let data = block["data"].as_str().unwrap_or("");
            let mime = block["mimeType"].as_str().unwrap_or("audio/wav");
            let wav = matches!(
                mime.split(';').next().unwrap_or("").trim(),
                "audio/wav" | "audio/x-wav" | "audio/wave"
            );
            if wav && !self.cfg.speech.languages().is_empty() {
                match self.cfg.speech.transcribe(data, None).await {
                    Ok(crate::speech::Words { text, lang, .. }) => {
                        self.notify_page(
                            "_webacp/voice/transcript",
                            json!({ "text": text, "language": lang }),
                        );
                        let text = if text.trim().is_empty() {
                            "[The person sent a voice message; no speech was heard in it.]"
                                .to_string()
                        } else {
                            format!("[Voice message, transcribed on this computer] {text}")
                        };
                        *block = json!({ "type": "text", "text": text });
                        continue;
                    }
                    Err(error) => tracing::warn!("voice message not transcribed: {error}"),
                }
            }
            let text = match crate::speech::voice::save_voice(data, mime) {
                Ok((_, note)) => note,
                Err(error) => {
                    format!("[The person sent a voice message, but it could not be saved: {error}]")
                }
            };
            *block = json!({ "type": "text", "text": text });
        }
    }

    /// Save any binary `resource.blob` blocks inside `session/prompt` to this
    /// computer and replace them with text notes naming the saved file path so
    /// agents without binary `EmbeddedResource` support can read them locally,
    /// without storing megabytes of base64 inside `.jsonl` conversation logs.
    pub(super) fn file_attachments(&self, params: &mut Map<String, Value>) {
        let Some(blocks) = params.get_mut("prompt").and_then(Value::as_array_mut) else {
            return;
        };
        let has_blob = blocks.iter().any(|block| {
            block.get("type").and_then(Value::as_str) == Some("resource")
                && block
                    .pointer("/resource/blob")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
        });
        if !has_blob {
            return;
        }
        let dir = match self.upload_dir() {
            Ok(dir) => dir,
            Err((_, err)) => {
                tracing::warn!("attachment upload dir unavailable: {err}");
                return;
            }
        };
        for block in blocks.iter_mut() {
            if block.get("type").and_then(Value::as_str) != Some("resource") {
                continue;
            }
            let Some(blob) = block
                .pointer("/resource/blob")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
            else {
                continue;
            };
            let uri = block
                .pointer("/resource/uri")
                .and_then(Value::as_str)
                .unwrap_or("");
            let mime = block
                .pointer("/resource/mimeType")
                .and_then(Value::as_str)
                .map(str::to_owned);
            let raw_name = decode_uri_basename(uri);
            let text = match Self::save_uploaded_bytes(&dir, &raw_name, mime.as_deref(), &blob) {
                Ok(saved) => {
                    let extracted = Self::pre_extract_upload(&saved);
                    if let Some(ref ext) = extracted
                        && let Some(md_path) = ext["mdPath"].as_str()
                    {
                        format!(
                            "[Attached file {} ({}, {} bytes), saved on this computer at {}; extracted Markdown saved at {}]",
                            saved.name,
                            saved.mime,
                            saved.size,
                            saved.path.display(),
                            md_path
                        )
                    } else {
                        format!(
                            "[Attached file {} ({}, {} bytes), saved on this computer at {}]",
                            saved.name,
                            saved.mime,
                            saved.size,
                            saved.path.display()
                        )
                    }
                }
                Err((_, error)) => {
                    format!(
                        "[The person attached {raw_name}, but it could not be saved on this computer: {error}]"
                    )
                }
            };
            *block = json!({ "type": "text", "text": text });
        }
    }

    /// Take back a run this page left (`_webacp/resume {run?}`); then send
    /// what the agent said while it was parked.
    pub(super) fn resume(&mut self, params: &Value) -> Result<Value, Refusal> {
        if self.run.is_some() {
            return Err((POLICY_DENIED, "This channel already runs an agent".into()));
        }
        let Some(key) = self.info.key.clone() else {
            return Err((POLICY_DENIED, "Nothing to resume".into()));
        };
        let id = match params.get("run").and_then(Value::as_u64) {
            Some(id) => id,
            None => self.cfg.lot.list(&key).first().and_then(|r| r["run"].as_u64()).ok_or((
                AGENT_UNAVAILABLE,
                format!(
                    "No agent of this page is waiting to be resumed (it ended, or more than {} minutes passed)",
                    self.cfg.lot.grace().as_secs() / 60
                ),
            ))?,
        };
        self.take_label(params.get("label"));
        // The page's tools (if it registered some) become the run's.
        let (attached, result, buffer) = self.cfg.lot.resume(id, &key, self.joining()).ok_or((
            AGENT_UNAVAILABLE,
            format!("Run {id} cannot be resumed (it ended, or belongs to another page)"),
        ))?;
        self.on_run(attached);
        // The answer goes first; the buffered messages right after it.
        self.after_reply = buffer;
        Ok(result)
    }

    /// `_webacp/attach {sessionId, label?}`: be one more terminal of the
    /// running agent of this app that holds the session; then, right after
    /// the answer, what the record does not hold yet.
    pub(super) fn attach(&mut self, params: &Value) -> Result<Value, Refusal> {
        if self.run.is_some() {
            return Err((POLICY_DENIED, "This channel already runs an agent".into()));
        }
        let session = params
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or((INVALID_PARAMS, "`sessionId` is required".to_string()))?;
        // Only an agent of this page's own app (by its exact origin).
        let (_, scope) = self.run_scope().ok_or((
            POLICY_DENIED,
            "This connection has no app to attach for".to_string(),
        ))?;
        self.take_label(params.get("label"));
        let (attached, result, after) = self.cfg.lot.attach(&scope, session, self.joining())?;
        tracing::info!(
            channel = self.channel(),
            run = attached.live.id,
            "attached to a running agent"
        );
        self.on_run(attached);
        self.after_reply = after;
        Ok(result)
    }

    /// The page names itself to the other pages (at most 80 characters).
    pub(super) fn take_label(&mut self, label: Option<&Value>) {
        if let Some(label) = label.and_then(Value::as_str) {
            self.label = Some(crate::workspace::record::clean_title(label));
        }
    }

    /// This page is on `attached` now.
    pub(super) fn on_run(&mut self, attached: Attached) {
        if let Some(agent) = attached.live.with_run(|run| run.spec.id.clone()) {
            self.cfg.status.set_agent(self.channel(), Some(agent));
        }
        if attached.cwd.is_some() {
            self.cwd = attached.cwd.clone();
        }
        self.run = Some(attached);
    }

    /// The agent an `initialize` asks for (`_meta.webacp.agent`), else the
    /// first one this device has.
    pub(super) fn agent_for(&self, message: &Value) -> Result<&crate::agents::AgentSpec, Refusal> {
        let wanted = message["params"]["_meta"]["webacp"]["agent"].as_str();
        self.cfg
            .agents
            .iter()
            .find(|spec| match wanted {
                Some(id) => spec.id == id,
                None => spec.available(&self.cfg.env.path),
            })
            .ok_or_else(|| {
                let reason = match wanted {
                    Some(id) => format!("No agent {id:?} on this device"),
                    None => "No agent is installed on this device".into(),
                };
                (AGENT_UNAVAILABLE, reason)
            })
    }

    pub(super) fn initialize(&mut self, message: &mut Value) -> Result<(), Refusal> {
        if self.run.is_some() {
            return Err((
                POLICY_DENIED,
                "This channel already runs an agent: open a new connection for another one".into(),
            ));
        }
        let spec = self.agent_for(message)?.clone();
        let params = message
            .get_mut("params")
            .and_then(Value::as_object_mut)
            .ok_or((INVALID_PARAMS, "`initialize` needs params".to_string()))?;

        // The page cannot serve this machine's files or terminals.
        let caps = params
            .entry("clientCapabilities")
            .or_insert_with(|| json!({}));
        if let Some(caps) = caps.as_object_mut() {
            caps.insert(
                "fs".into(),
                json!({ "readTextFile": false, "writeTextFile": false }),
            );
            caps.insert("terminal".into(), json!(false));
        }

        // Only the device reads the page's metadata. As for session setup,
        // the agent gets none of it, including the webacp part.
        let webacp = self.page_meta("initialize", params).unwrap_or_default();
        // `_meta.webacp.endParked`: this page is done with the agents it left
        // parked. Not by default: a page may run several conversations, each
        // on its own connection, and one starting must not end another's
        // agent waiting to be resumed (they end by themselves, `park_minutes`).
        if webacp["endParked"] == true
            && let Some(key) = &self.info.key
        {
            let ended = self.cfg.lot.end_owned(key);
            if ended > 0 {
                tracing::info!(
                    channel = self.channel(),
                    ended,
                    "ended runs this page left parked"
                );
            }
        }
        // `_meta.webacp.cwd`: the folder the page will work in, for the
        // process to start in (inside a shared folder or the app's own).
        let dir = webacp["cwd"].as_str().and_then(|cwd| {
            let mut allowed = self.cfg.roots();
            allowed.extend(self.workspace());
            inside_roots(Path::new(cwd), &allowed)
        });
        // `_meta.webacp.label`: how the page names itself to other pages.
        self.take_label(webacp.get("label"));
        // ACP version 1, the protocol the device checks: an agent may serve
        // a later one with other methods (Claude Code's adapter signs in
        // with `auth/login` there), which the device would not know.
        if params
            .get("protocolVersion")
            .and_then(Value::as_u64)
            .is_some_and(|version| version > 1)
        {
            params.insert("protocolVersion".into(), json!(1));
        }
        let run = AgentRun::start(
            &self.cfg,
            spec,
            self.info.key.clone(),
            self.tools.clone(),
            dir.as_deref(),
        )
        .map_err(|e| (AGENT_UNAVAILABLE, e))?;
        self.cfg
            .mcp
            .set_instructions(run.slot, self.instructions.clone());
        self.cfg.mcp.set_doc_scope(
            run.slot,
            crate::agents::mcp::DocScope {
                roots: self.cfg.roots(),
                workspace: self.workspace(),
                cwd: dir.clone(),
                home_dir: self.cfg.home.dir().to_path_buf(),
            },
        );
        tracing::info!(
            channel = self.channel(),
            run = run.id,
            agent = run.spec.id,
            "agent started"
        );
        self.cfg
            .status
            .set_agent(self.channel(), Some(run.spec.id.clone()));
        // The run belongs to the app: its other pages may attach. (The
        // agent's id for `initialize` is noted as the message goes.)
        let app = self.run_scope();
        let joining = self.joining();
        let (_, attached) = self
            .cfg
            .lot
            .start(run, app, Some(self.cfg.mcp.clone()), Some(joining));
        self.run = attached;
        Ok(())
    }

    /// Check and adjust a setup request: the app's folder (made if needed),
    /// where the session is recorded wherever it works, and the rules to
    /// tell the agent.
    pub(super) fn session_setup(
        &self,
        run: &AgentRun,
        params: &mut Map<String, Value>,
    ) -> Result<(Option<PathBuf>, Option<String>), Refusal> {
        // cwd: inside a root or the app's own folder, after resolving
        // symlinks and `..`.
        let cwd = params
            .get("cwd")
            .and_then(Value::as_str)
            .ok_or((INVALID_PARAMS, "`cwd` is required".to_string()))?;
        let workspace = self.workspace();
        let mut allowed = self.cfg.roots();
        allowed.extend(workspace.clone());
        let resolved = inside_roots(Path::new(cwd), &allowed).ok_or_else(|| {
            (POLICY_DENIED, format!("{cwd:?} is not inside a folder this device shares (see `_webacp/info` roots) nor the app's own folder (`_webacp/workspace`)"))
        })?;
        params.insert("cwd".into(), json!(resolved));
        // More folders for the session: each, as `cwd`, inside a shared
        // folder or the app's own.
        if let Some(more) = params.get("additionalDirectories") {
            let Some(more) = more.as_array() else {
                return Err((
                    INVALID_PARAMS,
                    "`additionalDirectories` must be an array of paths".into(),
                ));
            };
            let resolved: Vec<PathBuf> = more
                .iter()
                .map(|dir| {
                    let typed = dir.as_str().unwrap_or_default();
                    inside_roots(Path::new(typed), &allowed).ok_or_else(|| {
                        (POLICY_DENIED, format!("{dir} (in `additionalDirectories`) is not inside a folder this device shares nor the app's own folder"))
                    })
                })
                .collect::<Result<_, _>>()?;
            params.insert("additionalDirectories".into(), json!(resolved));
        }
        // Every session of an app is told where the app keeps its data: in
        // its folder, the folder's rules; elsewhere, that the app's data goes
        // to its folder, not into the project folder (an agent asked to keep
        // a record wrote a ledger into the shared folder it worked in).
        let folder = self.app().and_then(|(name, origin, label)| {
            match crate::workspace::ensure(&self.cfg.apps_dir, &name, origin.as_deref(), &label) {
                Ok((dir, _)) => Some((dir, origin, label)),
                Err(e) => {
                    tracing::warn!(
                        channel = self.channel(),
                        "could not make the app's folder: {e}"
                    );
                    None
                }
            }
        });
        let rules = folder.as_ref().map(|(dir, origin, label)| {
            if resolved.starts_with(dir) {
                crate::workspace::instructions(dir, origin.as_deref(), label)
            } else {
                crate::workspace::instructions_elsewhere(dir, &resolved, origin.as_deref(), label)
            }
        });
        let workspace = folder.map(|(dir, ..)| dir);
        let told = rules.is_some();
        self.cfg.mcp.set_workspace(run.slot, rules.clone());
        self.cfg.mcp.set_doc_scope(
            run.slot,
            crate::agents::mcp::DocScope {
                roots: self.cfg.roots(),
                workspace: workspace.clone(),
                cwd: Some(resolved.clone()),
                home_dir: self.cfg.home.dir().to_path_buf(),
            },
        );

        // MCP servers: only the device's own endpoint for page tools.
        if let Some(Value::Array(given)) = params.get("mcpServers")
            && !given.is_empty()
        {
            tracing::warn!(
                channel = self.channel(),
                count = given.len(),
                "dropped MCP servers sent by the page"
            );
        }
        let mut servers = Vec::new();
        if self.cfg.mcp.has_tools(run.slot) || told {
            let url = self.cfg.mcp.url(run.slot);
            servers.push(if run.mcp_http {
                json!({ "type": "http", "name": "webacp", "url": url, "headers": [] })
            } else {
                let exe = std::env::current_exe()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|_| "webacp".into());
                json!({ "name": "webacp", "command": exe, "args": ["mcp-stdio", url], "env": [] })
            });
        }
        params.insert("mcpServers".into(), Value::Array(servers));

        // The permission mode: as asked by the page if allowed, else the
        // agent's asking mode.
        let options = params.entry("configOptions").or_insert_with(|| json!([]));
        let Some(options) = options.as_array_mut() else {
            return Err((INVALID_PARAMS, "`configOptions` must be an array".into()));
        };
        let modes: Vec<Option<&str>> = options
            .iter()
            .filter(|o| o.get("configId").and_then(Value::as_str) == Some(MODE_CONFIG_ID))
            .map(|o| o.get("value").and_then(Value::as_str))
            .collect();
        if modes.len() > 1 {
            return Err((
                INVALID_PARAMS,
                "duplicate `mode` entries in `configOptions`".into(),
            ));
        }
        match modes.first().copied() {
            Some(mode) => mode_allowed(&run.spec, mode)?,
            None => {
                if let (Some(ask), true) = (&run.spec.ask_mode, run.takes_options) {
                    options.push(json!({ "configId": MODE_CONFIG_ID, "value": ask }));
                }
            }
        }
        if options.is_empty() {
            params.remove("configOptions");
        }
        Ok((workspace, rules))
    }

    pub(super) fn check_mode(&self, mode: Option<&str>) -> Result<(), Refusal> {
        self.with_run(|run| mode_allowed(&run.spec, mode))
            .unwrap_or_else(|| Err(crate::agents::run::no_agent()))
    }
}
