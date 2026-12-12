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
//! itself, and lets it write inside `memory/` only.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::app::Setup;
use super::{app, handoff, record};
use crate::Config;
use crate::agents::MODE_CONFIG_ID;
use crate::run::{AgentRun, id_key};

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
    let file = conversations.join(
        entry["file"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| record::session_file(session)),
    );
    let total = std::fs::read_to_string(&file)
        .map(|t| t.lines().count())
        .unwrap_or(0);
    if total <= from {
        return Ok(None);
    }
    let mut turns = handoff::session_turns(&conversations, &entry, from);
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
    let run = AgentRun::start(cfg, spec, None, Vec::new(), Some(dir)).map_err(Retry)?;
    tracing::info!(folder = %dir.display(), session, agent = run.spec.id, "going over a conversation for the app's memory");
    let mut driver = Driver {
        run,
        next: 0,
        said: String::new(),
        dir: dir.to_path_buf(),
        setup,
    };
    let outcome = tokio::time::timeout(RUN_LIMIT, driver.go(dir, model.as_deref(), &prompt)).await;
    let Driver { run, said, .. } = driver;
    run.shutdown().await;
    match outcome {
        Ok(Ok(())) => {
            record::mark(&conversations, session, |e| {
                e["distilled"] = json!(total);
                e["memoryUpdated"] = json!(crate::home::now_ms());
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
    let today = crate::ui::date(crate::home::now_ms());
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
        None => GOAL_LOOP.to_string(),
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

/// The built-in goal loop's part of the upkeep (`docs/DESIGN.md` §12.8).
const GOAL_LOOP: &str = "\
         2. Goals (goals/README.md says how). For each goal this conversation touched: log the attempts with their evidence \
         level; move steps on (a claim without evidence is `self-reported`, never `verified`); note what a step waiting on \
         the person got; set a Recheck date where mastery or a claim should be checked again. A goal the person stated that \
         has no file yet gets one, with its profile (goals/PROBLEMS.md). Do not change a goal's plan yourself: a new plan is \
         a proposal.\n\
         \n\
         3. Progress, judged by the kind of problem (goals/PROBLEMS.md): a standard against its bar; a competition by \
         relative standing and whether the strategy still holds (judge decisions by what was known then, not only by how \
         they turned out); an exploration by what was learned; a gate met or not. For slow goals look at the leading \
         indicators; never conclude from one noisy result. If attempts keep failing at the same place, or the same question \
         keeps coming back, say so in the goal's Learned section and propose a different way: for a competition, maybe a \
         different arena where the person's strengths win.\n\
         \n\
         4. Business documents (business/GUIDE.md says how): check them as the guide says; what needs changing becomes a \
         proposal in proposals/ (its README.md says how), carried only by `checked`, `artifact` or `shown` evidence. \
         The guide itself is part of business/ and is meant to grow from real use: if this conversation shows it fell short \
         (a case it does not cover, a rule of it that got in the way, a check it lacks), propose a change to GUIDE.md too.\n\
         \n\
         All of this is to help the person grow, not to keep them where they are: note where they could go next, and where \
         they keep stopping, as well as where they are.\n\
         \n\
         You may change files in memory/, goals/ and proposals/ only; business/ and data/ change only through approved \
         proposals, in a conversation with the person. Do not run commands: such requests are refused. If nothing is worth \
         keeping, change nothing. End with one line saying what you changed.\n\
         \n";

/// Drives one agent run over ACP for the upkeep, answering what a page
/// would answer.
struct Driver {
    run: AgentRun,
    next: u64,
    said: String,
    dir: PathBuf,
    setup: Option<Setup>,
}

impl Driver {
    async fn go(&mut self, dir: &Path, model: Option<&str>, prompt: &str) -> Result<(), String> {
        self.run.init_id = Some(id_key(&json!(self.next + 1)));
        self.request(
            "initialize",
            json!({ "protocolVersion": 1,
                    "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
                    "clientInfo": { "name": "webacp-memory", "version": env!("CARGO_PKG_VERSION") } }),
        )
        .await?;
        let mut params = json!({ "cwd": dir, "mcpServers": [] });
        if let (Some(ask), true) = (&self.run.spec.ask_mode, self.run.takes_options) {
            params["configOptions"] = json!([{ "configId": MODE_CONFIG_ID, "value": ask }]);
        }
        let session = self.request("session/new", params).await?;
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
        self.said.clear();
        self.request(
            "session/prompt",
            json!({ "sessionId": id, "prompt": [{ "type": "text", "text": prompt }] }),
        )
        .await?;
        Ok(())
    }

    /// Send a request and work until its answer comes.
    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next += 1;
        let id = self.next;
        self.run
            .send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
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
                    let allowed = allowed(&message["params"], &self.dir, self.setup.as_ref());
                    let options = message
                        .pointer("/params/options")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let pick = |kinds: &[&str]| {
                        options
                            .iter()
                            .find(|o| kinds.contains(&o["kind"].as_str().unwrap_or_default()))
                            .and_then(|o| o["optionId"].as_str().map(str::to_owned))
                    };
                    let choice = if allowed {
                        pick(&["allow_once", "allow_always"])
                    } else {
                        pick(&["reject_once", "reject_always"])
                    };
                    let title = message
                        .pointer("/params/toolCall/title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    tracing::debug!(allowed, title, "memory upkeep permission");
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
                    if u["sessionUpdate"] == "agent_message_chunk"
                        && let Some(text) = u.pointer("/content/text").and_then(Value::as_str)
                    {
                        self.said.push_str(text);
                    }
                }
                _ => {}
            }
        }
    }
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
const WRITABLE: [&str; 3] = ["memory", "goals", "proposals"];

/// Whether the upkeep run may do what it asks: change files inside
/// `memory/` and the folders the app named (without a setup: `goals/` and
/// `proposals/`), or read inside the app's folder; nothing else.
fn allowed(params: &Value, dir: &Path, setup: Option<&Setup>) -> bool {
    let call = &params["toolCall"];
    let kind = call["kind"].as_str().unwrap_or("");
    let mut paths: Vec<&str> = call["locations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| l["path"].as_str())
        .collect();
    for key in ["file_path", "path", "notebook_path"] {
        if let Some(path) = call["rawInput"][key].as_str() {
            paths.push(path);
        }
    }
    if paths.is_empty() {
        return false;
    }
    let inside = |path: &str, within: &Path| {
        let path = Path::new(path);
        let path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            dir.join(path)
        };
        !path.components().any(|c| matches!(c, Component::ParentDir)) && path.starts_with(within)
    };
    match kind {
        "read" | "search" => paths.iter().all(|p| inside(p, dir)),
        "edit" | "delete" | "move" | "" => paths.iter().all(|p| match setup {
            None => {
                // The guides in goals/ and proposals/ change by proposal, like business/.
                let guide = Path::new(p)
                    .file_name()
                    .is_some_and(|n| n == "README.md" || n == "PROBLEMS.md");
                !guide && WRITABLE.iter().any(|w| inside(p, &dir.join(w)))
            }
            Some(setup) => {
                // A read-only file stays, also against a change to a folder
                // holding it; `readme.md` is `README.md` on macOS and Windows.
                let parts = |path: &Path| {
                    path.components()
                        .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
                        .collect::<Vec<_>>()
                };
                let asked = parts(&dir.join(p));
                let kept = setup
                    .upkeep
                    .read_only
                    .iter()
                    .any(|file| parts(&dir.join(file)).starts_with(&asked));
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
        assert!(allowed(
            &ask("edit", "/apps/a.example/goals/run-5k.md"),
            dir,
            None
        ));
        assert!(allowed(
            &ask("edit", "/apps/a.example/proposals/relax-r2.md"),
            dir,
            None
        ));
        assert!(
            !allowed(&ask("edit", "/apps/a.example/goals/PROBLEMS.md"), dir, None),
            "the model changes by proposal"
        );
        assert!(!allowed(
            &ask("edit", "/apps/a.example/goals/README.md"),
            dir,
            None
        ));
        assert!(
            !allowed(&ask("edit", "/apps/a.example/business/rules.md"), dir, None),
            "the person's commitments: by proposal only"
        );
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
                && text.contains("help the person grow")
                && text.contains("secrets")
        );
        assert!(
            text.contains("self-reported") && text.contains("proposal") && text.contains("goals/")
        );
        assert!(
            text.contains("propose a change to GUIDE.md"),
            "the guide grows from real use"
        );
        assert!(
            text.contains("never conclude from one noisy result")
                && text.contains("different arena")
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
