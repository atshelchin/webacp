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
//! - Permission requests the page leaves unanswered are cancelled after
//!   [`crate::run::PERMISSION_TIMEOUT`].
//! - When the page goes away the run is parked; `_webacp/resume` from the
//!   same browser key takes it back, with what the agent said meanwhile.
//! - A page is told what the device did for its app by itself
//!   (`_webacp/tasks/changed`, `crate::workspace::tasks`): [`Pages`] lists
//!   the pages that are connected.

use std::collections::{HashMap, HashSet};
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
use crate::run::{AgentRun, id_key};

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
pub struct Pages(Mutex<HashMap<u32, Page>>);

struct Page {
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
            Page {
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
        };
        let revoked = cfg.revoked.subscribe();
        state.run_loop(rx, cancels, late, revoked, push).await;
        // Its terminals end with it.
        state.terms.clear();
        if let Some(run) = state.run.take() {
            if run.owner.is_some() && !run.sessions.is_empty() {
                cfg.lot.park(run);
            } else {
                run.shutdown().await;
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
    run: Option<AgentRun>,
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
}

type Refusal = (i64, String);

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

enum RunEvent {
    /// A line from the agent; `None` when it exited.
    Line(Option<String>),
    Call(ToolCall),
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
    ) {
        let mut sweep = tokio::time::interval(Duration::from_secs(10));
        loop {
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
                        Some(run) => tokio::select! {
                            line = run.lines.recv() => RunEvent::Line(line),
                            Some(call) = run.calls.recv() => RunEvent::Call(call),
                        },
                        None => std::future::pending().await,
                    }
                } => match event {
                    RunEvent::Line(Some(line)) => self.on_agent_line(line),
                    RunEvent::Line(None) => self.agent_exited().await,
                    RunEvent::Call(call) => self.call_tool(call),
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
                    self.notify_page(&method, params);
                }
                Some((id, outcome)) = late.recv() => match outcome {
                    Ok(result) => self.reply(&id, result),
                    Err((code, text)) => self.reply_error(&id, code, &text),
                },
                _ = sweep.tick() => {
                    self.expire_permissions();
                    // A program key ends by itself (it expires) with no file
                    // changing to ring `revoked`: look again now and then.
                    if self.program.is_some()
                        && let Err(reason) = self.still_allowed()
                    {
                        tracing::info!(channel = self.channel(), "{reason}");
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

    fn pass_to_agent(&mut self, message: &Value) {
        if let Some(run) = &mut self.run {
            run.send_from_page(message);
        }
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
            && (!self.cfg.require_e2e || self.e2e.is_some())
    }

    /// `_webacp/push/test {endpoint?}` → `{sent, failed}`, answered when the
    /// push services have (`crate::push`).
    fn push_test(&mut self, id: Option<Value>, params: Value) {
        let Some(id) = id else { return };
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
            if let Some(run) = &mut self.run {
                run.pending_permissions.remove(&id_key(&id));
            }
            self.pass_to_agent(&message);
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
            self.voice_messages(params).await;
        }

        let checked = if method == "initialize" {
            self.initialize(&mut message)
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
                    let checked = self.session_setup(params);
                    if checked.is_ok() {
                        self.cwd = params.get("cwd").and_then(Value::as_str).map(PathBuf::from);
                    }
                    if let Ok((workspace, rules)) = &checked
                        && let (Some(id), Some(run)) = (&id, &mut self.run)
                    {
                        // Every session of an app is recorded in its folder, wherever it works.
                        if let Some(dir) = workspace {
                            let load = matches!(method.as_str(), "session/load");
                            let cwd = params.get("cwd").and_then(Value::as_str).map(str::to_owned);
                            run.recorder.setup(
                                id,
                                dir,
                                known.clone(),
                                load,
                                continues.clone(),
                                cwd,
                            );
                        }
                        if let Some(rules) = rules {
                            run.setup_context.insert(id_key(id), rules.clone());
                        }
                        run.setups.insert(id_key(id), known);
                    }
                    checked.map(|_| ())
                }
                ("session/set_mode", Some(params)) => {
                    self.check_mode(params.get("modeId").and_then(Value::as_str))
                }
                ("session/set_config_option", Some(params))
                    if params.get("configId").and_then(Value::as_str) == Some(MODE_CONFIG_ID) =>
                {
                    self.check_mode(params.get("value").and_then(Value::as_str))
                }
                _ => Ok(()),
            }
        };
        match checked {
            Ok(()) => self.pass_to_agent(&message),
            Err((code, text)) => {
                tracing::info!(channel = self.channel(), method, "refused: {text}");
                if let Some(id) = id {
                    self.reply_error(&id, code, &text);
                }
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
            "_webacp/conversations" => match self.workspace() {
                Some(dir) => Ok(crate::workspace::list(&dir)),
                None => Ok(json!({ "conversations": [] })),
            },
            "_webacp/conversations/read" => {
                let dir = self.workspace().ok_or((
                    INVALID_PARAMS,
                    "This app has no folder yet (`_webacp/workspace`)".to_string(),
                ))?;
                crate::workspace::read(&dir, params).map_err(|e| (INVALID_PARAMS, e))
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
                if let Some(run) = &self.run {
                    self.cfg.mcp.set_tools(run.slot, tools.clone());
                    self.cfg
                        .mcp
                        .set_instructions(run.slot, instructions.clone());
                }
                self.tools = tools;
                self.instructions = instructions;
                Ok(json!({ "registered": count }))
            }
            "_webacp/resume" => self.resume(params).await,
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
            "_webacp/stop" => {
                let Some(run) = self.run.take() else {
                    return Ok(json!({ "stopped": false }));
                };
                tracing::info!(
                    channel = self.channel(),
                    run = run.id,
                    "agent stopped by the page"
                );
                self.cfg.status.set_agent(self.channel(), None);
                tokio::spawn(run.shutdown());
                Ok(json!({ "stopped": true }))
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
            "running": self.run.as_ref().map(AgentRun::summary),
            "parked": self.info.key.as_deref().map(|key| self.cfg.lot.list(key)).unwrap_or_default(),
            "limits": { "agents": self.cfg.max_agents, "runningAgents": self.cfg.running.count() },
            // Speech on this computer (§18): what is installed.
            "speech": { "engine": "webacp-speech", "languages": self.cfg.speech.languages() },
            "workspace": self.workspace(),
            "memory": self.cfg.memory.as_ref().map(|m| json!({
                "updating": m.updating().is_some_and(|dir| Some(dir) == self.workspace()),
            })),
            // Pages can make keys for programs (`_webacp/account/keys/add`, §2.10).
            "programKeys": true,
            // What this device does besides (§3.13, §3.14).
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
            .run
            .as_ref()
            .and_then(|run| run.init_result.as_ref())
            .and_then(|init| init.pointer("/agentCapabilities/promptCapabilities/audio"))
            .and_then(Value::as_bool)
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
    async fn resume(&mut self, params: &Value) -> Result<Value, Refusal> {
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
                "No agent of this page is waiting to be resumed (it ended, or more than 5 minutes passed)".to_string(),
            ))?,
        };
        let (run, buffer) = self.cfg.lot.resume(id, &key).await.ok_or((
            AGENT_UNAVAILABLE,
            format!("Run {id} cannot be resumed (it ended, or belongs to another page)"),
        ))?;
        if !self.tools.is_empty() {
            self.cfg.mcp.set_tools(run.slot, self.tools.clone());
            self.cfg
                .mcp
                .set_instructions(run.slot, self.instructions.clone());
        }
        let result = json!({
            "run": run.summary(),
            "initialize": run.init_result,
            "buffered": buffer.len(),
        });
        self.cfg
            .status
            .set_agent(self.channel(), Some(run.spec.id.clone()));
        self.run = Some(run);
        // The answer goes first; the buffered messages right after it.
        self.after_reply = buffer;
        Ok(result)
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
        // agent waiting to be resumed (they end by themselves after 5 min).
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
        let mut run = AgentRun::start(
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
        run.init_id = message.get("id").map(id_key);
        self.cfg
            .status
            .set_agent(self.channel(), Some(run.spec.id.clone()));
        self.run = Some(run);
        Ok(())
    }

    /// Check and adjust a setup request: the app's folder (made if needed),
    /// where the session is recorded wherever it works, and the rules to
    /// tell the agent.
    fn session_setup(
        &self,
        params: &mut Map<String, Value>,
    ) -> Result<(Option<PathBuf>, Option<String>), Refusal> {
        let run = self.run.as_ref().expect("checked by the caller");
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
            Some(mode) => self.check_mode(mode.as_deref())?,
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
        let spec = &self.run.as_ref().expect("checked by the caller").spec;
        match mode {
            Some(mode) if spec.denied_modes.iter().any(|m| m == mode) => Err((
                POLICY_DENIED,
                format!("This device does not allow {} in mode {mode:?}", spec.name),
            )),
            _ => Ok(()),
        }
    }

    fn on_agent_line(&mut self, line: String) {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            tracing::debug!(channel = self.channel(), "agent stdout (not JSON): {line}");
            return;
        };
        let forward = self.run.as_mut().is_some_and(|run| run.observe(&message));
        if forward {
            self.send_to_page(&line);
        }
    }

    async fn agent_exited(&mut self) {
        let Some(mut run) = self.run.take() else {
            return;
        };
        let (code, stderr) = run.exit_report().await;
        tracing::warn!(
            channel = self.channel(),
            run = run.id,
            agent = run.spec.id,
            ?code,
            "agent exited"
        );
        self.cfg.status.set_agent(self.channel(), None);
        self.notify_page(
            "_webacp/agent_exited",
            json!({ "agent": run.spec.id, "code": code, "stderr": stderr }),
        );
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

    fn expire_permissions(&mut self) {
        let Some(run) = &mut self.run else { return };
        for id in run.expire_permissions() {
            self.notify_page("_webacp/permission_expired", json!({ "id": id }));
        }
    }
}

/// `_webacp/info.features`: what this device does besides serving agents.
/// `tasks` is missing when its owner turned scheduled tasks off.
fn features(tasks: bool) -> Vec<&'static str> {
    let mut features = Vec::new();
    if tasks {
        features.push("tasks");
    }
    features.push("push");
    features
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
        assert_eq!(features(true), ["tasks", "push"]);
        assert_eq!(features(false), ["push"]);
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
