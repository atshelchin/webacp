//! The record of the conversations held in an app folder
//! (`.webacp/conversations/`): what the device writes as the messages pass,
//! the index, and reading it back.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};

use crate::home::now_ms;
use crate::run::id_key;

/// A file name for session id `id` (ids are the agent's; keep them out of
/// paths).
pub fn session_file(id: &str) -> String {
    let safe: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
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
    if std::fs::write(&temp, text)
        .and_then(|()| std::fs::rename(&temp, index_path(conversations)))
        .is_err()
    {
        tracing::warn!(folder = %conversations.display(), "could not write the conversation index");
    }
}

/// The index entry of `session`.
pub fn entry(conversations: &Path, session: &str) -> Option<Value> {
    read_index(conversations)
        .into_iter()
        .find(|e| e["sessionId"] == session)
}

/// The agent of the app's latest conversation with a page (not a scheduled
/// run): the one the person last chose here.
pub fn last_agent(conversations: &Path) -> Option<String> {
    read_index(conversations)
        .into_iter()
        .filter(|e| e["task"].is_null())
        .max_by_key(|e| e["updated"].as_u64().unwrap_or(0))
        .and_then(|e| e["agent"].as_str().map(str::to_owned))
}

/// Set fields of `session`'s index entry (it must exist).
pub fn mark(conversations: &Path, session: &str, change: impl FnOnce(&mut Value)) {
    update_index(conversations, session, change);
}

/// The sessions one conversation went through up to `session`, oldest
/// first (each one `continues` the one before).
pub fn chain(conversations: &Path, session: &str) -> Vec<Value> {
    let index = read_index(conversations);
    let mut out = Vec::new();
    let mut at = Some(session.to_string());
    while let Some(id) = at {
        if out.iter().any(|e: &Value| e["sessionId"] == id.as_str()) {
            break; // a loop: stop
        }
        let Some(entry) = index.iter().find(|e| e["sessionId"] == id.as_str()) else {
            break;
        };
        at = entry["continues"].as_str().map(str::to_owned);
        out.push(entry.clone());
    }
    out.reverse();
    out
}

/// `_webacp/conversations`: this app's conversations, the latest first.
/// A conversation that went on in other sessions (another agent, another
/// computer) is one entry: its latest session, the first one's title, and
/// `segments`, its sessions oldest first.
pub fn list(dir: &Path) -> Value {
    let conversations = dir.join(".webacp/conversations");
    // A session opened but never written in (a page made it ready before
    // the person wrote) has no record yet: not a conversation.
    let index: Vec<Value> = read_index(&conversations)
        .into_iter()
        .filter(|e| {
            e["file"]
                .as_str()
                .is_some_and(|f| conversations.join(f).is_file())
        })
        .collect();
    let root_of = |entry: &Value| -> String {
        let mut id = entry["sessionId"].as_str().unwrap_or_default().to_string();
        for _ in 0..1000 {
            match index
                .iter()
                .find(|e| e["sessionId"] == id.as_str())
                .and_then(|e| e["continues"].as_str())
            {
                Some(prev) if index.iter().any(|e| e["sessionId"] == prev) => id = prev.to_string(),
                _ => break,
            }
        }
        id
    };
    let mut threads: Vec<(String, Vec<Value>)> = Vec::new();
    for entry in &index {
        let root = root_of(entry);
        match threads.iter_mut().find(|(r, _)| *r == root) {
            Some((_, members)) => members.push(entry.clone()),
            None => threads.push((root, vec![entry.clone()])),
        }
    }
    let mut out: Vec<Value> = threads
        .into_iter()
        .map(|(root, mut members)| {
            members.sort_by_key(|e| e["started"].as_u64().unwrap_or(0));
            let first = members.iter().find(|e| e["sessionId"] == root.as_str()).cloned().unwrap_or_else(|| members[0].clone());
            let latest = members.iter().max_by_key(|e| e["updated"].as_u64().unwrap_or(0)).cloned().unwrap_or_else(|| first.clone());
            let mut item = latest.clone();
            item["title"] = if first["title"].as_str().is_some_and(|t| !t.is_empty()) { first["title"].clone() } else { latest["title"].clone() };
            item["started"] = first["started"].clone();
            // A scheduled run a page went on with is still that task's.
            if !first["task"].is_null() {
                item["task"] = first["task"].clone();
            }
            item["segments"] = json!(members.iter().map(|e| json!({ "sessionId": e["sessionId"], "agent": e["agent"], "file": e["file"] })).collect::<Vec<_>>());
            if let Some(map) = item.as_object_mut() {
                map.remove("continues");
                map.remove("distilled");
            }
            item
        })
        .collect();
    out.sort_by_key(|e| std::cmp::Reverse(e["updated"].as_u64().unwrap_or(0)));
    json!({ "conversations": out })
}

