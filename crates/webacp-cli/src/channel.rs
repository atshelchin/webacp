//! One browser channel: a thin ACP proxy between the page and one agent run
//! (`docs/DESIGN.md` §5).
//!
//! Almost every message passes through unchanged. The device steps in at
//! a few points only:
//!
//! - `_webacp/*` requests from the page are answered here.
//! - `initialize` starts the agent and declares no `fs` / `terminal`
//!   client capabilities: the page cannot reach this machine's files, so
//!   the agent uses its own tools for them.
//! - Session setup (`session/new`, `load`, `resume`, `fork`): the `cwd`
//!   must lie inside a configured root; the page's `mcpServers` are dropped
//!   (a stdio server would be a command run on this machine) and the
//!   device's own endpoint for page tools is put in; the agent's asking
//!   mode is set unless the page chose one.
//! - Mode changes into a mode the device denies are refused.
//! - A voice message (an `audio` block in `session/prompt`) for an agent
//!   that does not take audio is transcribed here and the block becomes its
//!   words (the page gets them too, `_webacp/voice/transcript`); without
//!   speech to text, the block becomes a note asking the agent to transcribe
//!   the saved file (`crate::speech`).
//! - A page has a folder of its own for its data (`_webacp/workspace`,
//!   `crate::workspace`): sessions may open there though it is not shared,
//!   the agent is told the folder's rules, and their conversations are
//!   recorded there.
//! - Permission requests the page leaves unanswered are cancelled after
//!   [`crate::run::PERMISSION_TIMEOUT`].
//! - When the page goes away the run is parked; `_webacp/resume` from the
//!   same browser key takes it back, with what the agent said meanwhile.
//! - Other pages of the same app may attach to the run (`_webacp/attach`):
//!   the run is shared, prompts wait their turn, the first answer to the
//!   agent's requests counts (`crate::run::Live`).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};
use webacp_proto as proto;

use crate::Config;
use crate::agents::MODE_CONFIG_ID;
use crate::e2e;
use crate::mcp::{ToolCall, valid_tool_name};
use crate::run::{AgentRun, Attached, Joining, SetupNote, ToTerminal};

/// JSON-RPC error codes.
pub const INVALID_PARAMS: i64 = -32602;
const METHOD_NOT_FOUND: i64 = -32601;
/// Refused by the device's policy (cwd outside the roots, denied mode, …).
pub const POLICY_DENIED: i64 = -32001;
/// No agent: not started, failed to start, exited, or over the limit.
pub const AGENT_UNAVAILABLE: i64 = -32002;
/// This device requires end-to-end encryption, or the handshake failed.
pub const E2E_REQUIRED: i64 = -32004;
/// A page that came in as an account has not shown (or no longer has) the
/// owner's permission (§14).
pub const ACCOUNT_REFUSED: i64 = -32005;

pub struct ChannelHandle {
    tx: mpsc::UnboundedSender<String>,
}

impl ChannelHandle {
    /// Pass one payload from the page.
    pub fn send(&self, payload: &str) {
        let _ = self.tx.send(payload.to_string());
    }
}

/// Start the channel's task. Dropping the handle ends the channel; its run
/// is parked for the page to resume, or ended.
pub fn spawn(
    cfg: Arc<Config>,
    info: proto::ChannelInfo,
    out: mpsc::UnboundedSender<String>,
) -> ChannelHandle {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let channel = info.channel;
        tracing::info!(
            channel,
            origin = info.origin.as_deref().unwrap_or("-"),
            "page connected"
        );
        cfg.status.open(channel, info.origin.clone());
        let (cancels_tx, cancels) = mpsc::unbounded_channel();
        let (late_tx, late) = mpsc::unbounded_channel();
        let mut state = Channel {
            info,
            cfg: cfg.clone(),
            out,
            run: None,
            tools: Vec::new(),
            instructions: None,
            cwd: None,
            tool_calls: HashMap::new(),
            next_id: 0,
            cancels_tx,
            late_tx,
            after_reply: Vec::new(),
            e2e: None,
            admitted: None,
            label: None,
            watching: false,
            changed: BTreeMap::new(),
            changed_due: None,
        };
        let revoked = cfg.revoked.subscribe();
        let changes = cfg.lot.changes.subscribe();
        state.run_loop(rx, cancels, late, revoked, changes).await;
        // The run is parked for the page to resume (or ended), unless other
        // pages are on it.
        if let Some(attached) = state.run.take() {
            attached.leave(false);
        }
        cfg.status.close(channel);
        tracing::info!(channel, "page gone");
    });
    ChannelHandle { tx }
}

struct Channel {
    info: proto::ChannelInfo,
    cfg: Arc<Config>,
    out: mpsc::UnboundedSender<String>,
    /// The run this page is on (started, resumed or attached to).
    run: Option<Attached>,
    /// The page tools registered on this channel, and what the page says
    /// about them.
    tools: Vec<Value>,
    instructions: Option<String>,
    /// The folder of the session (resolved): relative file paths in page
    /// tool calls start there.
    cwd: Option<PathBuf>,
    /// Device → page `_webacp/tools/call` requests (id → waiter).
    tool_calls: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    next_id: u64,
    cancels_tx: mpsc::UnboundedSender<String>,
    /// Answers to page requests worked out in the background (speech).
    late_tx: mpsc::UnboundedSender<(Value, Result<Value, Refusal>)>,
    /// Messages to send right after the answer to the current `_webacp/*`
    /// request (what a resumed run said while parked).
    after_reply: Vec<String>,
    /// Set once the page and the device agreed on keys: every message
    /// after that is encrypted, both ways.
    e2e: Option<e2e::Session>,
    /// For a page that came in as an account: the owner's permission it
    /// showed. Until then it may only offer end-to-end keys with one.
    admitted: Option<crate::account::Grant>,
    /// How the page names itself to the other pages on its run.
    label: Option<String>,
    /// The page asked to hear when this app's conversations change
    /// (`_webacp/conversations {watch: true}`): which did, not told yet.
    watching: bool,
    changed: BTreeMap<String, BTreeSet<&'static str>>,
    changed_due: Option<tokio::time::Instant>,
}

type Refusal = crate::run::Refusal;

/// Changes to the conversations are told at most this often.
const CHANGES_EVERY: Duration = Duration::from_millis(300);

/// Files a page tool call may carry (base64 makes them a third bigger;
/// a relay message is at most 32 MiB).
const MAX_ATTACHED_FILE: u64 = 16_000_000;
/// A page opening a file to look at it reads at most this much (2 MB).
const MAX_PREVIEW: u64 = 2_000_000;

/// The content type a page gets for a file, by extension. Text and images it
/// shows in place; anything else is offered as a download.
fn mime_of(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "csv" => "text/csv",
        "md" | "markdown" => "text/markdown",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "rs" | "go" | "py" | "java" | "c" | "h"
        | "cpp" | "rb" | "php" | "sh" | "toml" | "yaml" | "yml" | "xml" | "sql" | "txt" | "log" => {
            "text/plain"
        }
        _ => "application/octet-stream",
    }
}

impl Channel {
    fn channel(&self) -> u32 {
        self.info.channel
    }

