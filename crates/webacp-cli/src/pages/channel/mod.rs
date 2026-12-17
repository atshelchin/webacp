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
//!   (and any `additionalDirectories`) must lie inside a configured root;
//!   the page's `mcpServers` are dropped (a stdio server would be a command
//!   run on this machine) and the device's own endpoint for page tools is
//!   put in; the agent's asking mode is set unless the page chose one. Its
//!   `_meta` reaches the agent only as far as it is the device's own
//!   (`webacp`), here and on mode, model and option changes: agents take
//!   settings there that run commands.
//! - A page that encrypted is taken only encrypted: on its channel, and
//!   with its paired key on any later one; a frame that does not open ends
//!   the channel here.
//! - Mode changes into a mode the device denies are refused.
//! - A voice message (an `audio` block in `session/prompt`) for an agent
//!   that does not take audio is saved here as a file, and the block becomes
//!   a note asking the agent to transcribe it (`crate::speech::voice`): pages hear
//!   voice messages themselves, this is for when they could not.
//! - A page has a folder of its own for its data (`_webacp/workspace`,
//!   `crate::workspace`): sessions may open there though it is not shared,
//!   the agent is told the folder's rules, and their conversations are
//!   recorded there.
//! - A voice call (`_webacp/voice/*`, `crate::speech::call`): the page sends what
//!   its microphone hears; the device notices the person's turns, prompts
//!   the agent itself (prompts with the device's own ids, whose answers the
//!   page does not get) and reads the reply aloud.
//! - Permission requests the page leaves unanswered are cancelled after
//!   [`crate::agents::run::PERMISSION_TIMEOUT`].
//! - When the page goes away the run is parked; `_webacp/resume` from the
//!   same browser key takes it back, with what the agent said meanwhile.
//! - A page is told what the device did for its app by itself
//!   (`_webacp/tasks/changed`, `crate::workspace::tasks`): [`Pages`] lists
//!   the pages that are connected.
//! - Other pages of the same app may attach to the run (`_webacp/attach`):
//!   the run is shared, prompts wait their turn, the first answer to the
//!   agent's requests counts (`crate::agents::run::Live`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};
use webacp_proto as proto;

use crate::agents::MODE_CONFIG_ID;
use crate::agents::mcp::{ToolCall, valid_tool_name};
use crate::agents::run::{AgentRun, Attached, Joining, SetupNote, ToTerminal};
use crate::config::Config;
use crate::device::account::Grant;
use crate::pages::e2e;

/// JSON-RPC error codes (`webacp_proto::codes`).
pub use webacp_proto::codes::rpc::{
    ACCOUNT_REFUSED, AGENT_UNAVAILABLE, E2E_REQUIRED, INVALID_PARAMS, METHOD_NOT_FOUND,
    POLICY_DENIED,
};
/// What a page that does not encrypt is told (`docs/PROTOCOL.md` §2.5).
pub const E2E_REQUIRED_TEXT: &str = "This computer takes only end-to-end encrypted pages: send `_webacp/e2e/offer` first (webacp protocol §2.5). Its webacp 0.10.4 and earlier also took pages in the clear; this page must be updated to encrypt";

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
    tx: crate::pipe::Sender,
}

impl ChannelHandle {
    /// Pass one payload from the page.
    pub fn send(&self, payload: &str) -> bool {
        if self.tx.try_send(payload.to_string()) {
            return true;
        }
        // The relay drops this handle on overflow. Do not dispatch more
        // queued requests after the page was told its connection ended.
        self.tx.abort();
        false
    }

    /// The channel ended on this device (its encryption broke, its page was
    /// let go): it takes nothing more, whatever the relay sends on it.
    pub fn ended(&self) -> bool {
        self.tx.is_closed()
    }

