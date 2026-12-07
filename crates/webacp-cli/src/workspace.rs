//! App workspaces (`docs/DESIGN.md` §11): one folder per web app, where the
//! agents working for that app keep its data, plus a record of its
//! conversations that does not depend on any one agent.
//!
//! webacp offers no database: agents create and evolve the data with their
//! own tools. webacp only gives each app its folder, tells every agent the
//! rules of the folder (the `webacp` MCP server's instructions, and an
//! `AGENTS.md` the agents keep up to date), records the conversations held
//! there, and packs the folder up to move it to another computer.
//!
//! ```text
//! ~/webacp-apps/notes.example.com/
//!   AGENTS.md  CLAUDE.md  data/  files/  migrations/
//!   .webacp/app.json  .webacp/conversations/<session>.jsonl  index.json
//! ```

use std::collections::{HashMap, HashSet};
use std::io::{BufRead as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context as _, bail};
use serde_json::{Value, json};

use crate::home::{Home, now_ms};
use crate::run::id_key;

/// Where the app folders go unless `apps_dir` says otherwise.
pub fn default_apps_dir() -> Option<PathBuf> {
    crate::home::home_dir().map(|home| home.join("webacp-apps"))
}

pub fn apps_dir(home: &Home) -> anyhow::Result<PathBuf> {
    match home.config()?.apps_dir {
        Some(dir) => Ok(dir),
        None => default_apps_dir().context("no home folder for the app folders: set `apps_dir` in config.toml"),
    }
}

/// The folder name of an app: from its origin (`https://notes.example.com`
/// → `notes.example.com`, `http://localhost:5173` → `http-localhost-5173`),
/// or `program-<name>` for an app's server, which has no origin.
pub fn dir_name(origin: Option<&str>, program: &str) -> Option<String> {
    let name = match origin {
        Some(origin) => {
            let (scheme, rest) = origin.split_once("://")?;
            let host = rest.split(['/', '?', '#']).next()?.replace(':', "-");
            match scheme {
                "https" => host,
                other => format!("{other}-{host}"),
            }
        }
        None => format!("program-{program}"),
    };
    let name: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' })
        .collect();
    let name = name.trim_matches(['-', '.']).to_string();
    (!name.is_empty() && name != "program").then_some(name)
}

/// `which` as typed on the command line: a folder name or an origin.
pub fn dir_name_of(which: &str) -> Option<String> {
    if which.contains("://") { dir_name(Some(which), "") } else { dir_name(None, which).map(|_| which.to_string()) }
}

/// Make the app's folder if it is not there yet (skeleton only: the agents
/// add the rest). `(folder, created)`; the folder is resolved.
pub fn ensure(apps: &Path, name: &str, origin: Option<&str>, label: &str) -> std::io::Result<(PathBuf, bool)> {
    let dir = apps.join(name);
    let created = !dir.join(".webacp").is_dir();
    if created {
        std::fs::create_dir_all(dir.join(".webacp/conversations"))?;
        for sub in ["data", "files", "migrations"] {
            std::fs::create_dir_all(dir.join(sub))?;
        }
        write_new(&dir.join("AGENTS.md"), &agents_md(origin, label))?;
        // Claude Code reads CLAUDE.md, and follows `@` imports.
        write_new(&dir.join("CLAUDE.md"), "@AGENTS.md\n")?;
        let app = json!({ "origin": origin, "name": label, "created": now_ms() });
        std::fs::write(dir.join(".webacp/app.json"), serde_json::to_string_pretty(&app)?)?;
    }
    Ok((dir.canonicalize()?, created))
}

/// Write `text` unless the file is there already (an imported folder, or
/// one the person made).
fn write_new(path: &Path, text: &str) -> std::io::Result<()> {
    match std::fs::OpenOptions::new().write(true).create_new(true).open(path) {
        Ok(mut file) => file.write_all(text.as_bytes()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e),
    }
}

