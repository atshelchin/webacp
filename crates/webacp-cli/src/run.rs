//! One running agent process and what the device knows about it, apart
//! from the browser channel it serves: when the page goes away the run is
//! parked for a while ([`Lot`]: `park_minutes`, by default
//! [`DEFAULT_PARK_MINUTES`]), keeping the process and buffering what it
//! says, so the same page (the same browser key) can pick it up again
//! (`docs/PROTOCOL.md`, `_webacp/resume`).
//!
//! A run belongs to its app, not to one page ([`Live`]): other pages of
//! the app attach to it (`_webacp/attach`) and are terminals of the same
//! conversation; a run with no terminal is a parked one.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};

use crate::Config;
use crate::agents::{AgentSpec, find_command};
use crate::mcp::{SlotGuard, ToolCall};
use crate::shell_env::SCRUBBED_ENV;

/// An unanswered `session/request_permission` is cancelled after this.
pub const PERMISSION_TIMEOUT: Duration = Duration::from_secs(300);
/// How long a run whose page went away is kept for that page to return
/// (minutes), unless `park_minutes` in config.toml says otherwise.
pub const DEFAULT_PARK_MINUTES: u64 = 120;
/// `park_minutes` is kept within a minute and a day.
const PARK_MINUTES: (u64, u64) = (1, 24 * 60);
/// What a parked run may buffer before it is given up.
const PARK_BUFFER_BYTES: usize = 16 * 1024 * 1024;
/// Parked runs kept at most (the oldest goes first), unless `max_parked`
/// says otherwise.
pub const DEFAULT_MAX_PARKED: usize = 8;
/// `max_parked` is kept within these.
const MAX_PARKED: (usize, usize) = (1, 64);
/// How long the agent gets to exit after its stdin closes (codex-acp
/// needs ~2 s to stop its app-server), then SIGTERM, then SIGKILL.
const EXIT_GRACE: Duration = Duration::from_secs(5);
#[cfg(unix)]
const TERMINATE_GRACE: Duration = Duration::from_secs(2);
const STDERR_TAIL: usize = 20;
const METHOD_NOT_FOUND: i64 = -32601;

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);

/// A JSON-RPC id as a map key.
pub fn id_key(id: &Value) -> String {
    id.to_string()
}

/// Counts the agent processes serving a page (parked ones do not count
/// against the limit), and knows every agent's process group, to end them
/// all when `up` stops.
pub struct Running(AtomicUsize, Mutex<std::collections::HashSet<u32>>);

impl Running {
    pub fn new() -> Self {
        Running(AtomicUsize::new(0), Mutex::new(Default::default()))
    }

    pub fn count(&self) -> usize {
        self.0.load(Ordering::SeqCst)
    }

    /// End every agent's process group (SIGTERM, then SIGKILL after 2 s):
    /// `up` is stopping, and its tasks will not get to shut them down.
    pub fn end_all(&self) {
        #[cfg(unix)]
        {
            let groups: Vec<u32> = self.1.lock().unwrap().iter().copied().collect();
            if groups.is_empty() {
                return;
            }
            for group in &groups {
                // SAFETY: plain syscalls on the agents' own process groups.
                unsafe { libc::killpg(*group as libc::pid_t, libc::SIGTERM) };
            }
            std::thread::sleep(Duration::from_secs(2));
            for group in &groups {
                unsafe { libc::killpg(*group as libc::pid_t, libc::SIGKILL) };
            }
        }
    }

    /// Take a place if fewer than `max` are running (`0`: no limit).
    fn claim(self: &Arc<Self>, max: usize) -> Option<RunningGuard> {
        let mut current = self.0.load(Ordering::SeqCst);
        loop {
            if max != 0 && current >= max {
                return None;
            }
            match self
                .0
                .compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst)
            {
                Ok(_) => return Some(RunningGuard(self.clone(), None, true)),
                Err(now) => current = now,
            }
        }
    }
}

pub struct RunningGuard(Arc<Running>, Option<u32>, bool);

impl RunningGuard {
    /// Stop counting against the limit (the run is parked).
    fn release(&mut self) {
        if self.2 {
            self.0.0.fetch_sub(1, Ordering::SeqCst);
            self.2 = false;
        }
    }

    /// Count again (the run was resumed), even over the limit.
    fn reclaim(&mut self) {
        if !self.2 {
            self.0.0.fetch_add(1, Ordering::SeqCst);
            self.2 = true;
        }
    }
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        self.release();
        if let Some(group) = self.1 {
            self.0.1.lock().unwrap().remove(&group);
        }
    }
}

pub struct AgentRun {
    pub id: u64,
    pub spec: AgentSpec,
    /// The browser key this run belongs to: only that page may resume it.
    pub owner: Option<String>,
    stdin: mpsc::UnboundedSender<String>,
    pub lines: mpsc::UnboundedReceiver<String>,
    child: Child,
    stderr: Arc<Mutex<VecDeque<String>>>,
    /// The MCP endpoint of this run's page tools, and its tool calls.
    pub slot: u64,
    pub calls: mpsc::UnboundedReceiver<ToolCall>,
    _slot: SlotGuard,
    running: RunningGuard,
    /// `sessionCapabilities.options`: the agent applies `configOptions` in
    /// setup requests before it answers them.
    pub takes_options: bool,
    /// `mcpCapabilities.http`.
    pub mcp_http: bool,
    /// The id of the browser's `initialize`, until the agent answers it.
    pub init_id: Option<String>,
    /// The agent's answer to `initialize`, handed back on resume.
    pub init_result: Option<Value>,
    /// Setup requests in flight (id key → the session id, known for
    /// load/resume, learned from the answer for new/fork).
    pub setups: HashMap<String, Option<String>>,
    /// What a setup request's session is told in its first prompt (setup id
    /// key → text), then by session id (`app_context`).
    pub setup_context: HashMap<String, String>,
    context: HashMap<String, String>,
    /// Sessions opened in this run.
    pub sessions: Vec<String>,
    /// Agent → browser permission requests not yet answered.
    pub pending_permissions: HashMap<String, (Value, Instant)>,
    pub started: Instant,
    /// Records the conversations held in an app folder (§11).
    pub recorder: crate::workspace::Recorder,
    /// The installed version folder this run uses (kept while it runs).
    _using: Option<crate::managed::InUse>,
}