    /// The handle of a channel that ended (tests).
    #[cfg(all(test, unix))]
    pub fn of_ended() -> ChannelHandle {
        ChannelHandle {
            tx: crate::pipe::channel().0,
        }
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
    let (tx, rx) = crate::pipe::channel();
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
        let encrypted_once = info.account.is_none()
            && program.is_none()
            && pairing_encrypted(&cfg, info.key.as_deref());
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
            encrypted_once,
            ended: false,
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
            told_no_call: None,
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
    /// The page encrypted on this channel, or its paired key did before
    /// (`Pairing::encrypted`): nothing in the clear is taken from it.
    encrypted_once: bool,
    /// The channel ended on this device (its encryption broke): the task
    /// stops, and with it the channel, whatever the relay does.
    ended: bool,
    /// For a page that came in as an account: the owner's permission it
    /// showed. Until then it may only offer end-to-end keys with one.
    admitted: Option<Grant>,
    /// For a connection made with a program key the owner made (§2.10): its
    /// grant. The channel is then the app of the grant's origin, never a
    /// manager, and encrypted end to end.
    program: Option<Grant>,
    /// Terminals this page opened (§16.6), by id.
    terms: HashMap<String, crate::admin::terminal::Terminal>,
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
    call: Option<crate::speech::call::Call>,
    /// When a page sending audio with no call here was last told so (`_webacp/voice/ended`).
    told_no_call: Option<std::time::Instant>,
    /// The device's own prompts (a call's turns) still unanswered: their
    /// answers stay here, also after the call ended.
    own_prompts: HashSet<String>,
    /// What a call says, in order (`speech.say` / `stop`, one after another).
    speaker: Option<mpsc::UnboundedSender<Speak>>,
}

type Refusal = crate::agents::run::Refusal;

/// Changes to the conversations are told at most this often.
const CHANGES_EVERY: Duration = Duration::from_millis(300);

mod access;
mod call;
pub(crate) mod files;
mod folders;
mod local;
mod page;
mod session;

use access::{app_of, channel_origin};
use call::Speak;

impl Channel {
    fn channel(&self) -> u32 {
        self.info.channel
    }

    async fn run_loop(
        &mut self,
        mut from_page: crate::pipe::Receiver,
        mut cancels: mpsc::UnboundedReceiver<String>,
        mut late: mpsc::UnboundedReceiver<(Value, Result<Value, Refusal>)>,
        mut revoked: tokio::sync::broadcast::Receiver<()>,
        mut push: mpsc::UnboundedReceiver<(String, Value)>,
        mut changes: tokio::sync::broadcast::Receiver<crate::agents::run::Change>,
    ) {
        let far = Duration::from_secs(100 * 365 * 24 * 3600);
        let mut expiry = tokio::time::interval(Duration::from_secs(10));
        expiry.reset();
        loop {
            let due = self
                .changed_due
                .unwrap_or_else(|| tokio::time::Instant::now() + far);
            tokio::select! {
                Ok(()) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) = revoked.recv() => {
                    if !self.revalidate() { return; }
                    // Its key encrypted on another channel meanwhile: from
                    // now on nothing in the clear here either.
                    if !self.encrypted_once
                        && self.info.account.is_none()
                        && self.program.is_none()
                        && pairing_encrypted(&self.cfg, self.info.key.as_deref())
                    {
                        self.encrypted_once = true;
                        self.unlist_page();
                    }
                }
                payload = from_page.recv() => match payload {
                    Some(payload) => {
                        self.on_page_message(&payload).await;
                        if self.ended {
                            return;
                        }
                    }
                    None => return,
                },
                event = async {
                    match self.run.as_mut() {
                        Some(run) => run.recv().await,
                        None => std::future::pending().await,
                    }
                } => match event {
                    Some(ToTerminal::Line(line)) => self.run_said(line),
                    Some(ToTerminal::Call(call)) => {
                        self.call_tool(call).await;
                        if self.ended { return; }
                    }
                    None => {
                        // The run ended, or let this page go.
                        self.run = None;
                        self.cfg.status.set_agent(self.channel(), None);
                        self.end_call("the agent is no longer on this connection");
                    }
                },
                Some(id) = cancels.recv() => self.tool_cancelled(&id),
                Some((method, params)) = push.recv() => {
                    if method == crate::admin::terminal::EXIT {
                        self.terms.remove(params["term"].as_str().unwrap_or_default());
                    }
                    // What the device did by itself is for a page still let
                    // in, and never in the clear where that is refused.
                    if method == crate::workspace::tasks::CHANGED && !self.in_standing() {
                        continue;
                    }
                    if method == crate::speech::call::WORDS {
                        let effects = self.call.as_mut().map(|c| c.words(&params)).unwrap_or_default();
                        self.call_effects(effects);
                        continue;
                    }
                    if method.starts_with("_webacp/speech/") {
                        // A call's reply that was stopped (or a call that ended): its pieces still on their way stay here.
                        let pass = match self.call.as_mut() {
                            Some(call) => call.speech(&method, &params),
                            None => method != "_webacp/speech/audio"
                                || !params["stream"].as_str().is_some_and(|s| s.starts_with(crate::speech::call::STREAM_PREFIX)),
                        };
                        if !pass {
                            continue;
                        }
                    }
                    self.notify_page(&method, params);
                }
                Some((id, outcome)) = late.recv() => self.reply(&id, outcome),
                change = changes.recv() => match change {
                    Ok(change) => self.conversation_changed(change),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {}
                },
                _ = tokio::time::sleep_until(due), if self.changed_due.is_some() => self.tell_changes(),
                // Recheck even without a file event (expiry, missed writes or a
                // relay which never confirmed a revocation).
                _ = expiry.tick() => {
                    if !self.revalidate() { return; }
                }
            }
        }
    }