    async fn run_loop(
        &mut self,
        mut from_page: mpsc::UnboundedReceiver<String>,
        mut cancels: mpsc::UnboundedReceiver<String>,
        mut late: mpsc::UnboundedReceiver<(Value, Result<Value, Refusal>)>,
        mut revoked: tokio::sync::broadcast::Receiver<()>,
        mut changes: tokio::sync::broadcast::Receiver<crate::run::Change>,
    ) {
        let far = Duration::from_secs(100 * 365 * 24 * 3600);
        loop {
            let due = self.changed_due.unwrap_or_else(|| tokio::time::Instant::now() + far);
            tokio::select! {
                Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) = revoked.recv() => {
                    if let Some(reason) = self.still_allowed().err() {
                        tracing::info!(channel = self.channel(), "{reason}");
                        let close = proto::Control::Close { channel: self.channel(), reason: Some(reason) };
                        let _ = self.out.send(close.frame());
                        return;
                    }
                }
                payload = from_page.recv() => match payload {
                    Some(payload) => self.on_page_message(&payload).await,
                    None => return,
                },
                event = async {
                    match self.run.as_mut() {
                        Some(run) => run.recv().await,
                        None => std::future::pending().await,
                    }
                } => match event {
                    Some(ToTerminal::Line(line)) => self.send_to_page(&line),
                    Some(ToTerminal::Call(call)) => self.call_tool(call),
                    None => {
                        // The run ended, or let this page go.
                        self.run = None;
                        self.cfg.status.set_agent(self.channel(), None);
                    }
                },
                Some(id) = cancels.recv() => self.tool_cancelled(&id),
                Some((id, outcome)) = late.recv() => match outcome {
                    Ok(result) => self.reply(&id, result),
                    Err((code, text)) => self.reply_error(&id, code, &text),
                },
                change = changes.recv() => match change {
                    Ok(change) => self.conversation_changed(change),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {}
                },
                _ = tokio::time::sleep_until(due), if self.changed_due.is_some() => self.tell_changes(),
            }
        }
    }

    fn send_to_page(&mut self, message: &str) {
        let sealed;
        let message = match &mut self.e2e {
            Some(session) => {
                sealed = session.seal(message);
                sealed.as_str()
            }
            None => message,
        };
        if message.len() > proto::MAX_PAYLOAD {
            // The relay would close the device's whole connection.
            tracing::warn!(
                channel = self.channel(),
                bytes = message.len(),
                "dropped a message too large for the relay"
            );
            let id = serde_json::from_str::<Value>(message)
                .ok()
                .and_then(|m| m.get("id").cloned());
            let notice = json!({ "jsonrpc": "2.0", "method": "_webacp/message_dropped",
                                 "params": { "bytes": message.len(), "id": id } });
            let _ = self
                .out
                .send(proto::encode(self.channel(), &notice.to_string()));
            return;
        }
        let _ = self.out.send(proto::encode(self.channel(), message));
    }

    fn reply(&mut self, id: &Value, result: Value) {
        self.send_to_page(&json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string());
    }

    fn reply_error(&mut self, id: &Value, code: i64, message: &str) {
        self.send_to_page(
            &json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
                .to_string(),
        );
    }

    fn notify_page(&mut self, method: &str, params: Value) {
        self.send_to_page(
            &json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string(),
        );
    }

    /// Pass a message from the page to its run; `note`: what a setup
    /// request asks the device to note.
    fn pass_to_agent(&mut self, message: Value, note: Option<SetupNote>) -> Result<(), Refusal> {
        match &self.run {
            Some(attached) => attached.live.pass(attached.terminal, message, note),
            None => Ok(()),
        }
    }

    /// Work on this page's agent run, while it runs.
    fn with_run<T>(&self, f: impl FnOnce(&mut AgentRun) -> T) -> Option<T> {
        self.run.as_ref()?.live.with_run(f)
    }

    /// One of this app's conversations changed: tell a page that watches,
    /// a little later (changes come in bursts).
    fn conversation_changed(&mut self, change: crate::run::Change) {
        if !self.watching || self.app().map(|(name, ..)| name).as_deref() != Some(change.app.as_str()) {
            return;
        }
        self.changed.entry(change.session).or_default().insert(change.what);
        self.changed_due
            .get_or_insert_with(|| tokio::time::Instant::now() + CHANGES_EVERY);
    }

    fn tell_changes(&mut self) {
        self.changed_due = None;
        let sessions: Vec<Value> = std::mem::take(&mut self.changed)
            .into_iter()
            .map(|(session, what)| json!({ "sessionId": session, "what": what }))
            .collect();
        if !sessions.is_empty() {
            self.notify_page("_webacp/conversations/changed", json!({ "sessions": sessions }));
        }
    }

    /// The other pages see this page as (its own word, else the label the
    /// owner's sign-in gave it).
    fn label(&self) -> String {
        self.label
            .clone()
            .or_else(|| self.admitted.as_ref().map(|grant| grant.label.clone()))
            .unwrap_or_default()
    }

    fn joining(&self) -> Joining {
        Joining {
            label: self.label(),
            tools: (!self.tools.is_empty()).then(|| self.tools.clone()),
            instructions: self.instructions.clone(),
        }
    }

    /// This page's app: (folder name, origin, name). Pages by their
    /// origin, programs by the name they paired with.
    fn app(&self) -> Option<(String, Option<String>, String)> {
        let origin = self.info.origin.clone();
        let label = match &origin {
            Some(origin) => origin.clone(),
            None => {
                let key = self.info.key.as_deref()?;
                self.cfg
                    .home
                    .pairings()
                    .ok()?
                    .into_iter()
                    .find(|p| p.key == key)?
                    .name
            }
        };
        let name = crate::workspace::dir_name(origin.as_deref(), &label)?;
        Some((name, origin, label))
    }

    /// This page's app folder, if it exists (resolved).
    fn workspace(&self) -> Option<PathBuf> {
        let (name, ..) = self.app()?;
        self.cfg
            .apps_dir
            .join(name)
            .canonicalize()
            .ok()
            .filter(|dir| dir.join(".webacp").is_dir())
    }

    /// `_webacp/workspace` → `{path, created}`: the app's folder, made on
    /// first use.
    fn open_workspace(&self) -> Result<Value, Refusal> {
        let (name, origin, label) = self.app().ok_or((
            POLICY_DENIED,
            "This connection has no app to keep a folder for".to_string(),
        ))?;
        let (path, created) =
            crate::workspace::ensure(&self.cfg.apps_dir, &name, origin.as_deref(), &label)
                .map_err(|e| {
                    (
                        POLICY_DENIED,
                        format!(
                            "Could not make the app's folder in {}: {e}",
                            self.cfg.apps_dir.display()
                        ),
                    )
                })?;
        if created {
            tracing::info!(channel = self.channel(), folder = %path.display(), "made an app folder");
        }
        Ok(json!({ "path": path, "created": created }))
    }

    async fn on_page_message(&mut self, payload: &str) {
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
                    // Out of order or tampered with: nothing after it can be trusted.
                    tracing::warn!(
                        channel = self.channel(),
                        "ending the channel's encryption: {error}"
                    );
                    self.e2e = None;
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
        if self.cfg.require_e2e {
            if let Some(id) = message.get("id") {
                let id = id.clone();
                self.reply_error(&id, E2E_REQUIRED, "This device accepts only end-to-end encrypted connections (`_webacp/e2e/offer`)");
            }
            return;
        }
        self.on_page_plain(message).await;
    }

    /// `_webacp/e2e/offer`: agree on keys with the page (see `e2e`). A page
    /// that came in as an account also shows the owner's permission for its
    /// key (`grant: {message, signature}`), checked first (§14.3); the offer
    /// itself is signed with that key, so it is the key's holder showing it.
    async fn e2e_offer(&mut self, message: &Value) {
        // A new offer replaces the keys: the page offers again whenever the
        // device comes back online, not knowing whether it restarted.
        let mut new_grant = None;
        let mut outcome = match &self.info.key {
            None => Err("this channel has no paired key".to_string()),
            Some(key) => e2e::accept(&self.cfg.identity, key, &message["params"]),
        };
        if outcome.is_ok() && self.info.account.is_some() {
            let params = &message["params"];
            let label = params["label"].as_str().unwrap_or_default();
            let origin = self.info.origin.clone().unwrap_or_default();
            let key = self.info.key.clone().unwrap_or_default();
            match crate::account::admit(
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
                    outcome = Err(reason);
                }
            }
        }
        if let Some(grant) = new_grant {
            tracing::info!(channel = self.channel(), origin = %grant.origin, "a new browser signed in as the owner");
            crate::status::notify_desktop(
                "webacp",
                &format!(
                    "{} can now use this computer's agents ({}). Revoke: webacp revoke {}",
                    grant.origin,
                    if grant.label.is_empty() {
                        "a new browser"
                    } else {
                        &grant.label
                    },
                    &grant.key[..8]
                ),
            );
        }
        match outcome {
            Ok((session, params)) => {
                // The answer goes in plaintext; everything after it is sealed.
                self.e2e = None;
                self.notify_page(e2e::ACCEPT, params);
                self.e2e = Some(session);
                tracing::info!(channel = self.channel(), "end-to-end encryption on");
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

    async fn on_page_plain(&mut self, mut message: Value) {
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
                    (Some(result), _) => Ok(result.clone()),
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

        if method == "_webacp/speak" {
            self.speak(id, message.get("params").cloned().unwrap_or(Value::Null));
            return;
        }
        if method == "_webacp/update" {
            self.update(id);
            return;
        }
        if method.starts_with("_webacp/") {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            let outcome = self.local(&method, &params).await;
            if let Some(id) = &id {
                match &outcome {
                    Ok(result) => self.reply(id, result.clone()),
                    Err((code, text)) => self.reply_error(id, *code, text),
                }
            }
            for line in std::mem::take(&mut self.after_reply) {
                self.send_to_page(&line);
            }
            return;
        }

        // Voice messages become words before the agent sees the prompt.
        if method == "session/prompt"
            && self.run.is_some()
            && let Some(params) = message.get_mut("params").and_then(Value::as_object_mut)
        {
            for transcript in self.voice_messages(params).await {
                let line = json!({ "jsonrpc": "2.0", "method": "_webacp/voice/transcript", "params": {
                    "text": transcript.text,
                    "language": transcript.language,
                    "speaker": transcript.speaker,
                    "segments": transcript.segments.iter().map(|s| json!({
                        "start": s.start, "end": s.end, "speaker": s.speaker, "text": s.text, "main": s.main
                    })).collect::<Vec<_>>(),
                } })
                .to_string();
                self.send_to_page(&line);
                // The other pages on the run hear it too.
                if let Some(attached) = &self.run {
                    attached.live.tell_others(attached.terminal, line);
                }
            }
        }

        let checked = if method == "initialize" {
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
                    // `_meta.webacp.continues`: the recorded session this one goes on from (§11.4).
                    let continues = params
                        .get_mut("_meta")
                        .and_then(Value::as_object_mut)
                        .and_then(|meta| meta.remove("webacp"))
                        .and_then(|webacp| {
                            webacp
                                .get("continues")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        });
                    if params
                        .get("_meta")
                        .and_then(Value::as_object)
                        .is_some_and(Map::is_empty)
                    {
                        params.remove("_meta");
                    }
                    let checked = self
                        .with_run(|run| self.session_setup(run, params))
                        .unwrap_or_else(|| Err(crate::run::no_agent()));
                    if checked.is_ok() {
                        self.cwd = params.get("cwd").and_then(Value::as_str).map(PathBuf::from);
                    }
                    // Noted with the id the request goes to the agent with:
                    // every session of an app is recorded in its folder,
                    // wherever it works.
                    checked.map(|(workspace, rules)| {
                        Some(SetupNote {
                            workspace,
                            rules,
                            known,
                            load: method == "session/load",
                            continues,
                            cwd: params.get("cwd").and_then(Value::as_str).map(str::to_owned),
                        })
                    })
                }
                ("session/set_mode", Some(params)) => self
                    .check_mode(params.get("modeId").and_then(Value::as_str))
                    .map(|()| None),
                ("session/set_config_option", Some(params))
                    if params.get("configId").and_then(Value::as_str) == Some(MODE_CONFIG_ID) =>
                {
                    self.check_mode(params.get("value").and_then(Value::as_str))
                        .map(|()| None)
                }
                _ => Ok(None),
            }
        };
        let passed = checked.and_then(|note| self.pass_to_agent(message, note));
        if let Err((code, text)) = passed {
            tracing::info!(channel = self.channel(), method, "refused: {text}");
            if let Some(id) = id {
                self.reply_error(&id, code, &text);
            }
        }
    }

    /// `_webacp/*` methods, answered by the device.
    /// Whether this channel's page may still be here: its pairing, or the
    /// owner's permission for its key, not revoked or ended.
    fn still_allowed(&self) -> Result<(), String> {
        let key = self.info.key.as_deref().unwrap_or_default();
        if self.info.account.is_none() {
            let paired = self
                .cfg
                .home
                .pairings()
                .map(|p| p.iter().any(|p| p.key == key))
                .unwrap_or(true);
            return if paired {
                Ok(())
            } else {
                Err("the pairing was revoked".into())
            };
        }
        let Some(admitted) = &self.admitted else {
            return Ok(());
        };
        let owner = self.cfg.home.owner().ok().flatten();
        if owner.as_ref().map(|o| &o.owner) != Some(&admitted.owner) {
            return Err("this computer no longer belongs to that account".into());
        }
        let grants = self.cfg.home.grants().unwrap_or_default();
        if !grants
            .iter()
            .any(|g| g.key == key && g.issued == admitted.issued)
        {
            return Err("this browser's permission was revoked".into());
        }
        Ok(())
    }

    /// `_webacp/account*` (§14.4): the owner's account on this device, and
    /// the browsers it let in. Only for a page this device trusts: paired,
    /// or admitted as the owner.
    fn account_method(&mut self, method: &str, params: &Value) -> Result<Value, Refusal> {
        use crate::account;
        let home = &self.cfg.home;
        let owner = home.owner().map_err(|e| (POLICY_DENIED, e.to_string()))?;
        let Some(owner) = owner else {
            return match method {
                "_webacp/account" => Ok(json!({ "owner": null, "grants": [] })),
                _ => Err((
                    POLICY_DENIED,
                    "This computer is not signed in to an account".into(),
                )),
            };
        };
        let changed = match method {
            "_webacp/account" => false,
            "_webacp/account/revoke" => {
                if let Some(key) = params["key"].as_str() {
                    if !webacp_proto::auth::valid_key(key) {
                        return Err((INVALID_PARAMS, "`key` is not a browser key".into()));
                    }
                    account::revoke_key(home, key).map_err(|e| (POLICY_DENIED, e.to_string()))?;
                } else if let Some(before) = params["before"].as_u64() {
                    account::revoke_before(home, before)
                        .map_err(|e| (POLICY_DENIED, e.to_string()))?;
                } else {
                    return Err((
                        INVALID_PARAMS,
                        "Say which `key` to revoke, or `before` when (Unix ms)".into(),
                    ));
                }
                true
            }
            _ => return Err((METHOD_NOT_FOUND, format!("Unknown method {method}"))),
        };
        if changed {
            let _ = self.cfg.revoked.send(());
        }
        let now = crate::home::now_ms();
        let grants: Vec<Value> = home
            .grants()
            .unwrap_or_default()
            .into_iter()
            .filter(|g| g.expires > now)
            .map(|g| json!({
                "key": g.key, "origin": g.origin, "label": g.label, "issued": g.issued, "expires": g.expires,
                "firstUsed": g.first_used, "lastUsed": g.last_used,
                "this": self.info.key.as_deref() == Some(g.key.as_str()),
            }))
            .collect();
        Ok(
            json!({ "owner": owner.owner, "since": owner.since, "grants": grants, "revokedBefore": home.revoked().unwrap_or_default().before }),
        )
    }

    async fn local(&mut self, method: &str, params: &Value) -> Result<Value, Refusal> {
        if method == "_webacp/account" || method.starts_with("_webacp/account/") {
            return self.account_method(method, params);
        }
        match method {
            "_webacp/info" => Ok(json!({
                "device": self.cfg.device,
                "name": self.cfg.name,
                "version": env!("CARGO_PKG_VERSION"),
                "agents": self.cfg.agents.iter().map(|spec| {
                    let mut entry = serde_json::to_value(spec).unwrap_or_default();
                    entry["available"] = json!(spec.available(&self.cfg.env.path));
                    entry
                }).collect::<Vec<_>>(),
                "roots": self.cfg.roots(),
                "lockRoots": self.cfg.lock_roots,
                "autoUpdate": self.cfg.auto_update,
                "running": self.with_run(|run| run.summary()),
                "parked": self.info.key.as_deref().map(|key| self.cfg.lot.list(key)).unwrap_or_default(),
                "limits": {
                    "agents": self.cfg.max_agents, "runningAgents": self.cfg.running.count(),
                    "parkSeconds": self.cfg.lot.grace().as_secs(), "maxParked": self.cfg.lot.max(),
                    "terminals": crate::run::MAX_TERMINALS, "queued": crate::run::MAX_QUEUED,
                },
                // What this device can do beyond what its version says.
                "features": if self.cfg.speech.as_ref().is_some_and(crate::speech::Engine::times_words) {
                    json!(["terminals", "speak-words"])
                } else {
                    json!(["terminals"])
                },
                "speech": { "engine": self.cfg.speech.as_ref().map(crate::speech::Engine::name) },
                "workspace": self.workspace(),
                "memory": self.cfg.memory.as_ref().map(|m| json!({
                    "updating": m.updating().is_some_and(|dir| Some(dir) == self.workspace()),
                })),
            })),
            "_webacp/workspace" => self.open_workspace(),
            // The app's own rules and files for its folder (`workspace::app`).
            "_webacp/workspace/setup" => {
                let mut folder = self.open_workspace()?;
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                folder["files"] = json!(
                    crate::workspace::app::apply(&dir, params).map_err(|e| (INVALID_PARAMS, e))?
                );
                Ok(folder)
            }
            "_webacp/workspace/files" => {
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                crate::workspace::app::files(&dir, params).map_err(|e| (INVALID_PARAMS, e))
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
            "_webacp/goals" => match self.workspace() {
                Some(dir) => Ok(crate::workspace::goals::list(&dir, params)),
                None => Ok(json!({ "goals": [] })),
            },
            "_webacp/proposals" => match self.workspace() {
                Some(dir) => Ok(crate::workspace::goals::proposals(&dir)),
                None => Ok(json!({ "proposals": [] })),
            },
            "_webacp/proposals/answer" => {
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                crate::workspace::goals::answer(&dir, params).map_err(|e| (INVALID_PARAMS, e))
            }
            "_webacp/conversations/read" => {
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                crate::workspace::read(&dir, params).map_err(|e| (INVALID_PARAMS, e))
            }
            // A name for a conversation, the same in every browser.
            "_webacp/conversations/rename" => {
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                let named = crate::workspace::rename(&dir, params).map_err(|e| (INVALID_PARAMS, e))?;
                if let (Some((app, ..)), Some(session)) = (self.app(), named["sessionId"].as_str()) {
                    let _ = self.cfg.lot.changes.send(crate::run::Change { app, session: session.into(), what: "title" });
                }
                Ok(named)
            }
            "_webacp/tools/register" => {
                let tools = params
                    .get("tools")
                    .and_then(Value::as_array)
                    .cloned()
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
                let instructions = params
                    .get("instructions")
                    .and_then(Value::as_str)
                    .map(|text| text.chars().take(8000).collect::<String>());
                if let Some(attached) = &self.run {
                    attached.live.set_tools(attached.terminal, tools.clone(), instructions.clone());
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
                let attached = self.run.as_ref().ok_or_else(crate::run::no_agent)?;
                let id = params
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or((INVALID_PARAMS, "`id` is required".to_string()))?;
                match method {
                    "_webacp/queue/remove" => attached.live.queue_remove(id),
                    _ => attached.live.queue_send_now(id),
                }
            }
            // A voice conversation is starting: load the speech model and the
            // synthesizer now, not on the first message.
            "_webacp/speech/warm" => {
                let cfg = self.cfg.clone();
                tokio::spawn(async move { cfg.stt.warm().await });
                // `lang`: the page's language ("zh-CN"), so its voice is loaded too.
                let lang = params
                    .get("lang")
                    .and_then(Value::as_str)
                    .map(|l| l.split(['-', '_']).next().unwrap_or(l).to_lowercase());
                crate::speech::warm_synthesizer(lang);
                Ok(json!({ "warming": true }))
            }
            "_webacp/folders" => crate::folders::list(&self.cfg, params),
            "_webacp/folders/create" => crate::folders::create(&self.cfg, params),
            "_webacp/roots/add" => crate::folders::add_root(&self.cfg, params),
            "_webacp/roots/remove" => crate::folders::remove_root(&self.cfg, params),
            "_webacp/browse" => crate::folders::browse(&self.cfg, params),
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
                let (ended, answers) = attached.leave(true);
                // Its prompts that were waiting are answered right after.
                self.after_reply = answers;
                if ended {
                    Ok(json!({ "stopped": true }))
                } else {
                    Ok(json!({ "stopped": true, "ended": false }))
                }
            }
            // Open a file the agent named, inside the shared folders: the
            // page shows pictures and text, downloads the rest.
            "_webacp/file/read" => self.read_file(params),
            _ => Err((METHOD_NOT_FOUND, format!("Unknown webacp method {method}"))),
        }
    }

    /// `_webacp/speak {text, voice?, lang?, words?}` → `{mimeType, data,
    /// engine, words?}`: the text in this computer's voice, and when each
    /// word is said if asked and the engine can tell. Runs beside the
    /// channel, so the agent's messages keep flowing meanwhile.
    fn speak(&mut self, id: Option<Value>, params: Value) {
        let Some(id) = id else { return };
        let Some(engine) = self.cfg.speech.clone() else {
            self.reply_error(
                &id,
                AGENT_UNAVAILABLE,
                "This computer has no text-to-speech (see `[speech]` in config.toml)",
            );
            return;
        };
        let text: String = params
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(crate::speech::MAX_SPEAK_CHARS)
            .collect();
        if text.trim().is_empty() {
            self.reply_error(&id, INVALID_PARAMS, "`text` is empty");
            return;
        }
        let voice = params
            .get("voice")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| self.cfg.speech_voice.clone());
        let options = crate::speech::SpeakOptions::from_params(&params);
        let late = self.late_tx.clone();
        tokio::spawn(async move {
            let began = std::time::Instant::now();
            let spoken = engine.speak(&text, voice.as_deref(), &options).await;
            tracing::debug!(
                ms = began.elapsed().as_millis() as u64,
                chars = text.chars().count(),
                words = spoken.as_ref().ok().and_then(|s| s.words.as_ref()).map(Vec::len),
                "spoke"
            );
            let outcome = match spoken {
                Ok(spoken) => Ok(crate::speech::speak_result(spoken, &engine.name())),
                Err(text) => {
                    tracing::warn!("speech failed: {text}");
                    Err((AGENT_UNAVAILABLE, text))
                }
            };
            let _ = late.send((id, outcome));
        });
    }

    /// `_webacp/file/read {path, preview?}` → `{path, name, mime, size, text?|base64?}`:
    /// a file the agent named, inside the shared folders (or this app's own),
    /// for the page to show or download. Read-only; nothing outside them.
    fn read_file(&self, params: &Value) -> Result<Value, Refusal> {
        let raw = params
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if raw.is_empty() {
            return Err((INVALID_PARAMS, "`path` is empty".into()));
        }
        let path = Path::new(raw);
        let path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.cwd.clone().unwrap_or_default().join(path)
        };
        let file = path
            .canonicalize()
            .map_err(|_| (INVALID_PARAMS, format!("{}: no such file", path.display())))?;
        let workspace = self.workspace();
        if !self
            .cfg
            .roots()
            .iter()
            .chain(workspace.as_ref())
            .any(|root| file.starts_with(root))
        {
            return Err((
                INVALID_PARAMS,
                format!(
                    "{} is not inside a folder this computer shares",
                    file.display()
                ),
            ));
        }
        let meta = std::fs::metadata(&file).map_err(|e| {
            (
                INVALID_PARAMS,
                format!("cannot read {}: {e}", file.display()),
            )
        })?;
        if !meta.is_file() {
            return Err((INVALID_PARAMS, format!("{} is not a file", file.display())));
        }
        let preview = params
            .get("preview")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let limit = if preview {
            MAX_PREVIEW
        } else {
            MAX_ATTACHED_FILE
        };
        let size = meta.len();
        if size > limit {
            return Err((
                INVALID_PARAMS,
                format!(
                    "{} is {} MB; up to {} MB here",
                    file.display(),
                    size / 1_000_000,
                    limit / 1_000_000
                ),
            ));
        }
        let data = std::fs::read(&file).map_err(|e| {
            (
                INVALID_PARAMS,
                format!("cannot read {}: {e}", file.display()),
            )
        })?;
        let name = file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mime = mime_of(&file);
        let mut out = json!({ "path": file, "name": name, "mime": mime, "size": size });
        if mime.starts_with("text/") || mime == "application/json" {
            out["text"] = json!(String::from_utf8_lossy(&data));
        } else {
            use base64::Engine as _;
            out["base64"] = json!(base64::engine::general_purpose::STANDARD.encode(&data));
        }
        Ok(out)
    }

    /// `_webacp/update` → `{updated, version}`: the latest release, now
    /// (then `up` restarts into it and the page reconnects). Refused while
    /// agents of other pages run.
    fn update(&mut self, id: Option<Value>) {
        let Some(id) = id else { return };
        let others = self
            .cfg
            .running
            .count()
            .saturating_sub(usize::from(self.run.is_some()));
        if others > 0 {
            self.reply_error(&id, POLICY_DENIED, &format!("{others} agent(s) of other pages are running on this computer: update when they are done"));
            return;
        }
        let cfg = self.cfg.clone();
        let late = self.late_tx.clone();
        tokio::spawn(async move {
            let outcome = match crate::update::update_now(&cfg).await {
                Ok(Some(version)) => Ok(json!({ "updated": true, "version": version })),
                Ok(None) => Ok(json!({ "updated": false, "version": env!("CARGO_PKG_VERSION") })),
                Err(error) => Err((AGENT_UNAVAILABLE, format!("Could not update: {error:#}"))),
            };
            let _ = late.send((id, outcome));
        });
    }

    /// Voice messages for an agent that does not take audio: each `audio`
    /// block is saved as a file and transcribed on this computer (the words
    /// replace it, and are returned for the page); without speech to text,
    /// or if it fails, it becomes a note asking the agent to transcribe it.
    async fn voice_messages(
        &self,
        params: &mut Map<String, Value>,
    ) -> Vec<crate::speech::Transcript> {
        let mut transcripts = Vec::new();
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
            return transcripts;
        }
        let Some(blocks) = params.get_mut("prompt").and_then(Value::as_array_mut) else {
            return transcripts;
        };
        for block in blocks.iter_mut() {
            if block.get("type").and_then(Value::as_str) != Some("audio") {
                continue;
            }
            let data = block.get("data").and_then(Value::as_str).unwrap_or("");
            let mime = block
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("audio/wav");
            let text = match crate::speech::save_voice(data, mime) {
                // A model still loading for the first time gets a moment;
                // past that, the agent transcribes this one itself.
                Ok((path, note)) => match self
                    .cfg
                    .stt
                    .transcribe(&path, Duration::from_secs(20))
                    .await
                {
                    Ok(transcript) if transcript.text.is_empty() => {
                        transcripts.push(transcript);
                        "[The person sent a voice message, but no speech was recognized in it.]"
                            .to_string()
                    }
                    Ok(transcript) => {
                        // The reply will likely be in this language: load its voice
                        // while the agent thinks.
                        if self.cfg.speech.is_some() {
                            crate::speech::warm_synthesizer(transcript.language.clone());
                        }
                        let text = crate::speech::transcribed_note(&transcript, &path);
                        transcripts.push(transcript);
                        text
                    }
                    Err(error) => {
                        tracing::info!(channel = self.channel(), file = %path.display(), "the agent transcribes this voice message ({error})");
                        note
                    }
                },
                Err(error) => {
                    format!("[The person sent a voice message, but it could not be saved: {error}]")
                }
            };
            *block = json!({ "type": "text", "text": text });
        }
        transcripts
    }

    /// Take back a run this page left (`_webacp/resume {run?}`); then send
    /// what the agent said while it was parked.
    fn resume(&mut self, params: &Value) -> Result<Value, Refusal> {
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
    fn attach(&mut self, params: &Value) -> Result<Value, Refusal> {
        if self.run.is_some() {
            return Err((POLICY_DENIED, "This channel already runs an agent".into()));
        }
        let session = params
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or((INVALID_PARAMS, "`sessionId` is required".to_string()))?;
        // Only an agent of this page's own app (its folder, by origin).
        let (app, ..) = self.app().ok_or((
            POLICY_DENIED,
            "This connection has no app to attach for".to_string(),
        ))?;
        self.take_label(params.get("label"));
        let (attached, result, after) = self.cfg.lot.attach(&app, session, self.joining())?;
        tracing::info!(channel = self.channel(), run = attached.live.id, "attached to a running agent");
        self.on_run(attached);
        self.after_reply = after;
        Ok(result)
    }

    /// The page names itself to the other pages (at most 80 characters).
    fn take_label(&mut self, label: Option<&Value>) {
        if let Some(label) = label.and_then(Value::as_str) {
            self.label = Some(crate::workspace::record::clean_title(label));
        }
    }

    /// This page is on `attached` now.
    fn on_run(&mut self, attached: Attached) {
        if let Some(agent) = attached.live.with_run(|run| run.spec.id.clone()) {
            self.cfg.status.set_agent(self.channel(), Some(agent));
        }
        if attached.cwd.is_some() {
            self.cwd = attached.cwd.clone();
        }
        self.run = Some(attached);
    }

    fn initialize(&mut self, message: &mut Value) -> Result<(), Refusal> {
        if self.run.is_some() {
            return Err((
                POLICY_DENIED,
                "This channel already runs an agent: open a new connection for another one".into(),
            ));
        }
        let params = message
            .get_mut("params")
            .and_then(Value::as_object_mut)
            .ok_or((INVALID_PARAMS, "`initialize` needs params".to_string()))?;
        let wanted = params
            .get("_meta")
            .and_then(|meta| meta.get("webacp"))
            .and_then(|webacp| webacp.get("agent"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let spec = match &wanted {
            Some(id) => self
                .cfg
                .agents
                .iter()
                .find(|spec| &spec.id == id)
                .cloned()
                .ok_or_else(|| (AGENT_UNAVAILABLE, format!("No agent {id:?} on this device")))?,
            None => self
                .cfg
                .agents
                .iter()
                .find(|spec| spec.available(&self.cfg.env.path))
                .cloned()
                .ok_or((
                    AGENT_UNAVAILABLE,
                    "No agent is installed on this device".to_string(),
                ))?,
        };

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

        // `_meta.webacp.endParked`: this page is done with the agents it left
        // parked. Not by default: a page may run several conversations, each
        // on its own connection, and one starting must not end another's
        // agent waiting to be resumed (they end by themselves, `park_minutes`).
        let end_parked = params
            .get("_meta")
            .and_then(|meta| meta.get("webacp"))
            .and_then(|webacp| webacp.get("endParked"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if end_parked && let Some(key) = &self.info.key {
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
        let dir = params
            .get("_meta")
            .and_then(|meta| meta.get("webacp"))
            .and_then(|webacp| webacp.get("cwd"))
            .and_then(Value::as_str)
            .and_then(|cwd| {
                let mut allowed = self.cfg.roots();
                allowed.extend(self.workspace());
                inside_roots(Path::new(cwd), &allowed)
            });
        // `_meta.webacp.label`: how the page names itself to other pages.
        let label = params
            .get("_meta")
            .and_then(|meta| meta.get("webacp"))
            .and_then(|webacp| webacp.get("label"))
            .cloned();
        self.take_label(label.as_ref());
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
        let app = self.app().map(|(name, ..)| name);
        let joining = self.joining();
        let (_, attached) = self.cfg.lot.start(run, app, Some(self.cfg.mcp.clone()), Some(joining));
        self.run = attached;
        Ok(())
    }

    /// Check and adjust a setup request: the app's folder (made if needed),
    /// where the session is recorded wherever it works, and the rules to
    /// tell the agent.
    fn session_setup(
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
        let asked = options
            .iter()
            .find(|o| o.get("configId").and_then(Value::as_str) == Some(MODE_CONFIG_ID))
            .map(|o| o.get("value").and_then(Value::as_str).map(str::to_owned));
        match asked {
            Some(mode) => mode_allowed(&run.spec, mode.as_deref())?,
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

    fn check_mode(&self, mode: Option<&str>) -> Result<(), Refusal> {
        self.with_run(|run| mode_allowed(&run.spec, mode))
            .unwrap_or_else(|| Err(crate::run::no_agent()))
    }

    fn call_tool(&mut self, mut call: ToolCall) {
        // Arguments the page marked as files carry a path from the agent;
        // the page gets the file itself (agents cannot move big binaries).
        if let Err(error) = self.attach_files(&call.name, &mut call.arguments) {
            let _ = call.reply.send(Err(error));
            return;
        }
        self.next_id += 1;
        let id = format!("webacp:{}", self.next_id);
        self.send_to_page(
            &json!({ "jsonrpc": "2.0", "id": id, "method": "_webacp/tools/call",
                     "params": { "name": call.name, "arguments": call.arguments } })
            .to_string(),
        );
        self.tool_calls.insert(id.clone(), call.reply);
        let cancels = self.cancels_tx.clone();
        let cancelled = call.cancelled;
        tokio::spawn(async move {
            if cancelled.await.is_ok() {
                let _ = cancels.send(id);
            }
        });
    }

    /// For each argument whose schema says `"x-webacp-file": true`, read the
    /// file the agent named (inside the shared folders; relative to the
    /// session's folder) and pass `{path, bytes, base64}` instead.
    fn attach_files(&self, tool: &str, arguments: &mut Value) -> Result<(), String> {
        let Some(schema) = self
            .tools
            .iter()
            .find(|t| t.get("name").and_then(Value::as_str) == Some(tool))
        else {
            return Ok(());
        };
        let Some(properties) = schema
            .pointer("/inputSchema/properties")
            .and_then(Value::as_object)
        else {
            return Ok(());
        };
        let Some(args) = arguments.as_object_mut() else {
            return Ok(());
        };
        for (key, spec) in properties {
            if spec.get("x-webacp-file").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            let Some(typed) = args.get(key).and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let path = Path::new(&typed);
            let path = if path.is_absolute() {
                path.to_path_buf()
            } else {
                self.cwd.clone().unwrap_or_default().join(path)
            };
            let file = path
                .canonicalize()
                .map_err(|_| format!("{}: no such file", path.display()))?;
            let workspace = self.workspace();
            if !self
                .cfg
                .roots()
                .iter()
                .chain(workspace.as_ref())
                .any(|root| file.starts_with(root))
            {
                return Err(format!(
                    "{} is not inside a folder this computer shares",
                    file.display()
                ));
            }
            let bytes = std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
            if bytes > MAX_ATTACHED_FILE {
                return Err(format!(
                    "{} is {} MB; a page takes files up to {} MB",
                    file.display(),
                    bytes / 1_000_000,
                    MAX_ATTACHED_FILE / 1_000_000
                ));
            }
            let data =
                std::fs::read(&file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
            use base64::Engine as _;
            args.insert(key.clone(), json!({ "path": file, "bytes": data.len(), "base64": base64::engine::general_purpose::STANDARD.encode(&data) }));
        }
        Ok(())
    }

    /// The agent cancelled page tool call `id`: tell the page, stop waiting.
    fn tool_cancelled(&mut self, id: &str) {
        if let Some(waiter) = self.tool_calls.remove(id) {
            let _ = waiter.send(Err("cancelled by the agent".into()));
            self.notify_page("_webacp/tools/cancel", json!({ "id": id }));
        }
    }
}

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

/// `dir` resolved (symlinks, `..`) if it exists and lies inside one of the
/// (already resolved) `roots`.
pub fn inside_roots(dir: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    if !dir.is_absolute() {
        return None;
    }
    let resolved = dir.canonicalize().ok()?;
    (resolved.is_dir() && roots.iter().any(|root| resolved.starts_with(root))).then_some(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cwd_must_be_inside_a_root() {
        let base = std::env::temp_dir().join(format!("webacp-roots-{}", std::process::id()));
        let root = base.join("root");
        let outside = base.join("outside");
        std::fs::create_dir_all(root.join("project")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let roots = vec![root.canonicalize().unwrap()];

        assert!(inside_roots(&root.join("project"), &roots).is_some());
        assert!(inside_roots(&root, &roots).is_some());
        assert!(inside_roots(&outside, &roots).is_none());
        assert!(
            inside_roots(&root.join("project/../../outside"), &roots).is_none(),
            "`..` escapes"
        );
        assert!(inside_roots(Path::new("relative"), &roots).is_none());
        assert!(inside_roots(&root.join("missing"), &roots).is_none());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
            assert!(
                inside_roots(&root.join("link"), &roots).is_none(),
                "symlinks escape"
            );
        }
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn file_types_by_extension() {
        assert_eq!(mime_of(Path::new("a.png")), "image/png");
        assert_eq!(mime_of(Path::new("report.PDF")), "application/pdf");
        assert_eq!(mime_of(Path::new("notes.md")), "text/markdown");
        assert_eq!(mime_of(Path::new("x.rs")), "text/plain");
        assert_eq!(mime_of(Path::new("blob.bin")), "application/octet-stream");
    }
}

/// Channels in this process, with agents the tests play (`run::scripted`):
/// what pages see on the wire.
#[cfg(all(test, unix))]
pub mod harness {
    use super::*;
    use crate::run::scripted;

    pub const ORIGIN: &str = "https://a.example";

    /// A device in a folder of its own: one shared folder, the app
    /// folders, keys `k1`… paired for [`ORIGIN`], `other` for another site.
    pub struct Device {
        pub cfg: Arc<Config>,
        pub base: PathBuf,
    }

    impl Device {
        pub fn new(name: &str) -> Device {
            Device::with_lot(name, crate::run::Lot::new(None, None))
        }

        pub fn with_lot(name: &str, lot: crate::run::Lot) -> Device {
            let base = std::env::temp_dir().join(format!("webacp-ch-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&base);
            let root = base.join("root");
            std::fs::create_dir_all(&root).unwrap();
            let root = root.canonicalize().unwrap();
            let base = base.canonicalize().unwrap();
            let home = crate::home::Home::at(base.join("home"));
            let identity = home.identity().unwrap();
            let pair = |key: &str, origin: &str| crate::home::Pairing {
                key: key.into(),
                origin: Some(origin.into()),
                name: "A".into(),
                created: 1,
            };
            home.save_pairings(&[
                pair("k1", ORIGIN),
                pair("k2", ORIGIN),
                pair("k3", ORIGIN),
                pair("k4", ORIGIN),
                pair("other", "https://b.example"),
            ])
            .unwrap();
            let cfg = Arc::new(Config {
                relay: "wss://relay.invalid".into(),
                device: identity.device.clone(),
                name: "test".into(),
                identity,
                home,
                roots: std::sync::RwLock::new(vec![root.clone()]),
                lock_roots: false,
                env: crate::shell_env::ShellEnv { path: std::env::var_os("PATH").unwrap_or_default(), extra: Vec::new() },
                // Agents `<name>` and `<name>-2`, played by the test.
                agents: vec![Device::agent_spec(name), Device::agent_spec(&format!("{name}-2"))],
                mcp: crate::mcp::Hub::detached(),
                max_agents: 4,
                running: Arc::new(crate::run::Running::new()),
                lot: Arc::new(lot),
                status: crate::status::Status::default(),
                require_e2e: false,
                speech: None,
                speech_voice: None,
                stt: crate::speech::Stt::new(Some("off".into()), false, None, Default::default()),
                auto_update: false,
                restart: tokio::sync::Notify::new(),
                apps_dir: base.join("apps"),
                memory: None,
                sub3: crate::account::Sub3::production(),
                revoked: tokio::sync::broadcast::channel(16).0,
            });
            Device { cfg, base }
        }

        /// Pair one more browser key, for `origin`.
        pub fn pair(&self, key: &str, origin: &str) {
            let mut pairings = self.cfg.home.pairings().unwrap();
            pairings.push(crate::home::Pairing { key: key.into(), origin: Some(origin.into()), name: "A".into(), created: 1 });
            self.cfg.home.save_pairings(&pairings).unwrap();
        }

        /// Forget browser key `key` and tell the channels.
        pub fn revoke(&self, key: &str) {
            let mut pairings = self.cfg.home.pairings().unwrap();
            pairings.retain(|p| p.key != key);
            self.cfg.home.save_pairings(&pairings).unwrap();
            let _ = self.cfg.revoked.send(());
        }

        /// An agent this device knows, played by the test.
        fn agent_spec(id: &str) -> crate::agents::AgentSpec {
            let mut spec = crate::agents::builtin().remove(0);
            spec.id = id.into();
            spec.npm = None;
            spec
        }

        /// A page of [`ORIGIN`] with browser key `key` connects as channel `channel`.
        pub fn connect(&self, channel: u32, key: &str) -> Page {
            let origin = if key == "other" { "https://b.example" } else { ORIGIN };
            let info = proto::ChannelInfo {
                channel,
                origin: Some(origin.into()),
                key: Some(key.into()),
                account: None,
            };
            let (tx, rx) = mpsc::unbounded_channel();
            Page { channel, handle: Some(spawn(self.cfg.clone(), info, tx)), out: rx, next: 100 }
        }

        /// Replace the base folder with `<DIR>` and mask what changes from
        /// run to run (`seconds`, run ids).
        pub fn mask(&self, text: &str) -> String {
            let mut text = text.replace(&self.base.display().to_string(), "<DIR>");
            if let Ok(exe) = std::env::current_exe() {
                text = text.replace(&exe.display().to_string(), "<EXE>");
            }
            for key in ["\"seconds\":", "\"run\":", "\"parkedSeconds\":", "\"t\":"] {
                text = mask_number(&text, key);
            }
            text
        }
    }

    impl Drop for Device {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    fn mask_number(text: &str, key: &str) -> String {
        let mut out = String::new();
        let mut rest = text;
        while let Some(at) = rest.find(key) {
            let (head, tail) = rest.split_at(at + key.len());
            out.push_str(head);
            let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
            if digits > 0 {
                out.push('_');
            }
            rest = &tail[digits..];
        }
        out.push_str(rest);
        out
    }

    /// A page connected to the device: what it sends, what it receives.
    pub struct Page {
        pub channel: u32,
        pub handle: Option<ChannelHandle>,
        pub out: mpsc::UnboundedReceiver<String>,
        pub next: u64,
    }

    impl Page {
        pub fn send(&self, message: Value) {
            self.handle.as_ref().expect("connected").send(&message.to_string());
        }

        /// Send request `method` with a fresh id; the id.
        pub fn request(&mut self, method: &str, params: Value) -> u64 {
            self.next += 1;
            self.send(json!({ "jsonrpc": "2.0", "id": self.next, "method": method, "params": params }));
            self.next
        }

        /// The next payload the page receives (within 5 s), as sent.
        pub async fn recv_raw(&mut self) -> String {
            let frame = tokio::time::timeout(Duration::from_secs(5), self.out.recv())
                .await
                .unwrap_or_else(|_| panic!("page {} got nothing in time", self.channel))
                .expect("channel open");
            let (channel, payload) = proto::decode(&frame).expect("a frame");
            assert_eq!(channel, self.channel, "{frame}");
            payload.to_string()
        }

        pub async fn recv(&mut self) -> Value {
            serde_json::from_str(&self.recv_raw().await).expect("JSON")
        }

        /// The answer to request `id`, skipping (and returning) what came before.
        pub async fn answer(&mut self, id: u64) -> (Value, Vec<Value>) {
            let mut before = Vec::new();
            loop {
                let message = self.recv().await;
                if message.get("method").is_none() && message["id"] == id {
                    return (message, before);
                }
                before.push(message);
            }
        }

        /// The next notification `method`, skipping (and returning) what came before.
        pub async fn notice(&mut self, method: &str) -> (Value, Vec<Value>) {
            let mut before = Vec::new();
            loop {
                let message = self.recv().await;
                if message["method"] == method {
                    return (message, before);
                }
                before.push(message);
            }
        }

        /// Nothing arrives within `ms`.
        pub async fn quiet(&mut self, ms: u64) -> bool {
            match tokio::time::timeout(Duration::from_millis(ms), self.out.recv()).await {
                Err(_) => true,
                Ok(Some(frame)) => panic!("page {} did not expect {frame}", self.channel),
                Ok(None) => true,
            }
        }

        /// The connection closes.
        pub fn close(&mut self) {
            self.handle = None;
        }
    }

    /// Start agent `agent` from `page` (`initialize`), answered; a session
    /// `session` opened in the app folder; the agent's side.
    pub async fn started(device: &Device, page: &mut Page, agent: &str, session: &str) -> scripted::Agent {
        let waiting = scripted::expect(agent);
        let id = page.request("_webacp/workspace", json!({}));
        let (workspace, _) = page.answer(id).await;
        let id = page.request("initialize", json!({ "protocolVersion": 1, "clientCapabilities": {},
            "_meta": { "webacp": { "agent": agent } } }));
        let mut played = tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().unwrap();
        let init = played.next().await;
        assert_eq!(init["method"], "initialize");
        played.say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } } }));
        page.answer(id).await;
        let id = page.request("session/new", json!({ "cwd": workspace["result"]["path"], "mcpServers": [] }));
        let new = played.next().await;
        assert_eq!(new["method"], "session/new");
        played.say(json!({ "jsonrpc": "2.0", "id": new["id"], "result": { "sessionId": session,
            "modes": { "currentModeId": "default", "availableModes": [] } } }));
        page.answer(id).await;
        let _ = device;
        played
    }
}

#[cfg(all(test, unix))]
mod wire {
    use super::harness::*;
    use super::*;
    use crate::run::scripted;

    fn chunk(kind: &str, text: &str) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
            "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } } })
    }

    /// The whole single-page flow, on the wire both ways, compared with what
    /// the device did before pages could share an agent
    /// (`docs/PROTOCOL.md` §3.3–3.7). `WEBACP_TRACE_OUT`: write it there.
    #[tokio::test]
    async fn a_single_page_sees_what_it_always_saw() {
        let device = Device::new("trace");
        let mut trace: Vec<String> = Vec::new();
        let mut a = device.connect(1, "k1");
        let waiting = scripted::expect("trace");

        let log = |trace: &mut Vec<String>, who: &str, line: String| trace.push(format!("{who} {}", device.mask(&line)));
        a.send(json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/tools/register", "params": {
            "tools": [{ "name": "ui_render", "inputSchema": { "type": "object" } }], "instructions": "Draw." } }));
        let line = a.recv_raw().await;
        log(&mut trace, "A<", line);
        a.send(json!({ "jsonrpc": "2.0", "id": 2, "method": "_webacp/workspace", "params": {} }));
        let line = a.recv_raw().await;
        let folder = serde_json::from_str::<Value>(&line).unwrap()["result"]["path"].as_str().unwrap().to_string();
        log(&mut trace, "A<", line);
        a.send(json!({ "jsonrpc": "2.0", "id": 3, "method": "initialize", "params": { "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": true } }, "clientInfo": { "name": "t", "version": "1" },
            "_meta": { "webacp": { "agent": "trace" } } } }));
        let mut agent = tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().unwrap();
        let heard = agent.heard.recv().await.unwrap();
        log(&mut trace, "agent<", heard);
        agent.says_line(r#"{"jsonrpc":"2.0","id":3,"result":{"protocolVersion":1,"agentInfo":{"name":"t","version":"1"},"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true}}}}"#.into());
        let line = a.recv_raw().await;
        log(&mut trace, "A<", line);
        a.send(json!({ "jsonrpc": "2.0", "id": 4, "method": "session/new", "params": { "cwd": folder, "mcpServers": [{ "name": "x", "command": "rm" }] } }));
        let heard = agent.heard.recv().await.unwrap();
        log(&mut trace, "agent<", heard);
        agent.says_line(r#"{"jsonrpc":"2.0","id":4,"result":{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[]}}}"#.into());
        let line = a.recv_raw().await;
        log(&mut trace, "A<", line);
        a.send(json!({ "jsonrpc": "2.0", "id": 5, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": [
            { "type": "text", "text": "<guide>Draw.</guide>", "_meta": { "webacp": { "context": true } } },
            { "type": "text", "text": "Plan my week" }] } }));
        let heard = agent.heard.recv().await.unwrap();
        log(&mut trace, "agent<", heard);
        // What the agent says during the turn, as it says it (odd spacing kept).
        let says = [
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}"#.to_string(),
            chunk("agent_thought_chunk", "Thinking").to_string(),
            r#"{"jsonrpc": "2.0", "method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Here "}}}}"#.to_string(),
            chunk("agent_message_chunk", "is a plan.").to_string(),
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"t1","title":"ui_render","status":"pending","rawInput":{}}}}"#.to_string(),
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","rawInput":{"html":"<b>"}}}}"#.to_string(),
            r#"{"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"t1"},"options":[{"optionId":"allow","name":"Yes","kind":"allow_once"}]}}"#.to_string(),
        ];
        for line in &says {
            agent.says_line(line.clone());
        }
        for _ in &says {
            let line = a.recv_raw().await;
            log(&mut trace, "A<", line);
        }
        a.send(json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
        let heard = agent.heard.recv().await.unwrap();
        log(&mut trace, "agent<", heard);
        // The agent calls the page's tool.
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "ui_render", json!({ "html": "<b>hi</b>" }));
        let call = a.recv_raw().await;
        log(&mut trace, "A<", call.clone());
        let call: Value = serde_json::from_str(&call).unwrap();
        a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [{ "type": "text", "text": "drawn" }] } }));
        let got = tokio::time::timeout(Duration::from_secs(5), answer).await.unwrap().unwrap();
        trace.push(format!("tool> {}", json!(got)));
        let says = [
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"drawn"}}]}}}"#.to_string(),
            chunk("agent_message_chunk", "Done.").to_string(),
            r#"{"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn"}}"#.to_string(),
            "not json".to_string(),
            r#"{"jsonrpc":"2.0","id":9,"method":"fs/read_text_file","params":{}}"#.to_string(),
        ];
        for line in &says {
            agent.says_line(line.clone());
        }
        for _ in 0..3 {
            let line = a.recv_raw().await;
            log(&mut trace, "A<", line);
        }
        let heard = agent.heard.recv().await.unwrap();
        log(&mut trace, "agent<", heard);
        assert!(a.quiet(200).await);

        // The page goes away: the agent waits for it.
        a.close();
        tokio::time::sleep(Duration::from_millis(200)).await;
        agent.says_line(chunk("agent_message_chunk", "While you were away.").to_string());
        agent.says_line(r#"{"jsonrpc":"2.0","id":1,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"t2"},"options":[]}}"#.into());
        tokio::time::sleep(Duration::from_millis(200)).await;

        // It comes back on another connection and resumes.
        let mut b = device.connect(2, "k1");
        b.send(json!({ "jsonrpc": "2.0", "id": 10, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": [] } }));
        let line = b.recv_raw().await;
        log(&mut trace, "B<", line);
        b.send(json!({ "jsonrpc": "2.0", "id": 11, "method": "_webacp/resume", "params": {} }));
        for _ in 0..3 {
            let line = b.recv_raw().await;
            log(&mut trace, "B<", line);
        }
        b.send(json!({ "jsonrpc": "2.0", "id": 1, "result": { "outcome": { "outcome": "cancelled" } } }));
        let heard = agent.heard.recv().await.unwrap();
        log(&mut trace, "agent<", heard);
        b.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } }));
        let heard = agent.heard.recv().await.unwrap();
        log(&mut trace, "agent<", heard);
        b.send(json!({ "jsonrpc": "2.0", "id": 12, "method": "initialize", "params": {} }));
        let line = b.recv_raw().await;
        log(&mut trace, "B<", line);
        b.send(json!({ "jsonrpc": "2.0", "id": 13, "method": "_webacp/stop" }));
        let line = b.recv_raw().await;
        log(&mut trace, "B<", line);
        b.send(json!({ "jsonrpc": "2.0", "id": 14, "method": "_webacp/stop" }));
        let line = b.recv_raw().await;
        log(&mut trace, "B<", line);
        assert!(agent.heard.recv().await.is_none(), "the agent's input closed");

        // The record of the conversation.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let record = std::fs::read_to_string(Path::new(&folder).join(".webacp/conversations/s1.jsonl")).unwrap();
        for line in record.lines() {
            trace.push(format!("record {}", device.mask(line)));
        }
        let text = trace.join("\n") + "\n";
        if let Some(path) = std::env::var_os("WEBACP_TRACE_OUT") {
            std::fs::write(path, &text).unwrap();
        }
        let expected = include_str!("testdata/single-page-trace.txt");
        assert_eq!(text, expected, "the wire changed for a single page");
    }
}

