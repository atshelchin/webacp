//! One running agent process and what the device knows about it, apart
//! from the browser channel it serves: when the page goes away the run is
//! parked for [`RESUME_GRACE`], keeping the process and buffering what it
//! says, so the same page (the same browser key) can pick it up again
//! (`docs/PROTOCOL.md`, `_webacp/resume`).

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
/// How long a run whose page went away is kept for that page to return.
pub const RESUME_GRACE: Duration = Duration::from_secs(300);
/// What a parked run may buffer before it is given up.
const PARK_BUFFER_BYTES: usize = 16 * 1024 * 1024;
/// Parked runs kept at most; the oldest goes first.
const MAX_PARKED: usize = 8;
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
    pub fn send_from_page(&mut self, message: &Value) {
        self.send_prompt(message, None);
    }

    /// As [`AgentRun::send_from_page`], for a prompt the device sends itself
    /// (a scheduled task): `device` goes in front of it too, after the
    /// folder's rules, and like them is not recorded.
    pub fn send_prompt(&mut self, message: &Value, device: Option<String>) {
        self.recorder.page_said(message);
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
        if context.is_none() && earlier.is_none() && device.is_none() {
            self.send(message);
            return;
        }
        let mut message = message.clone();
        if let Some(prompt) = message
            .pointer_mut("/params/prompt")
            .and_then(Value::as_array_mut)
        {
            if let Some(earlier) = earlier {
                prompt.insert(0, serde_json::json!({ "type": "text", "text": earlier }));
            }
            if let Some(device) = device {
                prompt.insert(0, serde_json::json!({ "type": "text", "text": device }));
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

/// A parked run, as the lot lists it.
pub struct ParkedRun {
    pub summary: Value,
    pub owner: String,
    pub since: Instant,
    resume: oneshot::Sender<oneshot::Sender<(AgentRun, Vec<String>)>>,
}

/// Runs whose page went away, by run id.
#[derive(Default)]
pub struct Lot {
    runs: Mutex<HashMap<u64, ParkedRun>>,
}

impl Lot {
    /// The parked runs `owner` may resume.
    pub fn list(&self, owner: &str) -> Vec<Value> {
        self.runs
            .lock()
            .unwrap()
            .values()
            .filter(|p| p.owner == owner)
            .map(|p| {
                let mut summary = p.summary.clone();
                summary["parkedSeconds"] = json!(p.since.elapsed().as_secs());
                summary
            })
            .collect()
    }

    pub fn len(&self) -> usize {
        self.runs.lock().unwrap().len()
    }

    /// Take back parked run `id` (only for its owner), with what it said
    /// meanwhile.
    pub async fn resume(&self, id: u64, owner: &str) -> Option<(AgentRun, Vec<String>)> {
        let parked = {
            let mut runs = self.runs.lock().unwrap();
            match runs.get(&id) {
                Some(p) if p.owner == owner => runs.remove(&id)?,
                _ => return None,
            }
        };
        let (reply, answer) = oneshot::channel();
        parked.resume.send(reply).ok()?;
        let (mut run, buffer) = answer.await.ok()?;
        run.running.reclaim();
        Some((run, buffer))
    }

    /// End every run `owner` left parked: it started a new agent instead
    /// of resuming. (Dropping a parked run's handle ends its process.)
    pub fn end_owned(&self, owner: &str) -> usize {
        let mut runs = self.runs.lock().unwrap();
        let before = runs.len();
        runs.retain(|_, p| p.owner != owner);
        before - runs.len()
    }

    /// Keep `run` for [`RESUME_GRACE`]: buffer what the agent says, answer
    /// what the device answers alone, refuse page tool calls (no page to run
    /// them), and end the process if nobody resumes it in time.
    pub fn park(self: &Arc<Self>, mut run: AgentRun) {
        let Some(owner) = run.owner.clone() else {
            tokio::spawn(run.shutdown());
            return;
        };
        let id = run.id;
        run.running.release();
        let (resume, mut resumed) = oneshot::channel();
        {
            let mut runs = self.runs.lock().unwrap();
            runs.insert(
                id,
                ParkedRun {
                    summary: run.summary(),
                    owner,
                    since: Instant::now(),
                    resume,
                },
            );
            while runs.len() > MAX_PARKED {
                let oldest = runs
                    .iter()
                    .min_by_key(|(_, p)| p.since)
                    .map(|(id, _)| *id)
                    .expect("not empty");
                runs.remove(&oldest);
            }
        }
        tracing::info!(
            run = id,
            agent = run.spec.id,
            "parked; the page has {} s to come back",
            RESUME_GRACE.as_secs()
        );
        let lot = self.clone();
        tokio::spawn(async move {
            let mut buffer = Vec::new();
            let mut bytes = 0usize;
            let deadline = tokio::time::sleep(RESUME_GRACE);
            tokio::pin!(deadline);
            let mut sweep = tokio::time::interval(Duration::from_secs(10));
            let give_up = loop {
                tokio::select! {
                    asked = &mut resumed => {
                        if let Ok(reply) = asked {
                            tracing::info!(run = id, buffered = buffer.len(), "resumed");
                            let _ = reply.send((run, buffer));
                            return;
                        }
                        break "the lot dropped it";
                    }
                    line = run.lines.recv() => match line {
                        Some(line) => {
                            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                            if run.observe(&message) {
                                bytes += line.len();
                                buffer.push(line);
                                if bytes > PARK_BUFFER_BYTES {
                                    break "too much output while parked";
                                }
                            }
                        }
                        None => break "the agent exited",
                    },
                    Some(call) = run.calls.recv() => {
                        let _ = call.reply.send(Err("the web page is not connected".into()));
                    }
                    _ = sweep.tick() => { run.expire_permissions(); }
                    _ = &mut deadline => break "nobody came back",
                }
            };
            lot.runs.lock().unwrap().remove(&id);
            tracing::info!(run = id, "ended a parked run: {give_up}");
            run.shutdown().await;
        });
    }
}

#[cfg(test)]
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
}