    /// Preflight before seal consumes a sequence number. Reserve space for
    /// the GCM tag, the longest sequence number and the relay prefix.
    fn fits(&self, bytes: usize) -> bool {
        bytes
            <= if self.e2e.is_some() {
                e2e::MAX_PLAINTEXT
            } else {
                proto::MAX_PAYLOAD
            }
    }

    fn send_to_page(&mut self, message: &str) {
        let notice;
        let mut text = message;
        if !self.fits(message.len()) {
            tracing::warn!(
                channel = self.channel(),
                bytes = message.len(),
                "dropped a message too large for the relay"
            );
            // Skip the potentially large result instead of allocating it again.
            #[derive(serde::Deserialize)]
            struct Header {
                id: Option<Value>,
            }
            let id = serde_json::from_str::<Header>(message)
                .ok()
                .and_then(|h| h.id)
                .filter(|v| v.is_number() || v.as_str().is_some_and(|id| id.len() <= 4096));
            notice = json!({ "jsonrpc": "2.0", "method": "_webacp/message_dropped",
                "params": { "bytes": message.len(), "id": id } })
            .to_string();
            text = &notice;
        }
        let sealed;
        if let Some(session) = &mut self.e2e {
            sealed = session.seal(text);
            text = &sealed;
        }
        let _ = self.out.send(proto::encode(self.channel(), text));
    }

    fn reply(&mut self, id: &Value, outcome: Result<Value, Refusal>) {
        match outcome {
            Ok(result) => self.send_to_page(&crate::rpc::result(id, result).to_string()),
            Err((code, text)) => self.reply_error(id, code, &text),
        }
    }

    fn reply_error(&mut self, id: &Value, code: i64, message: &str) {
        self.send_to_page(&crate::rpc::error(id, code, message).to_string());
    }

    fn notify_page(&mut self, method: &str, params: Value) {
        self.send_to_page(&crate::rpc::notification(method, params).to_string());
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
    fn conversation_changed(&mut self, change: crate::agents::run::Change) {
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
            channel: Some(self.channel()),
        }
    }

    /// The app folder and who may attach to its runs, from one pairing
    /// lookup. Two origins can share a folder name. Attaching requires the
    /// exact origin or a program's paired name (`crate::agents::run::Live::scope`).
    fn run_scope(&self) -> Option<(String, String)> {
        let (name, origin, _) = self.app()?;
        let scope = origin.unwrap_or_else(|| format!("program:{name}"));
        Some((name, scope))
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
            && (self.e2e.is_some() || !self.must_encrypt())
    }

    /// Whether this page is taken only encrypted: the device requires it, a
    /// program key always is (§2.10), or the page encrypted once (§2.5).
    fn must_encrypt(&self) -> bool {
        self.cfg.require_e2e || self.program.is_some() || self.encrypted_once
    }

    /// Pushes go to browsers: a program's connection (a program key, or a
    /// program paired by code; neither has an `Origin`) has none to subscribe.
    fn push_target(&self) -> Result<(crate::workspace::tasks::App, &str), Refusal> {
        if self.program.is_some() || self.info.origin.is_none() {
            return Err((
                POLICY_DENIED,
                "A program has no browser to push to: subscribe from the app's page".into(),
            ));
        }
        let app = self.own_app()?;
        let key = self
            .info
            .key
            .as_deref()
            .ok_or_else(|| (POLICY_DENIED, "This connection has no browser key".into()))?;
        Ok((app, key))
    }