fn agents_md(origin: Option<&str>, label: &str) -> String {
    let whose = match origin {
        Some(origin) => format!("the web app at {origin}"),
        None => format!("the program \"{label}\""),
    };
    format!(
        "# Data of {whose}\n\
         \n\
         This folder belongs to {whose}. The agents working for it keep its data here.\n\
         Read this file before you touch the data, and keep it up to date when you change anything it describes:\n\
         the next agent (maybe another one, on another computer) knows only what is written here.\n\
         \n\
         ## Layout\n\
         \n\
         - `data/`: databases (none yet)\n\
         - `files/`: files the app keeps (none yet)\n\
         - `migrations/`: one numbered script per change of a schema or layout (none yet)\n\
         - `.webacp/conversations/`: past conversations, recorded by webacp; read them, do not edit them\n\
         \n\
         ## Data\n\
         \n\
         (For each database, table and kind of file: what it holds, what its fields mean, how the app uses it.)\n\
         \n\
         ## Conventions\n\
         \n\
         - Paths are relative to this folder: it may move to another computer.\n\
         - SQLite: WAL mode (`PRAGMA journal_mode=WAL`), short transactions; several agents may work here at once.\n\
         \n\
         ## Changes\n\
         \n\
         (One line per change: date, what changed, the migration script.)\n"
    )
}

/// What the device tells every agent whose session is in an app folder
/// (the start of the `webacp` MCP server's instructions).
pub fn instructions(dir: &Path, origin: Option<&str>, label: &str) -> String {
    let whose = match origin {
        Some(origin) => format!("the web app at {origin}"),
        None => format!("the program \"{label}\""),
    };
    format!(
        "This session works in the data folder of {whose}: {dir}. Its rules:\n\
         - Read AGENTS.md there before reading or changing any data. It says what is stored where and what it means.\n\
         - Create what the app needs, when it needs it: databases in data/ (SQLite: WAL mode, short transactions; \
         other agents may work here at the same time), files in files/.\n\
         - Before you change a schema or the layout, write a numbered script in migrations/; then update AGENTS.md \
         (the Data section, and a line under Changes). Another agent, perhaps on another computer, relies on it.\n\
         - Use paths relative to this folder in everything you write: the folder may move to another computer.\n\
         - Earlier conversations of this app are in .webacp/conversations/ (index.json lists them; each .jsonl holds \
         ACP messages). Read them when the person refers to something said before.",
        dir = dir.display()
    )
}

/// A file name for session id `id` (ids are the agent's; keep them out of
/// paths).
pub fn session_file(id: &str) -> String {
    let safe: String = id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' }).collect();
    format!("{}.jsonl", safe.trim_start_matches('.'))
}

/// Index writers in this process (several runs may share an app folder).
static INDEX: Mutex<()> = Mutex::new(());

fn index_path(conversations: &Path) -> PathBuf {
    conversations.join("index.json")
}

fn read_index(conversations: &Path) -> Vec<Value> {
    std::fs::read_to_string(index_path(conversations))
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<Value>>(&text).ok())
        .unwrap_or_default()
}

/// Change (or add) the index entry of `session`.
fn update_index(conversations: &Path, session: &str, change: impl FnOnce(&mut Value)) {
    let _guard = INDEX.lock().unwrap();
    let mut entries = read_index(conversations);
    let at = match entries.iter().position(|e| e["sessionId"] == session) {
        Some(at) => at,
        None => {
            entries.push(json!({ "sessionId": session, "file": session_file(session), "title": "", "started": now_ms(), "updated": now_ms() }));
            entries.len() - 1
        }
    };
    change(&mut entries[at]);
    let text = serde_json::to_string_pretty(&entries).unwrap_or_default();
    let temp = conversations.join(".index.json.tmp");
    if std::fs::write(&temp, text).and_then(|()| std::fs::rename(&temp, index_path(conversations))).is_err() {
        tracing::warn!(folder = %conversations.display(), "could not write the conversation index");
    }
}

/// `_webacp/conversations`: this app's conversations, the latest first.
pub fn list(dir: &Path) -> Value {
    let mut entries = read_index(&dir.join(".webacp/conversations"));
    entries.sort_by_key(|e| std::cmp::Reverse(e["updated"].as_u64().unwrap_or(0)));
    json!({ "conversations": entries })
}

/// Bytes of record one `read` returns at most.
const READ_BYTES: usize = 8_000_000;

