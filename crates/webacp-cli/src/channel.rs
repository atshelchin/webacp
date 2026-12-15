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
//!   that does not take audio is saved here as a file, and the block becomes
//!   a note asking the agent to transcribe it (`crate::voice`): pages hear
//!   voice messages themselves, this is for when they could not.
//! - A page has a folder of its own for its data (`_webacp/workspace`,
//!   `crate::workspace`): sessions may open there though it is not shared,
//!   the agent is told the folder's rules, and their conversations are
//!   recorded there.
//! - A voice call (`_webacp/voice/*`, `crate::call`): the page sends what
//!   its microphone hears; the device notices the person's turns, prompts
//!   the agent itself (prompts with the device's own ids, whose answers the
//!   page does not get) and reads the reply aloud.
//! - Permission requests the page leaves unanswered are cancelled after
//!   [`crate::run::PERMISSION_TIMEOUT`].
//! - When the page goes away the run is parked; `_webacp/resume` from the
//!   same browser key takes it back, with what the agent said meanwhile.
//! - A page is told what the device did for its app by itself
//!   (`_webacp/tasks/changed`, `crate::workspace::tasks`): [`Pages`] lists
//!   the pages that are connected.
//! - Other pages of the same app may attach to the run (`_webacp/attach`):
//!   the run is shared, prompts wait their turn, the first answer to the
//!   agent's requests counts (`crate::run::Live`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};
use webacp_proto as proto;

use crate::Config;
use crate::account::Grant;
use crate::agents::MODE_CONFIG_ID;
use crate::e2e;
use crate::mcp::{ToolCall, valid_tool_name};
use crate::run::{AgentRun, Attached, Joining, SetupNote, ToTerminal};

/// JSON-RPC error codes.
pub const INVALID_PARAMS: i64 = -32602;
pub const METHOD_NOT_FOUND: i64 = -32601;
/// Refused by the device's policy (cwd outside the roots, denied mode, …).
pub const POLICY_DENIED: i64 = -32001;
/// No agent: not started, failed to start, exited, or over the limit.
pub const AGENT_UNAVAILABLE: i64 = -32002;
/// This device requires end-to-end encryption, or the handshake failed.
pub const E2E_REQUIRED: i64 = -32004;
/// A page that came in as an account has not shown (or no longer has) the
/// owner's permission (§14).
pub const ACCOUNT_REFUSED: i64 = -32005;

/// The pages connected now, by channel: which app and which browser each
/// is, and how to tell it what the device did by itself (a scheduled task
/// started, ended). A page is listed from its first `_webacp/*` request on:
/// by then it has been let in, and agreed on keys if it encrypts, so
/// nothing reaches it earlier or in the clear.
#[derive(Default)]
pub struct Pages(Mutex<HashMap<u32, Connected>>);

struct Connected {
    /// The app's folder name.
    app: String,
    /// The browser's key.
    browser: Option<String>,
    tell: mpsc::UnboundedSender<(String, Value)>,
}

impl Pages {
    fn open(
        &self,
        channel: u32,
        app: &str,
        browser: Option<&str>,
        tell: mpsc::UnboundedSender<(String, Value)>,
    ) {
        self.0.lock().unwrap().insert(
            channel,
            Connected {
                app: app.to_string(),
                browser: browser.map(str::to_owned),
                tell,
            },
        );
    }

    fn close(&self, channel: u32) {
        self.0.lock().unwrap().remove(&channel);
    }

    /// Send a notification to every connected page of `app`.
    pub fn notify(&self, app: &str, method: &str, params: &Value) {
        for page in self.0.lock().unwrap().values().filter(|p| p.app == app) {
            let _ = page.tell.send((method.to_string(), params.clone()));
        }
    }

    /// The browsers (their keys) with a page of `app` connected now.
    pub fn browsers(&self, app: &str) -> HashSet<String> {
        let pages = self.0.lock().unwrap();
        pages
            .values()
            .filter(|page| page.app == app)
            .filter_map(|page| page.browser.clone())
            .collect()
    }

    /// A page of `app` for a test: what it is told.
    #[cfg(test)]
    pub fn watch(
        &self,
        channel: u32,
        app: &str,
        browser: Option<&str>,
    ) -> mpsc::UnboundedReceiver<(String, Value)> {
        let (tell, told) = mpsc::unbounded_channel();
        self.open(channel, app, browser, tell);
        told
    }
}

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
/// is parked for the page to resume, or ended. `program`: the channel came
/// in with a program key the owner made (`relay::authorized`).
pub fn spawn(
    cfg: Arc<Config>,
    info: proto::ChannelInfo,
    program: Option<Grant>,
    out: mpsc::UnboundedSender<String>,
) -> ChannelHandle {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let channel = info.channel;
        let origin = channel_origin(&info, program.as_ref());
        tracing::info!(
            channel,
            origin = origin.as_deref().unwrap_or("-"),
            program = program.as_ref().map_or("-", |g| g.name.as_str()),
            "page connected"
        );
        // A program key's channel shows as its app (an export checks this).
        cfg.status
            .open(channel, origin, program.as_ref().map(|g| g.name.clone()));
        let (cancels_tx, cancels) = mpsc::unbounded_channel();
        let (late_tx, late) = mpsc::unbounded_channel();
        let (push_tx, push) = mpsc::unbounded_channel();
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
            program,
            terms: HashMap::new(),
            next_term: 0,
            push_tx,
            listed: false,
            label: None,
            watching: false,
            changed: BTreeMap::new(),
            changed_due: None,
            revoked: false,
            call: None,
            own_prompts: HashSet::new(),
            speaker: None,
        };
        let revoked = cfg.revoked.subscribe();
        let changes = cfg.lot.changes.subscribe();
        state
            .run_loop(rx, cancels, late, revoked, push, changes)
            .await;
        // Its terminals end with it.
        state.terms.clear();
        // The run is parked for the page to resume (or ended), unless other
        // pages are on it. A revoked page's run does not wait for it.
        if let Some(attached) = state.run.take() {
            if state.revoked {
                attached.revoke();
            } else {
                attached.leave(false);
            }
        }
        cfg.speech.forget(&channel.to_string()).await;
        cfg.pages.close(channel);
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
    admitted: Option<Grant>,
    /// For a connection made with a program key the owner made (§2.10): its
    /// grant. The channel is then the app of the grant's origin, never a
    /// manager, and encrypted end to end.
    program: Option<Grant>,
    /// Terminals this page opened (§16.6), by id.
    terms: HashMap<String, crate::terminal::Terminal>,
    next_term: u64,
    /// Notifications for the page from other threads (terminal output).
    push_tx: mpsc::UnboundedSender<(String, Value)>,
    /// Whether this page is among the connected ones ([`Pages`]).
    listed: bool,
    /// How the page names itself to the other pages on its run.
    label: Option<String>,
    /// The page asked to hear when this app's conversations change
    /// (`_webacp/conversations {watch: true}`): which did, not told yet.
    watching: bool,
    changed: BTreeMap<String, BTreeSet<&'static str>>,
    changed_due: Option<tokio::time::Instant>,
    /// The page's pairing, or the owner's permission for it, was revoked.
    revoked: bool,
    /// The voice call on this channel (§3.8.1).
    call: Option<crate::call::Call>,
    /// The device's own prompts (a call's turns) still unanswered: their
    /// answers stay here, also after the call ended.
    own_prompts: HashSet<String>,
    /// What a call says, in order (`speech.say` / `stop`, one after another).
    speaker: Option<mpsc::UnboundedSender<Speak>>,
}

/// Speech for a call, in the order it was decided.
enum Speak {
    Say(Value),
    Stop(String),
}

type Refusal = crate::run::Refusal;

/// Changes to the conversations are told at most this often.
const CHANGES_EVERY: Duration = Duration::from_millis(300);

/// Files a page tool call may carry (base64 makes them a third bigger;
/// a relay message is at most 32 MiB).
const MAX_ATTACHED_FILE: u64 = 16_000_000;
/// A page opening a file to look at it reads at most this much (2 MB).
const MAX_PREVIEW: u64 = 2_000_000;
/// One part of a file, read with `offset` (1 MiB; base64 in a relay message).
const MAX_RANGE: u64 = 1 << 20;

/// Whether a file, by its path inside a shared folder, likely holds passwords
/// or keys: `.env` files, SSH, GPG and cloud credentials, private keys and
/// certificates, password stores, git's own folder. Pages never get these,
/// even inside a shared folder: an agent may name one by mistake, or be led
/// to.
fn sensitive(path: &Path) -> bool {
    const FOLDERS: &[&str] = &[
        ".ssh",
        ".gnupg",
        ".aws",
        ".azure",
        ".gcloud",
        ".kube",
        ".docker",
        ".git",
        ".password-store",
    ];
    const NAMES: &[&str] = &[
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".pgpass",
        ".git-credentials",
        ".htpasswd",
        "credentials",
        "credentials.json",
        "secrets.json",
        "secrets.yaml",
        "secrets.yml",
        "service-account.json",
        "auth.json",
    ];
    const ENDINGS: &[&str] = &[
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".kdbx",
        ".ovpn",
        ".gpg",
        ".asc",
    ];
    let names: Vec<String> = path
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect();
    let Some((file, folders)) = names.split_last() else {
        return false;
    };
    if folders.iter().any(|f| FOLDERS.contains(&f.as_str())) || NAMES.contains(&file.as_str()) {
        return true;
    }
    let example = [".example", ".sample", ".template", ".dist"]
        .iter()
        .any(|e| file.ends_with(e));
    (file == ".env" || file.starts_with(".env.") || file.ends_with(".env")) && !example
        || file.starts_with("id_rsa")
        || file.starts_with("id_ed25519")
        || file.starts_with("id_ecdsa")
        || file.starts_with("id_dsa")
        || ENDINGS.iter().any(|e| file.ends_with(e)) && !file.ends_with(".pub.asc")
}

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
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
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

// What a channel is decides what it may do. These are the decisions, apart
// from the channel, so that they can be tested.

/// The origin a channel works as: the page's, or for a program key the
/// origin it was made from. Never a manager's origin for a program key:
/// [`manage_allowed`] does not use it.
fn channel_origin(info: &proto::ChannelInfo, program: Option<&Grant>) -> Option<String> {
    info.origin
        .clone()
        .or_else(|| program.map(|g| g.origin.clone()))
}

/// A channel's app: (folder name, origin, name). `paired_name`: the name a
/// program paired by code gave (looked up only for one).
fn app_of(
    info: &proto::ChannelInfo,
    program: Option<&Grant>,
    paired_name: impl FnOnce() -> Option<String>,
) -> Option<(String, Option<String>, String)> {
    let origin = channel_origin(info, program);
    let label = match &origin {
        Some(origin) => origin.clone(),
        None => paired_name()?,
    };
    let name = crate::workspace::dir_name(origin.as_deref(), &label)?;
    Some((name, origin, label))
}

/// Whether the page is one this device trusts with the owner's things:
/// paired, or admitted with the owner's permission. Never a program key.
fn trusted_page(info: &proto::ChannelInfo, program: bool, admitted: bool) -> bool {
    if program || info.origin.is_none() {
        return false;
    }
    if info.account.is_some() {
        admitted
    } else {
        info.key.is_some()
    }
}

/// Whether a channel may manage the computer (§16): a management site's
/// page, encrypted end to end, paired or signed in as the owner. A program
/// key never may, whatever origin it was made from.
fn manage_allowed(
    info: &proto::ChannelInfo,
    program: bool,
    admitted: bool,
    e2e: bool,
    managers: &[String],
) -> bool {
    let Some(origin) = &info.origin else {
        return false;
    };
    e2e && trusted_page(info, program, admitted) && managers.iter().any(|o| o == origin)
}

/// Whether a channel may make program keys (`_webacp/account/keys/add`):
/// a trusted page, encrypted end to end. The page's origin.
fn may_add_keys(
    info: &proto::ChannelInfo,
    program: bool,
    admitted: bool,
    e2e: bool,
) -> Result<String, Refusal> {
    if program {
        return Err((
            POLICY_DENIED,
            "A program's key cannot make keys: make them from the web page".into(),
        ));
    }
    let Some(origin) = info.origin.clone() else {
        return Err((
            POLICY_DENIED,
            "Only a web page can make keys for programs".into(),
        ));
    };
    if !e2e {
        return Err((
            POLICY_DENIED,
            "Keys for programs are made only over an end-to-end encrypted connection".into(),
        ));
    }
    if !trusted_page(info, program, admitted) {
        return Err((
            POLICY_DENIED,
            "Only a paired page, or one signed in as the owner, can make keys for programs".into(),
        ));
    }
    Ok(origin)
}

