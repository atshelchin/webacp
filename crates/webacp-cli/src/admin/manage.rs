//! Managing this computer from a web page (`docs/DESIGN.md` §16): once
//! webacp is installed and signed in, the person never has to sit at the
//! computer again. A management page (the official console by default) may:
//!
//! - see each agent: installed, signed in, which API keys are set;
//! - install an agent, by the one recipe webacp ships for it (its npm
//!   package, which webacp keeps current, or the vendor's own installer):
//!   a page names an agent, never a command;
//! - sign an agent in: the agent's own login runs here in a terminal, and
//!   the link, the one-time code and any "paste the code" prompt go to the
//!   page, so the person signs in on their phone;
//! - set an agent's API key, kept here (`secrets.json`, the user's only)
//!   and given to that agent's processes; never sent back to any page;
//! - restart webacp.
//!
//! Every action is logged (`manage.log`) and shown on the computer's
//! desktop. Agents defined in `config.toml` may declare their own recipe
//! (`install`, `login`, `status`, `keys`): that file is the owner's.

use std::cell::OnceCell;
use std::collections::{BTreeMap, HashMap};
use std::io::{Read as _, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use webacp_proto::codes::rpc::METHOD_NOT_FOUND;

use crate::agents::{AgentSpec, CustomAgent, argv, find_command};
use crate::config::Config;
use crate::device::home::{Home, now_ms};

/// The pages that may manage this computer unless `config.toml` names others:
/// webacp.dev, whose main workspace & console live at /app (and /demo, /console redirect there).
/// same origin: both are webacp's own).
pub const CONSOLE: &str = "https://webacp.dev";
/// How much of a job's output a page gets back.
const OUTPUT_KEEP: usize = 6000;
const STATUS_LIMIT: Duration = Duration::from_secs(25);
const INSTALL_LIMIT: Duration = Duration::from_secs(20 * 60);

/// How to install an agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Install {
    /// Its npm package, installed and kept current by webacp (`managed`).
    Npm,
    /// A shell command (Unix): the vendor's installer.
    Shell(String),
}

/// How to read a status command.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum StatusKind {
    /// Signed in when it exits 0 and does not say "not logged in".
    #[default]
    Text,
    /// JSON with `loggedIn` (Claude Code).
    Json,
    /// A list of saved credentials: signed in when it lists one (OpenCode).
    Listed,
}

/// A way to make an agent work without a login of its own: settings for its
/// environment, such as using another agent's sign-in (goose on Claude Code).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub id: &'static str,
    pub label: &'static str,
    pub env: Vec<(String, String)>,
    /// The agent whose sign-in this uses, if any.
    pub uses: Option<&'static str>,
}

/// What webacp knows how to do for one agent.
#[derive(Debug, Clone, Default)]
pub struct Recipe {
    pub install: Option<Install>,
    /// The login command, as alternatives: the first whose program is here.
    pub login: Vec<Vec<String>>,
    pub login_env: Vec<(String, String)>,
    pub status: Vec<Vec<String>>,
    pub status_kind: StatusKind,
    /// The environment variables a page may set (API keys).
    pub keys: Vec<String>,
    /// Settings a page may choose instead of a login (`_webacp/manage/use`).
    pub choices: Vec<Choice>,
    /// What the sign-in button says, when "Sign in" would not say enough.
    pub login_label: Option<&'static str>,
}

/// The recipe for `spec`: from `config.toml` for an agent defined there,
/// else the built-in one (if any).
pub fn recipe(cfg: &Config, spec: &AgentSpec) -> Recipe {
    recipe_with(cfg, spec, &OnceCell::new())
}