impl AgentRun {
    /// Start `spec`'s process. `tools` are the page tools registered so far.
    /// `dir`: the folder its process starts in (checked by the caller),
    /// else the first shared folder. Some agents run shell commands there
    /// rather than in the session's `cwd`.
    pub fn start(
        cfg: &Arc<Config>,
        spec: AgentSpec,
        owner: Option<String>,
        tools: Vec<Value>,
        dir: Option<&Path>,
    ) -> Result<AgentRun, String> {
        let mut running = cfg.running.claim(cfg.max_agents).ok_or_else(|| {
            format!("This device is at its limit of {} running agent(s); close a session elsewhere first", cfg.max_agents)
        })?;
        #[cfg(all(test, unix))]
        if let Some(agent) = scripted::take(&spec.id) {
            return Ok(scripted::run(cfg, spec, owner, tools, running, agent));
        }
        let env = &cfg.env;
        // An npm agent runs the version webacp installed, when it has one.
        let (command, args, using) = crate::managed::launch(&cfg.home, &spec);
        let program = find_command(&command, &env.path).ok_or_else(|| {
            format!("`{command}` is not installed on this device (searched PATH)")
        })?;
        let mut cmd = Command::new(program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .current_dir(
                dir.map(Path::to_path_buf)
                    .unwrap_or_else(|| cfg.roots()[0].clone()),
            )
            .kill_on_drop(true);
        for (name, value) in &env.extra {
            cmd.env(name, value);
        }
        cmd.env("PATH", &env.path);
        for name in SCRUBBED_ENV {
            cmd.env_remove(name);
        }
        for (name, value) in &spec.env {
            cmd.env(name, value);
        }
        // API keys set from a management page (§16).
        for (name, value) in crate::manage::secret_env(&cfg.home, &spec.id) {
            cmd.env(name, value);
        }
        // Own process group, so teardown reaches the real agent behind
        // launchers like `npx` (npx → node → tool subprocesses).
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Could not start {}: {e}", spec.name))?;
        if let Some(pid) = child.id() {
            // The process group's id is the leader's pid.
            cfg.running.1.lock().unwrap().insert(pid);
            running.1 = Some(pid);
        }

        let mut stdin = child.stdin.take().expect("piped");
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(mut line) = stdin_rx.recv().await {
                line.push('\n');
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
            // Dropping stdin closes it: the agent's cue to exit.
        });

        let stdout = child.stdout.take().expect("piped");
        let (lines_tx, lines) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if lines_tx.send(line).is_err() {
                    break;
                }
            }
        });

        let id = NEXT_RUN.fetch_add(1, Ordering::SeqCst);
        let stderr_pipe = child.stderr.take().expect("piped");
        let stderr = Arc::new(Mutex::new(VecDeque::new()));
        let tail = stderr.clone();
        let agent = spec.id.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr_pipe).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                tracing::debug!(run = id, agent, "stderr: {line}");
                let mut tail = tail.lock().unwrap();
                if tail.len() == STDERR_TAIL {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
        });

        let agent_id = spec.id.clone();
        let slot = cfg.mcp.new_slot();
        let (slot_guard, calls) = cfg.mcp.register(slot);
        cfg.mcp.set_tools(slot, tools);
        Ok(AgentRun {
            id,
            spec,
            owner,
            stdin: stdin_tx,
            lines,
            child,
            stderr,
            slot,
            calls,
            _slot: slot_guard,
            running,
            takes_options: false,
            mcp_http: false,
            init_id: None,
            init_result: None,
            setups: HashMap::new(),
            setup_context: HashMap::new(),
            context: HashMap::new(),
            sessions: Vec::new(),
            pending_permissions: HashMap::new(),
            started: Instant::now(),
            recorder: crate::workspace::Recorder::new(
                &agent_id,
                cfg.memory.as_ref().map(|m| m.tx.clone()),
            ),
            _using: using,
        })
    }

    /// Pass a message from the page to the agent.
    /// Blocks of a prompt the device marked `_meta.webacp.unrecorded` (its
    /// own words in a prompt it sends itself: a voice call's turn,
    /// `crate::call`) go to the agent only, not into the conversation's
    /// record.
    pub fn send_from_page(&mut self, message: &Value) {
        let prompt = message.pointer("/params/prompt");
        let hidden = message.get("method").and_then(Value::as_str) == Some("session/prompt")
            && prompt
                .and_then(Value::as_array)
                .is_some_and(|blocks| blocks.iter().any(crate::workspace::record::is_unrecorded));
        if hidden {
            let mut recorded = message.clone();
            recorded["params"]["prompt"] =
                crate::workspace::record::shown(prompt.unwrap_or(&Value::Null));
            self.recorder.page_said(&recorded);
        } else {
            self.recorder.page_said(message);
        }
        // A session's first prompt gets, in front (not in the record): where
        // the app keeps its data and the rules of its folder (not every agent
        // reads the MCP server's instructions: Codex does not), then the
        // conversation so far when it goes on from another session.
        let session = (message.get("method").and_then(Value::as_str) == Some("session/prompt"))
            .then(|| {
                message
                    .pointer("/params/sessionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .flatten();
        let context = session.as_ref().and_then(|s| self.context.remove(s));
        let earlier = self.recorder.take_handoff(message);
        // Blocks the page marked (`_meta.webacp.context`: its own context,
        // not the person's words) go as they are, without the mark: it is
        // the device's (it stays in the record).
        let marked = message.get("method").and_then(Value::as_str) == Some("session/prompt")
            && message
                .pointer("/params/prompt")
                .and_then(Value::as_array)
                .is_some_and(|prompt| prompt.iter().any(|b| b.pointer("/_meta/webacp").is_some()));
        if context.is_none() && earlier.is_none() && !marked {
            self.send(message);
            return;
        }
        let mut message = message.clone();
        if let Some(prompt) = message
            .pointer_mut("/params/prompt")
            .and_then(Value::as_array_mut)
        {
            if marked {
                prompt.iter_mut().for_each(crate::workspace::record::unmark);
            }
            if let Some(earlier) = earlier {
                prompt.insert(0, serde_json::json!({ "type": "text", "text": earlier }));
            }
            if let Some(context) = context {
                prompt.insert(0, serde_json::json!({ "type": "text", "text": format!("<webacp-context>\n{context}\n</webacp-context>") }));
            }
        }
        self.send(&message);
    }

    pub fn send(&self, message: &Value) {
        // Re-serialized: one compact line, whatever the browser sent.
        let _ = self.stdin.send(message.to_string());
    }

    /// Note what a line from the agent means for the device; whether it goes
    /// on to the browser.
    pub fn observe(&mut self, message: &Value) -> bool {
        self.recorder.agent_said(message);
        let id = message.get("id");
        match (message.get("method").and_then(Value::as_str), id) {
            (Some("session/request_permission"), Some(id)) => {
                self.pending_permissions
                    .insert(id_key(id), (id.clone(), Instant::now()));
            }
            (Some(method), Some(id))
                if method.starts_with("fs/") || method.starts_with("terminal/") =>
            {
                // Not declared in `initialize`; never passed to the browser.
                self.send(&json!({ "jsonrpc": "2.0", "id": id, "error": {
                    "code": METHOD_NOT_FOUND, "message": format!("{method} is not offered by this client") } }));
                return false;
            }
            (None, Some(id)) => {
                let key = id_key(id);
                if self.init_id.as_deref() == Some(key.as_str()) {
                    self.init_id = None;
                    let caps = &message["result"]["agentCapabilities"];
                    self.takes_options = !caps["sessionCapabilities"]["options"].is_null();
                    self.mcp_http = caps["mcpCapabilities"]["http"].as_bool() == Some(true);
                    self.init_result = message.get("result").cloned();
                    tracing::info!(
                        run = self.id,
                        takes_options = self.takes_options,
                        mcp_http = self.mcp_http,
                        "agent initialized"
                    );
                } else if let Some(known) = self.setups.remove(&key) {
                    let context = self.setup_context.remove(&key);
                    if message.get("result").is_some() {
                        let session = known
                            .or_else(|| message["result"]["sessionId"].as_str().map(str::to_owned));
                        if let Some(session) = session {
                            if let Some(context) = context {
                                self.context.insert(session.clone(), context);
                            }
                            if !self.sessions.contains(&session) {
                                self.sessions.push(session);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        true
    }

    /// Answer `cancelled` to the permission requests older than
    /// [`PERMISSION_TIMEOUT`]; their ids.
    pub fn expire_permissions(&mut self) -> Vec<Value> {
        let now = Instant::now();
        let expired: Vec<String> = self
            .pending_permissions
            .iter()
            .filter(|(_, (_, since))| now.duration_since(*since) >= PERMISSION_TIMEOUT)
            .map(|(key, _)| key.clone())
            .collect();
        let mut ids = Vec::new();
        for key in expired {
            let (id, _) = self.pending_permissions.remove(&key).expect("listed");
            self.send(&json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "cancelled" } } }));
            ids.push(id);
        }
        ids
    }

    /// The exit code (if it came within 2 s) and the last lines of stderr.
    pub async fn exit_report(&mut self) -> (Option<i32>, Vec<String>) {
        let status = tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await;
        let code = status.ok().and_then(Result::ok).and_then(|s| s.code());
        (code, self.stderr.lock().unwrap().iter().cloned().collect())
    }

    pub fn summary(&self) -> Value {
        json!({
            "run": self.id,
            "agent": self.spec.id,
            "sessions": self.sessions,
            "seconds": self.started.elapsed().as_secs(),
        })
    }

    pub async fn shutdown(mut self) {
        drop(self.stdin);
        if tokio::time::timeout(EXIT_GRACE, self.child.wait())
            .await
            .is_ok()
        {
            return;
        }
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            let group = pid as libc::pid_t;
            // SAFETY: plain syscalls on the agent's own process group.
            unsafe { libc::killpg(group, libc::SIGTERM) };
            if tokio::time::timeout(TERMINATE_GRACE, self.child.wait())
                .await
                .is_ok()
            {
                return;
            }
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
        let _ = self.child.kill().await;
    }
}

/// Terminals (browser channels) one run serves at most (`_webacp/attach`).
pub const MAX_TERMINALS: usize = 8;
/// Prompts that may wait for the current turn, at most, and their bytes.
pub const MAX_QUEUED: usize = 16;
const MAX_QUEUED_BYTES: usize = 16 * 1024 * 1024;
/// What may wait to be sent to one terminal: past it, that terminal is
/// detached (too slow) rather than holding up the agent or the others.
const TERMINAL_BACKLOG: usize = 64 * 1024 * 1024;
/// Agent requests answered (or expired), remembered to drop late answers.
const ANSWERED_KEPT: usize = 256;
/// Text of a resource block shown in a queue notice, at most.
const PREVIEW_CHARS: usize = 2000;
/// Session updates the record leaves out (`workspace::record`): a terminal
/// that attaches gets the latest of each.
const UNRECORDED: [&str; 3] = [
    "available_commands_update",
    "usage_update",
    "session_info_update",
];
const AGENT_EXITED: &str = "the agent exited";

/// A JSON-RPC error: code and message.
pub type Refusal = (i64, String);

pub fn no_agent() -> Refusal {
    (
        crate::channel::AGENT_UNAVAILABLE,
        "No agent is running on this channel: send `initialize` (or `_webacp/resume`) first".into(),
    )
}

/// What a run sends one of its terminals.
pub enum ToTerminal {
    /// A message for the page, to pass as it is.
    Line(String),
    /// A page tool call for this page to run.
    Call(ToolCall),
}

/// A browser channel's place on a run: what the run sends it comes here.
pub struct Attached {
    pub live: Arc<Live>,
    pub terminal: u32,
    /// The folder the run's session works in (relative paths in page tool
    /// calls start there).
    pub cwd: Option<std::path::PathBuf>,
    rx: mpsc::UnboundedReceiver<ToTerminal>,
    backlog: Arc<AtomicUsize>,
}

impl Attached {
    /// The next thing for this terminal; `None`: the run is over for it
    /// (it ended, or this terminal was detached).
    pub async fn recv(&mut self) -> Option<ToTerminal> {
        let item = self.rx.recv().await?;
        if let ToTerminal::Line(line) = &item {
            self.backlog.fetch_sub(line.len(), Ordering::SeqCst);
        }
        Some(item)
    }

    /// Leave the run (`stop`: end it too if no other terminal is on it);
    /// whether it ends, and the answers to this page's prompts that will not
    /// run now.
    pub fn leave(self, stop: bool) -> (bool, Vec<String>) {
        self.live.leave(self.terminal, stop)
    }

    /// The page's pairing or the owner's permission for it was revoked: it
    /// leaves at once, and what it asked of the agent stops (`Live::revoke`).
    pub fn revoke(self) {
        self.live.revoke(self.terminal)
    }
}

/// A channel joining a run.
pub struct Joining {
    /// How the page names itself to the others ("iPhone"): shown, not checked.
    pub label: String,
    /// The page tools this channel registered, if it did.
    pub tools: Option<Vec<Value>>,
    pub instructions: Option<String>,
    /// The channel is encrypted end to end (`_webacp/e2e`).
    pub sealed: bool,
}

/// What the device notes about a setup request (`session/new`, `load`,
/// `resume`, `fork`) once it has its id on the agent's side.
pub struct SetupNote {
    /// The app folder its conversation is recorded in.
    pub workspace: Option<std::path::PathBuf>,
    /// What its first prompt is told.
    pub rules: Option<String>,
    /// Its session, when known before the answer (load, resume).
    pub known: Option<String>,
    pub load: bool,
    pub continues: Option<String>,
    pub cwd: Option<String>,
}

/// A conversation of an app changed (`_webacp/conversations/changed`).
#[derive(Clone, Debug)]
pub struct Change {
    pub app: String,
    pub session: String,
    pub what: &'static str,
}

enum Join {
    Start,
    Resume,
    Attach(String),
}

struct Terminal {
    number: u32,
    label: String,
    tx: mpsc::UnboundedSender<ToTerminal>,
    backlog: Arc<AtomicUsize>,
    tools: Option<Vec<Value>>,
    instructions: Option<String>,
}

impl Terminal {
    fn who(&self) -> Value {
        json!({ "terminal": self.number, "label": self.label })
    }

    /// Whether this page may run tool `name` (a page that registered no
    /// tools may: it is the page of old).
    fn offers(&self, name: &str) -> bool {
        self.tools
            .as_ref()
            .is_none_or(|tools| tools.iter().any(|t| t["name"] == name))
    }

    /// Hand `item` over; false if the terminal is gone or too far behind.
    fn push(&self, item: ToTerminal, limit: usize) -> bool {
        if let ToTerminal::Line(line) = &item {
            let waiting = self.backlog.fetch_add(line.len(), Ordering::SeqCst) + line.len();
            if waiting > limit {
                return false;
            }
        }
        self.tx.send(item).is_ok()
    }
}

/// A page request on its way to the agent: who asked, and its own id when
/// the device gave it another (two pages used the same id).
struct Route {
    terminal: u32,
    page_id: Option<Value>,
}

/// The prompt the agent is working on.
struct Turn {
    number: u64,
    /// The prompt's id on the agent's side.
    key: String,
    session: Option<String>,
    terminal: u32,
    from: Value,
    queued: Option<String>,
}

/// A prompt waiting for the current turn to end.
struct Queued {
    id: String,
    terminal: u32,
    from: Value,
    at: u64,
    message: Value,
    bytes: usize,
}

struct State {
    run: Option<AgentRun>,
    mcp: Option<Arc<crate::mcp::Hub>>,
    terminals: Vec<Terminal>,
    next_terminal: u32,
    /// Since when no terminal is on it.
    parked: Option<Instant>,
    grace: Duration,
    /// What the agent said while parked, for the page that resumes it.
    buffer: Vec<String>,
    buffered: usize,
    buffer_limit: usize,
    backlog_limit: usize,
    /// Why it is to end now.
    end: Option<&'static str>,
    turn: Option<Turn>,
    next_turn: u64,
    queue: VecDeque<Queued>,
    queued_bytes: usize,
    next_item: u64,
    routes: HashMap<String, Route>,
    /// Agent requests not answered yet: id key, the request as it came.
    open: Vec<(String, String)>,
    answered: VecDeque<String>,
    /// The agent's answer to each session's setup request.
    setup: HashMap<String, Value>,
    /// The latest of each [`UNRECORDED`] update, by session and kind.
    latest: HashMap<(String, String), String>,
    cwd: Option<String>,
    app: Option<String>,
    /// A page encrypted end to end has been on it: pages that do not
    /// encrypt may not attach (what it says would cross the relay in clear).
    sealed: bool,
    // Done once the lock is let go (`Live::locked`).
    wake_pump: bool,
    just_parked: bool,
    changes: Vec<(String, &'static str)>,
}

/// An agent run and the terminals on it: every page of its app may attach
/// (`docs/PROTOCOL.md` §3.13). One task (`pump`) reads the agent; the lock
/// is held while a line is recorded and handed to the terminals, so a
/// terminal that attaches finds everything either in the record or still
/// to come.
pub struct Live {
    pub id: u64,
    pub owner: Option<String>,
    /// The app's folder name (`workspace::dir_name`): its conversations.
    pub app: Option<String>,
    /// Who may attach: the exact origin of the page that started it (a
    /// program: its paired name). Folder names can coincide for different
    /// origins (`http://x.com` and `https://http-x.com`); origins cannot.
    pub scope: Option<String>,
    lot: std::sync::Weak<Lot>,
    state: Mutex<State>,
    wake: tokio::sync::Notify,
}

fn notice(method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()
}

/// A queued prompt's blocks as shown to the terminals: without the bytes
/// of pictures and sounds, long texts of files cut.
fn preview(prompt: Option<&Value>) -> Value {
    let mut blocks = crate::workspace::record::shown(prompt.unwrap_or(&Value::Null));
    for block in blocks.as_array_mut().into_iter().flatten() {
        if let Some(data) = block.get("data").and_then(Value::as_str).map(str::len)
            && let Some(map) = block.as_object_mut()
        {
            map.remove("data");
            map.insert("bytes".into(), json!(data * 3 / 4));
        }
        if let Some(Value::String(text)) = block.pointer_mut("/resource/text")
            && text.chars().count() > PREVIEW_CHARS
        {
            *text = text.chars().take(PREVIEW_CHARS).collect();
            block["resource"]["truncated"] = json!(true);
        }
    }
    blocks
}

impl State {
    fn terminal(&self, number: u32) -> Option<&Terminal> {
        self.terminals.iter().find(|t| t.number == number)
    }

    fn who(&self, number: u32) -> Value {
        self.terminal(number).map_or(Value::Null, Terminal::who)
    }

    fn terminal_list(&self) -> Vec<Value> {
        self.terminals.iter().map(Terminal::who).collect()
    }

    /// Keep `line` for the page that resumes, while parked.
    fn keep(&mut self, line: String) {
        if self.parked.is_some() {
            self.buffered += line.len();
            self.buffer.push(line);
        }
    }

    /// Pass `line` to every terminal (none: kept while parked).
    fn send_all(&mut self, line: String) {
        if self.terminals.is_empty() {
            return self.keep(line);
        }
        let slow: Vec<u32> = self
            .terminals
            .iter()
            .filter(|t| !t.push(ToTerminal::Line(line.clone()), self.backlog_limit))
            .map(|t| t.number)
            .collect();
        self.detach_slow(slow);
    }

    /// Pass each terminal its own rendering of a notice (`for_terminal`
    /// gets its number; `None`: the buffer).
    fn send_each(&mut self, line: impl Fn(Option<u32>) -> String) {
        if self.terminals.is_empty() {
            return self.keep(line(None));
        }
        let slow: Vec<u32> = self
            .terminals
            .iter()
            .filter(|t| !t.push(ToTerminal::Line(line(Some(t.number))), self.backlog_limit))
            .map(|t| t.number)
            .collect();
        self.detach_slow(slow);
    }

    /// Pass `line` to terminal `number` only (gone: kept while parked).
    fn send_one(&mut self, number: u32, line: String) {
        if self.terminals.is_empty() {
            return self.keep(line);
        }
        let slow = self
            .terminal(number)
            .is_some_and(|t| !t.push(ToTerminal::Line(line), self.backlog_limit));
        if slow {
            self.detach_slow(vec![number]);
        }
    }

    /// Pass `line` to every terminal but `except` (nothing kept).
    fn send_others(&mut self, except: u32, line: String) {
        let slow: Vec<u32> = self
            .terminals
            .iter()
            .filter(|t| t.number != except)
            .filter(|t| !t.push(ToTerminal::Line(line.clone()), self.backlog_limit))
            .map(|t| t.number)
            .collect();
        self.detach_slow(slow);
    }

    /// Terminals that fell too far behind (or went) are let go: the agent
    /// and the others do not wait for them.
    fn detach_slow(&mut self, numbers: Vec<u32>) {
        if numbers.is_empty() {
            return;
        }
        for number in &numbers {
            if let Some(at) = self.terminals.iter().position(|t| t.number == *number) {
                let terminal = self.terminals.remove(at);
                tracing::warn!(terminal = number, "detached a page that fell behind");
                let _ = terminal.tx.send(ToTerminal::Line(notice(
                    "_webacp/detached",
                    json!({ "reason": "This page fell too far behind the agent; attach again" }),
                )));
            }
        }
        self.after_leaving();
    }

    /// A terminal left: the others are told; without any, the run is parked
    /// (or ends, with no page to wait for).
    fn after_leaving(&mut self) {
        if self.terminals.is_empty() {
            let Some(run) = self.run.as_mut() else { return };
            if run.owner.is_some() && !run.sessions.is_empty() {
                run.running.release();
                self.parked = Some(Instant::now());
                self.just_parked = true;
                tracing::info!(
                    run = run.id,
                    agent = run.spec.id,
                    "parked; the page has {} s to come back",
                    self.grace.as_secs()
                );
            } else {
                self.end = Some("no page is left");
            }
            self.wake_pump = true;
            return;
        }
        self.recompute_tools();
        let list = json!({ "terminals": self.terminal_list() });
        self.send_all(notice("_webacp/terminals", list));
    }

    /// The run's page tools: those of every terminal that registered some,
    /// by name, the first to attach first; the instructions of the first
    /// such terminal. None registered: the tools stay as they are.
    fn recompute_tools(&mut self) {
        let (Some(mcp), Some(run)) = (&self.mcp, &self.run) else {
            return;
        };
        let registered: Vec<&Terminal> = self
            .terminals
            .iter()
            .filter(|t| t.tools.is_some())
            .collect();
        let Some(first) = registered.first() else {
            return;
        };
        let mut tools: Vec<Value> = Vec::new();
        for tool in registered.iter().flat_map(|t| t.tools.iter().flatten()) {
            if !tools.iter().any(|known| known["name"] == tool["name"]) {
                tools.push(tool.clone());
            }
        }
        mcp.set_tools(run.slot, tools);
        mcp.set_instructions(run.slot, first.instructions.clone());
    }

    /// Whether page tool `name` waits for the person: whichever terminal
    /// the person holds may answer it (`"x-webacp-person": true`).
    fn person_tool(&self, name: &str) -> bool {
        self.terminals
            .iter()
            .flat_map(|t| t.tools.iter().flatten())
            .find(|t| t["name"] == name)
            .is_some_and(|t| t.pointer("/inputSchema/x-webacp-person") == Some(&Value::Bool(true)))
    }

    fn remember_answered(&mut self, key: String) {
        if self.answered.len() == ANSWERED_KEPT {
            self.answered.pop_front();
        }
        self.answered.push_back(key);
    }

    /// The id a page request goes to the agent with: its own, unless
    /// another terminal has a request with that id in flight. Its answer
    /// goes back to that terminal only.
    fn agent_id(&mut self, terminal: u32, message: &mut Value) -> Option<Value> {
        let id = message.get("id")?.clone();
        let mut key = id_key(&id);
        let mut page_id = None;
        let taken = |routes: &HashMap<String, Route>, key: &str| {
            routes.get(key).is_some_and(|r| r.terminal != terminal)
        };
        if taken(&self.routes, &key) {
            // An id of its own, that no other page's request has either (a
            // page could send `webacp:t2:900` itself).
            let mut own = json!(format!("webacp:t{terminal}:{key}"));
            let mut n = 0;
            while taken(&self.routes, &id_key(&own)) {
                n += 1;
                own = json!(format!("webacp:t{terminal}:{key}:{n}"));
            }
            key = id_key(&own);
            message["id"] = own;
            page_id = Some(id);
        }
        self.routes.insert(key, Route { terminal, page_id });
        message.get("id").cloned()
    }

    fn recorded(&self, session: Option<&str>) -> Option<String> {
        let session = session?;
        let run = self.run.as_ref()?;
        run.recorder.recorded(session).then(|| session.to_string())
    }

    /// Hand `message`, a prompt of terminal `terminal`, to the agent.
    fn start_turn(
        &mut self,
        terminal: u32,
        from: Value,
        mut message: Value,
        queued: Option<String>,
    ) {
        let session = message
            .pointer("/params/sessionId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        // As recorded: without what the device keeps for the agent only.
        let prompt = crate::workspace::record::shown(
            message.pointer("/params/prompt").unwrap_or(&Value::Null),
        );
        let key = self
            .agent_id(terminal, &mut message)
            .map(|id| id_key(&id))
            .unwrap_or_default();
        let Some(run) = self.run.as_mut() else { return };
        run.send_from_page(&message);
        self.next_turn += 1;
        let number = self.next_turn;
        // A page alone with its own prompt hears nothing new.
        let shared = queued.is_some() || self.terminals.iter().any(|t| t.number != terminal);
        self.turn = Some(Turn {
            number,
            key,
            session: session.clone(),
            terminal,
            from: from.clone(),
            queued: queued.clone(),
        });
        if shared {
            let mut params =
                json!({ "turn": number, "sessionId": session, "from": from, "prompt": prompt });
            if let Some(queued) = &queued {
                params["queued"] = json!(queued);
            }
            self.send_each(|to| {
                let mut params = params.clone();
                params["mine"] = json!(to == Some(terminal));
                notice("_webacp/turn_started", params)
            });
        }
        if let Some(session) = self.recorded(session.as_deref()) {
            self.changes.push((session, "prompt"));
        }
    }

    /// The agent answered the prompt of the current turn: the next waiting
    /// prompt goes in, in the same step (nothing overtakes it).
    fn end_turn(&mut self, message: &Value) {
        let Some(turn) = self.turn.take() else { return };
        if turn.queued.is_some() || self.terminals.iter().any(|t| t.number != turn.terminal) {
            let mut params =
                json!({ "turn": turn.number, "sessionId": turn.session, "from": turn.from });
            match message.get("result") {
                Some(result) => params["stopReason"] = result["stopReason"].clone(),
                None => params["error"] = message.get("error").cloned().unwrap_or(Value::Null),
            }
            if let Some(queued) = &turn.queued {
                params["queued"] = json!(queued);
            }
            self.send_each(|to| {
                let mut params = params.clone();
                params["mine"] = json!(to == Some(turn.terminal));
                notice("_webacp/turn_ended", params)
            });
        }
        if let Some(session) = self.recorded(turn.session.as_deref()) {
            self.changes.push((session, "turn"));
        }
        if let Some(item) = self.queue.pop_front() {
            self.queued_bytes -= item.bytes;
            self.start_turn(item.terminal, item.from, item.message, Some(item.id));
            self.queue_changed();
        }
    }

    fn item(item: &Queued, to: Option<u32>) -> Value {
        let mine = to == Some(item.terminal);
        let mut shown = json!({ "id": item.id, "from": item.from, "mine": mine, "at": item.at,
            "sessionId": item.message.pointer("/params/sessionId"),
            "prompt": preview(item.message.pointer("/params/prompt")) });
        if mine {
            shown["request"] = item.message["id"].clone();
        }
        shown
    }

    fn queue_for(&self, to: Option<u32>) -> Vec<Value> {
        self.queue
            .iter()
            .map(|item| State::item(item, to))
            .collect()
    }

    fn queue_changed(&mut self) {
        let lines: Vec<(Option<u32>, String)> = std::iter::once(None)
            .chain(self.terminals.iter().map(|t| Some(t.number)))
            .map(|to| {
                (
                    to,
                    notice("_webacp/queue", json!({ "items": self.queue_for(to) })),
                )
            })
            .collect();
        self.send_each(|to| {
            lines
                .iter()
                .find(|(t, _)| *t == to)
                .map(|(_, l)| l.clone())
                .unwrap_or_default()
        });
    }

    /// A prompt sent while a turn runs waits, first come first served.
    fn enqueue(&mut self, terminal: u32, from: Value, message: Value) -> Result<(), Refusal> {
        let bytes = message.to_string().len();
        if self.queue.len() >= MAX_QUEUED || self.queued_bytes + bytes > MAX_QUEUED_BYTES {
            return Err((
                crate::channel::POLICY_DENIED,
                format!(
                    "The agent is busy and its queue is full ({} prompts or {} MB at most): wait for this turn, or cancel it",
                    MAX_QUEUED,
                    MAX_QUEUED_BYTES / 1024 / 1024
                ),
            ));
        }
        self.next_item += 1;
        self.queue.push_back(Queued {
            id: format!("q{}", self.next_item),
            terminal,
            from,
            at: crate::home::now_ms(),
            message,
            bytes,
        });
        self.queued_bytes += bytes;
        self.queue_changed();
        Ok(())
    }

    /// A page answered an agent request: the first answer goes to the
    /// agent, later ones are dropped; the other terminals are told.
    fn answer(&mut self, terminal: u32, message: &Value, id: &Value) {
        let key = id_key(id);
        let open = self.open.iter().position(|(k, _)| *k == key);
        let late = open.is_none() && self.answered.contains(&key);
        let Some(run) = self.run.as_mut() else { return };
        if late {
            tracing::debug!(run = run.id, terminal, "dropped a late answer to {key}");
            return;
        }
        run.pending_permissions.remove(&key);
        run.send_from_page(message);
        if let Some(at) = open {
            self.open.remove(at);
            self.remember_answered(key);
            if self.terminals.len() > 1 {
                let mut params = json!({ "id": id, "from": self.who(terminal) });
                match (message.get("result"), message.get("error")) {
                    (Some(result), _) => params["result"] = result.clone(),
                    (None, Some(error)) => params["error"] = error.clone(),
                    _ => {}
                }
                self.send_others(terminal, notice("_webacp/answered", params));
            }
        }
    }

    /// Answer `cancelled` to the agent's open permission requests of
    /// `session` (the device cancelled the turn itself); tell every terminal.
    fn cancel_permissions(&mut self, session: Option<&str>) {
        let keys: Vec<(String, Value)> = self
            .open
            .iter()
            .filter_map(|(key, line)| {
                let request: Value = serde_json::from_str(line).ok()?;
                (request["method"] == "session/request_permission"
                    && request.pointer("/params/sessionId").and_then(Value::as_str) == session)
                    .then(|| (key.clone(), request["id"].clone()))
            })
            .collect();
        for (key, id) in keys {
            let Some(run) = self.run.as_mut() else { return };
            run.pending_permissions.remove(&key);
            run.send(&json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "cancelled" } } }));
            self.open.retain(|(k, _)| *k != key);
            self.remember_answered(key);
            self.send_all(notice(
                "_webacp/answered",
                json!({ "id": id, "from": null, "result": { "outcome": { "outcome": "cancelled" } } }),
            ));
        }
    }
}

impl Live {
    /// Work on the state; then what must happen without the lock (wake the
    /// pump, keep the parked runs within bounds, announce changes).
    fn locked<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        let (out, wake, parked, changes, app) = {
            let mut st = self.state.lock().unwrap();
            let out = f(&mut st);
            (
                out,
                std::mem::take(&mut st.wake_pump),
                std::mem::take(&mut st.just_parked),
                std::mem::take(&mut st.changes),
                st.app.clone(),
            )
        };
        if wake || parked {
            self.wake.notify_one();
        }
        if let Some(lot) = self.lot.upgrade() {
            if parked {
                lot.keep_within_bounds();
            }
            if let Some(app) = app {
                for (session, what) in changes {
                    let _ = lot.changes.send(Change {
                        app: app.clone(),
                        session,
                        what,
                    });
                }
            }
        }
        out
    }

    /// Work on the agent run, while it runs.
    pub fn with_run<T>(&self, f: impl FnOnce(&mut AgentRun) -> T) -> Option<T> {
        self.locked(|st| st.run.as_mut().map(f))
    }

    fn summary(&self) -> Option<Value> {
        self.with_run(|run| run.summary())
    }

    fn parked_since(&self) -> Option<Instant> {
        let st = self.state.lock().unwrap();
        st.parked.filter(|_| st.end.is_none() && st.run.is_some())
    }

    /// A message from terminal `terminal`'s page for the agent. Prompts wait
    /// while a turn runs; answers to the agent's requests: the first counts.
    pub fn pass(
        &self,
        terminal: u32,
        mut message: Value,
        note: Option<SetupNote>,
    ) -> Result<(), Refusal> {
        self.locked(|st| {
            if st.run.is_none() || st.end.is_some() {
                return Err(no_agent());
            }
            let Some(from) = st.terminal(terminal).map(Terminal::who) else {
                return Err((
                    crate::channel::AGENT_UNAVAILABLE,
                    "This page is no longer attached to the agent (`_webacp/attach` again)".into(),
                ));
            };
            let method = message
                .get("method")
                .and_then(Value::as_str)
                .map(str::to_owned);
            match (method.as_deref(), message.get("id").cloned()) {
                (None, Some(id)) => {
                    st.answer(terminal, &message, &id);
                    Ok(())
                }
                (None, None) => Ok(()),
                (Some("session/prompt"), Some(_)) if st.turn.is_some() => {
                    st.enqueue(terminal, from, message)
                }
                (Some("session/prompt"), Some(_)) => {
                    st.start_turn(terminal, from, message, None);
                    Ok(())
                }
                (Some("session/cancel"), _) => {
                    // A page may name the turn it cancels: a cancel that comes
                    // after that turn ended does not cancel the next one.
                    if let Some(meta) = message
                        .pointer_mut("/params/_meta")
                        .and_then(Value::as_object_mut)
                        && let Some(webacp) = meta.remove("webacp")
                    {
                        if meta.is_empty()
                            && let Some(params) =
                                message.get_mut("params").and_then(Value::as_object_mut)
                        {
                            params.remove("_meta");
                        }
                        if let Some(turn) = webacp.get("turn")
                            && st.turn.as_ref().map(|t| t.number) != turn.as_u64()
                        {
                            tracing::debug!(terminal, "dropped a cancel of a turn that is over");
                            return Ok(());
                        }
                    }
                    let run = st.run.as_mut().expect("checked");
                    run.send_from_page(&message);
                    Ok(())
                }
                (Some(method), _) => {
                    let id = st.agent_id(terminal, &mut message);
                    if let Some(note) = &note {
                        st.cwd = note.cwd.clone().or(st.cwd.take());
                    }
                    let run = st.run.as_mut().expect("checked");
                    if method == "initialize" {
                        run.init_id = id.as_ref().map(id_key);
                    }
                    if let (Some(id), Some(note)) = (&id, note) {
                        if let Some(dir) = &note.workspace {
                            run.recorder.setup(
                                id,
                                dir,
                                note.known.clone(),
                                note.load,
                                note.continues,
                                note.cwd,
                            );
                        }
                        if let Some(rules) = note.rules {
                            run.setup_context.insert(id_key(id), rules);
                        }
                        run.setups.insert(id_key(id), note.known);
                    }
                    run.send_from_page(&message);
                    Ok(())
                }
            }
        })
    }

    /// Whether terminal `terminal`'s prompt with its own id `id` waits in
    /// the queue (another turn is under way).
    pub fn waits(&self, terminal: u32, id: &Value) -> bool {
        self.locked(|st| {
            st.queue
                .iter()
                .any(|item| item.terminal == terminal && item.message.get("id") == Some(id))
        })
    }

    /// Pass `cancel` (a `session/cancel`) to the agent if the turn under
    /// way is one terminal `terminal` started; whether it was. For what the
    /// device cancels for a page by itself (a voice call's cut-in): never
    /// another page's turn.
    pub fn cancel_own(&self, terminal: u32, cancel: &Value) -> bool {
        self.locked(|st| {
            let own = st.end.is_none()
                && st
                    .turn
                    .as_ref()
                    .is_some_and(|turn| turn.terminal == terminal);
            if own && let Some(run) = st.run.as_mut() {
                run.send_from_page(cancel);
            }
            own
        })
    }

    /// Terminal `terminal` registered page tools.
    pub fn set_tools(&self, terminal: u32, tools: Vec<Value>, instructions: Option<String>) {
        self.locked(|st| {
            if let Some(t) = st.terminals.iter_mut().find(|t| t.number == terminal) {
                t.tools = Some(tools);
                t.instructions = instructions;
            }
            st.recompute_tools();
        });
    }

    /// `_webacp/queue/remove {id}`: a waiting prompt is taken back; its
    /// sender's request is answered `cancelled`.
    pub fn queue_remove(&self, id: &str) -> Result<Value, Refusal> {
        self.locked(|st| {
            let at = st.queue.iter().position(|q| q.id == id).ok_or_else(|| {
                (crate::channel::INVALID_PARAMS, format!("No prompt {id:?} is waiting"))
            })?;
            let item = st.queue.remove(at).expect("found");
            st.queued_bytes -= item.bytes;
            let answer = json!({ "jsonrpc": "2.0", "id": item.message["id"],
                "result": { "stopReason": "cancelled", "_meta": { "webacp": { "removed": true } } } });
            if st.terminal(item.terminal).is_some() {
                st.send_one(item.terminal, answer.to_string());
            }
            st.queue_changed();
            Ok(json!({ "removed": true }))
        })
    }

    /// `_webacp/queue/send_now {id}`: that prompt goes next, and the
    /// current turn is cancelled (the rest of the queue stays).
    pub fn queue_send_now(&self, id: &str) -> Result<Value, Refusal> {
        self.locked(|st| {
            let at = st.queue.iter().position(|q| q.id == id).ok_or_else(|| {
                (crate::channel::INVALID_PARAMS, format!("No prompt {id:?} is waiting"))
            })?;
            let item = st.queue.remove(at).expect("found");
            st.queue.push_front(item);
            let session = st.turn.as_ref().and_then(|t| t.session.clone());
            if let Some(run) = st.run.as_mut()
                && st.turn.is_some()
            {
                run.send(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session } }));
            }
            st.cancel_permissions(session.as_deref());
            st.queue_changed();
            Ok(json!({ "next": true }))
        })
    }

    /// Terminal `terminal` leaves (`stop`: and ends the run, unless other
    /// terminals are on it); whether the run ends, and the answers to its
    /// waiting prompts that will not run (stopped).
    pub fn leave(&self, terminal: u32, stop: bool) -> (bool, Vec<String>) {
        self.locked(|st| {
            let Some(at) = st.terminals.iter().position(|t| t.number == terminal) else {
                return (false, Vec::new());
            };
            st.terminals.remove(at);
            if stop && st.terminals.is_empty() {
                let answers = st
                    .queue
                    .iter()
                    .filter(|q| q.terminal == terminal)
                    .map(|q| json!({ "jsonrpc": "2.0", "id": q.message["id"], "error": {
                        "code": crate::channel::AGENT_UNAVAILABLE, "message": "The agent was stopped" } }).to_string())
                    .collect();
                st.end = Some("stopped by the page");
                st.wake_pump = true;
                return (true, answers);
            }
            st.after_leaving();
            (st.end.is_some(), Vec::new())
        })
    }

    /// Terminal `terminal` was revoked (its pairing, or the owner's
    /// permission for its browser key): it leaves now; its prompts that wait
    /// are dropped (they never reached the agent), the turn it started is
    /// cancelled; with no other page on the run, the run ends rather than
    /// waiting for a page that may not come back.
    pub fn revoke(&self, terminal: u32) {
        self.locked(|st| {
            let Some(at) = st.terminals.iter().position(|t| t.number == terminal) else {
                return;
            };
            st.terminals.remove(at);
            let dropped: usize = st.queue.iter().filter(|q| q.terminal == terminal).map(|q| q.bytes).sum();
            let before = st.queue.len();
            st.queue.retain(|q| q.terminal != terminal);
            st.queued_bytes -= dropped;
            if let Some(turn) = st.turn.as_ref().filter(|t| t.terminal == terminal) {
                let session = turn.session.clone();
                if let Some(run) = st.run.as_mut() {
                    run.send(&json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session } }));
                }
                st.cancel_permissions(session.as_deref());
            }
            tracing::info!(run = self.id, terminal, "a revoked page left the agent");
            if st.terminals.is_empty() {
                st.end = Some("its last page was revoked");
                st.wake_pump = true;
                return;
            }
            if st.queue.len() != before {
                st.queue_changed();
            }
            st.after_leaving();
        })
    }

    /// Pages on the run now.
    pub fn terminal_count(&self) -> usize {
        self.state.lock().unwrap().terminals.len()
    }

    /// Add a terminal: the answer to give it and what to send right after.
    fn join(
        self: &Arc<Self>,
        joining: Joining,
        how: Join,
    ) -> Result<(Attached, Value, Vec<String>), Refusal> {
        let gone = || {
            (
                crate::channel::AGENT_UNAVAILABLE,
                "That agent is no longer running (it ended, or is ending)".to_string(),
            )
        };
        let (attached, answer, after) = self.locked(|st| {
            if st.end.is_some() {
                return Err(gone());
            }
            let Some(run) = st.run.as_ref() else { return Err(gone()) };
            match &how {
                Join::Resume if st.parked.is_none() => return Err(gone()),
                Join::Attach(session) if !run.sessions.contains(session) => return Err(gone()),
                Join::Attach(session) if run.recorder.loading(session) => {
                    return Err((
                        crate::channel::POLICY_DENIED,
                        "That conversation is being loaded into the agent; attach again in a moment".into(),
                    ));
                }
                _ => {}
            }
            if matches!(how, Join::Attach(_)) && st.sealed && !joining.sealed {
                return Err((
                    crate::channel::E2E_REQUIRED,
                    "The pages on this agent encrypt end to end: attach over an encrypted connection (`_webacp/e2e/offer`)".into(),
                ));
            }
            if st.terminals.len() >= MAX_TERMINALS {
                return Err((
                    crate::channel::POLICY_DENIED,
                    format!("{MAX_TERMINALS} pages are on this agent already"),
                ));
            }
            if st.parked.take().is_some() {
                if let Some(run) = st.run.as_mut() {
                    run.running.reclaim();
                }
                st.wake_pump = true;
            }
            let buffer = std::mem::take(&mut st.buffer);
            st.buffered = 0;
            st.next_terminal += 1;
            let number = st.next_terminal;
            let (tx, rx) = mpsc::unbounded_channel();
            let backlog = Arc::new(AtomicUsize::new(0));
            let others = !st.terminals.is_empty();
            let registered = joining.tools.is_some();
            st.sealed |= joining.sealed;
            st.terminals.push(Terminal {
                number,
                label: joining.label,
                tx,
                backlog: backlog.clone(),
                tools: joining.tools,
                instructions: joining.instructions,
            });
            if registered {
                st.recompute_tools();
            }
            if others {
                let list = json!({ "terminals": st.terminal_list() });
                st.send_others(number, notice("_webacp/terminals", list));
            }
            let run = st.run.as_ref().expect("checked");
            let (answer, after) = match how {
                Join::Start => (Value::Null, Vec::new()),
                Join::Resume => {
                    let mut answer = json!({ "run": run.summary(), "initialize": run.init_result, "buffered": buffer.len() });
                    if !st.queue.is_empty() {
                        answer["queue"] = json!(st.queue_for(Some(number)));
                    }
                    (answer, buffer)
                }
                Join::Attach(session) => {
                    let (lines, tail) = run.recorder.catch_up(&session);
                    let mut after: Vec<String> = UNRECORDED
                        .iter()
                        .filter_map(|kind| st.latest.get(&(session.clone(), kind.to_string())).cloned())
                        .collect();
                    after.extend(tail.map(|tail| tail.to_string()));
                    after.extend(st.open.iter().map(|(_, line)| line.clone()));
                    let turn = st.turn.as_ref().map(|t| {
                        let mut turn = json!({ "turn": t.number, "sessionId": t.session, "from": t.from, "mine": false });
                        if let Some(queued) = &t.queued {
                            turn["queued"] = json!(queued);
                        }
                        turn
                    });
                    let answer = json!({
                        "run": run.summary(),
                        "initialize": run.init_result,
                        "session": st.setup.get(&session),
                        "terminal": number,
                        "terminals": st.terminal_list(),
                        "turn": turn,
                        "queue": st.queue_for(Some(number)),
                        "record": lines.map(|lines| json!({ "sessionId": session, "lines": lines })),
                        "following": after.len(),
                    });
                    (answer, after)
                }
            };
            let attached = Attached {
                live: self.clone(),
                terminal: number,
                cwd: st.cwd.clone().map(std::path::PathBuf::from),
                rx,
                backlog,
            };
            Ok((attached, answer, after))
        })?;
        Ok((attached, answer, after))
    }

    /// A line from the agent: recorded, then handed to the terminals (or
    /// kept while parked), in one step.
    fn on_agent_line(&self, line: String) {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            tracing::debug!(run = self.id, "agent stdout (not JSON): {line}");
            return;
        };
        self.locked(|st| {
            let Some(run) = st.run.as_mut() else { return };
            let method = message.get("method").and_then(Value::as_str);
            let id = message.get("id");
            let setup = match (method, id) {
                (None, Some(id)) => run.setups.get(&id_key(id)).cloned(),
                _ => None,
            };
            if !run.observe(&message) {
                return;
            }
            match (method, id) {
                (Some(_), Some(id)) => {
                    st.open.push((id_key(id), line.clone()));
                    st.send_all(line);
                }
                (None, Some(id)) => {
                    let key = id_key(id);
                    if let (Some(known), Some(result)) = (setup, message.get("result"))
                        && let Some(session) =
                            known.or_else(|| result["sessionId"].as_str().map(str::to_owned))
                    {
                        st.setup.insert(session, result.clone());
                    }
                    let ends = st.turn.as_ref().is_some_and(|t| t.key == key);
                    match st.routes.remove(&key) {
                        Some(Route { terminal, page_id }) => {
                            let line = match page_id {
                                Some(page_id) => {
                                    let mut message = message.clone();
                                    message["id"] = page_id;
                                    message.to_string()
                                }
                                None => line,
                            };
                            st.send_one(terminal, line);
                        }
                        None => st.send_all(line),
                    }
                    if ends {
                        st.end_turn(&message);
                    }
                }
                (Some("session/update"), None) => {
                    let session = message.pointer("/params/sessionId").and_then(Value::as_str);
                    let kind = message
                        .pointer("/params/update/sessionUpdate")
                        .and_then(Value::as_str);
                    if let (Some(session), Some(kind)) = (session, kind)
                        && UNRECORDED.contains(&kind)
                    {
                        st.latest
                            .insert((session.to_string(), kind.to_string()), line.clone());
                    }
                    st.send_all(line);
                }
                _ => st.send_all(line),
            }
            if st.parked.is_some() && st.buffered > st.buffer_limit {
                st.end = Some("too much output while parked");
                st.wake_pump = true;
            }
        });
    }

    /// The agent calls a page tool: the terminal whose prompt is being
    /// worked on runs it (else another that offers it); a tool that waits
    /// for the person goes to every terminal that offers it, the first
    /// answer counts. The other terminals see the result.
    fn route_call(self: &Arc<Self>, call: ToolCall) {
        let ToolCall {
            name,
            arguments,
            reply,
            cancelled,
        } = call;
        type Asked = (
            u32,
            oneshot::Receiver<Result<Value, String>>,
            oneshot::Sender<()>,
        );
        let asked: Result<Vec<Asked>, String> = self.locked(|st| {
            if st.terminals.is_empty() {
                return Err("the web page is not connected".into());
            }
            let chosen: Vec<u32> = if st.person_tool(&name) {
                st.terminals
                    .iter()
                    .filter(|t| t.offers(&name))
                    .map(|t| t.number)
                    .collect()
            } else {
                let driver = st.turn.as_ref().map(|t| t.terminal);
                st.terminals
                    .iter()
                    .find(|t| Some(t.number) == driver && t.offers(&name))
                    .or_else(|| st.terminals.iter().find(|t| t.offers(&name)))
                    .map(|t| vec![t.number])
                    .unwrap_or_default()
            };
            if chosen.is_empty() {
                return Err(format!("no page on this agent offers `{name}`"));
            }
            let mut asked = Vec::new();
            for number in chosen {
                let (sub_reply, answer) = oneshot::channel();
                let (cancel, sub_cancelled) = oneshot::channel();
                let call = ToolCall {
                    name: name.clone(),
                    arguments: arguments.clone(),
                    reply: sub_reply,
                    cancelled: sub_cancelled,
                };
                if st
                    .terminal(number)
                    .is_some_and(|t| t.push(ToTerminal::Call(call), st.backlog_limit))
                {
                    asked.push((number, answer, cancel));
                }
            }
            Ok(asked)
        });
        let asked = match asked {
            Ok(asked) => asked,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let live = self.clone();
        tokio::spawn(async move {
            let numbers: Vec<u32> = asked.iter().map(|(number, ..)| *number).collect();
            let mut cancels: Vec<Option<oneshot::Sender<()>>> = Vec::new();
            let mut answers = Vec::new();
            for (index, (_, answer, cancel)) in asked.into_iter().enumerate() {
                cancels.push(Some(cancel));
                answers.push(Box::pin(async move { (index, answer.await) }));
            }
            let mut cancelled = cancelled;
            let mut watching = true;
            // The first page to answer counts; a page that goes without
            // answering does not.
            let mut waiting =
                (!answers.is_empty()).then(|| futures_util::future::select_all(answers));
            let winner = loop {
                let Some(pending) = waiting.as_mut() else {
                    break None;
                };
                let mut rest = None;
                let done = tokio::select! {
                    asked = &mut cancelled, if watching => {
                        watching = false;
                        if asked.is_ok() {
                            // The agent cancelled: every page is told.
                            for cancel in cancels.iter_mut().filter_map(Option::take) {
                                let _ = cancel.send(());
                            }
                        }
                        None
                    }
                    ((index, outcome), _, others) = pending => match outcome {
                        Ok(outcome) => Some(Some((index, outcome))),
                        Err(_) if others.is_empty() => Some(None),
                        Err(_) => {
                            rest = Some(others);
                            None
                        }
                    },
                };
                if let Some(done) = done {
                    break done;
                }
                if let Some(others) = rest {
                    waiting = Some(futures_util::future::select_all(others));
                }
            };
            let Some((index, outcome)) = winner else {
                return; // every page went before answering: the agent is told so
            };
            for (at, cancel) in cancels.iter_mut().enumerate() {
                if at != index
                    && let Some(cancel) = cancel.take()
                {
                    let _ = cancel.send(());
                }
            }
            if let Ok(result) = &outcome {
                let executor = numbers[index];
                live.locked(|st| {
                    let params = json!({ "name": name, "arguments": arguments, "result": result, "from": st.who(executor) });
                    st.send_others(executor, notice("_webacp/tools/called", params));
                });
            }
            let _ = reply.send(outcome);
        });
    }

    /// Answer `cancelled` to permission requests left too long (the pages
    /// close them).
    fn sweep(&self) {
        self.locked(|st| {
            let Some(run) = st.run.as_mut() else { return };
            for id in run.expire_permissions() {
                let key = id_key(&id);
                st.open.retain(|(k, _)| *k != key);
                st.remember_answered(key);
                st.send_all(notice("_webacp/permission_expired", json!({ "id": id })));
            }
        });
    }

    /// Why the run is to end now, and when its grace ends if it is parked.
    fn due(&self) -> (Option<&'static str>, Option<Instant>) {
        let st = self.state.lock().unwrap();
        (st.end, st.parked.map(|since| since + st.grace))
    }

    /// Read the agent until the run ends; then end it.
    async fn pump(
        self: Arc<Self>,
        mut lines: mpsc::UnboundedReceiver<String>,
        mut calls: mpsc::UnboundedReceiver<ToolCall>,
    ) {
        let mut sweep = tokio::time::interval(Duration::from_secs(10));
        let far = Duration::from_secs(100 * 365 * 24 * 3600);
        let reason = loop {
            let (end, deadline) = self.due();
            if let Some(reason) = end {
                break reason;
            }
            let deadline =
                tokio::time::Instant::from_std(deadline.unwrap_or_else(|| Instant::now() + far));
            tokio::select! {
                line = lines.recv() => match line {
                    Some(line) => self.on_agent_line(line),
                    None => break AGENT_EXITED,
                },
                Some(call) = calls.recv() => self.route_call(call),
                _ = sweep.tick() => self.sweep(),
                _ = self.wake.notified() => {}
                _ = tokio::time::sleep_until(deadline) => {
                    if self.due().1.is_some_and(|at| at <= Instant::now()) {
                        break "nobody came back";
                    }
                }
            }
        };
        self.finish(reason).await;
    }

    async fn finish(&self, reason: &'static str) {
        if let Some(lot) = self.lot.upgrade() {
            lot.runs.lock().unwrap().remove(&self.id);
        }
        let (run, terminals, queue) = {
            let mut st = self.state.lock().unwrap();
            st.end.get_or_insert(reason);
            (
                st.run.take(),
                std::mem::take(&mut st.terminals),
                std::mem::take(&mut st.queue),
            )
        };
        let Some(mut run) = run else { return };
        let notice = if reason == AGENT_EXITED {
            let (code, stderr) = run.exit_report().await;
            tracing::warn!(run = self.id, agent = run.spec.id, ?code, "agent exited");
            Some(notice(
                "_webacp/agent_exited",
                json!({ "agent": run.spec.id, "code": code, "stderr": stderr }),
            ))
        } else {
            tracing::info!(run = self.id, "ended a run: {reason}");
            None
        };
        for terminal in &terminals {
            for item in queue.iter().filter(|q| q.terminal == terminal.number) {
                let _ = terminal.tx.send(ToTerminal::Line(json!({ "jsonrpc": "2.0", "id": item.message["id"], "error": {
                    "code": crate::channel::AGENT_UNAVAILABLE, "message": format!("The prompt did not run: {reason}") } }).to_string()));
            }
            if let Some(notice) = &notice {
                let _ = terminal.tx.send(ToTerminal::Line(notice.clone()));
            }
        }
        drop(terminals); // each terminal's channel sees the run is over
        run.shutdown().await;
    }
}