/// `_webacp/conversations/read {sessionId, offset?, limit?}` → `{entries,
/// next}`: the records of one conversation from line `offset` on; `next`
/// is the offset to read on from, or null at the end.
pub fn read(dir: &Path, params: &Value) -> Result<Value, String> {
    let session = params.get("sessionId").and_then(Value::as_str).ok_or("`sessionId` is required")?;
    let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(1000).clamp(1, 10_000) as usize;
    let path = dir.join(".webacp/conversations").join(session_file(session));
    let file = std::fs::File::open(&path).map_err(|_| format!("No conversation {session:?} in this app's folder"))?;
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut next = None;
    for (index, line) in std::io::BufReader::new(file).lines().enumerate().skip(offset) {
        let Ok(line) = line else { break };
        if entries.len() == limit || (bytes + line.len() > READ_BYTES && !entries.is_empty()) {
            next = Some(index);
            break;
        }
        bytes += line.len();
        if let Ok(entry) = serde_json::from_str::<Value>(&line) {
            entries.push(entry);
        }
    }
    Ok(json!({ "entries": entries, "next": next }))
}

/// Records the conversations of one agent run held in an app folder:
/// `.webacp/conversations/<session>.jsonl`, one line per message,
/// `{"t", "from": "page"|"agent", "agent", "msg"}`. The page's prompts, the
/// agent's session updates and the answer that ends each turn; runs of
/// message (and thought) chunks are joined into one, so the record reads
/// well (the next agent reads it); what an agent replays on `session/load`
/// is not recorded again.
pub struct Recorder {
    agent: String,
    /// `<app folder>/.webacp/conversations`, once a session opens there.
    folder: Option<PathBuf>,
    /// Setup requests in flight for the app folder: id → (known session,
    /// is a load).
    setups: HashMap<String, (Option<String>, bool)>,
    sessions: HashSet<String>,
    /// Sessions being loaded: their replay is not recorded.
    loading: HashSet<String>,
    /// Prompts in flight: request id → session.
    prompts: HashMap<String, String>,
    /// Text chunks not written yet, by session.
    pending: HashMap<String, Pending>,
}

struct Pending {
    t: u64,
    kind: String,
    text: String,
}

impl Recorder {
    pub fn new(agent: &str) -> Recorder {
        Recorder {
            agent: agent.to_string(),
            folder: None,
            setups: HashMap::new(),
            sessions: HashSet::new(),
            loading: HashSet::new(),
            prompts: HashMap::new(),
            pending: HashMap::new(),
        }
    }

    /// A setup request (`session/new`, `load`, `resume`, `fork`) for a
    /// session in app folder `dir`.
    pub fn setup(&mut self, id: &Value, dir: &Path, session: Option<String>, load: bool) {
        let folder = dir.join(".webacp/conversations");
        if std::fs::create_dir_all(&folder).is_err() {
            return;
        }
        self.folder = Some(folder);
        if load && let Some(session) = &session {
            self.loading.insert(session.clone());
        }
        self.setups.insert(id_key(id), (session, load));
    }

    /// A message the page sends the agent.
    pub fn page_said(&mut self, message: &Value) {
        if message.get("method").and_then(Value::as_str) != Some("session/prompt") {
            return;
        }
        let Some(session) = message.pointer("/params/sessionId").and_then(Value::as_str) else { return };
        if !self.sessions.contains(session) {
            return;
        }
        let session = session.to_string();
        self.flush(&session);
        self.write(&session, "page", message);
        if let Some(id) = message.get("id") {
            self.prompts.insert(id_key(id), session.clone());
        }
        let title = prompt_title(message);
        if let Some(folder) = &self.folder {
            update_index(folder, &session, |entry| {
                if entry["title"].as_str().is_none_or(str::is_empty) && !title.is_empty() {
                    entry["title"] = json!(title);
                }
                entry["updated"] = json!(now_ms());
            });
        }
    }