// Read custom agents only when needed and once per listing, so a later
// request still sees any changes the owner made to config.toml.
fn recipe_with(cfg: &Config, spec: &AgentSpec, custom: &OnceCell<Vec<CustomAgent>>) -> Recipe {
    if spec.custom {
        let agents = custom.get_or_init(|| cfg.home.config().unwrap_or_default().agents);
        let Some(custom) = agents.iter().find(|a| a.id == spec.id) else {
            return Recipe::default();
        };
        let commands = |args: &[String]| {
            if args.is_empty() {
                Vec::new()
            } else {
                vec![args.to_vec()]
            }
        };
        return Recipe {
            install: custom.install.clone().map(Install::Shell),
            login: commands(&custom.login),
            status: commands(&custom.status),
            keys: custom.keys.clone(),
            ..Recipe::default()
        };
    }
    // Prefer the installed CLI. The npx fallback takes the same arguments.
    let alternatives = |cli: &str, package: &str, args: &[&str]| {
        let mut local = argv(&[cli]);
        let mut npx = argv(&["npx", "-y", package]);
        let args = argv(args);
        local.extend_from_slice(&args);
        npx.extend(args);
        vec![local, npx]
    };
    let unix = |script: &str| (!cfg!(windows)).then(|| Install::Shell(script.to_string()));
    match spec.id.as_str() {
        "claude" => Recipe {
            install: Some(Install::Npm),
            login: alternatives("claude", "@anthropic-ai/claude-code", &["auth", "login"]),
            status: alternatives(
                "claude",
                "@anthropic-ai/claude-code",
                &["auth", "status", "--json"],
            ),
            status_kind: StatusKind::Json,
            keys: argv(&["ANTHROPIC_API_KEY"]),
            ..Recipe::default()
        },
        "codex" => Recipe {
            install: Some(Install::Npm),
            login: alternatives("codex", "@openai/codex", &["login", "--device-auth"]),
            status: alternatives("codex", "@openai/codex", &["login", "status"]),
            keys: argv(&["OPENAI_API_KEY"]),
            ..Recipe::default()
        },
        "codebuddy" => Recipe {
            install: Some(Install::Npm),
            ..Recipe::default()
        },
        // Its installer (its npm package is an old line); signing in to
        // OpenAI with the same device code as Codex (checked with 2.3.2).
        "opencode" => Recipe {
            install: unix("curl -fsSL https://opencode.ai/install | bash"),
            login: vec![argv(&[
                "opencode",
                "auth",
                "login",
                "openai",
                "--method",
                "chatgpt-headless",
            ])],
            status: vec![argv(&["opencode", "auth", "list"])],
            status_kind: StatusKind::Listed,
            login_label: Some("Sign in to OpenAI"),
            keys: argv(&["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]),
            ..Recipe::default()
        },
        // goose has no login of its own: it runs on a provider, which can be
        // Claude Code itself, signed in already (checked with 1.60.1).
        "goose" => Recipe {
            install: unix(
                "curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash",
            ),
            choices: vec![Choice {
                id: "claude-code",
                label: "Use Claude Code's sign-in",
                env: vec![
                    ("GOOSE_PROVIDER".into(), "claude-code".into()),
                    ("GOOSE_MODEL".into(), "default".into()),
                ],
                uses: Some("claude"),
            }],
            ..Recipe::default()
        },
        _ => Recipe::default(),
    }
}

/// The first alternative whose program is on `path`, as (program, args).
fn pick(
    alternatives: &[Vec<String>],
    path: &std::ffi::OsStr,
) -> Option<(std::path::PathBuf, Vec<String>)> {
    alternatives.iter().find_map(|alt| {
        let (program, args) = alt.split_first()?;
        Some((find_command(program, path)?, args.to_vec()))
    })
}

// --- secrets ---

/// `secrets.json`: agent → variable → value.
type AgentEnv = BTreeMap<String, String>;
type Secrets = BTreeMap<String, AgentEnv>;

fn secrets(home: &Home) -> Secrets {
    std::fs::read_to_string(home.dir().join("secrets.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// The API keys set for `agent`, for its processes' environment.
pub fn secret_env(home: &Home, agent: &str) -> Vec<(String, String)> {
    secrets(home)
        .remove(agent)
        .map(|m| m.into_iter().collect())
        .unwrap_or_default()
}

/// Set (or with `None`, remove) one of `agent`'s keys.
fn set_secret(home: &Home, agent: &str, name: &str, value: Option<&str>) -> anyhow::Result<()> {
    let mut all = secrets(home);
    let entry = all.entry(agent.to_string()).or_default();
    match value {
        Some(v) => entry.insert(name.to_string(), v.to_string()),
        None => entry.remove(name),
    };
    all.retain(|_, m| !m.is_empty());
    home.write_private_file("secrets.json", &serde_json::to_string_pretty(&all)?)
}

/// The choice in effect for `agent`: all its settings are set as it says.
fn chosen(env: &AgentEnv, recipe: &Recipe) -> Option<&'static str> {
    recipe
        .choices
        .iter()
        .find(|c| c.env.iter().all(|(k, v)| env.get(k) == Some(v)))
        .map(|c| c.id)
}

// --- jobs: an install or a login, run here, watched from a page ---

pub struct Job {
    id: String,
    agent: String,
    kind: &'static str,
    /// `running`, `done`, `failed`, `cancelled`.
    state: &'static str,
    raw: String,
    output: String,
    url: Option<String>,
    code: Option<String>,
    prompt: Option<&'static str>,
    detail: String,
    started: u64,
    ended: Option<u64>,
    input: Option<Box<dyn Write + Send>>,
    killer: Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
}

impl Job {
    fn new(id: String, agent: &str, kind: &'static str) -> Job {
        Job {
            id,
            agent: agent.to_string(),
            kind,
            state: "running",
            raw: String::new(),
            output: String::new(),
            url: None,
            code: None,
            prompt: None,
            detail: String::new(),
            started: now_ms(),
            ended: None,
            input: None,
            killer: None,
        }
    }

    /// More of the program's output: what a person needs out of it.
    fn feed(&mut self, bytes: &[u8]) {
        self.raw.push_str(&String::from_utf8_lossy(bytes));
        if self.raw.len() > 64_000 {
            let cut = self.raw.len() - 48_000;
            let cut = (cut..self.raw.len())
                .find(|i| self.raw.is_char_boundary(*i))
                .unwrap_or(0);
            self.raw.drain(..cut);
        }
        let clean = plain(&self.raw);
        if self.url.is_none() {
            self.url = first_url(&self.raw);
        }
        if self.code.is_none() {
            self.code = one_time_code(&clean);
        }
        let lower = clean.to_lowercase();
        self.prompt = (lower.contains("paste code")
            || lower.contains("paste the code")
            || lower.contains("paste your code"))
        .then_some("code");
        let start = clean.len().saturating_sub(OUTPUT_KEEP);
        let start = (start..clean.len())
            .find(|i| clean.is_char_boundary(*i))
            .unwrap_or(clean.len());
        self.output = clean[start..].to_string();
    }

    fn finish(&mut self, ok: bool, detail: &str) {
        if self.state == "running" {
            self.state = if ok { "done" } else { "failed" };
        }
        if !detail.is_empty() {
            self.detail = detail.to_string();
        }
        self.ended = Some(now_ms());
        self.input = None;
        self.killer = None;
        self.prompt = None;
    }

    fn snapshot(&self) -> Value {
        json!({
            "job": self.id, "agent": self.agent, "kind": self.kind, "state": self.state,
            "output": self.output, "url": self.url, "code": self.code, "prompt": self.prompt,
            "detail": self.detail, "started": self.started, "ended": self.ended,
        })
    }
}

#[derive(Default)]
pub struct Jobs {
    jobs: Mutex<HashMap<String, Arc<Mutex<Job>>>>,
    next: AtomicU64,
    /// The last check of each agent (`_webacp/manage/check`, `try`).
    checks: Mutex<HashMap<String, Value>>,
}

impl Jobs {
    fn start(&self, agent: &str, kind: &'static str) -> Result<Arc<Mutex<Job>>, String> {
        let mut jobs = self.jobs.lock().unwrap();
        // One at a time per agent; finished ones are kept an hour, for a page that comes back.
        let hour_ago = now_ms().saturating_sub(3_600_000);
        jobs.retain(|_, j| j.lock().unwrap().ended.is_none_or(|e| e > hour_ago));
        if jobs.values().any(|j| {
            let j = j.lock().unwrap();
            j.agent == agent && j.state == "running"
        }) {
            return Err(format!(
                "Something is already being done for {agent}: wait for it, or cancel it"
            ));
        }
        let id = format!(
            "{kind}-{}-{}",
            now_ms(),
            self.next.fetch_add(1, Ordering::Relaxed)
        );
        let job = Arc::new(Mutex::new(Job::new(id.clone(), agent, kind)));
        jobs.insert(id, job.clone());
        Ok(job)
    }

    fn get(&self, params: &Value) -> Result<Arc<Mutex<Job>>, Refusal> {
        let id = params["job"].as_str().unwrap_or_default();
        self.jobs
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| (INVALID, "No such job".into()))
    }

    fn list(&self) -> Vec<Value> {
        self.jobs
            .lock()
            .unwrap()
            .values()
            .map(|j| j.lock().unwrap().snapshot())
            .collect()
    }
}

/// The text as a terminal would show it, without its control sequences.
pub fn plain(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                // CSI: ESC [ … final byte @–~
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC: ESC ] … BEL or ESC \
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.peek() == Some(&'\\')) {
                            if c == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {}
            },
            '\r' => {
                if chars.peek() != Some(&'\n') {
                    out.push('\n');
                }
            }
            '\x07' | '\x08' | '\x04' => {}
            c => out.push(c),
        }
    }
    out
}