/// Bytes of record one `read` returns at most.
const READ_BYTES: usize = 8_000_000;

/// `_webacp/conversations/read {sessionId, offset?, limit?}` → `{entries,
/// next}`: the records of one conversation from line `offset` on; `next`
/// is the offset to read on from, or null at the end.
pub fn read(dir: &Path, params: &Value) -> Result<Value, String> {
    let session = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or("`sessionId` is required")?;
    let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(1000)
        .clamp(1, 10_000) as usize;
    let path = dir
        .join(".webacp/conversations")
        .join(session_file(session));
    let file = std::fs::File::open(&path)
        .map_err(|_| format!("No conversation {session:?} in this app's folder"))?;
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut next = None;
    for (index, line) in std::io::BufReader::new(file)
        .lines()
        .enumerate()
        .skip(offset)
    {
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
    /// Setup requests in flight, by request id.
    setups: HashMap<String, Setup>,
    /// What goes in front of a session's first prompt: the conversation it
    /// goes on from (`crate::workspace::handoff`).
    handoffs: HashMap<String, String>,
    /// Told when a turn ends and when the run ends (memory upkeep).
    memory: Option<super::memory::Notifier>,
    sessions: HashSet<String>,
    /// Sessions being loaded: their replay is not recorded.
    loading: HashSet<String>,
    /// Prompts in flight: request id → session.
    prompts: HashMap<String, String>,
    /// Text chunks not written yet, by session.
    pending: HashMap<String, Pending>,
}

/// A setup request in flight.
struct Setup {
    /// The session, when it is known before the answer (load, resume).
    known: Option<String>,
    /// The recorded session it goes on from.
    continues: Option<String>,
    /// The folder it works in.
    cwd: Option<String>,
}

struct Pending {
    t: u64,
    kind: String,
    text: String,
}

impl Recorder {
    pub fn new(agent: &str, memory: Option<super::memory::Notifier>) -> Recorder {
        Recorder {
            agent: agent.to_string(),
            folder: None,
            setups: HashMap::new(),
            handoffs: HashMap::new(),
            memory,
            sessions: HashSet::new(),
            loading: HashSet::new(),
            prompts: HashMap::new(),
            pending: HashMap::new(),
        }
    }

    /// A setup request (`session/new`, `load`, `resume`, `fork`) for a
    /// session of the app whose folder is `dir`, working in `cwd` (the app
    /// folder or another); `continues`: the recorded session this one goes on
    /// from (its first prompt gets the conversation so far).
    pub fn setup(
        &mut self,
        id: &Value,
        dir: &Path,
        session: Option<String>,
        load: bool,
        continues: Option<String>,
        cwd: Option<String>,
    ) {
        let folder = dir.join(".webacp/conversations");
        if std::fs::create_dir_all(&folder).is_err() {
            return;
        }
        self.folder = Some(folder);
        if load && let Some(session) = &session {
            self.loading.insert(session.clone());
        }
        self.setups.insert(
            id_key(id),
            Setup {
                known: session,
                continues,
                cwd,
            },
        );
    }

    /// The conversation so far, for the first prompt of a session that goes
    /// on from another (once).
    pub fn take_handoff(&mut self, message: &Value) -> Option<String> {
        if message.get("method").and_then(Value::as_str) != Some("session/prompt") {
            return None;
        }
        let session = message
            .pointer("/params/sessionId")
            .and_then(Value::as_str)?;
        self.handoffs.remove(session)
    }

    fn conversation_dir(&self) -> Option<PathBuf> {
        Some(self.folder.as_ref()?.parent()?.parent()?.to_path_buf())
    }

    fn tell_memory(&self, session: &str, ended: bool) {
        if let (Some(memory), Some(dir)) = (&self.memory, self.conversation_dir()) {
            let _ = memory.send(super::memory::Event {
                dir,
                session: session.to_string(),
                agent: self.agent.clone(),
                ended,
            });
        }
    }

    /// A message the page sends the agent.
    pub fn page_said(&mut self, message: &Value) {
        if message.get("method").and_then(Value::as_str) != Some("session/prompt") {
            return;
        }
        let Some(session) = message.pointer("/params/sessionId").and_then(Value::as_str) else {
            return;
        };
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
        match (
            message.get("method").and_then(Value::as_str),
            message.get("id"),
        ) {
            (None, Some(id)) => {
                let key = id_key(id);
                if let Some(Setup {
                    known,
                    continues,
                    cwd,
                }) = self.setups.remove(&key)
                {
                    let session = known.or_else(|| {
                        message
                            .pointer("/result/sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    });
                    let Some(session) = session else { return };
                    self.loading.remove(&session);
                    if message.get("result").is_some() {
                        let agent = self.agent.clone();
                        let folder = self.folder.clone().expect("checked above");
                        // Goes on from a recorded session: linked, and the agent gets it all.
                        let continues = continues
                            .filter(|prev| *prev != session && entry(&folder, prev).is_some());
                        update_index(&folder, &session, |entry| {
                            entry["agent"] = json!(agent);
                            // Where it worked: a page on another device opens it there.
                            if let Some(cwd) = &cwd {
                                entry["cwd"] = json!(cwd);
                            }
                            if let Some(prev) = &continues {
                                entry["continues"] = json!(prev);
                            }
                        });
                        if let Some(prev) = &continues
                            && let Some(text) =
                                super::handoff::handoff_text(&folder, &chain(&folder, prev))
                        {
                            tracing::info!(
                                session,
                                from = prev,
                                chars = text.len(),
                                "handing the conversation over"
                            );
                            self.handoffs.insert(session.clone(), text);
                        }
                        self.sessions.insert(session);
                    }
                } else if let Some(session) = self.prompts.remove(&key) {
                    self.flush(&session);
                    self.write(&session, "agent", message);
                    if let Some(folder) = &self.folder {
                        update_index(folder, &session, |entry| entry["updated"] = json!(now_ms()));
                    }
                    self.tell_memory(&session, false);
                }
            }
            (Some("session/update"), None) => {
                let Some(session) = message.pointer("/params/sessionId").and_then(Value::as_str)
                else {
                    return;
                };
                if !self.sessions.contains(session) || self.loading.contains(session) {
                    return;
                }
                let session = session.to_string();
                let update = &message["params"]["update"];
                let kind = update["sessionUpdate"].as_str().unwrap_or_default();
                // About the agent and the bill, not the conversation.
                if matches!(
                    kind,
                    "available_commands_update" | "usage_update" | "session_info_update"
                ) {
                    return;
                }
                let text = update.pointer("/content/text").and_then(Value::as_str);
                if let (true, Some(text)) = (
                    matches!(kind, "agent_message_chunk" | "agent_thought_chunk"),
                    text,
                ) && update["content"]["type"] == "text"
                {
                    if self.pending.get(&session).is_some_and(|p| p.kind != kind) {
                        self.flush(&session);
                    }
                    let pending = self.pending.entry(session).or_insert_with(|| Pending {
                        t: now_ms(),
                        kind: kind.to_string(),
                        text: String::new(),
                    });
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
        let Some(pending) = self.pending.remove(session) else {
            return;
        };
        let message = json!({ "jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": session,
            "update": { "sessionUpdate": pending.kind, "content": { "type": "text", "text": pending.text } },
        } });
        self.append(
            session,
            json!({ "t": pending.t, "from": "agent", "agent": self.agent, "msg": message }),
        );
    }

    fn write(&self, session: &str, from: &str, message: &Value) {
        self.append(
            session,
            json!({ "t": now_ms(), "from": from, "agent": self.agent, "msg": message }),
        );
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
        // The run is over: what it said can go to the app's memory.
        for session in &self.sessions {
            self.tell_memory(session, true);
        }
    }
}

/// What a person said in a prompt block, without what pages and webacp put
/// around it for the agent: a note wholly in parentheses (a page's
/// instructions, "(Voice conversation: …)") says nothing; a voice message
/// is its words.
pub fn said(text: &str) -> Option<String> {
    let t = text.trim();
    if t.starts_with('(') && t.ends_with(')') {
        return None;
    }
    if t.starts_with("[The person sent a voice message") {
        return Some("Voice message".into());
    }
    let t = t
        .strip_prefix("[Voice message, transcribed on this computer]")
        .unwrap_or(t);
    // "(A voice message, as speech recognition … heard it; …:)\n<words>"
    let t = match t
        .trim_start()
        .strip_prefix('(')
        .and_then(|r| r.split_once(")\n"))
    {
        Some((_, words)) => words,
        None => t,
    };
    let t = t.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// The start of a prompt's text, as a conversation's title.
fn prompt_title(message: &Value) -> String {
    let text = message
        .pointer("/params/prompt")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .find_map(|block| block["text"].as_str().and_then(said))
        .unwrap_or_default();
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut title: String = line.chars().take(80).collect();
    if line.chars().count() > 80 {
        title.push('…');
    }
    title
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_are_what_was_said() {
        assert_eq!(
            said("(Voice conversation: your reply will be read aloud.)"),
            None
        );
        assert_eq!(
            said("[Voice message, transcribed on this computer] 今天下午三点"),
            Some("今天下午三点".into())
        );
        assert_eq!(
            said(
                "(A voice message, as speech recognition on this computer heard it; a word may be misheard:)\n你好"
            ),
            Some("你好".into())
        );
        assert_eq!(
            said("[The person sent a voice message. It is saved at /tmp/x.wav]"),
            Some("Voice message".into())
        );
        assert_eq!(
            said("Plan the trip (two days)"),
            Some("Plan the trip (two days)".into())
        );
        let prompt = json!({ "params": { "prompt": [
            { "type": "text", "text": "(Voice conversation: answer briefly.)" },
            { "type": "text", "text": "[Voice message, transcribed on this computer] Book a table" }
        ] } });
        assert_eq!(prompt_title(&prompt), "Book a table");
    }
    use crate::workspace::ensure;

    #[test]
    fn session_files_stay_in_the_folder() {
        assert_eq!(session_file("3c8f-11"), "3c8f-11.jsonl");
        assert_eq!(session_file("../x/y"), "_x_y.jsonl");
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webacp-rec-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn chunk(session: &str, kind: &str, text: &str) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session,
            "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } } })
    }

    #[test]
    fn records_a_conversation_and_skips_the_replay() {
        let apps = temp("record");
        let (dir, _) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
        let mut rec = Recorder::new("claude", None);
        // session/new → s1
        rec.setup(
            &json!(1),
            &dir,
            None,
            false,
            None,
            Some("/code/project".into()),
        );
        rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
        rec.agent_said(&json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
            "update": { "sessionUpdate": "available_commands_update", "availableCommands": [] } } }));
        rec.page_said(&json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt",
            "params": { "sessionId": "s1", "prompt": [{ "type": "text", "text": "Track my   reading list" }] } }));
        rec.agent_said(&chunk("s1", "agent_thought_chunk", "Hmm"));
        rec.agent_said(&chunk("s1", "agent_message_chunk", "Sure, "));
        rec.agent_said(&chunk("s1", "agent_message_chunk", "done."));
        rec.agent_said(&chunk("other", "agent_message_chunk", "not this one"));
        rec.agent_said(
            &json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } }),
        );
        drop(rec);

        // A later run loads s1: the replay is not recorded again.
        let mut rec = Recorder::new("claude", None);
        rec.setup(&json!(7), &dir, Some("s1".into()), true, None, None);
        rec.agent_said(&chunk("s1", "agent_message_chunk", "Sure, done."));
        rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 7, "result": {} }));
        rec.agent_said(&chunk("s1", "agent_message_chunk", "later"));
        drop(rec);

        let read = read(&dir, &json!({ "sessionId": "s1" })).unwrap();
        let entries = read["entries"].as_array().unwrap();
        let kinds: Vec<String> = entries
            .iter()
            .map(|e| {
                e["msg"]["params"]["update"]["sessionUpdate"]
                    .as_str()
                    .or(e["msg"]["method"].as_str())
                    .unwrap_or("result")
                    .to_string()
            })
            .collect();
        assert_eq!(
            kinds,
            [
                "session/prompt",
                "agent_thought_chunk",
                "agent_message_chunk",
                "result",
                "agent_message_chunk"
            ]
        );
        assert_eq!(
            entries[2]["msg"]["params"]["update"]["content"]["text"],
            "Sure, done."
        );
        assert_eq!(
            entries[4]["msg"]["params"]["update"]["content"]["text"],
            "later"
        );
        assert_eq!(read["next"], Value::Null);

        let listed = list(&dir);
        let conv = &listed["conversations"][0];
        assert_eq!(conv["sessionId"], "s1");
        assert_eq!(conv["title"], "Track my reading list");
        assert_eq!(
            conv["cwd"], "/code/project",
            "where it worked, for a page on another device"
        );
        assert_eq!(conv["agent"], "claude");

        let page = super::read(&dir, &json!({ "sessionId": "s1", "limit": 2 })).unwrap();
        assert_eq!(page["entries"].as_array().unwrap().len(), 2);
        assert_eq!(page["next"], 2);
        std::fs::remove_dir_all(&apps).unwrap();
    }

    #[test]
    fn a_conversation_goes_on_in_another_session() {
        let apps = temp("continues");
        let (dir, _) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
        let mut claude = Recorder::new("claude", None);
        claude.setup(&json!(1), &dir, None, false, None, None);
        claude.agent_said(&json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
        claude.page_said(&json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt",
            "params": { "sessionId": "s1", "prompt": [{ "type": "text", "text": "Start a reading list" }] } }));
        claude.agent_said(&chunk("s1", "agent_message_chunk", "Made it, with Dune."));
        claude.agent_said(
            &json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } }),
        );
        drop(claude);

        // Codex goes on from s1 in s2.
        let mut codex = Recorder::new("codex", None);
        codex.setup(&json!(5), &dir, None, false, Some("s1".into()), None);
        codex.agent_said(&json!({ "jsonrpc": "2.0", "id": 5, "result": { "sessionId": "s2" } }));
        let prompt = json!({ "jsonrpc": "2.0", "id": 6, "method": "session/prompt",
            "params": { "sessionId": "s2", "prompt": [{ "type": "text", "text": "Add Hyperion" }] } });
        codex.page_said(&prompt);
        let earlier = codex
            .take_handoff(&prompt)
            .expect("the conversation so far");
        assert!(
            earlier.contains("Start a reading list") && earlier.contains("Made it, with Dune."),
            "{earlier}"
        );
        assert!(codex.take_handoff(&prompt).is_none(), "only once");
        codex.agent_said(
            &json!({ "jsonrpc": "2.0", "id": 6, "result": { "stopReason": "end_turn" } }),
        );
        drop(codex);

        // The record of s2 holds the person's words, not the handover.
        let s2 = read(&dir, &json!({ "sessionId": "s2" })).unwrap();
        assert!(!s2.to_string().contains("Made it, with Dune."));

        let listed = list(&dir);
        let conversations = listed["conversations"].as_array().unwrap();
        assert_eq!(conversations.len(), 1, "{listed}");
        assert_eq!(conversations[0]["sessionId"], "s2");
        assert_eq!(conversations[0]["agent"], "codex");
        assert_eq!(conversations[0]["title"], "Start a reading list");
        let segments: Vec<&str> = conversations[0]["segments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["sessionId"].as_str().unwrap())
            .collect();
        assert_eq!(segments, ["s1", "s2"]);
        assert_eq!(chain(&dir.join(".webacp/conversations"), "s2").len(), 2);

        // A session opened and never written in is not listed.
        let mut empty = Recorder::new("claude", None);
        empty.setup(&json!(11), &dir, None, false, None, None);
        empty.agent_said(&json!({ "jsonrpc": "2.0", "id": 11, "result": { "sessionId": "s9" } }));
        drop(empty);
        assert_eq!(
            list(&dir)["conversations"].as_array().unwrap().len(),
            1,
            "no empty conversation"
        );

        // A session that names an unknown one is not linked.
        let mut other = Recorder::new("claude", None);
        other.setup(&json!(9), &dir, None, false, Some("nope".into()), None);
        other.agent_said(&json!({ "jsonrpc": "2.0", "id": 9, "result": { "sessionId": "s3" } }));
        assert!(
            other
                .take_handoff(
                    &json!({ "method": "session/prompt", "params": { "sessionId": "s3" } })
                )
                .is_none()
        );
        std::fs::remove_dir_all(&apps).unwrap();
    }
}