    /// `_webacp/push/test {endpoint?}` → `{sent, failed}`, answered when the
    /// push services have (`crate::pages::push`).
    fn push_test(&mut self, id: Option<Value>, params: Value) {
        let Some(id) = id else { return };
        let (app, browser) = match self.push_target() {
            Ok((app, key)) => (app, key.to_owned()),
            Err((code, text)) => return self.reply_error(&id, code, &text),
        };
        let cfg = self.cfg.clone();
        let late = self.late_tx.clone();
        tokio::spawn(async move {
            let message = crate::pages::push::message(&cfg, "test", app.origin.as_deref());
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

    async fn call_tool(&mut self, mut call: ToolCall) {
        // Arguments the page marked as files carry a path from the agent;
        // the page gets the file itself (agents cannot move big binaries).
        if let Err(error) = self.attach_files(&call.name, &mut call.arguments).await {
            let _ = call.reply.send(Err(error));
            return;
        }
        if !self.revalidate() {
            let _ = call.reply.send(Err("page access ended".into()));
            return;
        }
        self.next_id += 1;
        let id = format!("webacp:{}", self.next_id);
        let mut params = json!({ "name": call.name });
        params["arguments"] = call.arguments;
        let message = crate::rpc::request(&id, "_webacp/tools/call", params).to_string();
        if !self.fits(message.len()) {
            let _ = call
                .reply
                .send(Err("page tool arguments exceed the message limit".into()));
            return;
        }
        self.send_to_page(&message);
        self.tool_calls.insert(id.clone(), call.reply);
        let cancels = self.cancels_tx.clone();
        let cancelled = call.cancelled;
        tokio::spawn(async move {
            if cancelled.await.is_ok() {
                let _ = cancels.send(id);
            }
        });
    }

    /// The agent cancelled page tool call `id`: tell the page, stop waiting.
    fn tool_cancelled(&mut self, id: &str) {
        if let Some(waiter) = self.tool_calls.remove(id) {
            let _ = waiter.send(Err("cancelled by the agent".into()));
            self.notify_page("_webacp/tools/cancel", json!({ "id": id }));
        }
    }
}

/// Whether the page paired with `key` encrypted end to end before
/// (`Pairing::encrypted`).
fn pairing_encrypted(cfg: &Config, key: Option<&str>) -> bool {
    let Some(key) = key else { return false };
    cfg.home
        .pairings()
        .map(|pairings| pairings.iter().any(|p| p.key == key && p.encrypted))
        .unwrap_or(false)
}

/// `dir` resolved (symlinks, `..`) if it is a folder and lies inside one of
/// the (already resolved) `roots` (`crate::paths`).
pub fn inside_roots(dir: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let (resolved, _) = crate::paths::inside_any(roots, dir, SHARED).ok()?;
    resolved.is_dir().then_some(resolved)
}

/// What a page may name inside the shared folders: anything there, `..`
/// and links resolved first; files that hold secrets are refused apart
/// (`files::sensitive`).
pub const SHARED: crate::paths::Allow = crate::paths::Allow {
    hidden: true,
    up: true,
    missing: false,
};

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
}

/// The keys of the tests' pages, on every system (the channel harness
/// itself runs on Unix).
#[cfg(test)]
pub mod test_keys {
    /// The Ed25519 key a test page named `name` (`k1`, `other`…) signs with.
    pub fn signer(name: &str) -> ed25519_dalek::SigningKey {
        use sha2::Digest as _;
        let seed: [u8; 32] = sha2::Sha256::digest(format!("harness page {name}")).into();
        ed25519_dalek::SigningKey::from_bytes(&seed)
    }

    /// The browser key of the test page named `name`; a key given as itself
    /// (43 characters of base64url) stays as it is.
    pub fn key(name: &str) -> String {
        if webacp_proto::auth::valid_key(name) {
            return name.to_string();
        }
        webacp_proto::auth::b64(&signer(name).verifying_key().to_bytes())
    }
}

#[cfg(all(test, unix))]
pub mod harness;
#[cfg(all(test, unix))]
mod security;
#[cfg(all(test, unix))]
mod terminals;
#[cfg(all(test, unix))]
mod wire;