/// The first https link in the output (links may come inside terminal
/// hyperlink sequences, so the raw text is searched).
pub fn first_url(raw: &str) -> Option<String> {
    let start = raw.find("https://")?;
    let url: String = raw[start..]
        .chars()
        .take_while(|c| {
            !c.is_whitespace() && !c.is_control() && !matches!(c, '"' | '\'' | '<' | '>' | '`')
        })
        .collect();
    (url.len() > "https://".len() + 3).then_some(url)
}

/// A one-time code shown for typing elsewhere, like `TPOS-GUHSN`.
pub fn one_time_code(clean: &str) -> Option<String> {
    clean
        .split(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | ':' | ',' | '.'))
        .find_map(|word| {
            let (a, b) = word.split_once('-')?;
            let part = |p: &str, min: usize, max: usize| {
                (min..=max).contains(&p.len())
                    && p.chars()
                        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            };
            let has_letter = word.chars().any(|c| c.is_ascii_uppercase());
            (part(a, 4, 4) && part(b, 4, 6) && has_letter).then(|| word.to_string())
        })
}

/// Put no-op `open`, `xdg-open` and friends first on a login's `PATH` on Unix.
fn no_browser(
    cmd: &mut portable_pty::CommandBuilder,
    data: &std::path::Path,
) -> std::io::Result<()> {
    if cfg!(windows) {
        return Ok(());
    }
    let dir = data.join("no-browser");
    std::fs::create_dir_all(&dir)?;
    for name in [
        "open",
        "xdg-open",
        "x-www-browser",
        "sensible-browser",
        "www-browser",
        "gnome-open",
        "kde-open",
    ] {
        let file = dir.join(name);
        if !file.exists() {
            std::fs::write(
                &file,
                "#!/bin/sh\n# webacp: a login started from a page opens no browser here.\nexit 0\n",
            )?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755))?;
            }
        }
    }
    let mut path = dir.as_os_str().to_owned();
    path.push(":");
    path.push(cmd.get_env("PATH").unwrap_or_default());
    cmd.env("PATH", path);
    cmd.env("BROWSER", dir.join("open"));
    Ok(())
}

