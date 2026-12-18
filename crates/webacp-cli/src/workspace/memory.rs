//! The app's memory (`memory/` in its folder): what conversations taught,
//! kept where every agent finds it. Agents write to it as they go (the
//! folder's rules ask them to); after a conversation the device has an agent
//! go over it once more, in the background, so nothing worth keeping is
//! lost: about the person (where they are heading, what they learn, where
//! they get stuck, their preferences, dated), decisions and why, facts of
//! the domain, work left open.
//!
//! The memory is there to help the person go further, not to hold them
//! where they are: the distiller notes where they could go next, and never
//! sums them up in labels.
//!
//! The run has no page to ask: the device answers its permission requests
//! itself, and lets it write inside `memory/` only. The [`Driver`] that does
//! so also drives an app's scheduled tasks (`super::tasks`), by their rule.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::app::Setup;
use super::{app, handoff, record};
use crate::agents::MODE_CONFIG_ID;
use crate::agents::run::{AgentRun, id_key};
use crate::config::Config;

/// `[memory]` in config.toml.
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct MemoryConfig {
    /// `false`: no upkeep after conversations (agents still write as they go).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// The agent that does it (default: Claude Code if it is here, else the
    /// conversation's own).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// A model to use, by part of its name or id (default for Claude Code:
    /// "haiku"). Ignored if the agent has no such model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// After this long without a new turn, a conversation still open is gone
/// over anyway.
const IDLE: Duration = Duration::from_secs(10 * 60);
/// After its agent ended, a conversation waits this long (the page may be
/// switching agents and go on at once).
const SETTLE: Duration = Duration::from_secs(15);
/// One upkeep run takes at most this long.
const RUN_LIMIT: Duration = Duration::from_secs(10 * 60);

/// A turn ended (`ended: false`) or the run holding the session did.
#[derive(Debug)]
pub struct Event {
    pub dir: PathBuf,
    pub session: String,
    pub agent: String,
    pub ended: bool,
}

pub type Notifier = mpsc::UnboundedSender<Event>;

/// The device's memory upkeep.
pub struct Memory {
    pub tx: Notifier,
    /// The app folder being gone over now.
    pub updating: Mutex<Option<PathBuf>>,
    rx: Mutex<Option<mpsc::UnboundedReceiver<Event>>>,
    config: MemoryConfig,
}

impl Memory {
    /// `None` when switched off.
    pub fn new(config: MemoryConfig) -> Option<Arc<Memory>> {
        if config.enabled == Some(false) {
            return None;
        }
        let (tx, rx) = mpsc::unbounded_channel();
        Some(Arc::new(Memory {
            tx,
            updating: Mutex::new(None),
            rx: Mutex::new(Some(rx)),
            config,
        }))
    }

    pub fn updating(&self) -> Option<PathBuf> {
        self.updating.lock().unwrap().clone()
    }
}

/// Start the upkeep loop: one run at a time, for conversations whose agent
/// ended or that went quiet.
pub fn spawn(cfg: Arc<Config>) {
    let Some(memory) = cfg.memory.clone() else {
        return;
    };
    let Some(mut rx) = memory.rx.lock().unwrap().take() else {
        return;
    };
    tokio::spawn(async move {
        // (folder, session) → (last activity, agent, its run ended)
        let mut due: HashMap<(PathBuf, String), (Instant, String, bool)> = HashMap::new();
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        let mut running: Option<tokio::task::JoinHandle<()>> = None;
        loop {
            tokio::select! {
                Some(event) = rx.recv() => {
                    let slot = due.entry((event.dir, event.session)).or_insert((Instant::now(), event.agent.clone(), false));
                    slot.0 = Instant::now();
                    slot.1 = event.agent;
                    slot.2 |= event.ended;
                }
                _ = tick.tick() => {
                    if running.as_ref().is_some_and(|job| !job.is_finished()) {
                        continue;
                    }
                    let ready = due
                        .iter()
                        .filter(|(_, (last, _, ended))| (*ended && last.elapsed() >= SETTLE) || last.elapsed() >= IDLE)
                        .min_by_key(|(_, (last, ..))| *last)
                        .map(|(key, _)| key.clone());
                    let Some(key) = ready else { continue };
                    let (_, agent, _) = due.remove(&key).expect("just found");
                    let (dir, session) = key;
                    let cfg = cfg.clone();
                    running = Some(tokio::spawn(async move {
                        let memory = cfg.memory.clone().expect("running");
                        *memory.updating.lock().unwrap() = Some(dir.clone());
                        match distill(&cfg, &dir, &session, &agent).await {
                            Ok(Some(summary)) => tracing::info!(folder = %dir.display(), session, "memory updated: {summary}"),
                            Ok(None) => tracing::debug!(session, "nothing new for the memory"),
                            Err(Retry(error)) => {
                                tracing::info!(session, "memory upkeep later: {error}");
                                let _ = memory.tx.send(Event { dir: dir.clone(), session, agent, ended: true });
                            }
                        }
                        *memory.updating.lock().unwrap() = None;
                    }));
                }
            }
        }
    });
}

/// A reason to try again later (the agent limit, the agent failing).
struct Retry(String);

/// Go over what is new in `session`'s record since the last time, and have
/// an agent fold it into `memory/`. The summary it gave, if it ran.
async fn distill(
    cfg: &Arc<Config>,
    dir: &Path,
    session: &str,
    agent: &str,
) -> Result<Option<String>, Retry> {
    let conversations = dir.join(".webacp/conversations");
    let Some(entry) = record::entry(&conversations, session) else {
        return Ok(None);
    };
    let from = entry["distilled"].as_u64().unwrap_or(0) as usize;
    let handoff::SessionTurns {
        file,
        lines: Some(total),
        mut turns,
    } = handoff::session_turns(&conversations, &entry, from)
    else {
        return Ok(None);
    };
    if total <= from {
        return Ok(None);
    }
    if !turns.iter().any(|t| !t.prompt.is_empty()) {
        record::mark(&conversations, session, |e| e["distilled"] = json!(total));
        return Ok(None);
    }
    // What the app put in as context (its own instructions) is not what the
    // conversation taught about the person.
    for turn in &mut turns {
        turn.context.clear();
    }
    let conversation = handoff::render(
        &turns,
        &format!(
            "the full record is .webacp/conversations/{}",
            file.file_name().unwrap_or_default().to_string_lossy()
        ),
    );
    let _ = super::ensure_memory(dir, None, "");
    let app = serde_json::from_str::<Value>(
        &std::fs::read_to_string(dir.join(".webacp/app.json")).unwrap_or_default(),
    )
    .unwrap_or_default();
    let setup = app::setup(dir);
    let prompt = prompt(
        dir,
        app["origin"].as_str(),
        app["name"].as_str().unwrap_or_default(),
        from > 0,
        &conversation,
        setup.as_ref(),
    );

    let memory = cfg.memory.clone().expect("running");
    let wanted = memory.config.agent.clone().or_else(|| {
        cfg.agents
            .iter()
            .any(|a| a.id == "claude" && a.available(&cfg.env.path))
            .then(|| "claude".to_string())
    });
    let spec = cfg
        .agents
        .iter()
        .filter(|a| a.available(&cfg.env.path))
        .find(|a| Some(&a.id) == wanted.as_ref())
        .or_else(|| {
            cfg.agents
                .iter()
                .find(|a| a.id == agent && a.available(&cfg.env.path))
        })
        .cloned()
        .ok_or_else(|| Retry("no agent to do it".into()))?;
    let model = memory
        .config
        .model
        .clone()
        .or_else(|| (spec.id == "claude").then(|| "haiku".to_string()));
    crate::agents::managed::ready(cfg, &spec).await;
    let run = AgentRun::start(cfg, spec, None, Vec::new(), Some(dir)).map_err(Retry)?;
    tracing::info!(folder = %dir.display(), session, agent = run.spec.id, "going over a conversation for the app's memory");
    let mut driver = Driver::new(
        run,
        Rule::Upkeep {
            dir: dir.to_path_buf(),
            setup,
        },
    );
    let outcome = tokio::time::timeout(RUN_LIMIT, driver.go(dir, model.as_deref(), &prompt)).await;
    let Driver { run, said, .. } = driver;
    run.shutdown().await;
    match outcome {
        Ok(Ok(())) => {
            record::mark(&conversations, session, |e| {
                e["distilled"] = json!(total);
                e["memoryUpdated"] = json!(crate::device::home::now_ms());
            });
            Ok(Some(
                said.lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("done")
                    .trim()
                    .to_string(),
            ))
        }
        Ok(Err(error)) => {
            // Do not loop on a conversation the agent cannot take.
            record::mark(&conversations, session, |e| e["distilled"] = json!(total));
            tracing::warn!(session, "memory upkeep failed: {error}");
            Ok(None)
        }
        Err(_) => Err(Retry("took too long".into())),
    }
}

fn prompt(
    dir: &Path,
    origin: Option<&str>,
    label: &str,
    later_part: bool,
    conversation: &str,
    setup: Option<&Setup>,
) -> String {
    let whose = match origin {
        Some(origin) => format!("the web app at {origin}"),
        None => format!("the program \"{label}\""),
    };
    let today = crate::ui::date(crate::device::home::now_ms());
    let part = if later_part {
        "the newest part of a conversation"
    } else {
        "a conversation"
    };
    let memory = format!(
        "You go over {part} held in this folder, {dir}, for {whose}: what it taught goes where the agents who work \
         here later (maybe other agents, on another computer) will find it. In this order:\n\
         \n\
         1. Memory. Read memory/INDEX.md and the files it lists, then, in memory/:\n\
         - person.md, about the person: what they are aiming for, what they are learning, where they got stuck and what got \
         them past it, questions they carry; and their preferences, each dated ({today}): preferences describe how things were, \
         not what the person has to stay. A way they asked for one answer is not a preference; keep what they show more than \
         once or say they want in general. Write what happened, never labels (not \"a beginner\", not \"dislikes X\").\n\
         - One file per subject for the rest (for example decisions.md, domain.md): decisions and why, facts of the domain, \
         approaches tried that did not work.\n\
         - INDEX.md: one line per file, `- [Title](file.md): what it holds`.\n\
         Merge with what is there, correct what this conversation shows to be wrong, remove what no longer holds. Short and \
         concrete. Leave out what data/ already holds, small talk, and secrets (passwords, keys, tokens, card numbers).\n\
         \n",
        dir = dir.display()
    );
    let rest = match setup {
        None => "You may change files in memory/ only. Do not run commands: such requests are refused. If nothing is worth \
                 keeping, change nothing. End with one line saying what you changed.\n\n"
            .to_string(),
        Some(setup) => {
            let own = match setup.upkeep.prompt.as_str() {
                "" => String::new(),
                asked => format!("2. What the app asks for its folder:\n{asked}\n\n"),
            };
            let folders: Vec<String> = std::iter::once("memory")
                .chain(setup.upkeep.writable.iter().map(String::as_str))
                .map(|f| format!("{f}/"))
                .collect();
            let kept = match setup.upkeep.read_only.as_slice() {
                [] => String::new(),
                files => format!(" Not these files: {}.", files.join(", ")),
            };
            format!(
                "{own}You may change files in {} only.{kept} Do not run commands: such requests are refused. If nothing is worth \
                 keeping, change nothing. End with one line saying what you changed.\n\n",
                folders.join(", ")
            )
        }
    };
    format!("{memory}{rest}<conversation>\n{conversation}</conversation>")
}

/// Drives one agent run over ACP with no page there, answering what a page
/// would answer: for the upkeep, and for an app's scheduled tasks
/// (`super::tasks`).
pub(super) struct Driver {
    pub(super) run: AgentRun,
    next: u64,
    /// What the agent said in the turn.
    said: String,
    /// Where its last message starts in `said` (after its last tool call),
    /// and where the one before did.
    last: usize,
    before: usize,
    rule: Rule,
    /// What a task run was refused, in words for the person.
    pub(super) refused: Vec<String>,
    /// The session was opened with what the agent takes to start contained
    /// (`AgentSpec::unattended_meta`).
    pub(super) contained: bool,
    /// The tool calls the agent announced, by id: a permission request may
    /// name the call and leave out what it does.
    calls: HashMap<String, Value>,
}

/// Whose permission requests a [`Driver`] answers, and so by which rule.
pub(super) enum Rule {
    /// The upkeep after a conversation: [`allowed`].
    Upkeep { dir: PathBuf, setup: Option<Setup> },
    /// A scheduled task in the app's folder: `super::tasks::permitted`.
    Task { dir: PathBuf },
}

/// Announced tool calls remembered in one run, at most.
const MAX_CALLS: usize = 512;

impl Driver {
    pub(super) fn new(run: AgentRun, rule: Rule) -> Driver {
        Driver {
            run,
            next: 0,
            said: String::new(),
            last: 0,
            before: 0,
            rule,
            refused: Vec::new(),
            contained: false,
            calls: HashMap::new(),
        }
    }

    /// The upkeep's whole run: a session in `dir`, `model` if the agent has
    /// it, one prompt.
    async fn go(&mut self, dir: &Path, model: Option<&str>, prompt: &str) -> Result<(), String> {
        self.initialize("webacp-memory").await?;
        // As before scheduled tasks: the upkeep runs with the agent's own
        // rules, and is not started contained.
        let session = self.open(dir, None, false).await?;
        let id = session["sessionId"]
            .as_str()
            .ok_or("no session id")?
            .to_string();
        if let Some(model) = model
            && let Some((config, value)) = pick_model(&session["configOptions"], model)
        {
            let _ = self
                .request(
                    "session/set_config_option",
                    json!({ "sessionId": id, "configId": config, "value": value }),
                )
                .await;
        }
        self.prompt(&id, prompt, None).await?;
        Ok(())
    }

    pub(super) async fn initialize(&mut self, client: &str) -> Result<Value, String> {
        self.run.init_id = Some(id_key(&json!(self.next + 1)));
        self.request(
            "initialize",
            json!({ "protocolVersion": 1,
                    "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
                    "clientInfo": { "name": client, "version": env!("CARGO_PKG_VERSION") } }),
        )
        .await
    }

    /// `session/new` in `dir`, in the agent's asking mode. With `rules`, as
    /// a page's session in the app's folder `dir` is: recorded there as a
    /// conversation of the app, and told the folder's rules in front of its
    /// first prompt. With `contain`, started as the agent starts for a run
    /// nobody watches, if it has a way (`AgentSpec::unattended_meta` goes
    /// into the request's `_meta`); [`Driver::contained`] says whether.
    pub(super) async fn open(
        &mut self,
        dir: &Path,
        rules: Option<String>,
        contain: bool,
    ) -> Result<Value, String> {
        let mut params = json!({ "cwd": dir, "mcpServers": [] });
        if let (Some(ask), true) = (&self.run.spec.ask_mode, self.run.takes_options) {
            params["configOptions"] = json!([{ "configId": MODE_CONFIG_ID, "value": ask }]);
        }
        let meta = self
            .run
            .spec
            .unattended_meta
            .as_ref()
            .and_then(Value::as_object)
            .filter(|_| contain);
        if let Some(meta) = meta {
            params["_meta"] = json!(meta);
        }
        let contained = meta.is_some();
        if let Some(rules) = rules {
            let id = json!(self.next + 1);
            let cwd = dir.display().to_string();
            self.run
                .recorder
                .setup(&id, dir, None, false, None, Some(cwd));
            self.run.setup_context.insert(id_key(&id), rules);
            self.run.setups.insert(id_key(&id), None);
        }
        let opened = self.request("session/new", params).await?;
        self.contained = contained;
        Ok(opened)
    }

    /// Make sure session `id` asks before commands and changes, for a run
    /// nobody watches: `opened` is the agent's answer to `session/new`. A
    /// page's session trusts that the mode it sent was taken; here it is
    /// checked, and set again if the agent did not take it (Claude Code
    /// would otherwise start in `auto`, where nothing is asked).
    pub(super) async fn must_ask(&mut self, id: &str, opened: &Value) -> Result<(), String> {
        let Some(ask) = self.run.spec.ask_mode.clone() else {
            // Made to ask by its environment, or the owner's own agent.
            return Ok(());
        };
        match in_mode(opened, &ask) {
            Some(true) => return Ok(()),
            // It does not say; the mode went with the setup request, or its
            // environment sets it for every session (Codex).
            None if self.run.takes_options || !self.run.spec.env.is_empty() => return Ok(()),
            _ => {}
        }
        let mut set = self
            .request(
                "session/set_config_option",
                json!({ "sessionId": id, "configId": MODE_CONFIG_ID, "value": ask }),
            )
            .await;
        if set.is_err() {
            set = self
                .request(
                    "session/set_mode",
                    json!({ "sessionId": id, "modeId": ask }),
                )
                .await;
        }
        set.map(|_| ()).map_err(|error| {
            format!(
                "{} could not be put in the mode that asks before it acts ({error})",
                self.run.spec.name
            )
        })
    }

    /// One turn: `text`, with `device` in front of it; the answer that ends
    /// the turn.
    pub(super) async fn prompt(
        &mut self,
        session: &str,
        text: &str,
        device: Option<String>,
    ) -> Result<Value, String> {
        let id = self.say(session, text, device);
        self.heard(id).await
    }

    /// Send the prompt of a turn (recorded, where the session is); the id
    /// to wait for with [`Driver::heard`]. `device`: the device's own words
    /// in front of `text`, marked as a page marks the context it adds
    /// (`_meta.webacp.context`): they are in the record, never taken for
    /// what the person said (titles, the memory, a handover), and reach the
    /// agent without the mark.
    pub(super) fn say(&mut self, session: &str, text: &str, device: Option<String>) -> u64 {
        self.said.clear();
        (self.last, self.before) = (0, 0);
        self.next += 1;
        let id = self.next;
        let mut blocks = vec![json!({ "type": "text", "text": text })];
        if let Some(device) = device {
            // Marked like a page's context, but the device's: written down
            // as such (`crate::context::ledger`).
            self.run
                .recorder
                .device_said(session, json!({ "what": "task", "text": device }));
            blocks.insert(
                0,
                json!({ "type": "text", "text": device, "_meta": { "webacp": { "context": true } } }),
            );
        }
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": "session/prompt",
            "params": { "sessionId": session, "prompt": blocks } });
        self.run.send_from_page(&message);
        id
    }

    /// Work until the turn [`Driver::say`] started ends: the agent's answer.
    pub(super) async fn heard(&mut self, id: u64) -> Result<Value, String> {
        self.answer(id, "session/prompt").await
    }

    /// The agent's last message of the turn: what it said after its last
    /// tool call (or before it, if it said nothing after).
    pub(super) fn last_message(&self) -> &str {
        match &self.said[self.last..] {
            tail if tail.trim().is_empty() => &self.said[self.before..self.last],
            tail => tail,
        }
    }

    /// Send a request and work until its answer comes.
    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next += 1;
        let id = self.next;
        self.run
            .send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        self.answer(id, method).await
    }

    /// Work until the answer to request `id` comes.
    async fn answer(&mut self, id: u64, method: &str) -> Result<Value, String> {
        loop {
            let line = self.run.lines.recv().await.ok_or("the agent exited")?;
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if !self.run.observe(&message) {
                continue;
            }
            match (
                message.get("method").and_then(Value::as_str),
                message.get("id"),
            ) {
                (None, Some(got)) if *got == json!(id) => {
                    return match (message.get("result"), message.get("error")) {
                        (Some(result), _) => Ok(result.clone()),
                        (_, Some(error)) => Err(format!(
                            "{method}: {}",
                            error["message"].as_str().unwrap_or("error")
                        )),
                        _ => Err(format!("{method}: an empty answer")),
                    };
                }
                (Some("session/request_permission"), Some(request)) => {
                    let params = &message["params"];
                    let title = params
                        .pointer("/toolCall/title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    // A task run is never answered "always": that would
                    // outlast it, in the person's own agent settings.
                    let (verdict, allow, reject): (Result<(), String>, &[&str], &[&str]) =
                        match &self.rule {
                            Rule::Upkeep { dir, setup } => (
                                allowed(params, dir, setup.as_ref())
                                    .then_some(())
                                    .ok_or_else(String::new),
                                &["allow_once"],
                                &["reject_once"],
                            ),
                            Rule::Task { dir } => (
                                super::tasks::permitted(&self.asked(params), dir),
                                &["allow_once"],
                                &["reject_once"],
                            ),
                        };
                    let options = params["options"].as_array().cloned().unwrap_or_default();
                    let pick = |kinds: &[&str]| {
                        options
                            .iter()
                            .find(|o| kinds.contains(&o["kind"].as_str().unwrap_or_default()))
                            .and_then(|o| o["optionId"].as_str().map(str::to_owned))
                    };
                    let choice = match &verdict {
                        Ok(()) => pick(allow),
                        Err(_) => pick(reject),
                    };
                    tracing::debug!(
                        allowed = verdict.is_ok() && choice.is_some(),
                        title,
                        "answered a permission request with no page there"
                    );
                    if matches!(self.rule, Rule::Task { .. }) {
                        let refused = match (verdict, &choice) {
                            (Err(line), _) => Some(line),
                            // Allowed, but only "always" was offered.
                            (Ok(()), None) => Some(super::tasks::refusal(
                                "do something it could only be allowed for good",
                                &title,
                            )),
                            (Ok(()), Some(_)) => None,
                        };
                        if let Some(line) = refused
                            && self.refused.len() < super::tasks::MAX_REFUSED
                            && !self.refused.contains(&line)
                        {
                            self.refused.push(line);
                        }
                    }
                    let outcome = match choice {
                        Some(option) => json!({ "outcome": "selected", "optionId": option }),
                        None => json!({ "outcome": "cancelled" }),
                    };
                    self.run.pending_permissions.remove(&id_key(request));
                    self.run.send(&json!({ "jsonrpc": "2.0", "id": request, "result": { "outcome": outcome } }));
                }
                (Some(other), Some(request)) => {
                    self.run.send(&json!({ "jsonrpc": "2.0", "id": request, "error": { "code": -32601, "message": format!("{other} is not offered here") } }));
                }
                (Some("session/update"), None) => {
                    let u = &message["params"]["update"];
                    match u["sessionUpdate"].as_str().unwrap_or_default() {
                        "agent_message_chunk" => {
                            if let Some(text) = u.pointer("/content/text").and_then(Value::as_str) {
                                self.said.push_str(text);
                            }
                        }
                        kind @ ("tool_call" | "tool_call_update") => {
                            if kind == "tool_call" {
                                if !self.said[self.last..].trim().is_empty() {
                                    self.before = self.last;
                                }
                                self.last = self.said.len();
                            }
                            if matches!(self.rule, Rule::Task { .. }) {
                                self.announced(u);
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
    }

    /// Remember what the agent says of a tool call (`tool_call`,
    /// `tool_call_update`).
    fn announced(&mut self, update: &Value) {
        let Some(id) = update["toolCallId"].as_str() else {
            return;
        };
        if self.calls.len() >= MAX_CALLS && !self.calls.contains_key(id) {
            return;
        }
        let known = self
            .calls
            .entry(id.to_string())
            .or_insert_with(|| json!({ "locations": [] }));
        for key in ["kind", "title", "rawInput"] {
            if !update[key].is_null() {
                known[key] = update[key].clone();
            }
        }
        // Its locations, and the files of its diffs (`content`): a rename's
        // new name is only there.
        let places: Vec<Value> = ["locations", "content"]
            .iter()
            .flat_map(|list| update[*list].as_array().into_iter().flatten())
            .filter_map(|entry| entry["path"].as_str())
            .map(|path| json!({ "path": path }))
            .collect();
        if let Some(all) = known["locations"].as_array_mut() {
            all.extend(places);
        }
    }

    /// The tool call a permission request is about, with what the agent
    /// announced of it before: its kind and title where the request has
    /// none, and every place either of them names.
    fn asked(&self, params: &Value) -> Value {
        let mut call = params["toolCall"].clone();
        let Some(known) = call["toolCallId"]
            .as_str()
            .and_then(|id| self.calls.get(id))
        else {
            return call;
        };
        let mut places = call["locations"].as_array().cloned().unwrap_or_default();
        places.extend(known["locations"].as_array().cloned().unwrap_or_default());
        for (key, value) in known["rawInput"].as_object().into_iter().flatten() {
            if key.to_ascii_lowercase().ends_with("path")
                && let Some(path) = value.as_str()
            {
                places.push(json!({ "path": path }));
            }
        }
        call["locations"] = json!(places);
        for key in ["kind", "title", "rawInput"] {
            if call[key].is_null() {
                call[key] = known[key].clone();
            }
        }
        call
    }
}

/// Whether a session's setup answer says it is in mode `ask`; `None` if it
/// does not say which mode it is in.
fn in_mode(opened: &Value, ask: &str) -> Option<bool> {
    opened["configOptions"]
        .as_array()
        .and_then(|options| options.iter().find(|o| o["id"] == MODE_CONFIG_ID))
        .and_then(|option| option["currentValue"].as_str())
        .or_else(|| {
            opened
                .pointer("/modes/currentModeId")
                .and_then(Value::as_str)
        })
        .map(|mode| mode == ask)
}

/// The model option whose value or name holds `wanted`: (config id, value).
fn pick_model(options: &Value, wanted: &str) -> Option<(String, String)> {
    let wanted = wanted.to_lowercase();
    let option = options
        .as_array()?
        .iter()
        .find(|o| o["category"] == "model")?;
    let flat: Vec<&Value> = option["options"]
        .as_array()?
        .iter()
        .flat_map(|x| match x["options"].as_array() {
            Some(group) => group.iter().collect::<Vec<_>>(),
            None => vec![x],
        })
        .collect();
    let choice = flat.iter().find(|o| {
        o["value"]
            .as_str()
            .is_some_and(|v| v.to_lowercase().contains(&wanted))
            || o["name"]
                .as_str()
                .is_some_and(|n| n.to_lowercase().contains(&wanted))
    })?;
    let value = choice["value"].as_str()?.to_string();
    (option["currentValue"].as_str() != Some(value.as_str()))
        .then(|| (option["id"].as_str().unwrap_or("model").to_string(), value))
}

/// Where the upkeep run may change files (`docs/DESIGN.md` §12.8).
const WRITABLE: [&str; 1] = ["memory"];

/// Whether the upkeep run may do what it asks: change files inside
/// `memory/` and the folders the app named (without a setup: `goals/` and
/// `proposals/`), or read inside the app's folder; nothing else.
fn allowed(params: &Value, dir: &Path, setup: Option<&Setup>) -> bool {
    let call = &params["toolCall"];
    let kind = call["kind"].as_str().unwrap_or("");
    if let Some(raw) = call["rawInput"].as_object() {
        for forbidden in ["command", "cmd", "script", "url", "uri"] {
            if raw.contains_key(forbidden) {
                return false;
            }
        }
    }
    let mut paths: Vec<&str> = call["locations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| l["path"].as_str())
        .collect();
    for key in [
        "file_path",
        "path",
        "notebook_path",
        "destination",
        "dest",
        "to",
        "new_path",
        "target",
    ] {
        if let Some(path) = call["rawInput"][key].as_str() {
            paths.push(path);
        }
    }
    if paths.is_empty() {
        return false;
    }
    // Where the path leads, links followed and no `..` (`crate::paths`): a
    // link in `memory/` can lead anywhere.
    let dir = &crate::paths::resolve(dir).unwrap_or_else(|| dir.to_path_buf());
    let allow = crate::paths::Allow {
        hidden: true,
        up: false,
        missing: true,
    };
    let resolve_in = |path: &str, within: &Path| {
        crate::paths::inside(within, &crate::paths::named(dir, path), allow).ok()
    };
    let inside = |path: &str, within: &Path| resolve_in(path, within).is_some();
    match kind {
        "read" | "search" => paths.iter().all(|p| inside(p, dir)),
        "edit" | "delete" | "move" | "" => paths.iter().all(|p| match setup {
            None => WRITABLE.iter().any(|w| inside(p, &dir.join(w))),
            Some(setup) => {
                // Resolve symlinks and normalize `.` before checking read-only
                // containment; `readme.md` is `README.md` on macOS and Windows.
                let Some(real) = resolve_in(p, dir) else {
                    return false;
                };
                let parts = |path: &Path| {
                    path.components()
                        .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
                        .collect::<Vec<_>>()
                };
                let asked = parts(&real);
                let kept = setup.upkeep.read_only.iter().any(|file| {
                    let target =
                        crate::paths::resolve(&dir.join(file)).unwrap_or_else(|| dir.join(file));
                    let ro = parts(&target);
                    ro.starts_with(&asked) || asked.starts_with(&ro)
                });
                !kept
                    && std::iter::once("memory")
                        .chain(setup.upkeep.writable.iter().map(String::as_str))
                        .any(|w| inside(p, &dir.join(w)))
            }
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(kind: &str, path: &str) -> Value {
        json!({ "toolCall": { "kind": kind, "locations": [{ "path": path }] } })
    }

    /// A link in `memory/` that leads out of the app's folder is outside
    /// it: the path is followed, not only read.
    #[cfg(unix)]
    #[test]
    fn a_link_out_of_memory_is_outside() {
        let base = std::env::temp_dir().join(format!("webacp-memory-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("apps/a.example");
        std::fs::create_dir_all(dir.join("memory")).unwrap();
        std::fs::create_dir_all(base.join("outside")).unwrap();
        let dir = dir.canonicalize().unwrap();
        std::os::unix::fs::symlink(base.join("outside"), dir.join("memory/out")).unwrap();
        std::os::unix::fs::symlink(base.join("outside"), dir.join("seen")).unwrap();
        assert!(allowed(&ask("edit", "memory/person.md"), &dir, None));
        assert!(!allowed(&ask("edit", "memory/out/x.md"), &dir, None));
        assert!(!allowed(
            &ask("edit", &dir.join("memory/out/x.md").display().to_string()),
            &dir,
            None
        ));
        assert!(!allowed(&ask("read", "seen/secret.txt"), &dir, None));
        assert!(!allowed(&ask("read", "memory/out"), &dir, None));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_upkeep_writes_only_in_memory() {
        let dir = Path::new("/apps/a.example");
        assert!(allowed(
            &ask("edit", "/apps/a.example/memory/person.md"),
            dir,
            None
        ));
        assert!(allowed(&ask("edit", "memory/INDEX.md"), dir, None));
        assert!(!allowed(
            &ask("edit", "/apps/a.example/data/app.db"),
            dir,
            None
        ));
        assert!(!allowed(
            &ask("edit", "/apps/a.example/AGENTS.md"),
            dir,
            None
        ));
        // An app that did not set up: memory/ only (no built-in goal loop since 0.8).
        assert!(!allowed(
            &ask("edit", "/apps/a.example/goals/run-5k.md"),
            dir,
            None
        ));
        assert!(!allowed(
            &ask("edit", "/apps/a.example/proposals/relax-r2.md"),
            dir,
            None
        ));
        assert!(!allowed(
            &ask("edit", "/apps/a.example/business/rules.md"),
            dir,
            None
        ));
        assert!(
            !allowed(
                &ask("edit", "/apps/a.example/memory/../AGENTS.md"),
                dir,
                None
            ),
            "no way out with .."
        );
        assert!(!allowed(&ask("edit", "/elsewhere/memory/x.md"), dir, None));
        assert!(allowed(
            &ask("read", "/apps/a.example/data/notes.md"),
            dir,
            None
        ));
        assert!(
            !allowed(&ask("execute", "/apps/a.example/memory/x.md"), dir, None),
            "no commands"
        );
        assert!(
            !allowed(&json!({ "toolCall": { "kind": "edit" } }), dir, None),
            "a change must say where"
        );
        let claude_write = json!({ "toolCall": { "title": "Write", "rawInput": { "file_path": "/apps/a.example/memory/decisions.md", "content": "…" } } });
        assert!(allowed(&claude_write, dir, None));
    }

    #[test]
    fn a_session_says_which_mode_it_is_in() {
        let options = json!({ "sessionId": "s", "configOptions": [
            { "id": "model", "currentValue": "default" }, { "id": "mode", "currentValue": "default" }] });
        assert_eq!(in_mode(&options, "default"), Some(true));
        assert_eq!(in_mode(&options, "read-only"), Some(false));
        let modes =
            json!({ "sessionId": "s", "modes": { "currentModeId": "auto", "availableModes": [] } });
        assert_eq!(in_mode(&modes, "default"), Some(false));
        assert_eq!(in_mode(&modes, "auto"), Some(true));
        assert_eq!(in_mode(&json!({ "sessionId": "s" }), "default"), None);
    }

    #[test]
    fn the_cheap_model_is_picked_by_name() {
        let options = json!([{ "id": "model", "category": "model", "currentValue": "default",
            "options": [{ "value": "default", "name": "Default" }, { "value": "claude-haiku-5-5", "name": "Haiku 5.5" }] }]);
        assert_eq!(
            pick_model(&options, "haiku"),
            Some(("model".into(), "claude-haiku-5-5".into()))
        );
        assert_eq!(pick_model(&options, "nonexistent"), None);
        let grouped = json!([{ "id": "m", "category": "model", "currentValue": "x",
            "options": [{ "group": "fast", "options": [{ "value": "mini", "name": "Mini" }] }] }]);
        assert_eq!(
            pick_model(&grouped, "MINI"),
            Some(("m".into(), "mini".into()))
        );
    }

    #[test]
    fn the_prompt_keeps_the_person_moving() {
        let text = prompt(
            Path::new("/apps/a"),
            Some("https://a.example"),
            "",
            false,
            "<turn></turn>",
            None,
        );
        assert!(
            text.contains("never labels")
                && text.contains("not what the person has to stay")
                && text.contains("secrets")
        );
        // The goal loop is the app's to bring (the demo does), not built in.
        assert!(
            text.contains("memory/ only") && !text.contains("goals/") && !text.contains("proposal")
        );
    }

    #[test]
    fn an_app_that_set_up_gets_its_own_upkeep() {
        let setup = Setup {
            rules: String::new(),
            upkeep: app::Upkeep {
                prompt: "Keep lists/ current.".into(),
                writable: vec!["lists".into()],
                read_only: vec!["lists/README.md".into()],
            },
        };
        let text = prompt(
            Path::new("/apps/a"),
            Some("https://a.example"),
            "",
            false,
            "<turn></turn>",
            Some(&setup),
        );
        assert!(
            text.contains("never labels") && text.contains("secrets"),
            "the memory step is the device's"
        );
        assert!(
            text.contains("Keep lists/ current.")
                && text.contains("memory/, lists/ only. Not these files: lists/README.md.")
        );
        assert!(
            !text.contains("goals/") && !text.contains("GUIDE.md"),
            "no built-in goal loop: {text}"
        );

        let dir = Path::new("/apps/a");
        let may = |kind: &str, path: &str| allowed(&ask(kind, path), dir, Some(&setup));
        assert!(
            may("edit", "/apps/a/memory/person.md")
                && may("edit", "lists/books.md")
                && may("delete", "/apps/a/lists/old.md")
        );
        assert!(
            !may("edit", "/apps/a/goals/run.md"),
            "only what the app named"
        );
        assert!(
            !may("edit", "/apps/a/lists/README.md") && !may("edit", "/apps/a/lists/./readme.MD")
        );
        assert!(!may("delete", "/apps/a/lists"), "nor the folder holding it");
        assert!(!may("edit", "/apps/a/data/app.db") && !may("edit", "/apps/a/.webacp/setup.json"));
        assert!(!may("edit", "/apps/a/lists/../data/app.db") && !may("execute", "/apps/a/lists/x"));
    }
}