/// Every agent run of this device, attached or parked, by run id.
pub struct Lot {
    runs: Mutex<HashMap<u64, Arc<Live>>>,
    /// How long a parked run waits for its page (`park_minutes`).
    grace: Duration,
    /// Parked runs kept at most (`max_parked`).
    max: usize,
    /// What one parked run may buffer.
    buffer: usize,
    /// What may wait for one terminal.
    backlog: usize,
    /// Conversations of the apps that changed (`_webacp/conversations/changed`).
    pub changes: tokio::sync::broadcast::Sender<Change>,
}

impl Lot {
    /// Keep parked runs `park_minutes` (default [`DEFAULT_PARK_MINUTES`]),
    /// at most `max_parked` of them (default [`DEFAULT_MAX_PARKED`]); a
    /// value out of bounds is brought within them.
    pub fn new(park_minutes: Option<u64>, max_parked: Option<usize>) -> Lot {
        let minutes = park_minutes.unwrap_or(DEFAULT_PARK_MINUTES);
        let kept = minutes.clamp(PARK_MINUTES.0, PARK_MINUTES.1);
        if kept != minutes {
            tracing::warn!(
                "park_minutes = {minutes} is outside {}–{}; using {kept}",
                PARK_MINUTES.0,
                PARK_MINUTES.1
            );
        }
        let most = max_parked.unwrap_or(DEFAULT_MAX_PARKED);
        let max = most.clamp(MAX_PARKED.0, MAX_PARKED.1);
        if max != most {
            tracing::warn!(
                "max_parked = {most} is outside {}–{}; using {max}",
                MAX_PARKED.0,
                MAX_PARKED.1
            );
        }
        Lot::with(
            Duration::from_secs(kept * 60),
            max,
            PARK_BUFFER_BYTES,
            TERMINAL_BACKLOG,
        )
    }