/// Run `program args` in a terminal of its own, feeding `job`; the job
/// ends when it exits (or after `limit`).
fn run_in_terminal(
    cfg: &Config,
    job: Arc<Mutex<Job>>,
    program: std::path::PathBuf,
    args: Vec<String>,
    env: Vec<(String, String)>,
    limit: Duration,
) -> anyhow::Result<()> {
    // A login must not open a browser on a computer nobody may be at: the
    // link goes to the page instead.
    let mut cmd = super::terminal::command(cfg, program, &args, cfg.env.path.clone());
    let _ = no_browser(&mut cmd, &cfg.home.data_dir());
    for (name, value) in env {
        cmd.env(name, value);
    }
    // Wide, so that long links are not wrapped.
    let size = portable_pty::PtySize {
        rows: 50,
        cols: 4000,
        pixel_width: 0,
        pixel_height: 0,
    };
    let (mut child, master) = super::terminal::spawn(size, cmd, "it")?;
    let mut reader = master.try_clone_reader()?;
    {
        let mut j = job.lock().unwrap();
        j.input = Some(master.take_writer()?);
        j.killer = Some(child.clone_killer());
    }
    let feed = job.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            feed.lock().unwrap().feed(&buf[..n]);
        }
    });
    let killer = child.clone_killer();
    let timer = job.clone();
    std::thread::spawn(move || {
        std::thread::sleep(limit);
        let mut j = timer.lock().unwrap();
        if j.state == "running" {
            let mut killer = killer;
            let _ = killer.kill();
            j.finish(false, "It took too long and was stopped");
        }
    });
    std::thread::spawn(move || {
        let status = child.wait();
        // Let the last output in before saying it ended.
        std::thread::sleep(Duration::from_millis(300));
        drop(master);
        let ok = status.as_ref().is_ok_and(|s| s.success());
        let detail = match &status {
            Ok(s) if !s.success() => format!("It ended with {}", s.exit_code()),
            Err(e) => e.to_string(),
            _ => String::new(),
        };
        job.lock().unwrap().finish(ok, &detail);
    });
    Ok(())
}

/// Whether `spec` is signed in, as its status command says (`None`: no way
/// to tell here), and a few words on how (never an account's address).
async fn signed_in(cfg: &Config, recipe: &Recipe) -> Option<(bool, String)> {
    let (program, args) = pick(&recipe.status, &cfg.env.path)?;
    let mut cmd = cfg.env.command(program);
    cmd.args(args).stdin(std::process::Stdio::null());
    let out = tokio::time::timeout(STATUS_LIMIT, cmd.output())
        .await
        .ok()?
        .ok()?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let lower = plain(&text).to_lowercase();
    Some(match recipe.status_kind {
        StatusKind::Json => {
            let status: Value = serde_json::from_slice(&out.stdout).ok()?;
            let how = status["authMethod"].as_str().unwrap_or_default();
            (
                status["loggedIn"] == true,
                if how.is_empty() {
                    String::new()
                } else {
                    format!("with {how}")
                },
            )
        }
        StatusKind::Text => (
            out.status.success()
                && !lower.contains("not logged in")
                && !lower.contains("not authenticated"),
            String::new(),
        ),
        StatusKind::Listed => {
            // The saved credentials, by name: "OpenCode Go", "OpenAI".
            let names: Vec<String> = plain(&text)
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty() && !l.contains('@'))
                .filter_map(|l| {
                    l.split("  ")
                        .map(str::trim)
                        .find(|w| !w.is_empty())
                        .map(str::to_string)
                })
                .take(6)
                .collect();
            let ok = out.status.success()
                && ["stored", "oauth", "api key", "logged in"]
                    .iter()
                    .any(|w| lower.contains(w));
            (
                ok,
                if names.is_empty() {
                    String::new()
                } else {
                    names.join(", ")
                },
            )
        }
    })
}

/// goose's provider: chosen here, else in its own config.
fn goose_provider(env: &AgentEnv) -> Option<String> {
    if let Some(provider) = env.get("GOOSE_PROVIDER") {
        return Some(provider.clone());
    }
    let config = crate::device::home::home_dir()?.join(".config/goose/config.yaml");
    let text = std::fs::read_to_string(config).ok()?;
    text.lines().find_map(|l| {
        let l = l.trim();
        l.strip_prefix("GOOSE_PROVIDER:")
            .or_else(|| l.strip_prefix("active_provider:"))
            .map(|v| v.trim().trim_matches('"').to_string())
    })
}

// --- checking that an agent works ---