    /// A message from the agent.
    pub fn agent_said(&mut self, message: &Value) {
        if self.folder.is_none() {
            return;
        }
        match (message.get("method").and_then(Value::as_str), message.get("id")) {
            (None, Some(id)) => {
                let key = id_key(id);
                if let Some((known, _)) = self.setups.remove(&key) {
                    let session = known.or_else(|| message.pointer("/result/sessionId").and_then(Value::as_str).map(str::to_owned));
                    let Some(session) = session else { return };
                    self.loading.remove(&session);
                    if message.get("result").is_some() {
                        let agent = self.agent.clone();
                        if let Some(folder) = &self.folder {
                            update_index(folder, &session, |entry| entry["agent"] = json!(agent));
                        }
                        self.sessions.insert(session);
                    }
                } else if let Some(session) = self.prompts.remove(&key) {
                    self.flush(&session);
                    self.write(&session, "agent", message);
                    if let Some(folder) = &self.folder {
                        update_index(folder, &session, |entry| entry["updated"] = json!(now_ms()));
                    }
                }
            }
            (Some("session/update"), None) => {
                let Some(session) = message.pointer("/params/sessionId").and_then(Value::as_str) else { return };
                if !self.sessions.contains(session) || self.loading.contains(session) {
                    return;
                }
                let session = session.to_string();
                let update = &message["params"]["update"];
                let kind = update["sessionUpdate"].as_str().unwrap_or_default();
                // The agent's slash commands: about the agent, not the conversation.
                if kind == "available_commands_update" {
                    return;
                }
                let text = update.pointer("/content/text").and_then(Value::as_str);
                if let (true, Some(text)) = (matches!(kind, "agent_message_chunk" | "agent_thought_chunk"), text)
                    && update["content"]["type"] == "text"
                {
                    if self.pending.get(&session).is_some_and(|p| p.kind != kind) {
                        self.flush(&session);
                    }
                    let pending = self.pending.entry(session).or_insert_with(|| Pending { t: now_ms(), kind: kind.to_string(), text: String::new() });
                    pending.text.push_str(text);
                    return;
                }
                self.flush(&session);
                self.write(&session, "agent", message);
            }
            _ => {}
        }
    }

    /// Write the joined chunks of `session`.
    fn flush(&mut self, session: &str) {
        let Some(pending) = self.pending.remove(session) else { return };
        let message = json!({ "jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": session,
            "update": { "sessionUpdate": pending.kind, "content": { "type": "text", "text": pending.text } },
        } });
        self.append(session, json!({ "t": pending.t, "from": "agent", "agent": self.agent, "msg": message }));
    }

    fn write(&self, session: &str, from: &str, message: &Value) {
        self.append(session, json!({ "t": now_ms(), "from": from, "agent": self.agent, "msg": message }));
    }

    fn append(&self, session: &str, record: Value) {
        let Some(folder) = &self.folder else { return };
        let path = folder.join(session_file(session));
        let written = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| writeln!(file, "{record}"));
        if let Err(error) = written {
            tracing::warn!(file = %path.display(), "could not record the conversation: {error}");
        }
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        let sessions: Vec<String> = self.pending.keys().cloned().collect();
        for session in sessions {
            self.flush(&session);
        }
    }
}

/// The start of a prompt's text, as a conversation's title.
fn prompt_title(message: &Value) -> String {
    let text = message
        .pointer("/params/prompt")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find_map(|block| (block["type"] == "text").then(|| block["text"].as_str()).flatten())
        .unwrap_or_default();
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut title: String = line.chars().take(80).collect();
    if line.chars().count() > 80 {
        title.push('…');
    }
    title
}