    pub(crate) fn with(grace: Duration, max: usize, buffer: usize, backlog: usize) -> Lot {
        Lot {
            runs: Mutex::new(HashMap::new()),
            grace,
            max,
            buffer,
            backlog,
            changes: tokio::sync::broadcast::channel(1024).0,
        }
    }

    /// How long a parked run waits for its page.
    pub fn grace(&self) -> Duration {
        self.grace
    }

    /// Parked runs kept at most.
    pub fn max(&self) -> usize {
        self.max
    }

    /// Serve `run` (of app `app`: its folder name and who may attach,
    /// [`Live::scope`]), with the channel `joining` on it; without one it is
    /// parked at once.
    pub fn start(
        self: &Arc<Self>,
        mut run: AgentRun,
        app: Option<(String, String)>,
        mcp: Option<Arc<crate::mcp::Hub>>,
        joining: Option<Joining>,
    ) -> (Arc<Live>, Option<Attached>) {
        let lines = std::mem::replace(&mut run.lines, mpsc::unbounded_channel().1);
        let calls = std::mem::replace(&mut run.calls, mpsc::unbounded_channel().1);
        let (app, scope) = app.unzip();
        let live = Arc::new(Live {
            id: run.id,
            owner: run.owner.clone(),
            app: app.clone(),
            scope,
            lot: Arc::downgrade(self),
            state: Mutex::new(State {
                run: Some(run),
                mcp,
                terminals: Vec::new(),
                next_terminal: 0,
                parked: None,
                grace: self.grace,
                buffer: Vec::new(),
                buffered: 0,
                buffer_limit: self.buffer,
                backlog_limit: self.backlog,
                end: None,
                turn: None,
                next_turn: 0,
                queue: VecDeque::new(),
                queued_bytes: 0,
                next_item: 0,
                routes: HashMap::new(),
                open: Vec::new(),
                answered: VecDeque::new(),
                setup: HashMap::new(),
                latest: HashMap::new(),
                cwd: None,
                app,
                sealed: false,
                wake_pump: false,
                just_parked: false,
                changes: Vec::new(),
            }),
            wake: tokio::sync::Notify::new(),
        });
        self.runs.lock().unwrap().insert(live.id, live.clone());
        tokio::spawn(live.clone().pump(lines, calls));
        let attached = joining.and_then(|joining| live.join(joining, Join::Start).ok());
        let attached = match attached {
            Some((attached, ..)) => Some(attached),
            None => {
                live.locked(State::after_leaving);
                None
            }
        };
        (live, attached)
    }