/// Start `spec` the way a session does and talk to it over ACP: initialize,
/// open a session in the home folder and, with `prompt`, send one message;
/// then stop it. Any request it makes is refused (a permission: cancelled),
/// so a check changes nothing. `{starts, needsSignIn, authMethods, error,
/// reply, seconds, at}`.
async fn probe(cfg: &Config, spec: &AgentSpec, prompt: Option<&str>) -> Value {
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
    let began = std::time::Instant::now();
    let (mut cmd, _using) = match crate::agents::managed::command(cfg, spec) {
        Ok(command) => command,
        Err(error) => return json!({ "starts": false, "error": error, "at": now_ms() }),
    };
    if let Some(home) = crate::device::home::home_dir() {
        cmd.current_dir(home);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => return json!({ "starts": false, "error": e.to_string(), "at": now_ms() }),
    };
    // The process group to stop at the end (Unix: launchers start the real agent as a child).
    #[cfg(unix)]
    let pid = child.id();
    let mut stdin = child.stdin.take().expect("piped");
    let mut lines = BufReader::new(child.stdout.take().expect("piped")).lines();
    let mut stderr = BufReader::new(child.stderr.take().expect("piped")).lines();
    let err_tail = Arc::new(Mutex::new(Vec::<String>::new()));
    let tail = err_tail.clone();
    tokio::spawn(async move {
        while let Ok(Some(line)) = stderr.next_line().await {
            let mut t = tail.lock().unwrap();
            t.push(plain(&line));
            if t.len() > 8 {
                t.remove(0);
            }
        }
    });

    let mut out = json!({ "starts": false });
    let mut reply = String::new();
    let limit = if prompt.is_some() {
        Duration::from_secs(150)
    } else {
        Duration::from_secs(60)
    };
    let mut next = 0u64;
    let talk = async {
        // One request and its answer (an `Err` with the agent's message).
        macro_rules! ask {
            ($method:expr, $params:expr) => {{
                next += 1;
                let line = crate::rpc::request(next, $method, $params).to_string();
                stdin
                    .write_all(format!("{line}\n").as_bytes())
                    .await
                    .map_err(|e| e.to_string())?;
                loop {
                    let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? else {
                        return Err::<(), String>("it exited".into());
                    };
                    let Ok(m) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if m.get("method").is_some() {
                        if m["method"] == "session/update"
                            && m["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
                        {
                            reply.push_str(
                                m["params"]["update"]["content"]["text"]
                                    .as_str()
                                    .unwrap_or_default(),
                            );
                        }
                        if let Some(id) = m.get("id") {
                            let answer = if m["method"] == "session/request_permission" {
                                crate::rpc::cancelled_permission(id)
                            } else {
                                crate::rpc::error(id, METHOD_NOT_FOUND, "not during a check")
                            };
                            stdin
                                .write_all(format!("{answer}\n").as_bytes())
                                .await
                                .map_err(|e| e.to_string())?;
                        }
                        continue;
                    }
                    if m["id"] == json!(next) {
                        break match m.get("error") {
                            Some(e) => Err(e["message"].as_str().unwrap_or("an error").to_string()),
                            None => Ok(m["result"].clone()),
                        };
                    }
                }
            }};
        }
        let signed_out = |e: &str| {
            let lower = e.to_lowercase();
            [
                "auth",
                "login",
                "log in",
                "sign in",
                "api key",
                "credential",
            ]
            .iter()
            .any(|w| lower.contains(w))
        };
        let init = match ask!(
            "initialize",
            json!({ "protocolVersion": 1, "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false } })
        ) {
            Ok(init) => init,
            Err(e) => {
                out["error"] = json!(e);
                return Ok(());
            }
        };
        out["authMethods"] = json!(init["authMethods"].as_array().map(|m| {
            m
            .iter()
            .map(|a| json!({ "id": a["id"], "name": a["name"], "description": a["description"] }))
            .collect::<Vec<_>>()
        }));
        let home = crate::device::home::home_dir().unwrap_or_default();
        let session = match ask!("session/new", json!({ "cwd": home, "mcpServers": [] })) {
            Ok(s) => s,
            Err(e) => {
                out["needsSignIn"] = json!(signed_out(&e));
                out["error"] = json!(e);
                return Ok(());
            }
        };
        out["starts"] = json!(true);
        if let Some(prompt) = prompt {
            let id = session["sessionId"].clone();
            match ask!(
                "session/prompt",
                json!({ "sessionId": id, "prompt": [{ "type": "text", "text": prompt }] })
            ) {
                Ok(_) => out["reply"] = json!(reply.trim()),
                Err(e) => {
                    out["needsSignIn"] = json!(signed_out(&e));
                    out["error"] = json!(e);
                }
            }
        }
        Ok(())
    };
    match tokio::time::timeout(limit, talk).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => out["error"] = json!(e),
        Err(_) => out["error"] = json!(format!("no answer within {} s", limit.as_secs())),
    }
    if out["error"] == "it exited" {
        let tail = err_tail.lock().unwrap().join("\n");
        if !tail.is_empty() {
            out["error"] = json!(format!("it exited: {tail}"));
        }
    }
    #[cfg(unix)]
    if let Some(pid) = pid {
        // The whole group: launchers start the real agent as a child.
        unsafe {
            libc::killpg(pid as i32, libc::SIGTERM);
        }
    }
    let _ = child.kill().await;
    out["seconds"] = json!((began.elapsed().as_secs_f64() * 10.0).round() / 10.0);
    out["at"] = json!(now_ms());
    out
}

/// Append to `manage.log` and say it on the computer's desktop.
pub fn record(cfg: &Config, origin: &str, action: &str, agent: &str) {
    let line =
        json!({ "t": now_ms(), "origin": origin, "action": action, "agent": agent }).to_string();
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(cfg.home.dir().join("manage.log"))
    {
        let _ = writeln!(file, "{line}");
    }
    tracing::info!(origin, action, agent, "managed from a page");
    crate::device::status::notify_desktop("webacp", &format!("{origin}: {action} {agent}"));
}

/// The pages allowed to manage this computer.
pub fn manager_origins(cfg: &Config) -> Vec<String> {
    managers(
        cfg.home
            .config()
            .map(|c| c.manage_origins)
            .unwrap_or_default(),
    )
}

/// The pages allowed to manage this computer, given `manage_origins`.
pub fn managers(configured: Vec<String>) -> Vec<String> {
    if configured.is_empty() {
        vec![CONSOLE.to_string()]
    } else {
        configured
    }
}

pub type Refusal = (i64, String);
const INVALID: i64 = crate::pages::channel::INVALID_PARAMS;
const DENIED: i64 = crate::pages::channel::POLICY_DENIED;

fn agent<'a>(cfg: &'a Config, params: &Value) -> Result<&'a AgentSpec, Refusal> {
    let id = params["id"]
        .as_str()
        .ok_or((INVALID, "Say which agent (`id`)".to_string()))?;
    cfg.agents
        .iter()
        .find(|a| a.id == id)
        .ok_or((INVALID, format!("No agent {id} here")))
}