/// Size of a folder in bytes (not following links).
pub fn size(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .filter_map(Result::ok)
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// `webacp export <app> [-o file]`: pack the app's folder.
pub fn export(home: &Home, which: &str, out: Option<PathBuf>) -> anyhow::Result<()> {
    let apps = apps_dir(home)?;
    let name = dir_name_of(which).with_context(|| format!("{which:?} is not an origin or an app folder name"))?;
    let dir = apps.join(&name);
    anyhow::ensure!(dir.is_dir(), "no folder for {which} in {} (see `webacp apps`)", apps.display());
    if let Some(state) = crate::status::read(home) {
        let origin = read_app(&dir).and_then(|app| app["origin"].as_str().map(str::to_owned));
        let busy = state["channels"].as_array().into_iter().flatten().any(|ch| {
            ch["agent"].is_string() && ch["origin"].as_str().is_some_and(|o| dir_name(Some(o), "").as_deref() == Some(name.as_str()) || Some(o) == origin.as_deref())
        });
        anyhow::ensure!(!busy, "an agent is working in {} now; export when it is done (a database could be half written)", dir.display());
    }
    let date = crate::ui::date(now_ms());
    let out = out.unwrap_or_else(|| PathBuf::from(format!("{name}-{date}.tar.gz")));
    let status = std::process::Command::new("tar")
        .arg("-czf")
        .arg(&out)
        .arg("-C")
        .arg(&apps)
        .arg(&name)
        .status()
        .context("running tar")?;
    anyhow::ensure!(status.success(), "tar failed ({status})");
    let p = crate::ui::Paint::err();
    eprintln!("  {} Packed {} into {} ({}).", p.green("✓"), crate::ui::tilde(&dir), out.display(), human_size(std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0)));
    eprintln!("    {}", p.dim("On the other computer: `webacp import <file>`, then pair the app again."));
    Ok(())
}

/// `webacp import <file> [--replace]`: unpack an exported app folder into
/// `apps_dir`, under the name its origin gives.
pub fn import(home: &Home, file: &Path, replace: bool) -> anyhow::Result<()> {
    let apps = apps_dir(home)?;
    std::fs::create_dir_all(&apps).with_context(|| format!("creating {}", apps.display()))?;
    let temp = apps.join(format!(".import-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&temp);
    std::fs::create_dir_all(&temp)?;
    let outcome = (|| {
        let status = std::process::Command::new("tar").arg("-xzf").arg(file).arg("-C").arg(&temp).status().context("running tar")?;
        anyhow::ensure!(status.success(), "tar could not unpack {} ({status})", file.display());
        let tops: Vec<PathBuf> = std::fs::read_dir(&temp)?.filter_map(Result::ok).map(|e| e.path()).collect();
        let [top] = tops.as_slice() else { bail!("{} does not hold one app folder (made by `webacp export`?)", file.display()) };
        let app = read_app(top).with_context(|| format!("{} has no .webacp/app.json (made by `webacp export`?)", file.display()))?;
        let origin = app["origin"].as_str();
        let label = app["name"].as_str().unwrap_or_default();
        let name = dir_name(origin, label).context("the app's origin in .webacp/app.json is not usable")?;
        let target = apps.join(&name);
        if target.exists() {
            anyhow::ensure!(replace, "{} exists; add --replace to put the imported one in its place (the old one is kept beside it)", target.display());
            let kept = apps.join(format!(".{name}.before-import-{}", now_ms()));
            std::fs::rename(&target, &kept)?;
            eprintln!("    {}", crate::ui::Paint::err().dim(&format!("The old folder is now {}.", kept.display())));
        }
        std::fs::rename(top, &target)?;
        Ok((target, origin.map(str::to_owned).unwrap_or_else(|| format!("program {label}"))))
    })();
    let _ = std::fs::remove_dir_all(&temp);
    let (target, who) = outcome?;
    let p = crate::ui::Paint::err();
    eprintln!("  {} Imported {who} into {}.", p.green("✓"), crate::ui::tilde(&target));
    eprintln!("    {}", p.dim("Pair the app with this computer (it shows a code or a QR code); it finds its data here."));
    Ok(())
}

fn read_app(dir: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(".webacp/app.json")).ok()?).ok()
}