    /// Keep `run` for [`Lot::grace`] with no page on it: what the agent
    /// says is kept, page tool calls fail, and the process ends if no page
    /// comes back in time.
    pub fn park(self: &Arc<Self>, run: AgentRun) {
        self.start(run, None, None, None);
    }

    fn all(&self) -> Vec<Arc<Live>> {
        self.runs.lock().unwrap().values().cloned().collect()
    }

    /// The parked runs `owner` may resume.
    pub fn list(&self, owner: &str) -> Vec<Value> {
        let mut parked: Vec<(Instant, Value)> = self
            .all()
            .into_iter()
            .filter(|live| live.owner.as_deref() == Some(owner))
            .filter_map(|live| {
                let since = live.parked_since()?;
                let mut summary = live.summary()?;
                summary["parkedSeconds"] = json!(since.elapsed().as_secs());
                Some((since, summary))
            })
            .collect();
        parked.sort_by_key(|(since, _)| *since);
        parked.into_iter().map(|(_, summary)| summary).collect()
    }

    /// Parked runs.
    pub fn len(&self) -> usize {
        self.all()
            .iter()
            .filter(|live| live.parked_since().is_some())
            .count()
    }

    /// Take back parked run `id` (only for its owner): the answer to
    /// `_webacp/resume` and what the agent said meanwhile.
    pub fn resume(
        &self,
        id: u64,
        owner: &str,
        joining: Joining,
    ) -> Option<(Attached, Value, Vec<String>)> {
        let live = self.runs.lock().unwrap().get(&id).cloned()?;
        if live.owner.as_deref() != Some(owner) {
            return None;
        }
        live.join(joining, Join::Resume).ok()
    }