/// Whether `_webacp/account/revoke` with these params may be asked on this
/// channel: a program key may revoke itself, nothing else.
fn may_revoke(program: Option<&Grant>, params: &Value) -> Result<(), Refusal> {
    match program {
        Some(own) if params["key"].as_str() != Some(own.key.as_str()) => Err((
            POLICY_DENIED,
            "A program's key can revoke only itself (`key`: its own)".into(),
        )),
        _ => Ok(()),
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
        mut push: mpsc::UnboundedReceiver<(String, Value)>,
        mut changes: tokio::sync::broadcast::Receiver<crate::run::Change>,
    ) {
        let far = Duration::from_secs(100 * 365 * 24 * 3600);
        let mut expiry = tokio::time::interval(Duration::from_secs(10));
        loop {
            let due = self
                .changed_due
                .unwrap_or_else(|| tokio::time::Instant::now() + far);
            tokio::select! {
                Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) = revoked.recv() => {
                    if let Some(reason) = self.still_allowed().err() {
                        tracing::info!(channel = self.channel(), "{reason}");
                        self.revoked = true;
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
                    Some(ToTerminal::Line(line)) => self.run_said(line),
                    Some(ToTerminal::Call(call)) => self.call_tool(call),
                    None => {
                        // The run ended, or let this page go.
                        self.run = None;
                        self.cfg.status.set_agent(self.channel(), None);
                        self.end_call("the agent is no longer on this connection");
                    }
                },
                Some(id) = cancels.recv() => self.tool_cancelled(&id),
                Some((method, params)) = push.recv() => {
                    if method == crate::terminal::EXIT {
                        self.terms.remove(params["term"].as_str().unwrap_or_default());
                    }
                    // What the device did by itself is for a page still let
                    // in, and never in the clear where that is refused.
                    if method == crate::workspace::tasks::CHANGED && !self.in_standing() {
                        continue;
                    }
                    if method == crate::call::WORDS {
                        tracing::debug!(channel = self.channel(), "a call's words: {params}");
                        let effects = self.call.as_mut().map(|c| c.words(&params)).unwrap_or_default();
                        self.call_effects(effects);
                        continue;
                    }
                    if method.starts_with("_webacp/speech/") {
                        // A call's reply that was stopped (or a call that ended): its pieces still on their way stay here.
                        let pass = match self.call.as_mut() {
                            Some(call) => call.speech(&method, &params),
                            None => method != "_webacp/speech/audio"
                                || !params["stream"].as_str().is_some_and(|s| s.starts_with(crate::call::STREAM_PREFIX)),
                        };
                        if !pass {
                            continue;
                        }
                    }
                    self.notify_page(&method, params);
                }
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
                // A program key ends by itself (it expires) with no file
                // changing to ring `revoked`: look again now and then. Its run
                // does not wait for it, as when a page's permission is revoked.
                _ = expiry.tick(), if self.program.is_some() => {
                    if let Err(reason) = self.still_allowed() {
                        tracing::info!(channel = self.channel(), "{reason}");
                        self.revoked = true;
                        let close = proto::Control::Close { channel: self.channel(), reason: Some(reason) };
                        let _ = self.out.send(close.frame());
                        return;
                    }
                }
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
        if !self.watching
            || self.app().map(|(name, ..)| name).as_deref() != Some(change.app.as_str())
        {
            return;
        }
        self.changed
            .entry(change.session)
            .or_default()
            .insert(change.what);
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
            self.notify_page(
                "_webacp/conversations/changed",
                json!({ "sessions": sessions }),
            );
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
            sealed: self.e2e.is_some(),
        }
    }

    /// Who may attach to the runs this page starts, and which it may attach
    /// to: its exact origin (a program: its paired name), not its folder's
    /// name, which two origins can share (`crate::run::Live::scope`).
    fn scope(&self) -> Option<String> {
        let (name, origin, _) = self.app()?;
        Some(origin.unwrap_or_else(|| format!("program:{name}")))
    }

    /// This page's app: (folder name, origin, name). Pages by their
    /// origin, a program key by the origin it was made from, programs paired
    /// by code by the name they paired with.
    fn app(&self) -> Option<(String, Option<String>, String)> {
        app_of(&self.info, self.program.as_ref(), || {
            let key = self.info.key.as_deref()?;
            Some(
                self.cfg
                    .home
                    .pairings()
                    .ok()?
                    .into_iter()
                    .find(|p| p.key == key)?
                    .name,
            )
        })
    }

    /// This page's app, for what is kept per app (tasks, push subscriptions).
    fn own_app(&self) -> Result<crate::workspace::tasks::App, Refusal> {
        let (name, origin, label) = self.app().ok_or((
            POLICY_DENIED,
            "This connection has no app to keep that for".to_string(),
        ))?;
        Ok(crate::workspace::tasks::App {
            name,
            origin,
            label,
        })
    }

    /// List this page among the connected ones, once (see [`Pages`]).
    fn list_page(&mut self) {
        if !self.listed
            && let Some((app, ..)) = self.app()
        {
            self.cfg.pages.open(
                self.channel(),
                &app,
                self.info.key.as_deref(),
                self.push_tx.clone(),
            );
            self.listed = true;
        }
    }

    /// This page no longer counts as connected: it lost its standing (its
    /// encryption broke, the owner's permission is gone). A later request
    /// that is let through lists it again.
    fn unlist_page(&mut self) {
        if self.listed {
            self.cfg.pages.close(self.channel());
            self.listed = false;
        }
    }

    /// Whether this page may be told things now: let in (an account's page
    /// only once admitted), and encrypting if this device demands it.
    fn in_standing(&self) -> bool {
        (self.info.account.is_none() || self.admitted.is_some())
            && (self.e2e.is_some() || !(self.cfg.require_e2e || self.program.is_some()))
    }

    /// Pushes go to browsers: a program's connection (a program key, or a
    /// program paired by code; neither has an `Origin`) has none to subscribe.
    fn has_browser(&self) -> Result<(), Refusal> {
        if self.program.is_some() || self.info.origin.is_none() {
            return Err((
                POLICY_DENIED,
                "A program has no browser to push to: subscribe from the app's page".into(),
            ));
        }
        Ok(())
    }

    /// `_webacp/push/test {endpoint?}` → `{sent, failed}`, answered when the
    /// push services have (`crate::push`).
    fn push_test(&mut self, id: Option<Value>, params: Value) {
        let Some(id) = id else { return };
        if let Err((code, text)) = self.has_browser() {
            return self.reply_error(&id, code, &text);
        }
        let (app, browser) = match (self.own_app(), self.info.key.clone()) {
            (Ok(app), Some(browser)) => (app, browser),
            (Err((code, text)), _) => return self.reply_error(&id, code, &text),
            (_, None) => {
                return self.reply_error(&id, POLICY_DENIED, "This connection has no browser key");
            }
        };
        let cfg = self.cfg.clone();
        let late = self.late_tx.clone();
        tokio::spawn(async move {
            let message = crate::push::message(&cfg, "test", app.origin.as_deref());
            let outcome = cfg
                .push
                .test(&cfg.home, &app.name, &browser, &params, message)
                .await;
            let _ = late.send((id, outcome));
        });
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
                    self.unlist_page();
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
        // A program key's channel is always encrypted (§2.10).
        if self.cfg.require_e2e || self.program.is_some() {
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
        // A program key: the device holds its grant already (no `grant` in
        // the offer); the offer, signed with the key, is its use.
        if outcome.is_ok()
            && let Some(program) = &self.program
        {
            match crate::account::program_still_allowed(&self.cfg.home, program) {
                Ok(()) => {
                    // Its first use is told once, as its making was (§2.10).
                    if let Some(first) =
                        crate::account::note_program_use(&self.cfg.home, &program.key)
                    {
                        crate::status::notify_desktop(
                            "webacp",
                            &crate::account::first_use_notice(&first),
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
                    self.unlist_page();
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

        if method.starts_with("_webacp/") {
            self.list_page();
        }
        if method == "_webacp/push/test" {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            self.push_test(id, params);
            return;
        }
        if method == "_webacp/speak" {
            // Reading aloud is the page's (0.7): a page that still asks uses its own voice.
            if let Some(id) = id {
                self.reply_error(
                    &id,
                    AGENT_UNAVAILABLE,
                    "This computer no longer reads aloud: the page does",
                );
            }
            return;
        }
        if method == "_webacp/update" {
            self.update(id);
            return;
        }
        if method == "_webacp/speech/transcribe" || method == "_webacp/speech/install" {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            self.speech_job(&method, id, params);
            return;
        }
        if method.starts_with("_webacp/") {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            let outcome = if method.starts_with("_webacp/voice/") {
                self.voice(&method, &params).await
            } else {
                self.local(&method, &params).await
            };
            if let Some(id) = &id {
                match &outcome {
                    Ok(result) => self.reply(id, result.clone()),
                    Err((code, text)) => self.reply_error(id, *code, text),
                }
            }
            for line in std::mem::take(&mut self.after_reply) {
                self.run_said(line);
            }
            return;
        }

        // Voice messages become words before the agent sees the prompt.
        if method == "session/prompt"
            && self.run.is_some()
            && let Some(params) = message.get_mut("params").and_then(Value::as_object_mut)
        {
            self.voice_messages(params).await;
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

    /// `_webacp/*` methods, answered by the device.
    /// Whether this channel's page may still be here: its pairing, or the
    /// owner's permission for its key, not revoked or ended.
    fn still_allowed(&self) -> Result<(), String> {
        let key = self.info.key.as_deref().unwrap_or_default();
        if let Some(program) = &self.program {
            return crate::account::program_still_allowed(&self.cfg.home, program);
        }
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
    /// the browsers and program keys it let in. Only for a page this device
    /// trusts: paired, or admitted as the owner; a program key may list them
    /// and revoke itself.
    async fn account_method(&mut self, method: &str, params: &Value) -> Result<Value, Refusal> {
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
            "_webacp/account/keys/add" => return self.add_program_key(params).await,
            "_webacp/account/revoke" => {
                may_revoke(self.program.as_ref(), params)?;
                let gone = if let Some(key) = params["key"].as_str() {
                    if !webacp_proto::auth::valid_key(key) {
                        return Err((INVALID_PARAMS, "`key` is not a browser key".into()));
                    }
                    account::revoke_key(home, key).map_err(|e| (POLICY_DENIED, e.to_string()))?
                } else if let Some(before) = params["before"].as_u64() {
                    account::revoke_before(home, before)
                        .map_err(|e| (POLICY_DENIED, e.to_string()))?
                } else {
                    return Err((
                        INVALID_PARAMS,
                        "Say which `key` to revoke, or `before` when (Unix ms)".into(),
                    ));
                };
                self.unregister_programs(gone);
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
            .map(|g| {
                let mut entry = json!({
                    "key": g.key, "origin": g.origin, "label": g.label, "issued": g.issued, "expires": g.expires,
                    "firstUsed": g.first_used, "lastUsed": g.last_used,
                    "this": self.info.key.as_deref() == Some(g.key.as_str()),
                    "kind": g.kind,
                });
                if g.kind == account::Kind::Program {
                    entry["name"] = json!(g.name);
                }
                entry
            })
            .collect();
        Ok(
            json!({ "owner": owner.owner, "since": owner.since, "grants": grants, "revokedBefore": home.revoked().unwrap_or_default().before }),
        )
    }

    /// `_webacp/account/keys/add {name, grant}` → `{key, name, origin,
    /// issued, expires}` (§2.10): a key for a program of the owner's, made
    /// from this page with a fresh wallet signature.
    async fn add_program_key(&mut self, params: &Value) -> Result<Value, Refusal> {
        let origin = may_add_keys(
            &self.info,
            self.program.is_some(),
            self.admitted.is_some(),
            self.e2e.is_some(),
        )?;
        let name = params["name"]
            .as_str()
            .ok_or((INVALID_PARAMS, "`name` is required".to_string()))?;
        let length = crate::account::clean_label(name).chars().count();
        if length == 0 || length > crate::account::MAX_PROGRAM_NAME {
            return Err((
                INVALID_PARAMS,
                format!(
                    "Give the key a name of 1 to {} characters",
                    crate::account::MAX_PROGRAM_NAME
                ),
            ));
        }
        let grant = params.get("grant").filter(|g| g.is_object()).ok_or((
            INVALID_PARAMS,
            "`grant: {message, signature}` is required".to_string(),
        ))?;
        let registry = crate::pairing::Registry {
            relay: &self.cfg.relay,
            identity: &self.cfg.identity,
            device_name: &self.cfg.name,
        };
        let made = crate::account::add_program_key(
            &self.cfg.home,
            &self.cfg.sub3,
            &self.cfg.device,
            &origin,
            name,
            grant,
            &registry,
        )
        .await
        .map_err(|reason| (POLICY_DENIED, reason))?;
        tracing::info!(channel = self.channel(), origin = %made.origin, name = %made.name, "made a key for programs");
        crate::status::notify_desktop(
            "webacp",
            &format!(
                "{} made a key for programs: {}. Revoke: webacp revoke {}",
                made.origin,
                crate::account::clean_label(&made.name),
                &made.key[..8]
            ),
        );
        Ok(json!({
            "key": made.key, "name": made.name, "origin": made.origin,
            "issued": made.issued, "expires": made.expires,
        }))
    }

    /// Remove the program keys among `gone` from the relay too, in the
    /// background: this device refuses them already.
    fn unregister_programs(&self, gone: Vec<Grant>) {
        let keys: Vec<String> = gone
            .into_iter()
            .filter(|g| g.kind == crate::account::Kind::Program)
            .map(|g| g.key)
            .collect();
        if keys.is_empty() {
            return;
        }
        let cfg = self.cfg.clone();
        tokio::spawn(async move {
            use crate::account::Registry as _;
            let registry = crate::pairing::Registry {
                relay: &cfg.relay,
                identity: &cfg.identity,
                device_name: &cfg.name,
            };
            for key in keys {
                if let Err(e) = registry.unregister(&key).await {
                    tracing::warn!(
                        "could not remove a revoked program key from the relay (this computer refuses it anyway): {e:#}"
                    );
                }
            }
        });
    }

    /// `_webacp/manage/terminal/*` (§16.6): open, input, resize, close.
    fn terminal(&mut self, action: &str, origin: &str, params: &Value) -> Result<Value, Refusal> {
        let dim = |name: &str, default: u16| {
            params[name]
                .as_u64()
                .map_or(default, |v| v.min(u16::MAX as u64) as u16)
        };
        if action == "open" {
            if self.terms.len() >= crate::terminal::MAX_PER_PAGE {
                return Err((
                    POLICY_DENIED,
                    format!(
                        "At most {} terminals at once",
                        crate::terminal::MAX_PER_PAGE
                    ),
                ));
            }
            self.next_term += 1;
            let id = format!("t{}", self.next_term);
            let term = crate::terminal::open(
                &self.cfg,
                &id,
                dim("cols", 100),
                dim("rows", 30),
                self.push_tx.clone(),
            )
            .map_err(|e| (POLICY_DENIED, format!("{e:#}")))?;
            self.terms.insert(id.clone(), term);
            crate::manage::record(&self.cfg, origin, "opened a terminal", "on this computer");
            return Ok(json!({ "term": id }));
        }
        let id = params["term"].as_str().unwrap_or_default().to_string();
        let term = self
            .terms
            .get_mut(&id)
            .ok_or((INVALID_PARAMS, "No such terminal".to_string()))?;
        match action {
            "input" => {
                let data = params["data"]
                    .as_str()
                    .ok_or((INVALID_PARAMS, "`data` is required".to_string()))?;
                term.input(data)
                    .map_err(|e| (POLICY_DENIED, e.to_string()))?;
            }
            "resize" => term
                .resize(dim("cols", 100), dim("rows", 30))
                .map_err(|e| (POLICY_DENIED, e.to_string()))?,
            "close" => {
                self.terms.remove(&id);
                crate::manage::record(&self.cfg, origin, "closed a terminal", "on this computer");
            }
            _ => {
                return Err((
                    METHOD_NOT_FOUND,
                    format!("Unknown method _webacp/manage/terminal/{action}"),
                ));
            }
        }
        Ok(json!({}))
    }

    /// Whether this page may manage the computer (§16): a management site,
    /// encrypted end to end, paired or signed in as the owner; never a
    /// program key.
    fn may_manage(&self) -> bool {
        manage_allowed(
            &self.info,
            self.program.is_some(),
            self.admitted.is_some(),
            self.e2e.is_some(),
            &crate::manage::manager_origins(&self.cfg),
        )
    }

    async fn local(&mut self, method: &str, params: &Value) -> Result<Value, Refusal> {
        if method == "_webacp/account" || method.starts_with("_webacp/account/") {
            return self.account_method(method, params).await;
        }
        if method == "_webacp/manage" || method.starts_with("_webacp/manage/") {
            if !self.may_manage() {
                let sites = crate::manage::manager_origins(&self.cfg).join(", ");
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
            return crate::manage::handle(&self.cfg, &origin, method, params).await;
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
            // This browser's push subscription for the app (`crate::push`).
            "_webacp/push/subscribe" | "_webacp/push/unsubscribe" => {
                self.has_browser()?;
                let app = self.own_app()?.name;
                let browser = self.info.key.as_deref().ok_or((
                    POLICY_DENIED,
                    "This connection has no browser key".to_string(),
                ))?;
                let (push, home) = (&self.cfg.push, &self.cfg.home);
                if method == "_webacp/push/subscribe" {
                    push.subscribe(home, &app, browser, params)
                } else {
                    push.unsubscribe(home, &app, browser, params)
                }
            }
            "_webacp/workspace" => self.open_workspace(),
            // The app's own rules and files for its folder (`workspace::app`).
            // The app writes a text file of its own folder (`workspace::app::write`, 0.8).
            "_webacp/workspace/write" => {
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                crate::workspace::app::write(&dir, params).map_err(|e| (INVALID_PARAMS, e))
            }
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
                let named =
                    crate::workspace::rename(&dir, params).map_err(|e| (INVALID_PARAMS, e))?;
                if let (Some((app, ..)), Some(session)) = (self.app(), named["sessionId"].as_str())
                {
                    let _ = self.cfg.lot.changes.send(crate::run::Change {
                        app,
                        session: session.into(),
                        what: "title",
                    });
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
            // Open a file the agent named, inside the shared folders: the
            // page shows pictures and text, downloads the rest.
            "_webacp/file/read" => self.read_file(params),
            _ => Err((METHOD_NOT_FOUND, format!("Unknown webacp method {method}"))),
        }
    }

    /// `_webacp/info`.
    fn info_answer(&self) -> Value {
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
            "lockRoots": self.cfg.lock_roots,
            // This page may install agents, sign them in, set keys (§16).
            "manage": self.may_manage(),
            "autoUpdate": self.cfg.auto_update,
            "running": self.with_run(|run| run.summary()),
            "parked": self.info.key.as_deref().map(|key| self.cfg.lot.list(key)).unwrap_or_default(),
            "limits": {
                "agents": self.cfg.max_agents, "runningAgents": self.cfg.running.count(),
                "parkSeconds": self.cfg.lot.grace().as_secs(), "maxParked": self.cfg.lot.max(),
                "terminals": crate::run::MAX_TERMINALS, "queued": crate::run::MAX_QUEUED,
            },
            // Speech on this computer (§18): what is installed.
            "speech": { "engine": "webacp-speech", "languages": self.cfg.speech.languages(),
                        // Voice calls (§3.8.1): the page sends its microphone, 16 kHz.
                        "call": { "rate": crate::call::silero::RATE } },
            "workspace": self.workspace(),
            "memory": self.cfg.memory.as_ref().map(|m| json!({
                "updating": m.updating().is_some_and(|dir| Some(dir) == self.workspace()),
            })),
            // Pages can make keys for programs (`_webacp/account/keys/add`, §2.10).
            "programKeys": true,
            // What this device can do beyond what its version says.
            "features": features(self.cfg.tasks.enabled),
        });
        // On a program key's channel: which key it is.
        if let Some(g) = &self.program {
            info["program"] = json!({ "origin": g.origin, "name": g.name, "expires": g.expires });
        }
        info
    }

    /// `_webacp/file/read {path, preview?}` → `{path, name, mime, size, modified, text?|base64?}`:
    /// a file the agent named, inside the shared folders (or this app's own),
    /// for the page to show or download. Read-only; nothing outside them, and
    /// never a file that holds secrets ([`sensitive`]).
    ///
    /// With `offset` (and `length`), a part of it instead, of any size file:
    /// `{path, name, mime, size, modified, offset, base64}` with at most
    /// [`MAX_RANGE`] bytes from `offset` (none past the end). Pages play and
    /// seek audio and video, and page through large files, this way
    /// (PROTOCOL.md §3.12).
    fn read_file(&self, params: &Value) -> Result<Value, Refusal> {
        let (file, meta) = self.shared_file(params)?;
        let name = file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mime = mime_of(&file);
        let size = meta.len();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let cannot = |e: std::io::Error| {
            (
                INVALID_PARAMS,
                format!("cannot read {}: {e}", file.display()),
            )
        };
        let mut out =
            json!({ "path": file, "name": name, "mime": mime, "size": size, "modified": modified });
        use base64::Engine as _;
        if let Some(offset) = params.get("offset") {
            let offset = offset
                .as_u64()
                .ok_or((INVALID_PARAMS, "`offset` is not a whole number".into()))?;
            let length = match params.get("length") {
                None | Some(Value::Null) => MAX_RANGE,
                Some(v) => v
                    .as_u64()
                    .ok_or((INVALID_PARAMS, "`length` is not a whole number".into()))?
                    .min(MAX_RANGE),
            };
            let length = length.min(size.saturating_sub(offset));
            let mut data = vec![0u8; length as usize];
            if length > 0 {
                use std::io::{Read as _, Seek as _};
                let mut f = std::fs::File::open(&file).map_err(cannot)?;
                f.seek(std::io::SeekFrom::Start(offset)).map_err(cannot)?;
                // A file that shrank since: what is there.
                let mut got = 0;
                while got < data.len() {
                    match f.read(&mut data[got..]).map_err(cannot)? {
                        0 => break,
                        n => got += n,
                    }
                }
                data.truncate(got);
            }
            out["offset"] = json!(offset);
            out["base64"] = json!(base64::engine::general_purpose::STANDARD.encode(&data));
            return Ok(out);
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
        let data = std::fs::read(&file).map_err(cannot)?;
        if mime.starts_with("text/") || mime == "application/json" {
            out["text"] = json!(String::from_utf8_lossy(&data));
        } else {
            out["base64"] = json!(base64::engine::general_purpose::STANDARD.encode(&data));
        }
        Ok(out)
    }

    /// The file `params.path` names (relative to the conversation's folder,
    /// from the home folder with `~/`, or absolute), resolved: a file inside a shared folder or this app's own,
    /// and not one that holds secrets.
    fn shared_file(&self, params: &Value) -> Result<(PathBuf, std::fs::Metadata), Refusal> {
        let raw = params
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if raw.is_empty() {
            return Err((INVALID_PARAMS, "`path` is empty".into()));
        }
        let path = match raw
            .strip_prefix("~")
            .filter(|r| r.is_empty() || r.starts_with(['/', '\\']))
        {
            // From the home folder (`~/Applications/…`).
            Some(rest) => crate::home::home_dir()
                .ok_or((
                    INVALID_PARAMS,
                    "this computer has no home folder".to_string(),
                ))?
                .join(rest.trim_start_matches(['/', '\\'])),
            None if Path::new(raw).is_absolute() => PathBuf::from(raw),
            None => self.cwd.clone().unwrap_or_default().join(raw),
        };
        let file = path
            .canonicalize()
            .map_err(|_| (INVALID_PARAMS, format!("{}: no such file", path.display())))?;
        let workspace = self.workspace();
        let in_workspace = workspace.as_ref().is_some_and(|w| file.starts_with(w));
        let Some(root) = self
            .cfg
            .roots()
            .into_iter()
            .chain(workspace.clone())
            .filter(|root| file.starts_with(root))
            .max_by_key(|root| root.components().count())
        else {
            return Err((
                INVALID_PARAMS,
                format!(
                    "{} is not inside a folder this computer shares",
                    file.display()
                ),
            ));
        };
        // webacp's own settings and keys, wherever the shared folders are.
        let own = self
            .cfg
            .home
            .dir()
            .canonicalize()
            .is_ok_and(|home| file.starts_with(home));
        if (own && !in_workspace) || sensitive(file.strip_prefix(&root).unwrap_or(&file)) {
            return Err((
                POLICY_DENIED,
                format!(
                    "{} may hold passwords or keys: webacp does not send it to pages",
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
        Ok((file, meta))
    }

    /// `_webacp/update` → `{updated, version}`: the latest release, now
    /// (then `up` restarts into it and the page reconnects). Refused while
    /// agents of other pages run.
    /// Speech requests that take a while, answered from the background:
    /// `_webacp/speech/transcribe {data, lang?}` → `{text, lang}`;
    /// `_webacp/speech/install {langs}` → `{installed}`, with
    /// `_webacp/speech/progress` on the way.
    fn speech_job(&mut self, method: &str, id: Option<Value>, params: Value) {
        let speech = self.cfg.speech.clone();
        let late = self.late_tx.clone();
        let push = self.push_tx.clone();
        let transcribe = method == "_webacp/speech/transcribe";
        tokio::spawn(async move {
            let outcome = if transcribe {
                let data = params.get("data").and_then(Value::as_str).unwrap_or("");
                let lang = params.get("lang").and_then(Value::as_str);
                speech
                    .transcribe(data, lang)
                    .await
                    .map(|(text, lang)| json!({ "text": text, "lang": lang }))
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
            let outcome = match crate::update::update_now(&cfg).await {
                Ok(Some(version)) => Ok(json!({ "updated": true, "version": version })),
                Ok(None) => Ok(json!({ "updated": false, "version": env!("CARGO_PKG_VERSION") })),
                Err(error) => Err((AGENT_UNAVAILABLE, format!("Could not update: {error:#}"))),
            };
            let _ = late.send((id, outcome));
        });
    }

    /// Voice messages for an agent that does not take audio: each `audio`
    /// block is saved as a file and becomes a note asking the agent to
    /// transcribe it on this computer (`crate::voice`).
    /// Voice messages for an agent that does not take audio: heard on this
    /// computer when it has speech recognition (§18.5) and the recording
    /// is WAV, the page told the words (`_webacp/voice/transcript`);
    /// otherwise saved as a file for the agent to deal with (0.7).
    async fn voice_messages(&mut self, params: &mut Map<String, Value>) {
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
            let data = block
                .get("data")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mime = block
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("audio/wav")
                .to_string();
            let wav = matches!(
                mime.split(';').next().unwrap_or("").trim(),
                "audio/wav" | "audio/x-wav" | "audio/wave"
            );
            if wav && !self.cfg.speech.languages().is_empty() {
                match self.cfg.speech.transcribe(&data, None).await {
                    Ok((text, lang)) => {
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
            let text = match crate::voice::save_voice(&data, &mime) {
                Ok((_, note)) => note,
                Err(error) => {
                    format!("[The person sent a voice message, but it could not be saved: {error}]")
                }
            };
            *block = json!({ "type": "text", "text": text });
        }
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
        // Only an agent of this page's own app (by its exact origin).
        let scope = self.scope().ok_or((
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
        let app = self.app().map(|(name, ..)| name).zip(self.scope());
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

    /// `_webacp/voice/*` (§3.8.1).
    async fn voice(&mut self, method: &str, params: &Value) -> Result<Value, Refusal> {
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
                        self.call = Some(crate::call::Call::new(session, self.channel(), params));
                    }
                }
                self.call_effects(effects);
                // Its models loaded now, not at the first words.
                self.cfg
                    .speech
                    .warm(params.get("lang").and_then(Value::as_str))
                    .await;
                return Ok(json!({ "rate": crate::call::silero::RATE, "encoding": "s16le" }));
            }
            "_webacp/voice/hear" => {
                // Audio after the call ended (on its way meanwhile): nothing to hear it.
                let Some(call) = self.call.as_mut() else {
                    return Ok(json!({}));
                };
                call.hear(params).map_err(|e| (INVALID_PARAMS, e))?
            }
            "_webacp/voice/tap" => self.call.as_mut().ok_or_else(no_call)?.tap(),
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
    fn call_effects(&mut self, effects: Vec<crate::call::Effect>) {
        use crate::call::Effect;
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
                            Ok((text, lang)) => json!({ "turn": turn, "text": text, "lang": lang }),
                            Err(error) => json!({ "turn": turn, "error": error }),
                        };
                        let _ = push.send((crate::call::WORDS.into(), words));
                    });
                }
            }
        }
    }

    /// A call's turn goes to the agent as this page's prompt: it waits its
    /// turn like any other (`crate::run::Live`), is recorded, and the other
    /// pages on the agent see it. `hidden`: the device's own words, for the
    /// agent only.
    fn call_prompt(&mut self, id: String, mut message: Value, hidden: Vec<Value>) {
        if let Some(prompt) = message
            .pointer_mut("/params/prompt")
            .and_then(Value::as_array_mut)
        {
            prompt.extend(hidden);
        }
        self.own_prompts.insert(id.clone());
        let passed = match &self.run {
            Some(attached) => attached
                .live
                .pass(attached.terminal, message, None)
                .map(|()| attached.live.waits(attached.terminal, &json!(id))),
            None => Err(crate::run::no_agent()),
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
    fn run_said(&mut self, line: String) {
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
    fn end_call(&mut self, reason: &str) {
        if let Some(mut call) = self.call.take() {
            tracing::info!(channel = self.channel(), "voice call ended: {reason}");
            let effects = call.hangup();
            self.call_effects(effects);
            self.notify_page("_webacp/voice/ended", json!({ "reason": reason }));
        }
    }

    /// Speech for the call, said in order by one task of this channel's.
    fn speak(&mut self, job: Speak) {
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

/// `_webacp/info.features`: what this device can do beyond what its
/// version says, one name each. A capability added later is one more
/// entry here (pages look a name up, in no order).
fn features(tasks: bool) -> Vec<&'static str> {
    // Several pages on one agent (`docs/PROTOCOL.md` §3.13).
    let mut features = vec!["terminals"];
    // Scheduled tasks (§3.14), unless this computer's owner turned them off.
    if tasks {
        features.push("tasks");
    }
    // Web Push from the device (§3.15).
    features.push("push");
    features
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
    fn the_device_says_what_else_it_does() {
        assert_eq!(features(true), ["terminals", "tasks", "push"]);
        assert_eq!(features(false), ["terminals", "push"]);
    }

    #[test]
    fn pages_are_told_by_app_and_counted_by_browser() {
        let pages = Pages::default();
        let mut desk = pages.watch(1, "a.example", Some("key-desk"));
        let mut tab = pages.watch(2, "a.example", Some("key-desk"));
        let mut other = pages.watch(3, "b.example", Some("key-b"));
        let _program = pages.watch(4, "program-bot", None);
        pages.notify("a.example", "_webacp/tasks/changed", &json!({ "id": "t" }));
        for page in [&mut desk, &mut tab] {
            let (method, params) = page.try_recv().unwrap();
            assert_eq!(
                (method.as_str(), params),
                ("_webacp/tasks/changed", json!({ "id": "t" }))
            );
        }
        assert!(other.try_recv().is_err(), "another app's page is not told");
        assert_eq!(
            pages.browsers("a.example"),
            HashSet::from(["key-desk".to_string()])
        );
        assert!(pages.browsers("program-bot").is_empty());
        pages.close(1);
        assert_eq!(
            pages.browsers("a.example").len(),
            1,
            "its other tab is still here"
        );
        pages.close(2);
        assert!(pages.browsers("a.example").is_empty());
        pages.notify("a.example", "x", &Value::Null);
        assert!(tab.try_recv().is_err());
    }

    #[test]
    fn file_types_by_extension() {
        assert_eq!(mime_of(Path::new("a.png")), "image/png");
        assert_eq!(mime_of(Path::new("report.PDF")), "application/pdf");
        assert_eq!(mime_of(Path::new("notes.md")), "text/markdown");
        assert_eq!(mime_of(Path::new("x.rs")), "text/plain");
        assert_eq!(mime_of(Path::new("blob.bin")), "application/octet-stream");
        assert_eq!(mime_of(Path::new("clip.MP4")), "video/mp4");
        assert_eq!(mime_of(Path::new("talk.m4a")), "audio/mp4");
    }

    #[test]
    fn files_with_secrets_are_never_sent() {
        for path in [
            ".env",
            "app/.env.local",
            "prod.env",
            ".ssh/config",
            "home/.ssh/known_hosts",
            "id_rsa",
            "keys/id_ed25519.pub",
            "certs/server.pem",
            "tls/site.KEY",
            "store.p12",
            ".aws/credentials",
            "credentials",
            "repo/.git/config",
            "secrets.json",
            ".netrc",
            "vault.kdbx",
            "auth.json",
        ] {
            assert!(sensitive(Path::new(path)), "{path} should be refused");
        }
        for path in [
            "README.md",
            ".env.example",
            "config/.env.sample",
            "src/environment.ts",
            "report.pdf",
            "keyboard.png",
            "notes/keys.md",
            "monkey.json",
            ".github/workflows/ci.yml",
            ".gitignore",
            "photos/id_card.jpg",
        ] {
            assert!(!sensitive(Path::new(path)), "{path} should be allowed");
        }
    }

    fn info(origin: Option<&str>, account: Option<&str>) -> proto::ChannelInfo {
        proto::ChannelInfo {
            channel: 1,
            origin: origin.map(str::to_owned),
            key: Some("K".repeat(43)),
            account: account.map(str::to_owned),
        }
    }

    fn program_key(origin: &str) -> Grant {
        Grant {
            key: "K".repeat(43),
            origin: origin.into(),
            owner: "0xab".into(),
            issued: 1,
            expires: u64::MAX,
            label: String::new(),
            kind: crate::account::Kind::Program,
            name: "nightly build".into(),
            first_used: 0,
            last_used: 0,
        }
    }

    #[test]
    fn a_program_key_is_the_app_of_its_origin() {
        let origin = "https://notes.example.com";
        let page = app_of(&info(Some(origin), None), None, || unreachable!());
        let program = program_key(origin);
        let as_program = app_of(&info(None, None), Some(&program), || unreachable!());
        // The same folder, origin and name as the page of that origin.
        assert_eq!(as_program, page);
        assert_eq!(
            as_program,
            Some((
                "notes.example.com".into(),
                Some(origin.into()),
                origin.into()
            ))
        );
        // A program paired by code, as before: its own folder, by its name.
        assert_eq!(
            app_of(&info(None, None), None, || Some("billing".into())),
            Some(("program-billing".into(), None, "billing".into()))
        );
    }

    #[test]
    fn a_program_key_never_manages() {
        let managers = vec!["https://webacp.dev".to_string()];
        // Made from the management site itself (the grant's origin is
        // https://webacp.dev), encrypted: still no. The channel's origin is
        // the relay's `Origin`, none for a program key.
        assert!(!manage_allowed(
            &info(None, None),
            true,
            false,
            true,
            &managers
        ));
        // Even if the relay claimed the management site's origin for it.
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), None),
            true,
            false,
            true,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), Some("0xab")),
            true,
            true,
            true,
            &managers
        ));
        // The management site's own page, paired or admitted, encrypted: yes, as before.
        assert!(manage_allowed(
            &info(Some("https://webacp.dev"), None),
            false,
            false,
            true,
            &managers
        ));
        assert!(manage_allowed(
            &info(Some("https://webacp.dev"), Some("0xab")),
            false,
            true,
            true,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), Some("0xab")),
            false,
            false,
            true,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://webacp.dev"), None),
            false,
            false,
            false,
            &managers
        ));
        assert!(!manage_allowed(
            &info(Some("https://other.example"), None),
            false,
            false,
            true,
            &managers
        ));
        // A program paired by code, as before: no.
        assert!(!manage_allowed(
            &info(None, None),
            false,
            false,
            true,
            &managers
        ));
    }

    #[test]
    fn who_may_make_program_keys() {
        let origin = "https://app.example";
        // A paired page, or one admitted as the owner, encrypted.
        assert_eq!(
            may_add_keys(&info(Some(origin), None), false, false, true).unwrap(),
            origin
        );
        assert_eq!(
            may_add_keys(&info(Some(origin), Some("0xab")), false, true, true).unwrap(),
            origin
        );
        // Not a program key, whatever it claims; not a program paired by code.
        assert!(may_add_keys(&info(None, None), true, false, true).is_err());
        assert!(may_add_keys(&info(Some(origin), None), true, false, true).is_err());
        assert!(may_add_keys(&info(None, None), false, false, true).is_err());
        // Not in plaintext; not an account's page before the owner's permission.
        assert!(may_add_keys(&info(Some(origin), None), false, false, false).is_err());
        assert!(may_add_keys(&info(Some(origin), Some("0xab")), false, false, true).is_err());
    }

    #[test]
    fn a_program_key_revokes_only_itself() {
        let own = program_key("https://app.example");
        assert!(may_revoke(Some(&own), &json!({ "key": own.key })).is_ok());
        assert!(may_revoke(Some(&own), &json!({ "key": "B".repeat(43) })).is_err());
        assert!(may_revoke(Some(&own), &json!({ "before": 5 })).is_err());
        // Pages: as before.
        assert!(may_revoke(None, &json!({ "key": "B".repeat(43) })).is_ok());
        assert!(may_revoke(None, &json!({ "before": 5 })).is_ok());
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
            let base =
                std::env::temp_dir().join(format!("webacp-ch-{name}-{}", std::process::id()));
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
                env: crate::shell_env::ShellEnv {
                    path: std::env::var_os("PATH").unwrap_or_default(),
                    extra: Vec::new(),
                },
                // Agents `<name>` and `<name>-2`, played by the test.
                agents: vec![
                    Device::agent_spec(name),
                    Device::agent_spec(&format!("{name}-2")),
                ],
                mcp: crate::mcp::Hub::detached(),
                max_agents: 4,
                running: Arc::new(crate::run::Running::new()),
                lot: Arc::new(lot),
                status: crate::status::Status::default(),
                require_e2e: false,
                auto_update: false,
                restart: tokio::sync::Notify::new(),
                apps_dir: base.join("apps"),
                memory: None,
                sub3: crate::account::Sub3::production(),
                revoked: tokio::sync::broadcast::channel(16).0,
                jobs: crate::manage::Jobs::default(),
                // No language installed, in a folder of its own.
                speech: crate::speech::Speech::new(&base.join("data"), Default::default()),
                // Tasks on, in UTC; pushes go nowhere.
                tasks: crate::workspace::tasks::Tasks::new(&Default::default()),
                push: crate::push::Push::fake(&[]).0,
                pages: Pages::default(),
            });
            Device { cfg, base }
        }

        /// Pair one more browser key, for `origin`.
        pub fn pair(&self, key: &str, origin: &str) {
            let mut pairings = self.cfg.home.pairings().unwrap();
            pairings.push(crate::home::Pairing {
                key: key.into(),
                origin: Some(origin.into()),
                name: "A".into(),
                created: 1,
            });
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
            let origin = if key == "other" {
                "https://b.example"
            } else {
                ORIGIN
            };
            self.connect_as(channel, key, origin, None)
        }

        /// A page of `origin` with browser key `key` connects as channel
        /// `channel`; `account`: as that sub3 account instead of a pairing.
        pub fn connect_as(
            &self,
            channel: u32,
            key: &str,
            origin: &str,
            account: Option<&str>,
        ) -> Page {
            let info = proto::ChannelInfo {
                channel,
                origin: Some(origin.into()),
                key: Some(key.into()),
                account: account.map(str::to_owned),
            };
            let (tx, rx) = mpsc::unbounded_channel();
            Page {
                channel,
                handle: Some(spawn(self.cfg.clone(), info, None, tx)),
                out: rx,
                next: 100,
            }
        }

        /// A page of `origin` with a browser key of its own (from `seed`),
        /// paired unless it comes in as `account`, that agreed on end-to-end
        /// keys with the device.
        pub async fn sealed(
            &self,
            channel: u32,
            seed: u8,
            origin: &str,
            account: Option<&str>,
        ) -> Sealed {
            use ed25519_dalek::{Signer as _, SigningKey};
            use webacp_proto::auth;
            let browser = SigningKey::from_bytes(&[seed; 32]);
            let key = auth::b64(&browser.verifying_key().to_bytes());
            if account.is_none() {
                self.pair(&key, origin);
            }
            let mut page = self.connect_as(channel, &key, origin, account);
            let x = crate::e2e::tests::Page::new();
            let sig = auth::b64(
                &browser
                    .sign(auth::e2e_offer_text(&self.cfg.device, &x.public).as_bytes())
                    .to_bytes(),
            );
            page.send(json!({ "jsonrpc": "2.0", "method": "_webacp/e2e/offer", "params": { "pub": x.public, "sig": sig } }));
            let accept = page.recv().await;
            assert_eq!(accept["method"], "_webacp/e2e/accept", "{accept}");
            let session = x.finish(&accept["params"]);
            Sealed { page, session, key }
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

    /// A page that encrypts end to end.
    pub struct Sealed {
        pub page: Page,
        pub session: crate::e2e::Session,
        pub key: String,
    }

    impl Sealed {
        pub fn send(&mut self, message: Value) {
            let sealed = self.session.seal(&message.to_string());
            self.page.send(serde_json::from_str(&sealed).unwrap());
        }

        /// Send request `method` with a fresh id; the id.
        pub fn request(&mut self, method: &str, params: Value) -> u64 {
            self.page.next += 1;
            let id = self.page.next;
            self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
            id
        }

        /// The next message, opened.
        pub async fn recv(&mut self) -> Value {
            let sealed = self.page.recv().await;
            assert_eq!(
                sealed["method"], "_webacp/e2e",
                "nothing in clear: {sealed}"
            );
            serde_json::from_str(&self.session.open(&sealed["params"]).unwrap()).unwrap()
        }

        /// The answer to request `id`, skipping what came before.
        pub async fn answer(&mut self, id: u64) -> Value {
            loop {
                let message = self.recv().await;
                if message.get("method").is_none() && message["id"] == id {
                    return message;
                }
            }
        }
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
            self.handle
                .as_ref()
                .expect("connected")
                .send(&message.to_string());
        }

        /// Send request `method` with a fresh id; the id.
        pub fn request(&mut self, method: &str, params: Value) -> u64 {
            self.next += 1;
            self.send(
                json!({ "jsonrpc": "2.0", "id": self.next, "method": method, "params": params }),
            );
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
    pub async fn started(
        device: &Device,
        page: &mut Page,
        agent: &str,
        session: &str,
    ) -> scripted::Agent {
        let waiting = scripted::expect(agent);
        let id = page.request("_webacp/workspace", json!({}));
        let (workspace, _) = page.answer(id).await;
        let id = page.request(
            "initialize",
            json!({ "protocolVersion": 1, "clientCapabilities": {},
            "_meta": { "webacp": { "agent": agent } } }),
        );
        let mut played = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .unwrap()
            .unwrap();
        let init = played.next().await;
        assert_eq!(init["method"], "initialize");
        played.say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } } }));
        page.answer(id).await;
        let id = page.request(
            "session/new",
            json!({ "cwd": workspace["result"]["path"], "mcpServers": [] }),
        );
        let new = played.next().await;
        assert_eq!(new["method"], "session/new");
        played.say(
            json!({ "jsonrpc": "2.0", "id": new["id"], "result": { "sessionId": session,
            "modes": { "currentModeId": "default", "availableModes": [] } } }),
        );
        page.answer(id).await;
        let _ = device;
        played
    }
}

/// [`harness::started`], for a page that encrypts end to end.
#[cfg(all(test, unix))]
pub async fn started_sealed(
    page: &mut harness::Sealed,
    agent: &str,
    session: &str,
) -> crate::run::scripted::Agent {
    let waiting = crate::run::scripted::expect(agent);
    let id = page.request("_webacp/workspace", json!({}));
    let workspace = page.answer(id).await;
    let id = page.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {},
        "_meta": { "webacp": { "agent": agent } } }),
    );
    let mut played = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .unwrap()
        .unwrap();
    let init = played.next().await;
    played.say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } } }));
    page.answer(id).await;
    let id = page.request(
        "session/new",
        json!({ "cwd": workspace["result"]["path"], "mcpServers": [] }),
    );
    let new = played.next().await;
    played.say(json!({ "jsonrpc": "2.0", "id": new["id"], "result": { "sessionId": session } }));
    page.answer(id).await;
    played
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

        let log = |trace: &mut Vec<String>, who: &str, line: String| {
            trace.push(format!("{who} {}", device.mask(&line)))
        };
        a.send(json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/tools/register", "params": {
            "tools": [{ "name": "ui_render", "inputSchema": { "type": "object" } }], "instructions": "Draw." } }));
        let line = a.recv_raw().await;
        log(&mut trace, "A<", line);
        a.send(json!({ "jsonrpc": "2.0", "id": 2, "method": "_webacp/workspace", "params": {} }));
        let line = a.recv_raw().await;
        let folder = serde_json::from_str::<Value>(&line).unwrap()["result"]["path"]
            .as_str()
            .unwrap()
            .to_string();
        log(&mut trace, "A<", line);
        a.send(json!({ "jsonrpc": "2.0", "id": 3, "method": "initialize", "params": { "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": true } }, "clientInfo": { "name": "t", "version": "1" },
            "_meta": { "webacp": { "agent": "trace" } } } }));
        let mut agent = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .unwrap()
            .unwrap();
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
        let (answer, _cancel) =
            device
                .cfg
                .mcp
                .agent_calls(1, "ui_render", json!({ "html": "<b>hi</b>" }));
        let call = a.recv_raw().await;
        log(&mut trace, "A<", call.clone());
        let call: Value = serde_json::from_str(&call).unwrap();
        a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [{ "type": "text", "text": "drawn" }] } }));
        let got = tokio::time::timeout(Duration::from_secs(5), answer)
            .await
            .unwrap()
            .unwrap();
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
        assert!(
            agent.heard.recv().await.is_none(),
            "the agent's input closed"
        );

        // The record of the conversation.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let record =
            std::fs::read_to_string(Path::new(&folder).join(".webacp/conversations/s1.jsonl"))
                .unwrap();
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
                Some("session/prompt") => {
                    items.push(json!({ "prompt": words(&m["params"]["prompt"]) }))
                }
                Some("_webacp/turn_started") if notices => {
                    items.push(json!({ "prompt": words(&m["params"]["prompt"]) }))
                }
                Some("_webacp/turn_ended") if notices => {
                    items.push(json!({ "end": m["params"]["stopReason"] }))
                }
                Some("session/update") => {
                    let u = &m["params"]["update"];
                    match u["sessionUpdate"].as_str() {
                        Some(kind @ ("agent_message_chunk" | "agent_thought_chunk")) => {
                            let text = u["content"]["text"].as_str().unwrap_or_default();
                            match items.last_mut() {
                                Some(last) if last.get(kind).is_some() => {
                                    last[kind] =
                                        json!(format!("{}{text}", last[kind].as_str().unwrap()));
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
                None if m["result"]["stopReason"].is_string() => {
                    items.push(json!({ "end": m["result"]["stopReason"] }))
                }
                _ => {}
            }
        }
        items
    }

    /// The next message from the agent's side, past the device's own notices.
    async fn next_from_agent(page: &mut Page) -> Value {
        loop {
            let message = page.recv().await;
            if !message["method"]
                .as_str()
                .is_some_and(|m| m.starts_with("_webacp/"))
            {
                return message;
            }
        }
    }

    /// Attach page `page` to session s1; the answer's result.
    async fn attach(page: &mut Page, label: &str) -> Value {
        let id = page.request(
            "_webacp/attach",
            json!({ "sessionId": "s1", "label": label }),
        );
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
        assert_eq!(
            terminals["params"]["terminals"].as_array().unwrap().len(),
            2
        );
        (a, b, played)
    }

    #[tokio::test]
    async fn every_page_on_the_agent_hears_it() {
        let device = Device::new("fanout");
        let (mut a, mut b, played) = two(&device, "fanout").await;
        let mut c = device.connect(3, "k3");
        let r = attach(&mut c, "laptop").await;
        assert_eq!(r["terminal"], 3);
        assert_eq!(
            r["terminals"],
            json!([
            { "terminal": 1, "label": "" }, { "terminal": 2, "label": "phone" }, { "terminal": 3, "label": "laptop" }])
        );
        assert_eq!(r["run"]["sessions"], json!(["s1"]));
        assert_eq!(r["initialize"]["agentCapabilities"]["loadSession"], true);
        assert_eq!(
            r["session"]["sessionId"], "s1",
            "the agent's answer to session/new"
        );
        assert_eq!(
            (r["turn"].clone(), r["queue"].clone()),
            (Value::Null, json!([]))
        );
        assert_eq!(r["record"], json!({ "sessionId": "s1", "lines": 0 }));
        assert_eq!(r["following"], 0);
        assert_eq!(
            device.cfg.running.count(),
            1,
            "one agent, however many pages"
        );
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
        assert_eq!(
            refused["error"]["code"], AGENT_UNAVAILABLE,
            "as if nothing ran: {refused}"
        );
        let id = other.request("_webacp/queue/remove", json!({ "id": "q1" }));
        assert_eq!(other.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
        // A page of the app asking for a session nobody runs: the same answer.
        let mut b = device.connect(3, "k2");
        let id = b.request("_webacp/attach", json!({ "sessionId": "nope" }));
        assert_eq!(b.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
        played.say(chunk("agent_message_chunk", "only for a.example"));
        assert_eq!(
            next_from_agent(&mut a).await["params"]["update"]["content"]["text"],
            "only for a.example"
        );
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
        assert_eq!(
            (lot.len(), device.cfg.running.count()),
            (0, 1),
            "taken up again"
        );
        assert_eq!(r["turn"]["from"]["terminal"], 1);
        assert_eq!(r["record"]["lines"], 1, "the prompt");
        assert_eq!(r["following"], 1);
        let tail = b.recv().await;
        assert_eq!(
            tail["params"]["update"]["content"]["text"], "Here is a plan",
            "the words not recorded yet"
        );
        played.say(ends(&prompt["id"], "end_turn"));
        let (ended, _) = b.notice("_webacp/turn_ended").await;
        assert_eq!(
            (
                ended["params"]["stopReason"].clone(),
                ended["params"]["mine"].clone()
            ),
            (json!("end_turn"), json!(false))
        );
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
            update(
                json!({ "sessionUpdate": "available_commands_update", "availableCommands": [{ "name": "plan" }] }),
            ),
            chunk("agent_thought_chunk", "Let me "),
            chunk("agent_thought_chunk", "think."),
            chunk("agent_message_chunk", "Here "),
            chunk("agent_message_chunk", "is "),
            update(
                json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Write plan.md", "status": "pending", "rawInput": {} }),
            ),
            update(
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawInput": { "path": "plan.md" } }),
            ),
            update(
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawInput": { "path": "plan.md", "text": "Mon: run" } }),
            ),
            json!("permission"),
            update(
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "written" } }] }),
            ),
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
        let pid = a.request(
            "session/prompt",
            json!({ "sessionId": "s1", "prompt": blocks }),
        );
        let mut seen_by_a = vec![
            json!({ "jsonrpc": "2.0", "id": pid, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": blocks } }),
        ];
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
                    assert_eq!(
                        next_from_agent(&mut a).await["method"],
                        "session/request_permission"
                    );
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
            let id = b.request(
                "_webacp/conversations/read",
                json!({ "sessionId": "s1", "limit": lines }),
            );
            let (read, _) = b.answer(id).await;
            record = read["result"]["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["msg"].clone())
                .collect();
            assert_eq!(record.len() as u64, lines);
        }
        let mut b_all = record.clone();
        b_all.extend(b_got.iter().cloned());
        assert_eq!(
            shown(&b_all, true),
            shown(&seen_by_a, false),
            "attached before step {at}: {b_all:#?}"
        );
        // The agent's commands (not in the record) reach it either way.
        assert!(
            b_got
                .iter()
                .chain(record.iter())
                .any(|m| m["params"]["update"]["sessionUpdate"] == "available_commands_update")
                || at == 0,
            "before step {at}"
        );
        // So does the permission request, while it is open (step 8 is the request).
        let asked = b_got
            .iter()
            .any(|m| m["method"] == "session/request_permission");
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
            let mut seen_by_a = vec![
                json!({ "jsonrpc": "2.0", "id": pid, "method": "session/prompt", "params": says("Go") }),
            ];
            let prompt = played.next().await;
            let lines: Vec<Value> = script()
                .into_iter()
                .filter(|l| !l.is_string())
                .chain(std::iter::once(ends(&prompt["id"], "end_turn")))
                .collect();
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
            let id = b.request(
                "_webacp/conversations/read",
                json!({ "sessionId": "s1", "limit": lines.max(1) }),
            );
            let (read, _) = b.answer(id).await;
            let mut b_all: Vec<Value> = read["result"]["entries"]
                .as_array()
                .unwrap()
                .iter()
                .take(lines as usize)
                .map(|e| e["msg"].clone())
                .collect();
            b_all.extend(b_got);
            assert_eq!(
                shown(&b_all, true),
                shown(&seen_by_a, false),
                "round {round}"
            );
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
        assert_eq!(
            (
                started["params"]["from"]["terminal"].clone(),
                started["params"]["mine"].clone()
            ),
            (json!(1), json!(false))
        );
        let turn1 = started["params"]["turn"].clone();
        let (mine, _) = a.notice("_webacp/turn_started").await;
        assert_eq!(
            (
                mine["params"]["mine"].clone(),
                mine["params"]["turn"].clone()
            ),
            (json!(true), turn1.clone())
        );

        let p2 = b.request("session/prompt", says("second"));
        let (queue, _) = a.notice("_webacp/queue").await;
        let item = &queue["params"]["items"][0];
        assert_eq!(
            (
                item["id"].clone(),
                item["from"]["label"].clone(),
                item["mine"].clone()
            ),
            (json!("q1"), json!("phone"), json!(false))
        );
        assert_eq!(words(&item["prompt"]), "second");
        assert!(
            item.get("request").is_none(),
            "only the sender learns its request id"
        );
        let (queue, _) = b.notice("_webacp/queue").await;
        assert_eq!(
            (
                queue["params"]["items"][0]["mine"].clone(),
                queue["params"]["items"][0]["request"].clone()
            ),
            (json!(true), json!(p2))
        );
        // The page that started the turn sends again: it waits too.
        let p3 = a.request("session/prompt", says("third"));
        let (queue, _) = b.notice("_webacp/queue").await;
        assert_eq!(queue["params"]["items"].as_array().unwrap().len(), 2);
        assert!(played.quiet(200).await, "one turn at a time");

        played.say(ends(&first["id"], "end_turn"));
        let (r1, _) = a.answer(p1).await;
        assert_eq!(r1["result"]["stopReason"], "end_turn");
        let (ended, _) = b.notice("_webacp/turn_ended").await;
        assert_eq!(
            (
                ended["params"]["turn"].clone(),
                ended["params"]["stopReason"].clone()
            ),
            (turn1, json!("end_turn"))
        );
        let second = played.next().await;
        assert_eq!(
            words(&second["params"]["prompt"]),
            "second",
            "first come, first served"
        );
        let (started, _) = b.notice("_webacp/turn_started").await;
        assert_eq!(
            (
                started["params"]["queued"].clone(),
                started["params"]["mine"].clone()
            ),
            (json!("q1"), json!(true))
        );
        assert!(played.quiet(100).await);
        played.say(ends(&second["id"], "max_tokens"));
        let (r2, _) = b.answer(p2).await;
        assert_eq!(
            r2["result"]["stopReason"], "max_tokens",
            "each sender hears how its turn ended"
        );
        let third = played.next().await;
        assert_eq!(words(&third["params"]["prompt"]), "third");
        played.say(ends(&third["id"], "end_turn"));
        assert_eq!(a.answer(p3).await.0["result"]["stopReason"], "end_turn");

        // The record holds them in the order they ran.
        let folder = device
            .base
            .join("apps/a.example/.webacp/conversations/s1.jsonl");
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
        assert_eq!(
            taken["result"],
            json!({ "stopReason": "cancelled", "_meta": { "webacp": { "removed": true } } })
        );
        let id = a.request("_webacp/queue/remove", json!({ "id": "q1" }));
        assert_eq!(
            a.answer(id).await.0["error"]["code"],
            INVALID_PARAMS,
            "gone already"
        );
        // A permission is open when B wants its prompt to go now.
        played.say(permission(0));
        next_from_agent(&mut a).await;
        next_from_agent(&mut b).await;
        let id = b.request("_webacp/queue/send_now", json!({ "id": "q2" }));
        assert_eq!(b.answer(id).await.0["result"], json!({ "next": true }));
        assert_eq!(
            played.next().await,
            json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } })
        );
        assert_eq!(
            played.next().await,
            json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "cancelled" } } })
        );
        let (closed, _) = a.notice("_webacp/answered").await;
        assert_eq!(
            (
                closed["params"]["id"].clone(),
                closed["params"]["from"].clone()
            ),
            (json!(0), Value::Null)
        );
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
        assert_eq!(
            played.next().await,
            cancel,
            "the device's mark is taken off"
        );
        played.say(ends(&first["id"], "cancelled"));
        let second = played.next().await;
        assert_eq!(
            words(&second["params"]["prompt"]),
            "second",
            "cancelling does not empty the queue"
        );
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
        assert_eq!(
            played.next().await,
            json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "x": 1 } } })
        );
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
        assert_eq!(
            played.next().await["result"]["outcome"]["optionId"],
            "allow"
        );
        assert!(played.quiet(200).await, "the later answer is dropped");
        let (closed, _) = a.notice("_webacp/answered").await;
        assert_eq!(
            closed["params"],
            json!({ "id": 0, "from": { "terminal": 2, "label": "phone" },
            "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } })
        );
        assert!(
            a.quiet(100).await && b.quiet(50).await,
            "no error for the late answer, nothing to the one that answered"
        );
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
        assert_eq!(
            a.notice("_webacp/answered").await.0["params"]["from"]["terminal"],
            3
        );
        assert_eq!(
            b.notice("_webacp/answered").await.0["params"]["from"]["terminal"],
            3
        );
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
        let names: Vec<Value> = device
            .cfg
            .mcp
            .tools_of(1)
            .iter()
            .map(|t| t["name"].clone())
            .collect();
        assert_eq!(
            names,
            [json!("ui_render"), json!("only_a"), json!("only_b")],
            "the run's tools: every page's"
        );
        b.request("session/prompt", says("Draw it"));
        played.next().await;
        a.notice("_webacp/turn_started").await;
        b.notice("_webacp/turn_started").await;

        // B sent the prompt: B runs the tool; A sees what it did.
        let (answer, _cancel) =
            device
                .cfg
                .mcp
                .agent_calls(1, "ui_render", json!({ "html": "<b>hi</b>" }));
        let call = b.recv().await;
        assert_eq!(
            (call["method"].clone(), call["params"]["name"].clone()),
            (json!("_webacp/tools/call"), json!("ui_render"))
        );
        b.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [{ "type": "text", "text": "drawn" }] } }));
        let got = tokio::time::timeout(Duration::from_secs(5), answer)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.unwrap()["content"][0]["text"], "drawn");
        let mirror = a.recv().await;
        assert_eq!(
            mirror,
            json!({ "jsonrpc": "2.0", "method": "_webacp/tools/called", "params": {
            "name": "ui_render", "arguments": { "html": "<b>hi</b>" }, "from": { "terminal": 2, "label": "phone" },
            "result": { "content": [{ "type": "text", "text": "drawn" }] } } })
        );
        assert!(b.quiet(100).await, "not to the page that ran it");

        // A tool only A offers: A runs it.
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "only_a", json!({}));
        let call = a.recv().await;
        a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [] } }));
        assert!(
            tokio::time::timeout(Duration::from_secs(5), answer)
                .await
                .unwrap()
                .unwrap()
                .is_ok()
        );
        assert_eq!(b.recv().await["params"]["from"]["terminal"], 1);
        // A tool no page offers.
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "nobody", json!({}));
        let got = tokio::time::timeout(Duration::from_secs(5), answer)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.unwrap_err(), "no page on this agent offers `nobody`");
        // B goes mid-turn: A runs the next call.
        b.close();
        a.notice("_webacp/terminals").await;
        let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "ui_render", json!({}));
        let call = a.recv().await;
        assert_eq!(call["method"], "_webacp/tools/call");
        a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [] } }));
        assert!(
            tokio::time::timeout(Duration::from_secs(5), answer)
                .await
                .unwrap()
                .unwrap()
                .is_ok()
        );
        // B's tool went with it.
        let names: Vec<Value> = device
            .cfg
            .mcp
            .tools_of(1)
            .iter()
            .map(|t| t["name"].clone())
            .collect();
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

        let (answer, _cancel) =
            device
                .cfg
                .mcp
                .agent_calls(1, "ask_user", json!({ "q": "Which day?" }));
        let on_a = a.recv().await;
        let on_b = b.recv().await;
        assert_eq!(
            (
                on_a["params"]["name"].clone(),
                on_b["params"]["name"].clone()
            ),
            (json!("ask_user"), json!("ask_user"))
        );
        // The person answers on B, the page that did not send the prompt.
        b.send(json!({ "jsonrpc": "2.0", "id": on_b["id"], "result": { "content": [{ "type": "text", "text": "Monday" }] } }));
        let got = tokio::time::timeout(Duration::from_secs(5), answer)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.unwrap()["content"][0]["text"], "Monday");
        // A closes its form and shows the answer (the two come in either order).
        let mut told = [a.recv().await, a.recv().await];
        told.sort_by_key(|m| m["method"].as_str().unwrap_or_default().to_string());
        assert_eq!(
            told[0],
            json!({ "jsonrpc": "2.0", "method": "_webacp/tools/called", "params": {
            "name": "ask_user", "arguments": { "q": "Which day?" }, "from": { "terminal": 2, "label": "phone" },
            "result": { "content": [{ "type": "text", "text": "Monday" }] } } })
        );
        assert_eq!(
            told[1],
            json!({ "jsonrpc": "2.0", "method": "_webacp/tools/cancel", "params": { "id": on_a["id"] } })
        );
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
        let got = tokio::time::timeout(Duration::from_secs(5), answer)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.unwrap_err(), "cancelled by the agent");
        assert!(a.quiet(100).await, "no result to show");
    }

    #[tokio::test]
    async fn stop_leaves_the_agent_to_the_other_pages() {
        let device = Device::new("stop");
        let (mut a, mut b, mut played) = two(&device, "stop").await;
        let id = b.request("_webacp/stop", json!({}));
        assert_eq!(
            b.answer(id).await.0["result"],
            json!({ "stopped": true, "ended": false })
        );
        assert_eq!(
            a.notice("_webacp/terminals").await.0["params"]["terminals"],
            json!([{ "terminal": 1, "label": "" }])
        );
        a.request("session/prompt", says("still here?"));
        assert!(words(&played.next().await["params"]["prompt"]).ends_with("still here?"));
        let id = a.request("_webacp/stop", json!({}));
        assert_eq!(a.answer(id).await.0["result"], json!({ "stopped": true }));
        let closed = tokio::time::timeout(Duration::from_secs(5), played.heard.recv())
            .await
            .unwrap();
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
        let heard = tokio::time::timeout(Duration::from_secs(5), played.heard.recv())
            .await
            .unwrap();
        assert!(
            heard.is_none(),
            "it never reached the agent, whose input closed: {heard:?}"
        );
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
        assert_eq!(
            changed,
            json!({ "jsonrpc": "2.0", "method": "_webacp/conversations/changed",
            "params": { "sessions": [{ "sessionId": "s1", "what": ["prompt"] }] } })
        );
        played.say(ends(&prompt["id"], "end_turn"));
        a.answer(p).await;
        assert_eq!(
            c.recv().await["params"]["sessions"][0]["what"],
            json!(["turn"])
        );
        let id = a.request(
            "_webacp/conversations/rename",
            json!({ "sessionId": "s1", "title": "Week" }),
        );
        a.answer(id).await;
        assert_eq!(
            c.recv().await["params"]["sessions"][0]["what"],
            json!(["title"])
        );
        assert!(
            other.quiet(300).await && quiet.quiet(50).await && a.quiet(50).await,
            "only this app's pages that asked"
        );
    }

    /// A page cannot take another page's answers by sending, itself, the id
    /// the device would give the other page's request.
    #[tokio::test]
    async fn a_page_cannot_take_the_id_the_device_gives_another_pages_request() {
        let device = Device::new("ids2");
        let (mut a, mut b, mut played) = two(&device, "ids2").await;
        let mode = |id: Value, m: &str| json!({ "jsonrpc": "2.0", "id": id, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": m } });
        a.send(mode(json!(900), "a"));
        a.send(mode(json!("webacp:t2:900"), "a2"));
        b.send(mode(json!(900), "b"));
        let ids: Vec<Value> = vec![
            played.next().await["id"].clone(),
            played.next().await["id"].clone(),
            played.next().await["id"].clone(),
        ];
        assert_eq!(
            ids,
            [json!(900), json!("webacp:t2:900"), json!("webacp:t2:900:1")]
        );
        for (id, m) in [
            (json!("webacp:t2:900:1"), "b"),
            (json!("webacp:t2:900"), "a2"),
            (json!(900), "a"),
        ] {
            played.say(json!({ "jsonrpc": "2.0", "id": id, "result": { "mode": m } }));
        }
        assert_eq!(b.answer(900).await.0["result"]["mode"], "b");
        let (answer, before) = a.answer(900).await;
        assert_eq!(answer["result"]["mode"], "a");
        assert_eq!(
            before,
            [json!({ "jsonrpc": "2.0", "id": "webacp:t2:900", "result": { "mode": "a2" } })]
        );
        assert!(b.quiet(100).await, "nothing of A's for B");
    }

    #[tokio::test]
    async fn two_pages_may_use_the_same_request_ids() {
        let device = Device::new("ids");
        let (mut a, mut b, mut played) = two(&device, "ids").await;
        a.send(json!({ "jsonrpc": "2.0", "id": 900, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": "a" } }));
        b.send(json!({ "jsonrpc": "2.0", "id": 900, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": "b" } }));
        let first = played.next().await;
        let second = played.next().await;
        assert_eq!(
            (first["id"].clone(), second["id"].clone()),
            (json!(900), json!("webacp:t2:900"))
        );
        played.say(json!({ "jsonrpc": "2.0", "id": second["id"], "result": { "mode": "b" } }));
        played.say(json!({ "jsonrpc": "2.0", "id": 900, "result": { "mode": "a" } }));
        assert_eq!(
            b.answer(900).await.0,
            json!({ "jsonrpc": "2.0", "id": 900, "result": { "mode": "b" } })
        );
        assert_eq!(a.answer(900).await.0["result"]["mode"], "a");
        assert!(
            a.quiet(100).await && b.quiet(50).await,
            "each answer to its own page only"
        );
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
            let sig = auth::b64(
                &browser
                    .sign(auth::e2e_offer_text(&device.cfg.device, &x.public).as_bytes())
                    .to_bytes(),
            );
            page.send(json!({ "jsonrpc": "2.0", "method": "_webacp/e2e/offer", "params": { "pub": x.public, "sig": sig } }));
            let accept = page.recv().await;
            let session = x.finish(&accept["params"]);
            pages.push((page, session));
        }
        async fn ask(page: &mut Page, session: &mut crate::e2e::Session, message: Value) -> Value {
            page.send(serde_json::from_str(&session.seal(&message.to_string())).unwrap());
            loop {
                let sealed = page.recv().await;
                let opened: Value =
                    serde_json::from_str(&session.open(&sealed["params"]).unwrap()).unwrap();
                if opened["id"] == message["id"] {
                    return opened;
                }
            }
        }
        let waiting = crate::run::scripted::expect("e2e");
        let (a, sa) = &mut pages[0];
        let folder = ask(
            a,
            sa,
            json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/workspace" }),
        )
        .await["result"]["path"]
            .clone();
        a.send(serde_json::from_str(&sa.seal(&json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize", "params": { "protocolVersion": 1, "_meta": { "webacp": { "agent": "e2e" } } } }).to_string())).unwrap());
        let mut played = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .unwrap()
            .unwrap();
        let init = played.next().await;
        played
            .say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1 } }));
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
            assert!(
                !sealed.to_string().contains("secret"),
                "the relay sees no plaintext"
            );
            frames.push(sealed["params"]["c"].clone());
        }
        assert_ne!(
            frames[0], frames[1],
            "sealed for each page with its own keys"
        );
    }

    #[tokio::test]
    async fn a_revoked_page_is_let_go_at_once() {
        let device = Device::new("revoke");
        let (mut a, mut b, played) = two(&device, "revoke").await;
        device.revoke("k2");
        let frame = tokio::time::timeout(Duration::from_secs(5), b.out.recv())
            .await
            .unwrap()
            .unwrap();
        let (channel, payload) = proto::decode(&frame).unwrap();
        assert_eq!(channel, proto::CONTROL);
        assert!(
            payload.contains("\"channel\":2") && payload.contains("revoked"),
            "{payload}"
        );
        assert_eq!(
            a.notice("_webacp/terminals").await.0["params"]["terminals"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        played.say(chunk("agent_message_chunk", "after"));
        next_from_agent(&mut a).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(200), b.out.recv())
                .await
                .map_or(true, |f| f.is_none())
        );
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
        assert_eq!(
            b.notice("_webacp/agent_exited").await.0["params"]["agent"],
            "exit"
        );
        assert_eq!(
            a.notice("_webacp/agent_exited").await.0["params"]["agent"],
            "exit"
        );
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
        assert!(
            pages
                .iter()
                .all(|(_, answer)| answer.get("result").is_some())
        );
        assert_eq!(last["error"]["code"], POLICY_DENIED, "{last}");
    }

    #[tokio::test]
    async fn the_info_says_what_the_device_can_do() {
        let device = Device::new("info");
        let mut a = device.connect(1, "k1");
        let id = a.request("_webacp/info", json!({}));
        let (info, _) = a.answer(id).await;
        let features: Vec<&str> = info["result"]["features"]
            .as_array()
            .expect("a list")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(features.contains(&"terminals"), "{features:?}");
        assert!(
            !features.contains(&"speak-words"),
            "0.3's `_webacp/speak` did not come back with 0.10's speech: {features:?}"
        );
        assert_eq!(
            info["result"]["limits"]["terminals"],
            crate::run::MAX_TERMINALS
        );
        assert_eq!(info["result"]["limits"]["queued"], crate::run::MAX_QUEUED);
        assert_eq!(
            (
                info["result"]["limits"]["parkSeconds"].clone(),
                info["result"]["limits"]["maxParked"].clone()
            ),
            (json!(7200), json!(8))
        );
        assert_eq!(
            (
                info["result"]["speech"].clone(),
                info["result"]["manage"].clone()
            ),
            // 0.10: speech on the computer; none installed here. Voice
            // calls (§3.8.1) take the microphone at 16 kHz.
            (
                json!({ "engine": "webacp-speech", "languages": [], "call": { "rate": 16000 } }),
                json!(false)
            )
        );
    }

    // --- With what 0.5–0.8 added ---

    /// 0.7: the device no longer transcribes; an `audio` block for an agent
    /// that takes none is saved and becomes a note. The other pages see the
    /// prompt as the agent and the record got it, not the recording.
    #[tokio::test]
    async fn a_voice_message_reaches_the_other_pages_as_the_agent_got_it() {
        use base64::Engine as _;
        let device = Device::new("voice");
        let (mut a, mut b, mut played) = two(&device, "voice").await;
        let mut wav = b"RIFF\x24\0\0\0WAVEfmt ".to_vec();
        wav.extend([0u8; 40]);
        let data = base64::engine::general_purpose::STANDARD.encode(&wav);
        let p = a.request("session/prompt", json!({ "sessionId": "s1", "prompt": [{ "type": "audio", "mimeType": "audio/wav", "data": data }] }));
        let got = played.next().await;
        let note = got["params"]["prompt"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .clone();
        assert_eq!(note["type"], "text");
        assert!(
            note["text"]
                .as_str()
                .unwrap()
                .starts_with("[The person sent a voice message"),
            "{note}"
        );
        let (started, _) = b.notice("_webacp/turn_started").await;
        assert_eq!(
            started["params"]["prompt"],
            json!([note]),
            "what the agent got (its rules aside)"
        );
        assert!(
            !started.to_string().contains(&data),
            "no recording to the other pages"
        );
        played.say(ends(&got["id"], "end_turn"));
        a.answer(p).await;
        b.notice("_webacp/turn_ended").await;
        let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1" }));
        let (read, _) = b.answer(id).await;
        assert_eq!(
            read["result"]["entries"][0]["msg"]["params"]["prompt"],
            json!([note]),
            "and the record"
        );
        if let Some(path) = note["text"]
            .as_str()
            .and_then(|t| t.split("saved at ").nth(1))
            .and_then(|t| t.split(" (").next())
        {
            let _ = std::fs::remove_file(path);
        }
    }

    /// A page that does not encrypt does not get, in clear through the
    /// relay, what an encrypting page's agent says.
    #[tokio::test]
    async fn a_page_that_does_not_encrypt_cannot_attach_to_an_encrypted_agent() {
        let device = Device::new("downgrade");
        let mut a = device.sealed(1, 21, ORIGIN, None).await;
        let played = super::started_sealed(&mut a, "downgrade", "s1").await;
        let mut plain = device.connect(2, "k2");
        let id = plain.request("_webacp/attach", json!({ "sessionId": "s1" }));
        assert_eq!(plain.answer(id).await.0["error"]["code"], E2E_REQUIRED);
        let mut b = device.sealed(3, 22, ORIGIN, None).await;
        let id = b.request("_webacp/attach", json!({ "sessionId": "s1" }));
        assert_eq!(b.answer(id).await["result"]["terminal"], 2);
        played.say(chunk("agent_message_chunk", "sealed"));
        for page in [&mut a, &mut b] {
            let heard = loop {
                let m = page.recv().await;
                if m["method"] == "session/update" {
                    break m;
                }
            };
            assert_eq!(heard["params"]["update"]["content"]["text"], "sealed");
        }
        assert!(plain.quiet(200).await);

        // A run started in clear takes encrypting pages; after one, no more pages in clear.
        let device = Device::new("upgrade");
        let mut c = device.connect(1, "k1");
        let _played = started(&device, &mut c, "upgrade", "s1").await;
        let mut d = device.sealed(2, 23, ORIGIN, None).await;
        let id = d.request("_webacp/attach", json!({ "sessionId": "s1" }));
        assert!(d.answer(id).await.get("result").is_some());
        let mut e = device.connect(3, "k3");
        let id = e.request("_webacp/attach", json!({ "sessionId": "s1" }));
        assert_eq!(e.answer(id).await.0["error"]["code"], E2E_REQUIRED);
    }

    /// Two origins can share an app folder's name (`http://x.example` and
    /// `https://http-x.example`, 0.8.0's `dir_name`); a run is attached to
    /// only from the origin that started it.
    #[tokio::test]
    async fn only_pages_of_the_same_origin_attach_not_of_the_same_folder_name() {
        let device = Device::new("scope");
        device.pair("h1", "http://x.example");
        device.pair("h2", "https://http-x.example");
        device.pair("h3", "http://x.example");
        let mut a = device.connect_as(1, "h1", "http://x.example", None);
        let played = started(&device, &mut a, "scope", "s1").await;
        let mut b = device.connect_as(2, "h2", "https://http-x.example", None);
        let id = b.request("_webacp/workspace", json!({}));
        assert!(
            b.answer(id).await.0["result"]["path"]
                .as_str()
                .unwrap()
                .ends_with("/apps/http-x.example"),
            "one folder for both (as in 0.8.0)"
        );
        let id = b.request("_webacp/attach", json!({ "sessionId": "s1" }));
        assert_eq!(
            b.answer(id).await.0["error"]["code"],
            AGENT_UNAVAILABLE,
            "but not its agent"
        );
        let mut c = device.connect_as(3, "h3", "http://x.example", None);
        let id = c.request("_webacp/attach", json!({ "sessionId": "s1" }));
        assert!(c.answer(id).await.0.get("result").is_some());
        played.say(chunk("agent_message_chunk", "x"));
        assert!(b.quiet(200).await);
    }

    /// A page revoked while it is on a shared agent: its waiting prompts are
    /// dropped, its turn is cancelled, the other pages go on.
    #[tokio::test]
    async fn a_revoked_page_takes_back_what_it_asked_and_the_others_go_on() {
        let device = Device::new("revokeq");
        let (mut a, mut b, mut played) = two(&device, "revokeq").await;
        b.request("session/prompt", says("from b"));
        let first = played.next().await;
        a.request("session/prompt", says("from a"));
        b.request("session/prompt", says("b again"));
        loop {
            let (queue, _) = a.notice("_webacp/queue").await;
            if queue["params"]["items"].as_array().unwrap().len() == 2 {
                break;
            }
        }
        device.revoke("k2");
        assert_eq!(
            played.next().await,
            json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } }),
            "its turn stops"
        );
        let (queue, _) = a.notice("_webacp/queue").await;
        let left: Vec<String> = queue["params"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| words(&i["prompt"]))
            .collect();
        assert_eq!(left, ["from a"], "its waiting prompt is gone");
        assert_eq!(
            a.notice("_webacp/terminals").await.0["params"]["terminals"],
            json!([{ "terminal": 1, "label": "" }])
        );
        played.say(ends(&first["id"], "cancelled"));
        assert_eq!(words(&played.next().await["params"]["prompt"]), "from a");
        assert!(
            played.quiet(200).await,
            "\"b again\" never reaches the agent"
        );
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(5), b.out.recv())
                .await
                .unwrap()
                .unwrap();
            if proto::decode(&frame).unwrap().0 == proto::CONTROL {
                assert!(frame.contains("revoked"), "B is closed: {frame}");
                break;
            }
        }
    }

    /// Since the agent waits two hours by default (`park_minutes`), a run
    /// whose only page was revoked ends instead (0.8.0 parked it).
    #[tokio::test]
    async fn a_revoked_page_alone_on_its_agent_ends_it() {
        let device = Device::new("revokealone");
        let mut a = device.connect(1, "k1");
        let mut played = started(&device, &mut a, "revokealone", "s1").await;
        device.revoke("k1");
        let closed = tokio::time::timeout(Duration::from_secs(5), played.heard.recv())
            .await
            .unwrap();
        assert!(closed.is_none(), "the agent's input closed");
        assert_eq!(device.cfg.lot.len(), 0, "not parked");
    }

    /// A browser the owner let in (§14) attaches under the label of its
    /// grant; revoking that grant lets it go at once and nothing more is
    /// mirrored to it.
    #[tokio::test]
    async fn an_account_page_attaches_under_its_grant_and_is_let_go_when_revoked() {
        use ed25519_dalek::SigningKey;
        let device = Device::new("account");
        let owner = "0x00000000000000000000000000000000000000aa";
        device
            .cfg
            .home
            .save_owner(Some(&crate::account::Owner {
                owner: owner.into(),
                since: 1,
                sub3: "https://sub3.dev".into(),
                token: None,
            }))
            .unwrap();
        let key =
            webacp_proto::auth::b64(&SigningKey::from_bytes(&[31; 32]).verifying_key().to_bytes());
        let now = crate::home::now_ms();
        device
            .cfg
            .home
            .save_grants(&[crate::account::Grant {
                key: key.clone(),
                origin: ORIGIN.into(),
                owner: owner.into(),
                issued: now - 1000,
                expires: now + 3_600_000,
                label: "Lin's phone".into(),
                kind: Default::default(),
                name: String::new(),
                first_used: now,
                last_used: now,
            }])
            .unwrap();
        let mut a = device.connect(1, "k1");
        let played = started(&device, &mut a, "account", "s1").await;
        let mut b = device.sealed(2, 31, ORIGIN, Some(owner)).await;
        assert_eq!(b.key, key);
        let id = b.request("_webacp/attach", json!({ "sessionId": "s1" }));
        let attached = b.answer(id).await;
        assert_eq!(
            attached["result"]["terminals"][1],
            json!({ "terminal": 2, "label": "Lin's phone" }),
            "{attached}"
        );
        assert_eq!(
            a.notice("_webacp/terminals").await.0["params"]["terminals"][1]["label"],
            "Lin's phone"
        );
        crate::account::revoke_key(&device.cfg.home, &key).unwrap();
        let _ = device.cfg.revoked.send(());
        let frame = tokio::time::timeout(Duration::from_secs(5), b.page.out.recv())
            .await
            .unwrap()
            .unwrap();
        let (channel, payload) = proto::decode(&frame).unwrap();
        assert!(
            channel == proto::CONTROL && payload.contains("revoked"),
            "{payload}"
        );
        assert_eq!(
            a.notice("_webacp/terminals").await.0["params"]["terminals"],
            json!([{ "terminal": 1, "label": "" }])
        );
        played.say(chunk("agent_message_chunk", "after"));
        next_from_agent(&mut a).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(200), b.page.out.recv())
                .await
                .map_or(true, |f| f.is_none()),
            "nothing more for B"
        );
    }

    /// 0.5–0.6: managing the computer stays the console's (`may_manage`);
    /// attaching gives a page nothing of it, and the console reaches no
    /// app's agent.
    #[tokio::test]
    async fn attaching_makes_no_page_a_manager_and_the_console_reaches_no_app_agent() {
        let device = Device::new("manage");
        let (_a, mut b, _played) = two(&device, "manage").await;
        for method in [
            "_webacp/manage",
            "_webacp/manage/restart",
            "_webacp/manage/terminal/open",
        ] {
            let id = b.request(method, json!({}));
            assert_eq!(
                b.answer(id).await.0["error"]["code"],
                POLICY_DENIED,
                "{method}"
            );
        }
        let mut console = device.sealed(3, 41, crate::manage::CONSOLE, None).await;
        let id = console.request("_webacp/info", json!({}));
        assert_eq!(console.answer(id).await["result"]["manage"], true);
        let id = console.request("_webacp/attach", json!({ "sessionId": "s1" }));
        assert_eq!(console.answer(id).await["error"]["code"], AGENT_UNAVAILABLE);
        // Its terminals (`_webacp/manage/terminal/*`) are its own, apart from §3.13's.
        let id = console.request(
            "_webacp/manage/terminal/input",
            json!({ "term": "t1", "data": "ls\n" }),
        );
        assert_eq!(
            console.answer(id).await["error"]["code"],
            INVALID_PARAMS,
            "no such terminal"
        );
    }

    /// 0.9: reading a file is per request and per page: an attached page
    /// reads relative to the conversation's folder, in parts, and never a
    /// file that holds secrets, as the page that started the agent does.
    #[tokio::test]
    async fn an_attached_page_reads_files_as_the_page_that_started_the_agent() {
        let device = Device::new("fileread");
        let (mut a, mut b, _played) = two(&device, "fileread").await;
        let folder = device.base.join("apps/a.example");
        std::fs::write(folder.join("notes.md"), "0123456789").unwrap();
        std::fs::write(folder.join(".env"), "TOKEN=x").unwrap();
        for page in [&mut a, &mut b] {
            let id = page.request(
                "_webacp/file/read",
                json!({ "path": "notes.md", "offset": 2, "length": 3 }),
            );
            let (part, _) = page.answer(id).await;
            assert_eq!(
                (
                    part["result"]["offset"].clone(),
                    part["result"]["base64"].clone(),
                    part["result"]["size"].clone()
                ),
                (json!(2), json!("MjM0"), json!(10)),
                "page {}: {part}",
                page.channel
            );
            let id = page.request("_webacp/file/read", json!({ "path": ".env" }));
            assert_eq!(
                page.answer(id).await.0["error"]["code"],
                POLICY_DENIED,
                "page {}",
                page.channel
            );
        }
        // 0.10.4: `~/` is the home folder, for either page alike (nothing
        // of it is shared here).
        let mut from_home = Vec::new();
        for page in [&mut a, &mut b] {
            let id = page.request(
                "_webacp/file/read",
                json!({ "path": format!("~/webacp-no-such-file-{}", std::process::id()) }),
            );
            from_home.push(page.answer(id).await.0["error"].clone());
        }
        assert!(from_home[0]["code"].is_i64(), "{from_home:?}");
        assert_eq!(from_home[0], from_home[1]);
        let mut other = device.connect(3, "other");
        let id = other.request(
            "_webacp/file/read",
            json!({ "path": folder.join("notes.md") }),
        );
        assert_eq!(
            other.answer(id).await.0["error"]["code"],
            INVALID_PARAMS,
            "another app's folder is not shared with it"
        );
    }

    /// 0.8: any page of the app writes its files and sets up its folder;
    /// neither reaches the agent nor its record, whoever is on it.
    #[tokio::test]
    async fn the_apps_files_and_setup_from_any_page_leave_the_agent_alone() {
        let device = Device::new("appfiles");
        let (mut a, mut b, mut played) = two(&device, "appfiles").await;
        let p = a.request("session/prompt", says("go"));
        let prompt = played.next().await;
        b.notice("_webacp/turn_started").await;
        let id = b.request(
            "_webacp/workspace/write",
            json!({ "path": "proposals/plan.md", "content": "{}" }),
        );
        let (written, _) = b.answer(id).await;
        assert_eq!(written["result"]["bytes"], 2, "{written}");
        let id = b.request(
            "_webacp/workspace/setup",
            json!({ "rules": "Plans go in proposals/." }),
        );
        assert!(b.answer(id).await.0.get("result").is_some());
        assert!(played.quiet(200).await, "nothing reaches the agent");
        played.say(chunk("agent_message_chunk", "still here"));
        assert_eq!(
            next_from_agent(&mut a).await["params"]["update"]["content"]["text"],
            "still here"
        );
        assert_eq!(
            next_from_agent(&mut b).await["params"]["update"]["content"]["text"],
            "still here"
        );
        played.say(ends(&prompt["id"], "end_turn"));
        a.answer(p).await;
        let folder = device.base.join("apps/a.example");
        assert_eq!(
            std::fs::read_to_string(folder.join("proposals/plan.md")).unwrap(),
            "{}"
        );
        let record =
            std::fs::read_to_string(folder.join(".webacp/conversations/s1.jsonl")).unwrap();
        assert_eq!(
            record.lines().count(),
            3,
            "the prompt, the words, the end: {record}"
        );
    }

    // --- With what 0.10 added: speech on the computer (§3.8) ---

    /// The next thing webacp asks of the speech program a test plays.
    async fn asked(program: &mut mpsc::UnboundedReceiver<String>) -> Value {
        let line = tokio::time::timeout(Duration::from_secs(5), program.recv())
            .await
            .expect("webacp asked the speech program in time")
            .expect("webacp still talks to the speech program");
        serde_json::from_str(&line).expect("JSON")
    }

    /// 0.10: a page has text read aloud (`_webacp/speech/say`); the sound
    /// comes back to that page. With several pages on one agent it is still
    /// that page's alone: the others get what the agent says, never what a
    /// page had read aloud, and a stream's name is each page's own.
    #[tokio::test]
    async fn what_a_page_has_read_aloud_only_that_page_hears() {
        use webacp_speech::proto::Event;
        let device = Device::new("aloud");
        let speech = device.cfg.speech.clone();
        let mut program = speech.played("en").await;
        let (mut a, mut b, mut played) = two(&device, "aloud").await;
        let audio = |stream: &str, seq: u64, text: &str| Event::Audio {
            stream: stream.into(),
            seq,
            rate: 24_000,
            pcm: "AAAA".into(),
            text: Some(text.into()),
        };

        // A's turn; A has the reply read aloud as it comes.
        let p = a.request("session/prompt", says("read me the plan"));
        let prompt = played.next().await;
        played.say(chunk("agent_message_chunk", "Here is the plan."));
        let id = a.request(
            "_webacp/speech/say",
            json!({ "stream": "reply", "text": "Here is the plan.", "more": false }),
        );
        let (said, _) = a.answer(id).await;
        assert_eq!(said["result"]["stream"], "reply", "{said}");
        let say = asked(&mut program).await;
        assert_eq!(
            (say["op"].clone(), say["stream"].clone()),
            (json!("say"), json!("1\u{1f}reply")),
            "named after A's connection: {say}"
        );
        speech.program_says(audio("1\u{1f}reply", 0, "Here is the plan."));
        speech.program_says(Event::Done {
            stream: "1\u{1f}reply".into(),
            stopped: false,
        });
        let (heard, _) = a.notice("_webacp/speech/audio").await;
        assert_eq!(
            heard["params"],
            json!({ "stream": "reply", "seq": 0, "rate": 24_000, "data": "AAAA",
                "mimeType": "audio/pcm;encoding=s16le", "text": "Here is the plan." })
        );
        let (done, _) = a.notice("_webacp/speech/done").await;
        assert_eq!(
            done["params"],
            json!({ "stream": "reply", "stopped": false })
        );
        played.say(ends(&prompt["id"], "end_turn"));
        a.answer(p).await;
        // B saw the turn and the words, and nothing of the reading.
        let (_, seen) = b.notice("_webacp/turn_ended").await;
        let methods: Vec<&str> = seen.iter().filter_map(|m| m["method"].as_str()).collect();
        assert_eq!(methods, ["_webacp/turn_started", "session/update"]);
        assert!(b.quiet(200).await);

        // The same stream name on B is B's own.
        let id = b.request(
            "_webacp/speech/say",
            json!({ "stream": "reply", "text": "Mine.", "more": true }),
        );
        b.answer(id).await;
        assert_eq!(asked(&mut program).await["stream"], "2\u{1f}reply");
        speech.program_says(audio("2\u{1f}reply", 0, "Mine."));
        let (heard, _) = b.notice("_webacp/speech/audio").await;
        assert_eq!(heard["params"]["text"], "Mine.");
        // (A hears nothing of it: checked below, after its own `done`.)

        // A stops what it has read aloud: its own, not B's.
        let id = a.request("_webacp/speech/stop", json!({}));
        let (stopped, before) = a.answer(id).await;
        assert!(stopped.get("result").is_some(), "{stopped}");
        assert_eq!(
            before
                .iter()
                .filter_map(|m| m["method"].as_str())
                .collect::<Vec<_>>(),
            ["_webacp/turn_ended"],
            "A's own turn's end, and nothing B had read aloud: {before:?}"
        );
        let stop = asked(&mut program).await;
        assert_eq!(
            (stop["op"].clone(), stop["stream"].clone()),
            (json!("stop"), json!("1\u{1f}*"))
        );

        // A goes: what it was reading stops; B stays on the agent and goes
        // on hearing its own.
        a.close();
        b.notice("_webacp/terminals").await;
        assert_eq!(asked(&mut program).await["stream"], "1\u{1f}*");
        speech.program_says(audio("1\u{1f}reply", 1, "For a page that left."));
        speech.program_says(audio("2\u{1f}reply", 1, "Still mine."));
        let (heard, before) = b.notice("_webacp/speech/audio").await;
        assert_eq!(heard["params"]["text"], "Still mine.");
        assert!(before.is_empty(), "{before:?}");
        assert!(b.quiet(200).await);
        assert!(program.try_recv().is_err(), "nothing of B's was stopped");
    }

    /// A voice call (§3.8.1) on an agent several pages are on: its turns are
    /// turns of the run. The other page sees them as any turn it did not
    /// start (the words heard, not the device's own words to the agent);
    /// the call's words wait behind another page's turn, whose reply is not
    /// read to the caller and which the caller's cut-in does not stop; a
    /// cut-in stops the call's own turn. The speech program is played by
    /// the test, and the words are given as its hearing would give them.
    #[tokio::test]
    async fn a_call_takes_its_turn_among_the_pages_on_an_agent() {
        let device = Device::new("callturn");
        let speech = device.cfg.speech.clone();
        let mut program = speech.played("en").await;
        let (mut a, mut b, mut played) = two(&device, "callturn").await;
        let hears = |turn: u64, text: &str| {
            let words = json!({ "turn": turn, "text": text, "lang": "en" });
            device
                .cfg
                .pages
                .notify("a.example", crate::call::WORDS, &words);
        };
        let text = |words: &str| json!({ "type": "text", "text": words });

        // A calls; B only watches the conversation go on.
        let id = a.request("_webacp/voice/call", json!({ "sessionId": "s1" }));
        let (called, _) = a.answer(id).await;
        assert_eq!(
            called["result"],
            json!({ "rate": 16000, "encoding": "s16le" }),
            "{called}"
        );
        assert_eq!(asked(&mut program).await["op"], "warm");
        let id = b.request("_webacp/voice/hangup", json!({}));
        b.answer(id).await;
        let id = b.request("_webacp/voice/tap", json!({}));
        let (none, _) = b.answer(id).await;
        assert_eq!(
            none["error"]["code"], INVALID_PARAMS,
            "the call is A's alone: {none}"
        );

        // The person says something: the call prompts the agent as A.
        hears(1, "Book a table");
        let (heard, _) = a.notice("_webacp/voice/heard").await;
        let turn = heard["params"]["turn"].as_str().unwrap().to_string();
        let prompt = played.next().await;
        let blocks = prompt["params"]["prompt"].as_array().unwrap();
        assert_eq!(
            blocks[blocks.len() - 2..],
            [text("Book a table"), text(crate::call::PREAMBLE)],
            "the words, then the device's own, without marks"
        );
        // B sees a turn another page started: the words, nothing else.
        let (started, before) = b.notice("_webacp/turn_started").await;
        assert!(before.is_empty(), "{before:?}");
        assert_eq!(
            (
                started["params"]["prompt"].clone(),
                started["params"]["mine"].clone()
            ),
            (json!([text("Book a table")]), json!(false))
        );
        // The reply reaches both pages; it is read aloud to A only.
        played.say(chunk("agent_message_chunk", "For when?"));
        for page in [&mut a, &mut b] {
            let (update, _) = page.notice("session/update").await;
            assert_eq!(update["params"]["update"]["content"]["text"], "For when?");
        }
        let say = asked(&mut program).await;
        assert_eq!(
            (say["op"].clone(), say["text"].clone()),
            (json!("say"), json!("For when?"))
        );
        played.say(ends(&prompt["id"], "end_turn"));
        let (ended, before) = a.notice("_webacp/voice/turn_ended").await;
        assert_eq!(
            (
                ended["params"]["turn"].as_str(),
                ended["params"]["stopReason"].as_str()
            ),
            (Some(turn.as_str()), Some("end_turn"))
        );
        assert!(
            before
                .iter()
                .all(|m| m.get("id").is_none() || m.get("method").is_some()),
            "the answer to the device's own prompt is not the page's: {before:?}"
        );
        let (ended, _) = b.notice("_webacp/turn_ended").await;
        assert_eq!(
            (
                ended["params"]["mine"].clone(),
                ended["params"]["stopReason"].clone()
            ),
            (json!(false), json!("end_turn"))
        );
        assert_eq!(
            asked(&mut program).await["op"],
            "say",
            "the reading is closed"
        );
        assert!(
            b.quiet(100).await,
            "nothing of the call itself reaches the other page"
        );

        // B's turn is under way when the person speaks again: the words
        // wait in the device's queue, as any page's prompt would.
        let pb = b.request("session/prompt", says("from the other page"));
        let theirs = played.next().await;
        a.notice("_webacp/turn_started").await;
        hears(2, "And a taxi");
        a.notice("_webacp/voice/heard").await;
        let (queue, _) = b.notice("_webacp/queue").await;
        assert_eq!(
            queue["params"]["items"][0]["prompt"],
            json!([text("And a taxi")])
        );
        assert!(played.quiet(100).await, "one turn at a time");
        // The other page's reply is not the call's to read aloud, and the
        // person talking on does not stop the other page's turn.
        played.say(chunk("agent_message_chunk", "Their answer."));
        a.notice("session/update").await;
        let id = a.request("_webacp/voice/tap", json!({}));
        a.answer(id).await;
        assert!(played.quiet(150).await, "no cancel of another page's turn");
        assert!(
            tokio::time::timeout(Duration::from_millis(150), program.recv())
                .await
                .is_err(),
            "nor is its reply read to the caller"
        );
        // B's turn ends: the call's words go in, and B sees that turn too.
        played.say(ends(&theirs["id"], "end_turn"));
        b.answer(pb).await;
        let waited = played.next().await;
        let blocks = waited["params"]["prompt"].as_array().unwrap();
        assert_eq!(blocks[0], text("And a taxi"));
        let (started, _) = b.notice("_webacp/turn_started").await;
        assert_eq!(
            (
                started["params"]["prompt"].clone(),
                started["params"]["mine"].clone(),
                started["params"]["queued"].is_string()
            ),
            (json!([text("And a taxi")]), json!(false), true)
        );
        // Now the turn is the call's own: the person cutting in stops it.
        played.say(chunk("agent_message_chunk", "A taxi at"));
        a.notice("session/update").await;
        assert_eq!(asked(&mut program).await["op"], "say");
        let id = a.request("_webacp/voice/tap", json!({}));
        a.answer(id).await;
        let cancel = played.next().await;
        assert_eq!(cancel["method"], "session/cancel", "{cancel}");
        played.say(ends(&waited["id"], "cancelled"));
        let (ended, _) = a.notice("_webacp/voice/turn_ended").await;
        assert_eq!(ended["params"]["stopReason"], "cancelled");

        // The record holds the person's words, not the device's own.
        let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1" }));
        let (read, _) = b.answer(id).await;
        let record = read["result"]["entries"].to_string();
        assert!(record.contains("Book a table") && record.contains("And a taxi"));
        assert!(!record.contains("Voice conversation"), "{record}");

        // A leaves the agent: its call ends; B stays on the agent.
        let id = a.request("_webacp/stop", json!({}));
        let (left, before) = a.answer(id).await;
        assert_eq!(left["result"], json!({ "stopped": true, "ended": false }));
        assert!(
            before.iter().any(|m| m["method"] == "_webacp/voice/ended"),
            "{before:?}"
        );
    }

    /// 0.10: with speech recognition on the computer, a voice message for
    /// an agent that takes no audio becomes its words, and the device tells
    /// the page that sent it (`_webacp/voice/transcript`). That page only:
    /// the other pages see the prompt as the agent and the record got it,
    /// the words in it, not the recording.
    #[tokio::test]
    async fn a_voice_message_heard_here_is_told_to_the_page_that_sent_it() {
        use base64::Engine as _;
        use webacp_speech::proto::Event;
        let device = Device::new("heard");
        let speech = device.cfg.speech.clone();
        let mut program = speech.played("en").await;
        let (mut a, mut b, mut played) = two(&device, "heard").await;
        let mut wav = b"RIFF\x24\0\0\0WAVEfmt ".to_vec();
        wav.extend([0u8; 40]);
        let data = base64::engine::general_purpose::STANDARD.encode(&wav);
        let p = a.request("session/prompt", json!({ "sessionId": "s1", "prompt": [{ "type": "audio", "mimeType": "audio/wav", "data": data }] }));
        let hear = asked(&mut program).await;
        assert_eq!(hear["op"], "transcribe", "{hear}");
        assert!(played.quiet(100).await, "the agent waits for the words");
        speech.program_says(Event::Transcript {
            id: hear["id"].as_u64().unwrap(),
            text: "Book a table".into(),
            lang: Some("en".into()),
        });
        let (told, _) = a.notice("_webacp/voice/transcript").await;
        assert_eq!(
            told["params"],
            json!({ "text": "Book a table", "language": "en" })
        );
        let note = json!({ "type": "text", "text": "[Voice message, transcribed on this computer] Book a table" });
        let got = played.next().await;
        assert_eq!(
            got["params"]["prompt"].as_array().unwrap().last(),
            Some(&note)
        );
        let (started, before) = b.notice("_webacp/turn_started").await;
        assert!(before.is_empty(), "{before:?}");
        assert_eq!(
            started["params"]["prompt"],
            json!([note]),
            "what the agent got (its rules aside)"
        );
        played.say(ends(&got["id"], "end_turn"));
        a.answer(p).await;
        let (_, before) = b.notice("_webacp/turn_ended").await;
        assert!(before.is_empty(), "{before:?}");
        assert!(
            b.quiet(200).await,
            "no transcript for a page that sent none"
        );
        // The record and the conversation's name hold the words.
        let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1" }));
        let (read, _) = b.answer(id).await;
        assert_eq!(
            read["result"]["entries"][0]["msg"]["params"]["prompt"],
            json!([note])
        );
        let id = b.request("_webacp/conversations", json!({}));
        let (list, _) = b.answer(id).await;
        assert_eq!(
            list["result"]["conversations"][0]["title"], "Book a table",
            "{list}"
        );
    }
}