pub fn human_size(bytes: u64) -> String {
    match bytes {
        b if b >= 1_000_000_000 => format!("{:.1} GB", b as f64 / 1e9),
        b if b >= 1_000_000 => format!("{:.1} MB", b as f64 / 1e6),
        b if b >= 1_000 => format!("{} KB", b / 1_000),
        b => format!("{b} B"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folder_names() {
        assert_eq!(dir_name(Some("https://notes.example.com"), "").as_deref(), Some("notes.example.com"));
        assert_eq!(dir_name(Some("https://Notes.Example.com:8443"), "").as_deref(), Some("notes.example.com-8443"));
        assert_eq!(dir_name(Some("http://localhost:5173"), "").as_deref(), Some("http-localhost-5173"));
        assert_eq!(dir_name(None, "My Bot").as_deref(), Some("program-my-bot"));
        assert_eq!(dir_name(None, "../../etc").as_deref(), Some("program-..-..-etc"));
        assert!(!dir_name(None, "../../etc").unwrap().contains('/'));
        assert_eq!(dir_name(None, ""), None);
        assert_eq!(dir_name(Some("not an origin"), ""), None);
        assert_eq!(dir_name_of("https://a.example").as_deref(), Some("a.example"));
        assert_eq!(dir_name_of("a.example").as_deref(), Some("a.example"));
    }

    #[test]
    fn session_files_stay_in_the_folder() {
        assert_eq!(session_file("3c8f-11"), "3c8f-11.jsonl");
        assert_eq!(session_file("../x/y"), "_x_y.jsonl");
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webacp-ws-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn a_new_folder_has_its_skeleton_and_keeps_what_is_there() {
        let apps = temp("ensure");
        let (dir, created) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
        assert!(created);
        assert!(dir.join("AGENTS.md").is_file() && dir.join("data").is_dir() && dir.join(".webacp/app.json").is_file());
        assert_eq!(std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap(), "@AGENTS.md\n");
        std::fs::write(dir.join("AGENTS.md"), "mine").unwrap();
        let (_, again) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
        assert!(!again);
        assert_eq!(std::fs::read_to_string(dir.join("AGENTS.md")).unwrap(), "mine");
        std::fs::remove_dir_all(&apps).unwrap();
    }

    fn chunk(session: &str, kind: &str, text: &str) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session,
            "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } } })
    }

    #[test]
    fn records_a_conversation_and_skips_the_replay() {
        let apps = temp("record");
        let (dir, _) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
        let mut rec = Recorder::new("claude");
        // session/new → s1
        rec.setup(&json!(1), &dir, None, false);
        rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
        rec.agent_said(&json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
            "update": { "sessionUpdate": "available_commands_update", "availableCommands": [] } } }));
        rec.page_said(&json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt",
            "params": { "sessionId": "s1", "prompt": [{ "type": "text", "text": "Track my   reading list" }] } }));
        rec.agent_said(&chunk("s1", "agent_thought_chunk", "Hmm"));
        rec.agent_said(&chunk("s1", "agent_message_chunk", "Sure, "));
        rec.agent_said(&chunk("s1", "agent_message_chunk", "done."));
        rec.agent_said(&chunk("other", "agent_message_chunk", "not this one"));
        rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } }));
        drop(rec);

        // A later run loads s1: the replay is not recorded again.
        let mut rec = Recorder::new("claude");
        rec.setup(&json!(7), &dir, Some("s1".into()), true);
        rec.agent_said(&chunk("s1", "agent_message_chunk", "Sure, done."));
        rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 7, "result": {} }));
        rec.agent_said(&chunk("s1", "agent_message_chunk", "later"));
        drop(rec);

        let read = read(&dir, &json!({ "sessionId": "s1" })).unwrap();
        let entries = read["entries"].as_array().unwrap();
        let kinds: Vec<String> = entries
            .iter()
            .map(|e| e["msg"]["params"]["update"]["sessionUpdate"].as_str().or(e["msg"]["method"].as_str()).unwrap_or("result").to_string())
            .collect();
        assert_eq!(kinds, ["session/prompt", "agent_thought_chunk", "agent_message_chunk", "result", "agent_message_chunk"]);
        assert_eq!(entries[2]["msg"]["params"]["update"]["content"]["text"], "Sure, done.");
        assert_eq!(entries[4]["msg"]["params"]["update"]["content"]["text"], "later");
        assert_eq!(read["next"], Value::Null);

        let listed = list(&dir);
        let conv = &listed["conversations"][0];
        assert_eq!(conv["sessionId"], "s1");
        assert_eq!(conv["title"], "Track my reading list");
        assert_eq!(conv["agent"], "claude");

        let page = super::read(&dir, &json!({ "sessionId": "s1", "limit": 2 })).unwrap();
        assert_eq!(page["entries"].as_array().unwrap().len(), 2);
        assert_eq!(page["next"], 2);
        std::fs::remove_dir_all(&apps).unwrap();
    }
}