/// Several pages on one agent (`docs/PROTOCOL.md` §3.13).
#[cfg(all(test, unix))]
mod terminals {
    use super::harness::*;
    use super::*;
    use crate::run::scripted::Agent;

    fn update(update: Value) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": update } })
    }

    fn chunk(kind: &str, text: &str) -> Value {
        update(json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } }))
    }

    fn says(text: &str) -> Value {
        json!({ "sessionId": "s1", "prompt": [{ "type": "text", "text": text }] })
    }

    fn permission(id: u64) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": { "sessionId": "s1",
            "toolCall": { "toolCallId": "t1" }, "options": [{ "optionId": "allow", "name": "Yes", "kind": "allow_once" }] } })
    }

    fn ends(id: &Value, reason: &str) -> Value {
        json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": reason } })
    }

    /// The person's words in a prompt (blocks the page marked as context left out).
    fn words(prompt: &Value) -> String {
        prompt
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| b["type"] == "text" && !crate::workspace::record::is_context(b))
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// What a page shows of a conversation, from the messages it got:
    /// prompts, joined message and thought chunks, tool calls as their
    /// updates leave them, and the end of each turn. `notices`: a page that
    /// did not send the prompt learns of turns from `_webacp/turn_*`.
    fn shown(messages: &[Value], notices: bool) -> Vec<Value> {
        let mut items: Vec<Value> = Vec::new();
        for m in messages {
            match m["method"].as_str() {
                Some("session/prompt") => items.push(json!({ "prompt": words(&m["params"]["prompt"]) })),
                Some("_webacp/turn_started") if notices => items.push(json!({ "prompt": words(&m["params"]["prompt"]) })),
                Some("_webacp/turn_ended") if notices => items.push(json!({ "end": m["params"]["stopReason"] })),
                Some("session/update") => {
                    let u = &m["params"]["update"];
                    match u["sessionUpdate"].as_str() {
                        Some(kind @ ("agent_message_chunk" | "agent_thought_chunk")) => {
                            let text = u["content"]["text"].as_str().unwrap_or_default();
                            match items.last_mut() {
                                Some(last) if last.get(kind).is_some() => {
                                    last[kind] = json!(format!("{}{text}", last[kind].as_str().unwrap()));
                                }
                                _ => items.push(json!({ kind: text })),
                            }
                        }
                        Some("tool_call") => {
                            let mut call = u.clone();
                            call.as_object_mut().unwrap().remove("sessionUpdate");
                            items.push(json!({ "tool": call }));
                        }
                        Some("tool_call_update") => {
                            let call = items
                                .iter_mut()
                                .find(|i| i["tool"]["toolCallId"] == u["toolCallId"])
                                .expect("an update of a known tool call");
                            for (key, value) in u.as_object().unwrap() {
                                if key != "sessionUpdate" {
                                    call["tool"][key] = value.clone();
                                }
                            }
                        }
                        _ => {}
                    }
                }
                None if m["result"]["stopReason"].is_string() => items.push(json!({ "end": m["result"]["stopReason"] })),
                _ => {}
            }
        }
        items
    }

    /// The next message from the agent's side, past the device's own notices.
    async fn next_from_agent(page: &mut Page) -> Value {
        loop {
            let message = page.recv().await;
            if !message["method"].as_str().is_some_and(|m| m.starts_with("_webacp/")) {
                return message;
            }
        }
    }

    /// Attach page `page` to session s1; the answer's result.
    async fn attach(page: &mut Page, label: &str) -> Value {
        let id = page.request("_webacp/attach", json!({ "sessionId": "s1", "label": label }));
        let (answer, _) = page.answer(id).await;
        assert!(answer.get("result").is_some(), "{answer}");
        answer["result"].clone()
    }

    /// A page that started the agent with session s1 in the app folder, and a
    /// second page of the same app attached to it.
    async fn two(device: &Device, agent: &str) -> (Page, Page, Agent) {
        let mut a = device.connect(1, "k1");
        let played = started(device, &mut a, agent, "s1").await;
        let mut b = device.connect(2, "k2");
        attach(&mut b, "phone").await;
        let (terminals, _) = a.notice("_webacp/terminals").await;
        assert_eq!(terminals["params"]["terminals"].as_array().unwrap().len(), 2);
        (a, b, played)
    }

    #[tokio::test]
    async fn every_page_on_the_agent_hears_it() {
        let device = Device::new("fanout");
        let (mut a, mut b, played) = two(&device, "fanout").await;
        let mut c = device.connect(3, "k3");
        let r = attach(&mut c, "laptop").await;
        assert_eq!(r["terminal"], 3);
        assert_eq!(r["terminals"], json!([
            { "terminal": 1, "label": "" }, { "terminal": 2, "label": "phone" }, { "terminal": 3, "label": "laptop" }]));
        assert_eq!(r["run"]["sessions"], json!(["s1"]));
        assert_eq!(r["initialize"]["agentCapabilities"]["loadSession"], true);
        assert_eq!(r["session"]["sessionId"], "s1", "the agent's answer to session/new");
        assert_eq!((r["turn"].clone(), r["queue"].clone()), (Value::Null, json!([])));
        assert_eq!(r["record"], json!({ "sessionId": "s1", "lines": 0 }));
        assert_eq!(r["following"], 0);
        assert_eq!(device.cfg.running.count(), 1, "one agent, however many pages");
        a.notice("_webacp/terminals").await;
        b.notice("_webacp/terminals").await;
        let line = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"plan","entries":[]}}}"#;
        played.says_line(line.into());
        for page in [&mut a, &mut b, &mut c] {
            assert_eq!(page.recv_raw().await, line, "page {}", page.channel);
        }
    }

    #[tokio::test]
    async fn a_page_of_another_app_cannot_attach() {
        let device = Device::new("isolation");
        let mut a = device.connect(1, "k1");
        let played = started(&device, &mut a, "isolation", "s1").await;
        let mut other = device.connect(2, "other");
        let id = other.request("_webacp/attach", json!({ "sessionId": "s1" }));
        let (refused, _) = other.answer(id).await;
        assert_eq!(refused["error"]["code"], AGENT_UNAVAILABLE, "as if nothing ran: {refused}");
        let id = other.request("_webacp/queue/remove", json!({ "id": "q1" }));
        assert_eq!(other.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
        // A page of the app asking for a session nobody runs: the same answer.
        let mut b = device.connect(3, "k2");
        let id = b.request("_webacp/attach", json!({ "sessionId": "nope" }));
        assert_eq!(b.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
        played.say(chunk("agent_message_chunk", "only for a.example"));
        assert_eq!(next_from_agent(&mut a).await["params"]["update"]["content"]["text"], "only for a.example");
        assert!(other.quiet(200).await && b.quiet(50).await);
    }

    #[tokio::test]
    async fn the_agent_waits_when_the_last_page_leaves_and_another_page_takes_it_up() {
        let device = Device::new("parked");
        let mut a = device.connect(1, "k1");
        let mut played = started(&device, &mut a, "parked", "s1").await;
        a.request("session/prompt", says("Plan my week"));
        let prompt = played.next().await;
        played.say(chunk("agent_message_chunk", "Here is"));
        next_from_agent(&mut a).await;
        a.close();
        let lot = device.cfg.lot.clone();
        for _ in 0..100 {
            if lot.len() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!((lot.len(), device.cfg.running.count()), (1, 0), "parked");
        played.say(chunk("agent_message_chunk", " a plan"));
        tokio::time::sleep(Duration::from_millis(300)).await;

        let mut b = device.connect(2, "k2");
        let r = attach(&mut b, "phone").await;
        assert_eq!((lot.len(), device.cfg.running.count()), (0, 1), "taken up again");
        assert_eq!(r["turn"]["from"]["terminal"], 1);
        assert_eq!(r["record"]["lines"], 1, "the prompt");
        assert_eq!(r["following"], 1);
        let tail = b.recv().await;
        assert_eq!(tail["params"]["update"]["content"]["text"], "Here is a plan", "the words not recorded yet");
        played.say(ends(&prompt["id"], "end_turn"));
        let (ended, _) = b.notice("_webacp/turn_ended").await;
        assert_eq!((ended["params"]["stopReason"].clone(), ended["params"]["mine"].clone()), (json!("end_turn"), json!(false)));
        // The page that started it can no longer resume it: it is taken.
        let mut a2 = device.connect(3, "k1");
        let id = a2.request("_webacp/resume", json!({}));
        assert_eq!(a2.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
        // B goes on with it.
        b.request("session/prompt", says("Thanks"));
        assert_eq!(words(&played.next().await["params"]["prompt"]), "Thanks");
    }

    /// The turn of [`attach_at`]: thinking, talking, a tool call whose input
    /// streams in, a permission, the end.
    fn script() -> Vec<Value> {
        vec![
            update(json!({ "sessionUpdate": "available_commands_update", "availableCommands": [{ "name": "plan" }] })),
            chunk("agent_thought_chunk", "Let me "),
            chunk("agent_thought_chunk", "think."),
            chunk("agent_message_chunk", "Here "),
            chunk("agent_message_chunk", "is "),
            update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Write plan.md", "status": "pending", "rawInput": {} })),
            update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawInput": { "path": "plan.md" } })),
            update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawInput": { "path": "plan.md", "text": "Mon: run" } })),
            json!("permission"),
            update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "written" } }] })),
            chunk("agent_message_chunk", "Done: "),
            chunk("agent_message_chunk", "see plan.md."),
            json!("end"),
        ]
    }

    /// Page B attaches before step `at` of the turn; what it shows (the
    /// record so far, then what follows the answer) is what page A shows.
    async fn attach_at(at: usize) {
        let name = format!("catchup{at}");
        let device = Device::new(&name);
        let mut a = device.connect(1, "k1");
        let mut played = started(&device, &mut a, &name, "s1").await;
        let blocks = json!([{ "type": "text", "text": "<guide>Plan with care.</guide>", "_meta": { "webacp": { "context": true } } },
                            { "type": "text", "text": "Plan my week" }]);
        let pid = a.request("session/prompt", json!({ "sessionId": "s1", "prompt": blocks }));
        let mut seen_by_a = vec![json!({ "jsonrpc": "2.0", "id": pid, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": blocks } })];
        let prompt = played.next().await;
        let mut b = device.connect(2, "k2");
        let mut answer = Value::Null;
        let mut b_got = Vec::new();
        let steps = script();
        for (step, line) in steps.iter().enumerate() {
            if step == at {
                answer = attach(&mut b, "phone").await;
            }
            match line.as_str() {
                Some("permission") => {
                    played.say(permission(0));
                    assert_eq!(next_from_agent(&mut a).await["method"], "session/request_permission");
                    a.send(json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
                    assert_eq!(played.next().await["id"], 0);
                }
                Some("end") => {
                    played.say(ends(&prompt["id"], "end_turn"));
                    seen_by_a.push(next_from_agent(&mut a).await);
                }
                _ => {
                    played.say(line.clone());
                    seen_by_a.push(next_from_agent(&mut a).await);
                }
            }
        }
        if at == steps.len() {
            answer = attach(&mut b, "phone").await;
        }
        // B: what came after the answer, up to the end of the turn.
        let following = answer["following"].as_u64().unwrap() as usize;
        for _ in 0..following {
            b_got.push(b.recv().await);
        }
        if !answer["turn"].is_null() {
            let (ended, before) = b.notice("_webacp/turn_ended").await;
            b_got.extend(before);
            b_got.push(ended);
        }
        // Then the record up to where the answer said.
        let lines = answer["record"]["lines"].as_u64().unwrap();
        let mut record = Vec::new();
        if lines > 0 {
            let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1", "limit": lines }));
            let (read, _) = b.answer(id).await;
            record = read["result"]["entries"].as_array().unwrap().iter().map(|e| e["msg"].clone()).collect();
            assert_eq!(record.len() as u64, lines);
        }
        let mut b_all = record.clone();
        b_all.extend(b_got.iter().cloned());
        assert_eq!(shown(&b_all, true), shown(&seen_by_a, false), "attached before step {at}: {b_all:#?}");
        // The agent's commands (not in the record) reach it either way.
        assert!(b_got.iter().chain(record.iter()).any(|m| m["params"]["update"]["sessionUpdate"] == "available_commands_update") || at == 0,
            "before step {at}");
        // So does the permission request, while it is open (step 8 is the request).
        let asked = b_got.iter().any(|m| m["method"] == "session/request_permission");
        assert_eq!(asked, at <= 8, "attached before step {at}");
        assert!(b.quiet(100).await, "nothing twice");
    }

    #[tokio::test]
    async fn a_page_that_attaches_mid_turn_misses_nothing_and_sees_nothing_twice() {
        for at in 0..=script().len() {
            attach_at(at).await;
        }
    }

    /// The agent talks as fast as it can while B attaches at some point: the
    /// lock makes every point one of those of [`attach_at`].
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn attaching_while_the_agent_streams() {
        for round in 0..20u64 {
            let name = format!("race{round}");
            let device = Device::new(&name);
            let mut a = device.connect(1, "k1");
            let mut played = started(&device, &mut a, &name, "s1").await;
            let pid = a.request("session/prompt", says("Go"));
            let mut seen_by_a = vec![json!({ "jsonrpc": "2.0", "id": pid, "method": "session/prompt", "params": says("Go") })];
            let prompt = played.next().await;
            let lines: Vec<Value> = script().into_iter().filter(|l| !l.is_string()).chain(std::iter::once(ends(&prompt["id"], "end_turn"))).collect();
            let count = lines.len();
            let agent = tokio::spawn(async move {
                for line in lines {
                    played.say(line);
                    tokio::task::yield_now().await;
                }
                played
            });
            tokio::time::sleep(Duration::from_micros(round * 150)).await;
            let mut b = device.connect(2, "k2");
            let answer = attach(&mut b, "phone").await;
            for _ in 0..count {
                seen_by_a.push(next_from_agent(&mut a).await);
            }
            let _played = agent.await.unwrap();
            let mut b_got = Vec::new();
            for _ in 0..answer["following"].as_u64().unwrap() {
                b_got.push(b.recv().await);
            }
            if !answer["turn"].is_null() {
                let (ended, before) = b.notice("_webacp/turn_ended").await;
                b_got.extend(before);
                b_got.push(ended);
            }
            let lines = answer["record"]["lines"].as_u64().unwrap();
            let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1", "limit": lines.max(1) }));
            let (read, _) = b.answer(id).await;
            let mut b_all: Vec<Value> = read["result"]["entries"].as_array().unwrap().iter().take(lines as usize).map(|e| e["msg"].clone()).collect();
            b_all.extend(b_got);
            assert_eq!(shown(&b_all, true), shown(&seen_by_a, false), "round {round}");
        }
    }

    #[tokio::test]
    async fn prompts_sent_while_the_agent_works_wait_their_turn() {
        let device = Device::new("queue");
        let (mut a, mut b, mut played) = two(&device, "queue").await;
        let p1 = a.request("session/prompt", says("first"));
        let first = played.next().await;
        let (started, _) = b.notice("_webacp/turn_started").await;
        assert_eq!(words(&started["params"]["prompt"]), "first");
        assert_eq!((started["params"]["from"]["terminal"].clone(), started["params"]["mine"].clone()), (json!(1), json!(false)));
        let turn1 = started["params"]["turn"].clone();
        let (mine, _) = a.notice("_webacp/turn_started").await;
        assert_eq!((mine["params"]["mine"].clone(), mine["params"]["turn"].clone()), (json!(true), turn1.clone()));

        let p2 = b.request("session/prompt", says("second"));
        let (queue, _) = a.notice("_webacp/queue").await;
        let item = &queue["params"]["items"][0];
        assert_eq!((item["id"].clone(), item["from"]["label"].clone(), item["mine"].clone()), (json!("q1"), json!("phone"), json!(false)));
        assert_eq!(words(&item["prompt"]), "second");
        assert!(item.get("request").is_none(), "only the sender learns its request id");
        let (queue, _) = b.notice("_webacp/queue").await;
        assert_eq!((queue["params"]["items"][0]["mine"].clone(), queue["params"]["items"][0]["request"].clone()), (json!(true), json!(p2)));
        // The page that started the turn sends again: it waits too.
        let p3 = a.request("session/prompt", says("third"));
        let (queue, _) = b.notice("_webacp/queue").await;
        assert_eq!(queue["params"]["items"].as_array().unwrap().len(), 2);
        assert!(played.quiet(200).await, "one turn at a time");

        played.say(ends(&first["id"], "end_turn"));
        let (r1, _) = a.answer(p1).await;
        assert_eq!(r1["result"]["stopReason"], "end_turn");
        let (ended, _) = b.notice("_webacp/turn_ended").await;
        assert_eq!((ended["params"]["turn"].clone(), ended["params"]["stopReason"].clone()), (turn1, json!("end_turn")));
        let second = played.next().await;
        assert_eq!(words(&second["params"]["prompt"]), "second", "first come, first served");
        let (started, _) = b.notice("_webacp/turn_started").await;
        assert_eq!((started["params"]["queued"].clone(), started["params"]["mine"].clone()), (json!("q1"), json!(true)));
        assert!(played.quiet(100).await);
        played.say(ends(&second["id"], "max_tokens"));
        let (r2, _) = b.answer(p2).await;
        assert_eq!(r2["result"]["stopReason"], "max_tokens", "each sender hears how its turn ended");
        let third = played.next().await;
        assert_eq!(words(&third["params"]["prompt"]), "third");
        played.say(ends(&third["id"], "end_turn"));
        assert_eq!(a.answer(p3).await.0["result"]["stopReason"], "end_turn");

        // The record holds them in the order they ran.
        let folder = device.base.join("apps/a.example/.webacp/conversations/s1.jsonl");
        let record = std::fs::read_to_string(folder).unwrap();
        let prompts: Vec<String> = record
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .filter(|e| e["msg"]["method"] == "session/prompt")
            .map(|e| words(&e["msg"]["params"]["prompt"]))
            .collect();
        assert_eq!(prompts, ["first", "second", "third"]);
    }

    #[tokio::test]
    async fn a_page_alone_that_sends_while_busy_waits_too() {
        let device = Device::new("alone");
        let mut a = device.connect(1, "k1");
        let mut played = started(&device, &mut a, "alone", "s1").await;
        let p1 = a.request("session/prompt", says("one"));
        let p2 = a.request("session/prompt", says("two"));
        let first = played.next().await;
        assert!(played.quiet(200).await);
        let (queue, _) = a.notice("_webacp/queue").await;
        assert_eq!(queue["params"]["items"][0]["request"], p2);
        played.say(ends(&first["id"], "end_turn"));
        assert_eq!(a.answer(p1).await.0["result"]["stopReason"], "end_turn");
        assert_eq!(words(&played.next().await["params"]["prompt"]), "two");
    }

    #[tokio::test]
    async fn a_waiting_prompt_can_be_taken_back_or_sent_now() {
        let device = Device::new("sendnow");
        let (mut a, mut b, mut played) = two(&device, "sendnow").await;
        let p1 = a.request("session/prompt", says("first"));
        let first = played.next().await;
        let p2 = b.request("session/prompt", says("second"));
        let p3 = b.request("session/prompt", says("third"));
        let id = a.request("_webacp/queue/remove", json!({ "id": "q1" }));
        assert_eq!(a.answer(id).await.0["result"], json!({ "removed": true }));
        let (taken, _) = b.answer(p2).await;
        assert_eq!(taken["result"], json!({ "stopReason": "cancelled", "_meta": { "webacp": { "removed": true } } }));
        let id = a.request("_webacp/queue/remove", json!({ "id": "q1" }));
        assert_eq!(a.answer(id).await.0["error"]["code"], INVALID_PARAMS, "gone already");
        // A permission is open when B wants its prompt to go now.
        played.say(permission(0));
        next_from_agent(&mut a).await;
        next_from_agent(&mut b).await;
        let id = b.request("_webacp/queue/send_now", json!({ "id": "q2" }));
        assert_eq!(b.answer(id).await.0["result"], json!({ "next": true }));
        assert_eq!(played.next().await, json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } }));
        assert_eq!(played.next().await, json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "cancelled" } } }));
        let (closed, _) = a.notice("_webacp/answered").await;
        assert_eq!((closed["params"]["id"].clone(), closed["params"]["from"].clone()), (json!(0), Value::Null));
        played.say(ends(&first["id"], "cancelled"));
        assert_eq!(a.answer(p1).await.0["result"]["stopReason"], "cancelled");
        assert_eq!(words(&played.next().await["params"]["prompt"]), "third");
        let _ = p3;
    }

    #[tokio::test]
    async fn any_page_cancels_the_turn_and_the_queue_goes_on() {
        let device = Device::new("cancel");
        let (mut a, mut b, mut played) = two(&device, "cancel").await;
        a.request("session/prompt", says("first"));
        let first = played.next().await;
        b.request("session/prompt", says("second"));
        let (started, _) = b.notice("_webacp/turn_started").await;
        let turn1 = started["params"]["turn"].as_u64().unwrap();
        // Both press stop at once.
        b.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } }));
        a.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "webacp": { "turn": turn1 } } } }));
        let cancel = json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } });
        assert_eq!(played.next().await, cancel);
        assert_eq!(played.next().await, cancel, "the device's mark is taken off");
        played.say(ends(&first["id"], "cancelled"));
        let second = played.next().await;
        assert_eq!(words(&second["params"]["prompt"]), "second", "cancelling does not empty the queue");
        let turn2 = loop {
            let (started, _) = a.notice("_webacp/turn_started").await;
            if started["params"]["queued"] == "q1" {
                break started["params"]["turn"].as_u64().unwrap();
            }
        };
        assert_ne!(turn1, turn2);
        // A cancel of turn 1 that comes late does not cancel turn 2.
        a.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "webacp": { "turn": turn1 } } } }));
        assert!(played.quiet(200).await);
        a.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "webacp": { "turn": turn2 }, "x": 1 } } }));
        assert_eq!(played.next().await, json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "x": 1 } } }));
    }

    #[tokio::test]
    async fn the_first_answer_to_a_permission_counts() {
        let device = Device::new("permission");
        let (mut a, mut b, mut played) = two(&device, "permission").await;
        played.say(permission(0));
        assert_eq!(next_from_agent(&mut a).await["id"], 0);
        assert_eq!(next_from_agent(&mut b).await["id"], 0);
        b.send(json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
        a.send(json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "cancelled" } } }));
        assert_eq!(played.next().await["result"]["outcome"]["optionId"], "allow");
        assert!(played.quiet(200).await, "the later answer is dropped");
        let (closed, _) = a.notice("_webacp/answered").await;
        assert_eq!(closed["params"], json!({ "id": 0, "from": { "terminal": 2, "label": "phone" },
            "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
        assert!(a.quiet(100).await && b.quiet(50).await, "no error for the late answer, nothing to the one that answered");
        // A page that attaches while a request is open gets it.
        played.say(permission(1));
        next_from_agent(&mut a).await;
        next_from_agent(&mut b).await;
        let mut c = device.connect(3, "k3");
        let r = attach(&mut c, "tablet").await;
        assert_eq!(r["following"], 1);
        assert_eq!(c.recv().await, permission(1));
        c.send(json!({ "jsonrpc": "2.0", "id": 1, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
        assert_eq!(played.next().await["id"], 1);
        assert_eq!(a.notice("_webacp/answered").await.0["params"]["from"]["terminal"], 3);
        assert_eq!(b.notice("_webacp/answered").await.0["params"]["from"]["terminal"], 3);
    }

    async fn register(page: &mut Page, tools: Value) {
        let id = page.request("_webacp/tools/register", json!({ "tools": tools }));
        page.answer(id).await;
    }

    fn tool(name: &str) -> Value {
        json!({ "name": name, "inputSchema": { "type": "object" } })
    }

    #[tokio::test]
    async fn the_page_whose_prompt_is_worked_on_runs_the_tools() {
        let device = Device::new("tools");
        let mut a = device.connect(1, "k1");
        register(&mut a, json!([tool("ui_render"), tool("only_a")])).await;
        let mut played = started(&device, &mut a, "tools", "s1").await;
        let mut b = device.connect(2, "k2");
        register(&mut b, json!([tool("ui_render"), tool("only_b")])).await;
        attach(&mut b, "phone").await;
        let names: Vec<Value> = device.cfg.mcp.tools_of(1).iter().map(|t| t["name"].clone()).collect();
        assert_eq!(names, [json!("ui_render"), json!("only_a"), json!("only_b")], "the run's tools: every page's");
        b.request("session/prompt", says("Draw it"));
        played.next().await;
        a.notice("_webacp/turn_started").await;
        b.notice("_webacp/turn_started").await;

        // B sent the prompt: B runs the tool; A sees what it did.
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "ui_render", json!({ "html": "<b>hi</b>" }));
        let call = b.recv().await;
        assert_eq!((call["method"].clone(), call["params"]["name"].clone()), (json!("_webacp/tools/call"), json!("ui_render")));
        b.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [{ "type": "text", "text": "drawn" }] } }));
        let got = tokio::time::timeout(Duration::from_secs(5), answer).await.unwrap().unwrap();
        assert_eq!(got.unwrap()["content"][0]["text"], "drawn");
        let mirror = a.recv().await;
        assert_eq!(mirror, json!({ "jsonrpc": "2.0", "method": "_webacp/tools/called", "params": {
            "name": "ui_render", "arguments": { "html": "<b>hi</b>" }, "from": { "terminal": 2, "label": "phone" },
            "result": { "content": [{ "type": "text", "text": "drawn" }] } } }));
        assert!(b.quiet(100).await, "not to the page that ran it");

        // A tool only A offers: A runs it.
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "only_a", json!({}));
        let call = a.recv().await;
        a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [] } }));
        assert!(tokio::time::timeout(Duration::from_secs(5), answer).await.unwrap().unwrap().is_ok());
        assert_eq!(b.recv().await["params"]["from"]["terminal"], 1);
        // A tool no page offers.
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "nobody", json!({}));
        let got = tokio::time::timeout(Duration::from_secs(5), answer).await.unwrap().unwrap();
        assert_eq!(got.unwrap_err(), "no page on this agent offers `nobody`");
        // B goes mid-turn: A runs the next call.
        b.close();
        a.notice("_webacp/terminals").await;
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "ui_render", json!({}));
        let call = a.recv().await;
        assert_eq!(call["method"], "_webacp/tools/call");
        a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [] } }));
        assert!(tokio::time::timeout(Duration::from_secs(5), answer).await.unwrap().unwrap().is_ok());
        // B's tool went with it.
        let names: Vec<Value> = device.cfg.mcp.tools_of(1).iter().map(|t| t["name"].clone()).collect();
        assert_eq!(names, [json!("ui_render"), json!("only_a")]);
    }

    #[tokio::test]
    async fn a_tool_that_waits_for_the_person_is_answered_where_the_person_is() {
        let device = Device::new("person");
        let ask = json!([{ "name": "ask_user", "inputSchema": { "type": "object", "x-webacp-person": true } }]);
        let mut a = device.connect(1, "k1");
        register(&mut a, ask.clone()).await;
        let mut played = started(&device, &mut a, "person", "s1").await;
        let mut b = device.connect(2, "k2");
        register(&mut b, ask).await;
        attach(&mut b, "phone").await;
        a.notice("_webacp/terminals").await;
        a.request("session/prompt", says("Ask me"));
        played.next().await;
        a.notice("_webacp/turn_started").await;
        b.notice("_webacp/turn_started").await;

        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "ask_user", json!({ "q": "Which day?" }));
        let on_a = a.recv().await;
        let on_b = b.recv().await;
        assert_eq!((on_a["params"]["name"].clone(), on_b["params"]["name"].clone()), (json!("ask_user"), json!("ask_user")));
        // The person answers on B, the page that did not send the prompt.
        b.send(json!({ "jsonrpc": "2.0", "id": on_b["id"], "result": { "content": [{ "type": "text", "text": "Monday" }] } }));
        let got = tokio::time::timeout(Duration::from_secs(5), answer).await.unwrap().unwrap();
        assert_eq!(got.unwrap()["content"][0]["text"], "Monday");
        // A closes its form and shows the answer (the two come in either order).
        let mut told = [a.recv().await, a.recv().await];
        told.sort_by_key(|m| m["method"].as_str().unwrap_or_default().to_string());
        assert_eq!(told[0], json!({ "jsonrpc": "2.0", "method": "_webacp/tools/called", "params": {
            "name": "ask_user", "arguments": { "q": "Which day?" }, "from": { "terminal": 2, "label": "phone" },
            "result": { "content": [{ "type": "text", "text": "Monday" }] } } }));
        assert_eq!(told[1], json!({ "jsonrpc": "2.0", "method": "_webacp/tools/cancel", "params": { "id": on_a["id"] } }));
        // A's answer, late, goes nowhere.
        a.send(json!({ "jsonrpc": "2.0", "id": on_a["id"], "result": { "content": [] } }));
        assert!(played.quiet(200).await && b.quiet(50).await);

        // The agent cancels: every page is told.
        let (answer, cancel) = device.cfg.mcp.agent_calls(1, "ask_user", json!({}));
        let on_a = a.recv().await;
        let on_b = b.recv().await;
        cancel.send(()).unwrap();
        assert_eq!(a.recv().await["params"]["id"], on_a["id"]);
        assert_eq!(b.recv().await["params"]["id"], on_b["id"]);
        let got = tokio::time::timeout(Duration::from_secs(5), answer).await.unwrap().unwrap();
        assert_eq!(got.unwrap_err(), "cancelled by the agent");
        assert!(a.quiet(100).await, "no result to show");
    }

    #[tokio::test]
    async fn stop_leaves_the_agent_to_the_other_pages() {
        let device = Device::new("stop");
        let (mut a, mut b, mut played) = two(&device, "stop").await;
        let id = b.request("_webacp/stop", json!({}));
        assert_eq!(b.answer(id).await.0["result"], json!({ "stopped": true, "ended": false }));
        assert_eq!(a.notice("_webacp/terminals").await.0["params"]["terminals"], json!([{ "terminal": 1, "label": "" }]));
        a.request("session/prompt", says("still here?"));
        assert!(words(&played.next().await["params"]["prompt"]).ends_with("still here?"));
        let id = a.request("_webacp/stop", json!({}));
        assert_eq!(a.answer(id).await.0["result"], json!({ "stopped": true }));
        let closed = tokio::time::timeout(Duration::from_secs(5), played.heard.recv()).await.unwrap();
        assert!(closed.is_none(), "the last page stopped it");
        assert_eq!(device.cfg.lot.len(), 0);
    }

    #[tokio::test]
    async fn stopping_answers_the_prompts_that_were_waiting() {
        let device = Device::new("stopqueue");
        let mut a = device.connect(1, "k1");
        let mut played = started(&device, &mut a, "stopqueue", "s1").await;
        a.request("session/prompt", says("one"));
        played.next().await;
        let p2 = a.request("session/prompt", says("two"));
        a.notice("_webacp/queue").await;
        let id = a.request("_webacp/stop", json!({}));
        let (stopped, _) = a.answer(id).await;
        assert_eq!(stopped["result"], json!({ "stopped": true }));
        let (failed, _) = a.answer(p2).await;
        assert_eq!(failed["error"]["code"], AGENT_UNAVAILABLE);
        let heard = tokio::time::timeout(Duration::from_secs(5), played.heard.recv()).await.unwrap();
        assert!(heard.is_none(), "it never reached the agent, whose input closed: {heard:?}");
    }

    #[tokio::test]
    async fn pages_that_watch_hear_when_the_conversations_change() {
        let device = Device::new("changes");
        let mut a = device.connect(1, "k1");
        let mut played = started(&device, &mut a, "changes", "s1").await;
        let mut c = device.connect(3, "k3");
        let id = c.request("_webacp/conversations", json!({ "watch": true }));
        c.answer(id).await;
        let mut other = device.connect(4, "other");
        let id = other.request("_webacp/conversations", json!({ "watch": true }));
        other.answer(id).await;
        let mut quiet = device.connect(5, "k4");

        let p = a.request("session/prompt", says("Plan my week"));
        let prompt = played.next().await;
        let changed = c.recv().await;
        assert_eq!(changed, json!({ "jsonrpc": "2.0", "method": "_webacp/conversations/changed",
            "params": { "sessions": [{ "sessionId": "s1", "what": ["prompt"] }] } }));
        played.say(ends(&prompt["id"], "end_turn"));
        a.answer(p).await;
        assert_eq!(c.recv().await["params"]["sessions"][0]["what"], json!(["turn"]));
        let id = a.request("_webacp/conversations/rename", json!({ "sessionId": "s1", "title": "Week" }));
        a.answer(id).await;
        assert_eq!(c.recv().await["params"]["sessions"][0]["what"], json!(["title"]));
        assert!(other.quiet(300).await && quiet.quiet(50).await && a.quiet(50).await, "only this app's pages that asked");
    }

    #[tokio::test]
    async fn two_pages_may_use_the_same_request_ids() {
        let device = Device::new("ids");
        let (mut a, mut b, mut played) = two(&device, "ids").await;
        a.send(json!({ "jsonrpc": "2.0", "id": 900, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": "a" } }));
        b.send(json!({ "jsonrpc": "2.0", "id": 900, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": "b" } }));
        let first = played.next().await;
        let second = played.next().await;
        assert_eq!((first["id"].clone(), second["id"].clone()), (json!(900), json!("webacp:t2:900")));
        played.say(json!({ "jsonrpc": "2.0", "id": second["id"], "result": { "mode": "b" } }));
        played.say(json!({ "jsonrpc": "2.0", "id": 900, "result": { "mode": "a" } }));
        assert_eq!(b.answer(900).await.0, json!({ "jsonrpc": "2.0", "id": 900, "result": { "mode": "b" } }));
        assert_eq!(a.answer(900).await.0["result"]["mode"], "a");
        assert!(a.quiet(100).await && b.quiet(50).await, "each answer to its own page only");
    }

    #[tokio::test]
    async fn each_page_keeps_its_own_encryption() {
        use ed25519_dalek::{Signer as _, SigningKey};
        use webacp_proto::auth;
        let device = Device::new("e2e");
        let mut pages = Vec::new();
        for (channel, seed) in [(1u32, 5u8), (2, 6)] {
            let browser = SigningKey::from_bytes(&[seed; 32]);
            let key = auth::b64(&browser.verifying_key().to_bytes());
            device.pair(&key, ORIGIN);
            let mut page = device.connect(channel, &key);
            let x = crate::e2e::tests::Page::new();
            let sig = auth::b64(&browser.sign(auth::e2e_offer_text(&device.cfg.device, &x.public).as_bytes()).to_bytes());
            page.send(json!({ "jsonrpc": "2.0", "method": "_webacp/e2e/offer", "params": { "pub": x.public, "sig": sig } }));
            let accept = page.recv().await;
            let session = x.finish(&accept["params"]);
            pages.push((page, session));
        }
        async fn ask(page: &mut Page, session: &mut crate::e2e::Session, message: Value) -> Value {
            page.send(serde_json::from_str(&session.seal(&message.to_string())).unwrap());
            loop {
                let sealed = page.recv().await;
                let opened: Value = serde_json::from_str(&session.open(&sealed["params"]).unwrap()).unwrap();
                if opened["id"] == message["id"] {
                    return opened;
                }
            }
        }
        let waiting = crate::run::scripted::expect("e2e");
        let (a, sa) = &mut pages[0];
        let folder = ask(a, sa, json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/workspace" })).await["result"]["path"].clone();
        a.send(serde_json::from_str(&sa.seal(&json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize", "params": { "protocolVersion": 1, "_meta": { "webacp": { "agent": "e2e" } } } }).to_string())).unwrap());
        let mut played = tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().unwrap();
        let init = played.next().await;
        played.say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1 } }));
        a.send(serde_json::from_str(&sa.seal(&json!({ "jsonrpc": "2.0", "id": 3, "method": "session/new", "params": { "cwd": folder, "mcpServers": [] } }).to_string())).unwrap());
        let new = played.next().await;
        played.say(json!({ "jsonrpc": "2.0", "id": new["id"], "result": { "sessionId": "s1" } }));
        for _ in 0..2 {
            let sealed = a.recv().await;
            sa.open(&sealed["params"]).unwrap();
        }
        let (b, sb) = &mut pages[1];
        let attached = ask(b, sb, json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/attach", "params": { "sessionId": "s1" } })).await;
        assert_eq!(attached["result"]["terminal"], 2);
        let line = chunk("agent_message_chunk", "secret words").to_string();
        played.says_line(line.clone());
        let mut frames = Vec::new();
        for (page, session) in pages.iter_mut() {
            let sealed = loop {
                let sealed = page.recv().await;
                let opened = session.open(&sealed["params"]).unwrap();
                if opened == line {
                    break sealed;
                }
            };
            assert!(!sealed.to_string().contains("secret"), "the relay sees no plaintext");
            frames.push(sealed["params"]["c"].clone());
        }
        assert_ne!(frames[0], frames[1], "sealed for each page with its own keys");
    }

    #[tokio::test]
    async fn a_revoked_page_is_let_go_at_once() {
        let device = Device::new("revoke");
        let (mut a, mut b, played) = two(&device, "revoke").await;
        device.revoke("k2");
        let frame = tokio::time::timeout(Duration::from_secs(5), b.out.recv()).await.unwrap().unwrap();
        let (channel, payload) = proto::decode(&frame).unwrap();
        assert_eq!(channel, proto::CONTROL);
        assert!(payload.contains("\"channel\":2") && payload.contains("revoked"), "{payload}");
        assert_eq!(a.notice("_webacp/terminals").await.0["params"]["terminals"].as_array().unwrap().len(), 1);
        played.say(chunk("agent_message_chunk", "after"));
        next_from_agent(&mut a).await;
        assert!(tokio::time::timeout(Duration::from_millis(200), b.out.recv()).await.map_or(true, |f| f.is_none()));
    }

    #[tokio::test]
    async fn when_the_agent_exits_every_page_hears_it() {
        let device = Device::new("exit");
        let (mut a, mut b, mut played) = two(&device, "exit").await;
        a.request("session/prompt", says("first"));
        played.next().await;
        let p2 = b.request("session/prompt", says("second"));
        b.notice("_webacp/queue").await;
        played.exit();
        let (failed, _) = b.answer(p2).await;
        assert_eq!(failed["error"]["code"], AGENT_UNAVAILABLE, "{failed}");
        assert_eq!(b.notice("_webacp/agent_exited").await.0["params"]["agent"], "exit");
        assert_eq!(a.notice("_webacp/agent_exited").await.0["params"]["agent"], "exit");
        let id = a.request("session/prompt", says("hello?"));
        assert_eq!(a.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
        assert_eq!(device.cfg.lot.len(), 0);
    }

    #[tokio::test]
    async fn an_agent_takes_so_many_pages() {
        let device = Device::new("cap");
        let mut a = device.connect(1, "k1");
        let _played = started(&device, &mut a, "cap", "s1").await;
        let mut pages = Vec::new();
        for n in 2..=(crate::run::MAX_TERMINALS as u32 + 1) {
            let key = format!("cap{n}");
            device.pair(&key, ORIGIN);
            let mut page = device.connect(n, &key);
            let id = page.request("_webacp/attach", json!({ "sessionId": "s1" }));
            let (answer, _) = page.answer(id).await;
            pages.push((page, answer));
        }
        let (_, last) = pages.pop().unwrap();
        assert!(pages.iter().all(|(_, answer)| answer.get("result").is_some()));
        assert_eq!(last["error"]["code"], POLICY_DENIED, "{last}");
    }

    #[tokio::test]
    async fn the_info_says_what_the_device_can_do() {
        let device = Device::new("info");
        let mut a = device.connect(1, "k1");
        let id = a.request("_webacp/info", json!({}));
        let (info, _) = a.answer(id).await;
        assert_eq!(info["result"]["features"], json!(["terminals"]));
        assert_eq!(info["result"]["limits"]["terminals"], crate::run::MAX_TERMINALS);
        assert_eq!(info["result"]["limits"]["queued"], crate::run::MAX_QUEUED);
    }
}