/// One `_webacp/manage*` request, from a page allowed to manage (checked by
/// the channel). `origin` is the page's, for the log.
pub async fn handle(
    cfg: &Arc<Config>,
    origin: &str,
    method: &str,
    params: &Value,
) -> Result<Value, Refusal> {
    match method {
        // Each agent: installed, signed in, keys; and the jobs going on.
        "_webacp/manage" => {
            // A single snapshot for key names, choices and provider. Only
            // the public fields of each agent go into its status check.
            let saved = secrets(&cfg.home);
            let empty = AgentEnv::new();
            let custom = OnceCell::new();
            let checks = cfg.agents.iter().map(|spec| {
                let r = recipe_with(cfg, spec, &custom);
                let available = spec.available(&cfg.env.path);
                let env = saved.get(&spec.id).unwrap_or(&empty);
                let mut row = json!({
                    "id": spec.id, "name": spec.name, "available": available,
                    "install": match &r.install { Some(Install::Npm) => Some("npm"), Some(Install::Shell(_)) => Some("installer"), None => None },
                    "login": pick(&r.login, &cfg.env.path).is_some(),
                    "keys": r.keys, "keysSet": env.keys().collect::<Vec<_>>(),
                    "choices": r.choices.iter().map(|c| json!({ "id": c.id, "label": c.label, "uses": c.uses })).collect::<Vec<_>>(),
                    "chosen": chosen(env, &r),
                    "loginLabel": r.login_label,
                    "checked": cfg.jobs.checks.lock().unwrap().get(&spec.id),
                    "detail": if spec.id == "goose" { goose_provider(env).map(|p| format!("provider: {p}")) } else { None },
                });
                async move {
                    let answer = if available { signed_in(cfg, &r).await } else { None };
                    row["signedIn"] = json!(answer.as_ref().map(|(ok, _)| *ok));
                    if let Some((_, how)) = answer.filter(|(_, how)| !how.is_empty()) {
                        row["detail"] = json!(how);
                    }
                    row
                }
            });
            // Signed in or not, asked of every installed agent at once.
            let checks = futures_util::future::join_all(checks);
            drop(saved);
            drop(custom);
            let agents = checks.await;
            Ok(
                json!({ "agents": agents, "jobs": cfg.jobs.list(), "version": env!("CARGO_PKG_VERSION"), "os": std::env::consts::OS }),
            )
        }
        "_webacp/manage/install" => {
            let spec = agent(cfg, params)?;
            let r = recipe(cfg, spec);
            let install = r.install.ok_or((
                DENIED,
                format!(
                    "webacp cannot install {} here: install it on the computer",
                    spec.name
                ),
            ))?;
            // Validate prerequisites before reserving a running job slot so a
            // failure cannot leave an orphaned "running" job behind.
            enum Ready {
                Npm(crate::agents::managed::NpmAgent),
                Shell(std::path::PathBuf, String),
            }
            let ready = match install {
                Install::Npm => Ready::Npm(
                    spec.npm
                        .clone()
                        .ok_or((DENIED, "No npm package".to_string()))?,
                ),
                Install::Shell(script) => Ready::Shell(
                    find_command("sh", &cfg.env.path)
                        .ok_or((DENIED, "No `sh` on this computer".to_string()))?,
                    script,
                ),
            };
            let job = cfg
                .jobs
                .start(&spec.id, "install")
                .map_err(|e| (DENIED, e))?;
            record(cfg, origin, "install", &spec.id);
            let id = job.lock().unwrap().id.clone();
            match ready {
                Ready::Npm(npm_agent) => {
                    let cfg = cfg.clone();
                    tokio::spawn(async move {
                        job.lock().unwrap().feed(
                            format!("Installing {} with npm…\n", npm_agent.package).as_bytes(),
                        );
                        let outcome = crate::agents::managed::install_now(&cfg, &npm_agent).await;
                        let mut j = job.lock().unwrap();
                        match outcome {
                            Ok(version) => {
                                j.feed(
                                    format!("Installed {} {version}.\n", npm_agent.package)
                                        .as_bytes(),
                                );
                                j.finish(true, "");
                            }
                            Err(e) => j.finish(false, &format!("{e:#}")),
                        }
                    });
                }
                Ready::Shell(shell, script) => {
                    if let Err(e) = run_in_terminal(
                        cfg,
                        job.clone(),
                        shell,
                        vec!["-c".into(), script],
                        Vec::new(),
                        INSTALL_LIMIT,
                    ) {
                        let msg = format!("{e:#}");
                        job.lock().unwrap().finish(false, &msg);
                        return Err((DENIED, msg));
                    }
                }
            }
            Ok(json!({ "job": id }))
        }
        "_webacp/manage/login" => {
            let spec = agent(cfg, params)?;
            let r = recipe(cfg, spec);
            let (program, args) = pick(&r.login, &cfg.env.path)
                .ok_or((DENIED, format!("webacp cannot sign {} in from here: sign in on the computer, or set an API key", spec.name)))?;
            let job = cfg.jobs.start(&spec.id, "login").map_err(|e| (DENIED, e))?;
            record(cfg, origin, "sign in", &spec.id);
            let id = job.lock().unwrap().id.clone();
            if let Err(e) = run_in_terminal(
                cfg,
                job.clone(),
                program,
                args,
                r.login_env,
                Duration::from_secs(20 * 60),
            ) {
                let msg = format!("{e:#}");
                job.lock().unwrap().finish(false, &msg);
                return Err((DENIED, msg));
            }
            Ok(json!({ "job": id }))
        }
        "_webacp/manage/job" => {
            let job = cfg.jobs.get(params)?;
            Ok(job.lock().unwrap().snapshot())
        }
        // What the person types for the program (a pasted code), then Enter.
        "_webacp/manage/job/input" => {
            let job = cfg.jobs.get(params)?;
            let text = params["text"]
                .as_str()
                .ok_or((INVALID, "`text` is required".to_string()))?;
            if text.len() > 4096 || text.contains(['\n', '\r']) {
                return Err((INVALID, "One line, at most 4096 characters".into()));
            }
            let mut j = job.lock().unwrap();
            let input = j
                .input
                .as_mut()
                .ok_or((DENIED, "It is not waiting for anything".to_string()))?;
            input
                .write_all(format!("{text}\r").as_bytes())
                .and_then(|_| input.flush())
                .map_err(|e| (DENIED, e.to_string()))?;
            j.prompt = None;
            Ok(j.snapshot())
        }
        "_webacp/manage/job/cancel" => {
            let job = cfg.jobs.get(params)?;
            let mut j = job.lock().unwrap();
            if let Some(killer) = j.killer.as_mut() {
                let _ = killer.kill();
            }
            if j.state == "running" {
                j.state = "cancelled";
                j.finish(false, "Cancelled");
            }
            Ok(j.snapshot())
        }
        // An API key: `value` sets it, null removes it. Never sent back.
        "_webacp/manage/key" => {
            let spec = agent(cfg, params)?;
            let r = recipe(cfg, spec);
            let name = params["name"]
                .as_str()
                .ok_or((INVALID, "`name` is required".to_string()))?;
            if !r.keys.iter().any(|k| k == name) {
                return Err((INVALID, format!("{} takes no key named {name}", spec.name)));
            }
            let value = match &params["value"] {
                Value::Null => None,
                Value::String(v)
                    if !v.trim().is_empty() && v.len() <= 4096 && !v.contains(['\n', '\r']) =>
                {
                    Some(v.trim())
                }
                _ => {
                    return Err((
                        INVALID,
                        "`value` is one line of text, or null to remove it".into(),
                    ));
                }
            };
            set_secret(&cfg.home, &spec.id, name, value).map_err(|e| (DENIED, format!("{e:#}")))?;
            record(
                cfg,
                origin,
                if value.is_some() {
                    "set a key for"
                } else {
                    "removed a key of"
                },
                &spec.id,
            );
            Ok(
                json!({ "keysSet": secret_env(&cfg.home, &spec.id).into_iter().map(|(k, _)| k).collect::<Vec<_>>() }),
            )
        }
        // A choice instead of a login (`Recipe::choices`), or null to undo it.
        "_webacp/manage/use" => {
            let spec = agent(cfg, params)?;
            let r = recipe(cfg, spec);
            let picked = match params["choice"].as_str() {
                None => None,
                Some(id) => Some(
                    r.choices
                        .iter()
                        .find(|c| c.id == id)
                        .ok_or((INVALID, format!("{} has no choice {id}", spec.name)))?,
                ),
            };
            for name in r
                .choices
                .iter()
                .flat_map(|c| c.env.iter().map(|(k, _)| k.clone()))
            {
                let value = picked
                    .and_then(|c| c.env.iter().find(|(k, _)| *k == name))
                    .map(|(_, v)| v.as_str());
                set_secret(&cfg.home, &spec.id, &name, value)
                    .map_err(|e| (DENIED, format!("{e:#}")))?;
            }
            record(
                cfg,
                origin,
                &format!("chose {}", picked.map_or("nothing", |c| c.id)),
                &spec.id,
            );
            let env = secrets(&cfg.home).remove(&spec.id).unwrap_or_default();
            Ok(json!({ "chosen": chosen(&env, &r) }))
        }
        // Whether it starts (free), or with `try`, whether it answers a message
        // (a little of its quota). Remembered for the list.
        "_webacp/manage/check" | "_webacp/manage/try" => {
            let spec = agent(cfg, params)?;
            let trying = method.ends_with("/try");
            let mut result =
                probe(cfg, spec, trying.then_some("Reply with just the word OK.")).await;
            result["tried"] = json!(trying);
            cfg.jobs
                .checks
                .lock()
                .unwrap()
                .insert(spec.id.clone(), result.clone());
            if trying {
                record(cfg, origin, "tried", &spec.id);
            }
            Ok(result)
        }
        "_webacp/manage/restart" => {
            record(cfg, origin, "restart", "webacp");
            let cfg = cfg.clone();
            tokio::spawn(async move {
                // The answer goes out first.
                tokio::time::sleep(Duration::from_millis(500)).await;
                cfg.restart.notify_one();
            });
            Ok(json!({ "restarting": true }))
        }
        _ => Err((
            crate::pages::channel::METHOD_NOT_FOUND,
            format!("Unknown method {method}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn console_login_redirects_browser_openers_to_no_ops() {
        let dir = std::env::temp_dir().join(format!("webacp-login-{}", getrandom::u64().unwrap()));
        crate::device::home::private_dir_builder()
            .create(&dir)
            .unwrap();
        let mut cmd = portable_pty::CommandBuilder::new("fake-login");
        cmd.env("PATH", "/agent/bin:/usr/bin");
        cmd.env("BROWSER", "old");
        no_browser(&mut cmd, &dir).unwrap();
        let path = cmd.get_env("PATH").unwrap();
        let shims = dir.join("no-browser");
        assert_eq!(
            std::env::split_paths(path).collect::<Vec<_>>(),
            [shims.clone(), "/agent/bin".into(), "/usr/bin".into()]
        );
        assert_eq!(cmd.get_env("BROWSER"), Some(shims.join("open").as_os_str()));
        for name in ["open", "xdg-open"] {
            let opener = find_command(name, path).unwrap();
            assert_eq!(opener, shims.join(name));
            let output = std::process::Command::new(opener)
                .env_clear()
                .output()
                .unwrap();
            assert!(
                output.status.success() && output.stdout.is_empty() && output.stderr.is_empty()
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn terminal_text_is_cleaned() {
        let raw = "\x1b[90mOpen \x1b]8;;https://a.example/x?y=1\x07this link\x1b]8;;\x07\x1b[0m\r\nnext\rover";
        assert_eq!(plain(raw), "Open this link\nnext\nover");
        assert_eq!(first_url(raw).as_deref(), Some("https://a.example/x?y=1"));
    }

    #[test]
    fn links_and_codes_are_found() {
        // As Codex prints its device login.
        let codex = "1. Open this link in your browser\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mTPOS-GUHSN\x1b[0m\n";
        let mut job = Job::new("j".into(), "codex", "login");
        job.feed(codex.as_bytes());
        assert_eq!(
            job.url.as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(job.code.as_deref(), Some("TPOS-GUHSN"));
        assert_eq!(job.prompt, None);
        // As Claude Code asks for its code, in pieces.
        let mut job = Job::new("k".into(), "claude", "login");
        job.feed(b"If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x\r\n");
        job.feed(b"Paste code here if prompted > ");
        assert!(
            job.url
                .as_deref()
                .is_some_and(|u| u.starts_with("https://claude.com/cai/oauth/authorize?code=true"))
        );
        assert_eq!(job.prompt, Some("code"));
        // Not codes.
        assert_eq!(one_time_code("2026-12-10 abcd-efgh 1234-5678"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn management_lists_only_key_names_and_refreshes_on_the_next_request() {
        let mut device = crate::pages::channel::harness::Device::new("inventory");
        let cfg = Arc::get_mut(&mut device.cfg).unwrap();
        let mut custom = crate::agents::test_spec("mine", "missing", &[]);
        custom.custom = true;
        cfg.agents = vec![custom, crate::agents::test_spec("goose", "missing", &[])];
        let home = &device.cfg.home;
        let mut config = home.config().unwrap();
        config.agents.push(CustomAgent {
            id: "mine".into(),
            command: "missing".into(),
            keys: argv(&["TOKEN"]),
            ..CustomAgent::default()
        });
        home.save_config(&config).unwrap();
        set_secret(home, "mine", "TOKEN", Some("private-value")).unwrap();
        set_secret(home, "goose", "GOOSE_PROVIDER", Some("claude-code")).unwrap();
        set_secret(home, "goose", "GOOSE_MODEL", Some("default")).unwrap();
        let list = || handle(&device.cfg, CONSOLE, "_webacp/manage", &Value::Null);
        let first = list().await.unwrap();
        assert!(!first.to_string().contains("private-value"));
        let rows = &first["agents"];
        assert_eq!(rows[0]["keys"], json!(["TOKEN"]));
        assert_eq!(rows[0]["keysSet"], json!(["TOKEN"]));
        assert_eq!(rows[1]["chosen"], "claude-code");
        assert_eq!(rows[1]["detail"], "provider: claude-code");
        config.agents[0].keys.clear();
        home.save_config(&config).unwrap();
        set_secret(home, "mine", "TOKEN", None).unwrap();
        let second = list().await.unwrap();
        assert_eq!(second["agents"][0]["keys"], json!([]));
        assert_eq!(second["agents"][0]["keysSet"], json!([]));
    }

    #[test]
    fn secrets_are_the_users_only_and_per_agent() {
        let dir = std::env::temp_dir().join(format!("webacp-secrets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let home = Home::at(dir.clone());
        set_secret(&home, "codex", "OPENAI_API_KEY", Some("sk-1")).unwrap();
        set_secret(&home, "claude", "ANTHROPIC_API_KEY", Some("sk-2")).unwrap();
        assert_eq!(
            secret_env(&home, "codex"),
            vec![("OPENAI_API_KEY".to_string(), "sk-1".to_string())]
        );
        set_secret(&home, "codex", "OPENAI_API_KEY", None).unwrap();
        assert!(secret_env(&home, "codex").is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(dir.join("secrets.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }
}