    /// Attach to the running agent of app `scope` (an origin, or a
    /// program's name: [`Live::scope`]) that holds `session`
    /// (`_webacp/attach`).
    pub fn attach(
        &self,
        scope: &str,
        session: &str,
        joining: Joining,
    ) -> Result<(Attached, Value, Vec<String>), Refusal> {
        let mut lives: Vec<(bool, Instant, Arc<Live>)> = self
            .all()
            .into_iter()
            .filter(|live| live.scope.as_deref() == Some(scope))
            .filter_map(|live| {
                let st = live.state.lock().unwrap();
                let run = st.run.as_ref()?;
                (st.end.is_none() && run.sessions.iter().any(|s| s == session))
                    .then(|| (st.parked.is_none(), run.started))
                    .map(|(on, started)| (on, started, live.clone()))
            })
            .collect();
        // The one pages are on, else the latest.
        lives.sort_by_key(|(on, started, _)| std::cmp::Reverse((*on, *started)));
        let Some((.., live)) = lives.into_iter().next() else {
            return Err((
                crate::channel::AGENT_UNAVAILABLE,
                format!(
                    "No running agent of this app holds session {session:?}: start one and `session/load` it"
                ),
            ));
        };
        live.join(joining, Join::Attach(session.to_string()))
    }

    /// End every run `owner` left parked: it started a new agent instead
    /// of resuming.
    pub fn end_owned(&self, owner: &str) -> usize {
        let ended: Vec<Arc<Live>> = {
            let mut runs = self.runs.lock().unwrap();
            let ids: Vec<u64> = runs
                .values()
                .filter(|live| {
                    live.owner.as_deref() == Some(owner) && live.parked_since().is_some()
                })
                .map(|live| live.id)
                .collect();
            ids.iter().filter_map(|id| runs.remove(id)).collect()
        };
        for live in &ended {
            live.locked(|st| {
                st.end = Some("its page started another agent");
                st.wake_pump = true;
            });
        }
        ended.len()
    }

    /// More runs parked than `max_parked`: the oldest go.
    fn keep_within_bounds(&self) {
        let ended: Vec<Arc<Live>> = {
            let mut runs = self.runs.lock().unwrap();
            let mut parked: Vec<(Instant, u64)> = runs
                .values()
                .filter_map(|live| live.parked_since().map(|since| (since, live.id)))
                .collect();
            parked.sort();
            let over = parked.len().saturating_sub(self.max);
            parked[..over]
                .iter()
                .filter_map(|(_, id)| runs.remove(id))
                .collect()
        };
        for live in ended {
            live.locked(|st| {
                st.end = Some("too many runs parked");
                st.wake_pump = true;
            });
        }
    }
}

/// Agents a test plays itself: `AgentRun::start` of an agent id a test is
/// waiting for gives that test the agent's two ends instead of a process
/// (a `cat` stands in for the process, to have one to end).
#[cfg(all(test, unix))]
pub mod scripted {
    use super::*;

    /// The agent's side of a scripted run.
    pub struct Agent {
        /// What the device sent the agent, line by line.
        pub heard: mpsc::UnboundedReceiver<String>,
        /// What the agent says (dropped: the agent exited).
        pub says: Option<mpsc::UnboundedSender<String>>,
    }

    impl Agent {
        /// The next message the device sent the agent (within 5 s).
        pub async fn next(&mut self) -> Value {
            let line = tokio::time::timeout(Duration::from_secs(5), self.heard.recv())
                .await
                .expect("the device sent the agent something in time")
                .expect("the device still talks to the agent");
            serde_json::from_str(&line).expect("JSON")
        }

        /// Nothing more reaches the agent within `ms`.
        pub async fn quiet(&mut self, ms: u64) -> bool {
            tokio::time::timeout(Duration::from_millis(ms), self.heard.recv())
                .await
                .is_err()
        }

        pub fn say(&self, message: Value) {
            self.says_line(message.to_string());
        }

        pub fn says_line(&self, line: String) {
            let _ = self.says.as_ref().expect("still running").send(line);
        }

        /// The process exits.
        pub fn exit(&mut self) {
            self.says = None;
        }
    }

    static WAITING: Mutex<Vec<(String, oneshot::Sender<Agent>)>> = Mutex::new(Vec::new());

    /// The next run of agent `id` is played by the caller.
    pub fn expect(id: &str) -> oneshot::Receiver<Agent> {
        let (tx, rx) = oneshot::channel();
        WAITING.lock().unwrap().push((id.to_string(), tx));
        rx
    }

    pub(super) fn take(id: &str) -> Option<oneshot::Sender<Agent>> {
        let mut waiting = WAITING.lock().unwrap();
        let at = waiting.iter().position(|(w, _)| w == id)?;
        Some(waiting.remove(at).1)
    }

    pub(super) fn run(
        cfg: &Arc<Config>,
        spec: AgentSpec,
        owner: Option<String>,
        tools: Vec<Value>,
        mut running: RunningGuard,
        to: oneshot::Sender<Agent>,
    ) -> AgentRun {
        let mut child = Command::new("cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .process_group(0)
            .spawn()
            .expect("cat");
        if let Some(pid) = child.id() {
            cfg.running.1.lock().unwrap().insert(pid);
            running.1 = Some(pid);
        }
        let held = child.stdin.take().expect("piped");
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let (heard_tx, heard) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                let _ = heard_tx.send(line);
            }
            drop(held); // the process ends with its input
        });
        let (says, lines) = mpsc::unbounded_channel();
        let _ = to.send(Agent {
            heard,
            says: Some(says),
        });
        let slot = cfg.mcp.new_slot();
        let (slot_guard, calls) = cfg.mcp.register(slot);
        cfg.mcp.set_tools(slot, tools);
        AgentRun {
            id: NEXT_RUN.fetch_add(1, Ordering::SeqCst),
            recorder: crate::workspace::Recorder::new(&spec.id, None),
            spec,
            owner,
            stdin: stdin_tx,
            lines,
            child,
            stderr: Arc::new(Mutex::new(VecDeque::new())),
            slot,
            calls,
            _slot: slot_guard,
            running,
            takes_options: false,
            mcp_http: false,
            init_id: None,
            init_result: None,
            setups: HashMap::new(),
            setup_context: HashMap::new(),
            context: HashMap::new(),
            sessions: Vec::new(),
            pending_permissions: HashMap::new(),
            started: Instant::now(),
            _using: None,
        }
    }
}

// Many tests here start a fake agent as a child process and are Unix only; where they are left
// out (Windows), what only they use would be dead code to the lints.
#[cfg(test)]
#[cfg_attr(not(unix), allow(dead_code, unused_imports))]
mod tests {
    use super::*;

    #[test]
    fn running_is_capped() {
        let running = Arc::new(Running::new());
        let a = running.claim(2).unwrap();
        let _b = running.claim(2).unwrap();
        assert!(running.claim(2).is_none());
        drop(a);
        assert_eq!(running.count(), 1);
        assert!(running.claim(2).is_some());
    }

    #[test]
    fn a_limit_of_zero_is_no_limit() {
        let running = Arc::new(Running::new());
        let guards: Vec<_> = (0..20).map(|_| running.claim(0).unwrap()).collect();
        assert_eq!(running.count(), 20);
        drop(guards);
    }

    #[test]
    fn park_settings_default_and_stay_in_bounds() {
        let lot = Lot::new(None, None);
        assert_eq!(
            (lot.grace(), lot.max()),
            (Duration::from_secs(2 * 60 * 60), 8)
        );
        let lot = Lot::new(Some(30), Some(3));
        assert_eq!((lot.grace(), lot.max()), (Duration::from_secs(30 * 60), 3));
        let lot = Lot::new(Some(0), Some(0));
        assert_eq!((lot.grace(), lot.max()), (Duration::from_secs(60), 1));
        let lot = Lot::new(Some(100_000), Some(1_000));
        assert_eq!(
            (lot.grace(), lot.max()),
            (Duration::from_secs(24 * 60 * 60), 64)
        );
    }

    fn lot(grace: Duration, max: usize, buffer: usize) -> Arc<Lot> {
        Arc::new(Lot::with(grace, max, buffer, TERMINAL_BACKLOG))
    }

    fn joining() -> Joining {
        Joining {
            label: "test".into(),
            tools: None,
            instructions: None,
            sealed: false,
        }
    }

    /// A run whose agent is `cat` (it says back every line it is sent),
    /// owned by page `owner`, with a session open: it parks.
    #[cfg(unix)]
    fn echo_run(running: &Arc<Running>, owner: &str) -> AgentRun {
        use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};
        let mut child = Command::new("cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .process_group(0)
            .spawn()
            .expect("cat");
        let mut guard = running.claim(0).unwrap();
        let pid = child.id().unwrap();
        running.1.lock().unwrap().insert(pid);
        guard.1 = Some(pid);
        let mut stdin = child.stdin.take().unwrap();
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(mut line) = stdin_rx.recv().await {
                line.push('\n');
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });
        let stdout = child.stdout.take().unwrap();
        let (lines_tx, lines) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if lines_tx.send(line).is_err() {
                    break;
                }
            }
        });
        let (slot_guard, calls) = crate::mcp::Hub::detached().register(1);
        AgentRun {
            id: NEXT_RUN.fetch_add(1, Ordering::SeqCst),
            spec: crate::agents::builtin().remove(0),
            owner: Some(owner.to_string()),
            stdin: stdin_tx,
            lines,
            child,
            stderr: Arc::new(Mutex::new(VecDeque::new())),
            slot: 1,
            calls,
            _slot: slot_guard,
            running: guard,
            takes_options: false,
            mcp_http: false,
            init_id: None,
            init_result: None,
            setups: HashMap::new(),
            setup_context: HashMap::new(),
            context: HashMap::new(),
            sessions: vec!["s1".into()],
            pending_permissions: HashMap::new(),
            started: Instant::now(),
            recorder: crate::workspace::Recorder::new("echo", None),
            _using: None,
        }
    }

    /// Whether `what` comes true within 5 s.
    async fn until(what: impl Fn() -> bool) -> bool {
        for _ in 0..100 {
            if what() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_parked_run_waits_its_grace_then_ends() {
        let running = Arc::new(Running::new());
        let lot = lot(Duration::from_millis(400), 8, PARK_BUFFER_BYTES);
        let run = echo_run(&running, "k");
        let id = run.id;
        lot.park(run);
        assert_eq!(running.count(), 0, "a parked run does not count as running");
        let listed = lot.list("k");
        assert_eq!((listed.len(), listed[0]["run"].as_u64()), (1, Some(id)));
        assert!(listed[0]["parkedSeconds"].is_u64());
        assert!(lot.list("another page").is_empty());
        assert!(until(|| lot.len() == 0).await, "it ends after its grace");
        assert!(
            until(|| running.1.lock().unwrap().is_empty()).await,
            "and its process with it"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_resumed_run_brings_what_it_said_while_parked() {
        let running = Arc::new(Running::new());
        let lot = lot(Duration::from_secs(60), 8, PARK_BUFFER_BYTES);
        let run = echo_run(&running, "k");
        let id = run.id;
        run.send(&json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1" } }));
        lot.park(run);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            lot.resume(id, "another page", joining()).is_none(),
            "only its own page"
        );
        let (run, _, buffer) = lot.resume(id, "k", joining()).expect("resumed");
        assert_eq!(buffer.len(), 1);
        assert!(buffer[0].contains("session/update"));
        assert_eq!((running.count(), lot.len()), (1, 0), "it counts again");
        run.leave(true);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_oldest_parked_run_goes_over_the_cap() {
        let running = Arc::new(Running::new());
        let lot = lot(Duration::from_secs(60), 2, PARK_BUFFER_BYTES);
        let runs: Vec<AgentRun> = (0..3).map(|_| echo_run(&running, "k")).collect();
        let first = runs[0].id;
        for run in runs {
            lot.park(run);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(lot.len(), 2);
        assert!(
            lot.list("k")
                .iter()
                .all(|r| r["run"].as_u64() != Some(first))
        );
        assert!(
            until(|| running.1.lock().unwrap().len() == 2).await,
            "the oldest one ended"
        );
        assert_eq!(lot.end_owned("k"), 2);
        assert!(until(|| running.1.lock().unwrap().is_empty()).await);
    }

    /// A page that does not keep up is let go; the agent and the other
    /// page go on as if it were not there.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_page_that_falls_behind_holds_up_no_one() {
        let running = Arc::new(Running::new());
        let lot = Arc::new(Lot::with(
            Duration::from_secs(60),
            8,
            PARK_BUFFER_BYTES,
            2_000,
        ));
        let (_, a) = lot.start(
            echo_run(&running, "k"),
            Some(("app".into(), "https://app.example".into())),
            None,
            Some(joining()),
        );
        let a = a.unwrap();
        let (mut slow, ..) = lot.attach("https://app.example", "s1", joining()).unwrap();
        let live = a.live.clone();
        let reader = tokio::spawn(async move {
            let mut a = a;
            let mut heard = 0;
            while heard < 100 {
                match a.recv().await {
                    Some(ToTerminal::Line(line)) if line.contains("\"plan\"") => heard += 1,
                    Some(_) => {}
                    None => panic!("the page that keeps up stays"),
                }
            }
            a
        });
        let line = json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
            "update": { "sessionUpdate": "plan", "entries": [], "pad": "x".repeat(100) } } });
        for _ in 0..100 {
            live.with_run(|run| run.send(&line));
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        let a = tokio::time::timeout(Duration::from_secs(5), reader)
            .await
            .expect("everything, in time")
            .unwrap();
        let mut last = None;
        while let Some(item) = tokio::time::timeout(Duration::from_secs(5), slow.recv())
            .await
            .unwrap()
        {
            if let ToTerminal::Line(line) = item {
                last = Some(line);
            }
        }
        assert!(
            last.unwrap().contains("_webacp/detached"),
            "it is told why, last"
        );
        assert_eq!(live.locked(|st| st.terminals.len()), 1);
        assert_eq!(running.count(), 1);
        a.leave(true);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_parked_run_that_says_too_much_ends() {
        let running = Arc::new(Running::new());
        let lot = lot(Duration::from_secs(60), 8, 100);
        let run = echo_run(&running, "k");
        run.send(&json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "x": "x".repeat(200) } }));
        lot.park(run);
        assert!(until(|| lot.len() == 0).await, "given up");
        assert!(
            until(|| running.1.lock().unwrap().is_empty()).await,
            "process ended"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn marked_blocks_reach_the_agent_unmarked_and_in_order() {
        let running = Arc::new(Running::new());
        let mut run = echo_run(&running, "k");
        run.send_from_page(&json!({ "jsonrpc": "2.0", "id": 5, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": [
            { "type": "text", "text": "<guide>Draw.</guide>", "_meta": { "webacp": { "context": true }, "x": 1 } },
            { "type": "text", "text": "Plan my week" },
            { "type": "text", "text": "Notes", "_meta": { "webacp": { "context": true } } }] } }));
        let line = tokio::time::timeout(Duration::from_secs(5), run.lines.recv())
            .await
            .unwrap()
            .unwrap();
        let got: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            got["params"]["prompt"],
            json!([{ "type": "text", "text": "<guide>Draw.</guide>", "_meta": { "x": 1 } },
                   { "type": "text", "text": "Plan my week" }, { "type": "text", "text": "Notes" }])
        );
        run.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_permission_request_expires_while_parked_and_the_page_hears_of_it() {
        let running = Arc::new(Running::new());
        let lot = lot(Duration::from_secs(60), 8, PARK_BUFFER_BYTES);
        let mut run = echo_run(&running, "k");
        let id = run.id;
        let asked = Instant::now()
            .checked_sub(PERMISSION_TIMEOUT)
            .expect("this computer has been up for 5 minutes");
        run.pending_permissions
            .insert(id_key(&json!(7)), (json!(7), asked));
        lot.park(run);
        tokio::time::sleep(Duration::from_millis(300)).await;
        let (run, _, buffer) = lot.resume(id, "k", joining()).expect("resumed");
        assert!(
            run.live
                .with_run(|run| run.pending_permissions.is_empty())
                .unwrap(),
            "answered `cancelled`"
        );
        assert!(
            buffer
                .iter()
                .any(|l| l.contains("_webacp/permission_expired") && l.contains(r#""id":7"#)),
            "{buffer:?}"
        );
        run.leave(true);
    }
}
