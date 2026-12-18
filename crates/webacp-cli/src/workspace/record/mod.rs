//! The record of the conversations held in an app folder
//! (`.webacp/conversations/`): what the device writes as the messages pass,
//! the index, and reading it back.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};

use crate::agents::run::id_key;
use crate::device::home::now_ms;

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
    let stem = safe.trim_start_matches('.');
    let stem = if stem.is_empty() { "session" } else { stem };
    format!("{stem}.jsonl")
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
    let bytes = serde_json::to_vec_pretty(&entries).unwrap_or_default();
    if crate::paths::replace(&index_path(conversations), &bytes).is_err() {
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

// Both chain and list follow the first row for a duplicate session id.
fn sessions(index: &[Value]) -> HashMap<&str, usize> {
    let mut ids = HashMap::with_capacity(index.len());
    for (i, entry) in index.iter().enumerate() {
        if let Some(id) = entry["sessionId"].as_str() {
            ids.entry(id).or_insert(i);
        }
    }
    ids
}

/// The sessions one conversation went through up to `session`, oldest
/// first (each one `continues` the one before).
pub fn chain(conversations: &Path, session: &str) -> Vec<Value> {
    let index = read_index(conversations);
    let mut remaining = sessions(&index);
    let mut out = Vec::new();
    let mut at = Some(session);
    // Removing the visited row also stops cycles.
    while let Some(i) = at.and_then(|id| remaining.remove(id)) {
        at = index[i]["continues"].as_str();
        out.push(index[i].clone());
    }
    out.reverse();
    out
}

// Preserve the original 1,000-hop cutoff even for a cycle or an unusually
// long chain. At bit k, jump[i] is the ancestor 2^k hops above i. Missing
// parents point to self, so extra hops leave completed threads unchanged.
fn thread_roots(index: &[Value]) -> Vec<usize> {
    let ids = sessions(index);
    let mut roots: Vec<_> = (0..index.len()).collect();
    let mut jump: Vec<_> = index
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let Some(&first) = ids.get(e["sessionId"].as_str().unwrap_or_default()) else {
                return i;
            };
            index[first]["continues"]
                .as_str()
                .and_then(|id| ids.get(id))
                .copied()
                .unwrap_or(first)
        })
        .collect();
    let mut hops = 1000;
    while hops > 0 {
        if hops & 1 != 0 {
            for root in &mut roots {
                *root = jump[*root];
            }
        }
        hops >>= 1;
        if hops > 0 {
            jump = jump.iter().map(|&i| jump[i]).collect();
        }
    }
    roots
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
    let mut slots = HashMap::new();
    let mut threads: Vec<(&str, Vec<&Value>)> = Vec::new();
    for (entry, root) in index.iter().zip(thread_roots(&index)) {
        let id = index[root]["sessionId"].as_str().unwrap_or_default();
        // Preserve first-seen order for threads with equal timestamps.
        let slot = slots.entry(id).or_insert_with(|| {
            threads.push((id, Vec::new()));
            threads.len() - 1
        });
        threads[*slot].1.push(entry);
    }
    let mut out: Vec<Value> = threads
        .into_iter()
        .map(|(root, mut members)| {
            members.sort_by_key(|e| e["started"].as_u64().unwrap_or(0));
            let first = members
                .iter()
                .copied()
                .find(|e| e["sessionId"] == root)
                .unwrap_or(members[0]);
            let latest = members
                .iter()
                .copied()
                .max_by_key(|e| e["updated"].as_u64().unwrap_or(0))
                .unwrap_or(first);
            let mut item = latest.clone();
            let titled = if first["title"].as_str().is_some_and(|t| !t.is_empty()) {
                first
            } else {
                latest
            };
            item["title"] = titled["title"].clone();
            // Who named it (`rename`); none: its first words.
            match titled.get("titleBy").filter(|by| by.is_string()) {
                Some(by) => item["titleBy"] = by.clone(),
                None => {
                    if let Some(map) = item.as_object_mut() {
                        map.remove("titleBy");
                    }
                }
            }
            item["started"] = first["started"].clone();
            // A scheduled run a page went on with is still that task's.
            if !first["task"].is_null() {
                item["task"] = first["task"].clone();
            }
            item["segments"] = members
                .iter()
                .map(|e| {
                    json!({
                        "sessionId": e["sessionId"], "agent": e["agent"], "file": e["file"]
                    })
                })
                .collect();
            if let Some(map) = item.as_object_mut() {
                map.remove("continues");
                map.remove("distilled");
            }
            item
        })
        .collect();
    out.sort_by_key(|e| std::cmp::Reverse(e["updated"].as_u64().unwrap_or(0)));
    Value::from_iter([("conversations", Value::Array(out))])
}

/// `_webacp/conversations/rename {sessionId, title, by?}` → `{sessionId,
/// title, titleBy}`: name a conversation of this app, for every browser.
/// The name is the whole conversation's: it goes on its first session,
/// whose title the list shows. `by` is `"person"` (default) or `"agent"`;
/// the agent never replaces the person's name: the answer is the name kept.
pub fn rename(dir: &Path, params: &Value) -> Result<Value, String> {
    let session = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or("`sessionId` is required")?;
    let by = match params.get("by") {
        None | Some(Value::Null) => "person",
        Some(by) if by == "person" => "person",
        Some(by) if by == "agent" => "agent",
        Some(_) => return Err("`by` is \"person\" or \"agent\"".into()),
    };
    let title = clean_title(params.get("title").and_then(Value::as_str).unwrap_or(""));
    if title.is_empty() {
        return Err("`title` is empty".into());
    }
    let conversations = dir.join(".webacp/conversations");
    let chain = chain(&conversations, session);
    let first = chain
        .first()
        .and_then(|e| e["sessionId"].as_str())
        .ok_or_else(|| format!("No conversation {session:?} in this app's folder"))?;
    let mut kept = (title.clone(), by);
    update_index(&conversations, first, |entry| {
        if by == "agent" && entry["titleBy"] == "person" {
            kept = (
                entry["title"].as_str().unwrap_or_default().to_string(),
                "person",
            );
            return;
        }
        entry["title"] = json!(title);
        entry["titleBy"] = json!(by);
    });
    Ok(json!({ "sessionId": session, "title": kept.0, "titleBy": kept.1 }))
}

/// A title as pages clean it (the demo's `cleanTitle`): control characters
/// become spaces, runs of white space one space, trimmed, then the first 80
/// characters.
pub fn clean_title(text: &str) -> String {
    // JavaScript's `\s`, beside the control characters already made spaces.
    let space = |c: char| {
        matches!(
            c,
            ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200a}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202f}'
                    | '\u{205f}'
                    | '\u{3000}'
                    | '\u{feff}'
        )
    };
    let spaced: String = text
        .chars()
        .map(|c| {
            if c <= '\u{1f}' || c == '\u{7f}' {
                ' '
            } else {
                c
            }
        })
        .collect();
    let line = spaced
        .split(space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    line.chars().take(80).collect()
}

/// Whether a prompt's content block is context the page added (its own
/// instructions, say), not the person's words: `_meta.webacp.context`.
pub fn is_context(block: &Value) -> bool {
    block.pointer("/_meta/webacp/context") == Some(&Value::Bool(true))
}

/// Whether the device keeps a prompt's block out of the record and from
/// the other pages (`_meta.webacp.unrecorded`): its own words to the agent
/// in a prompt it sends itself (a voice call's turn, `crate::speech::call`).
pub fn is_unrecorded(block: &Value) -> bool {
    block.pointer("/_meta/webacp/unrecorded") == Some(&Value::Bool(true))
}

/// A block marked as the device's own words that go to the agent only.
pub fn unrecorded(text: &str) -> Value {
    json!({ "type": "text", "text": text, "_meta": { "webacp": { "context": true, "unrecorded": true } } })
}

/// A page cannot keep a block out of the record: take that mark off a
/// block it sent.
pub fn recorded_mark(block: &mut Value) {
    if let Some(webacp) = block
        .pointer_mut("/_meta/webacp")
        .and_then(Value::as_object_mut)
    {
        webacp.remove("unrecorded");
    }
}

/// The blocks of a prompt as they are recorded and shown to other pages:
/// without those the device keeps out ([`is_unrecorded`]).
pub fn shown(prompt: &Value) -> Value {
    json!(
        prompt
            .as_array()
            .into_iter()
            .flatten()
            .filter(|block| !is_unrecorded(block))
            .collect::<Vec<_>>()
    )
}

/// Take the device's own marks (`_meta.webacp`) off a content block before
/// it goes to the agent; other `_meta` stays.
pub fn unmark(block: &mut Value) {
    let Some(meta) = block.get_mut("_meta").and_then(Value::as_object_mut) else {
        return;
    };
    meta.remove("webacp");
    if meta.is_empty()
        && let Some(block) = block.as_object_mut()
    {
        block.remove("_meta");
    }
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
    Ok(read_page(file, offset, limit))
}

fn read_page(file: impl std::io::Read, offset: usize, limit: usize) -> Value {
    // Offsets count physical lines, even malformed ones. Re-scan the current
    // file: a path can have been replaced, or rewritten at the same length.
    // Skip bytes in blocks without allocating or decoding the earlier rows.
    let mut reader = std::io::BufReader::with_capacity(64 * 1024, file);
    if skip_lines(&mut reader, offset) < offset {
        return json!({ "entries": [], "next": null });
    }
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut next = None;
    for (index, line) in reader.lines().enumerate() {
        let Ok(line) = line else { break };
        if entries.len() == limit || (bytes + line.len() > READ_BYTES && !entries.is_empty()) {
            next = Some(offset + index);
            break;
        }
        bytes += line.len();
        if let Ok(entry) = serde_json::from_str::<Value>(&line) {
            entries.push(entry);
        }
    }
    let mut page = json!({ "next": next });
    page["entries"] = Value::Array(entries);
    page
}

/// Count only physical lines, never errors. A permanent read error can
/// otherwise keep an iterator over lines returning Err forever.
fn skip_lines(reader: &mut impl std::io::BufRead, limit: usize) -> usize {
    let mut count = 0;
    while count < limit && reader.skip_until(b'\n').unwrap_or(0) != 0 {
        count += 1;
    }
    count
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
    /// Started without what is installed for the agent.
    bare: bool,
}

struct Pending {
    t: u64,
    kind: String,
    text: String,
}

impl Pending {
    // A page attaching now sees exactly the message later written to disk.
    fn message(&self, session: &str) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": {
            "sessionId": session,
            "update": { "sessionUpdate": self.kind, "content": { "type": "text", "text": self.text } },
        } })
    }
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
                bare: false,
            },
        );
    }

    /// The setup request `id` starts its session bare: without what is
    /// installed for the agent on this computer (`_meta.webacp.bare`). The
    /// conversation's entry says so (`bare`), and the session is reopened
    /// the same way.
    pub fn bare(&mut self, id: &Value) {
        if let Some(setup) = self.setups.get_mut(&id_key(id)) {
            setup.bare = true;
        }
    }

    /// Whether `session` is recorded in an app folder.
    pub fn recorded(&self, session: &str) -> bool {
        self.folder.is_some() && self.sessions.contains(session)
    }

    /// Whether `session` is being loaded (its replay is not recorded).
    pub fn loading(&self, session: &str) -> bool {
        self.loading.contains(session)
    }

    /// Where a page that attaches now picks up `session` (`_webacp/attach`):
    /// the lines its record holds (`None`: not recorded), and the message
    /// (or thought) chunks not written yet, joined as the record will hold
    /// them. Everything said before is in one or the other.
    pub fn catch_up(&self, session: &str) -> (Option<usize>, Option<Value>) {
        let tail = self
            .pending
            .get(session)
            .map(|pending| pending.message(session));
        let Some(folder) = self
            .folder
            .as_ref()
            .filter(|_| self.sessions.contains(session))
        else {
            return (None, tail);
        };
        // As `read` counts them.
        let lines = std::fs::File::open(folder.join(session_file(session)))
            .map(|file| {
                skip_lines(
                    &mut std::io::BufReader::with_capacity(64 * 1024, file),
                    usize::MAX,
                )
            })
            .unwrap_or(0);
        (Some(lines), tail)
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

    /// Write down what the device itself gave the agent in `session`: it is
    /// in the model's context and in no message of the record
    /// (`crate::context::ledger`).
    pub fn device_said(&self, session: &str, line: Value) {
        if let Some(folder) = self
            .folder
            .as_ref()
            .filter(|_| self.sessions.contains(session))
        {
            crate::context::ledger::append(folder, session, line);
        }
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
                // A name given later (`rename`) stays.
                if entry["titleBy"].is_null()
                    && entry["title"].as_str().is_none_or(str::is_empty)
                    && !title.is_empty()
                {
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
                    bare,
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
                            if bare {
                                entry["bare"] = json!(true);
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
        self.append(session, pending.t, "agent", &pending.message(session));
    }

    fn write(&self, session: &str, from: &str, message: &Value) {
        self.append(session, now_ms(), from, message);
    }

    fn append(&self, session: &str, t: u64, from: &str, msg: &Value) {
        let Some(folder) = &self.folder else { return };
        #[derive(serde::Serialize)]
        struct Record<'a> {
            agent: &'a str,
            from: &'a str,
            msg: &'a Value,
            t: u64,
        }
        // Formatting a Value directly into a File issues many small writes.
        // Two runs of the same session must never interleave JSON fragments.
        let record = Record {
            agent: &self.agent,
            from,
            msg,
            t,
        };
        let path = folder.join(session_file(session));
        let written = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| {
                let mut line = serde_json::to_vec(&record)?;
                line.push(b'\n');
                static APPENDS: super::FolderLocks = super::FolderLocks::new();
                let _writing = APPENDS.lock(folder);
                file.write_all(&line)
            });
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

/// The start of a prompt's text, as a conversation's title: the first text
/// the person wrote, as [`said`] hears it. Never a block the page marked as
/// context; nor a block that is a single element
/// (`<app-guide>…</app-guide>`, an app's instructions in front) when
/// another text block follows. None: a later prompt gives it.
fn prompt_title(message: &Value) -> String {
    let texts: Vec<(&str, String)> = message
        .pointer("/params/prompt")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text" && !is_context(block))
        .filter_map(|block| block["text"].as_str())
        // What the person said in it (0.10: not a page's note in
        // parentheses; a voice message is its words).
        .filter_map(|text| said(text).map(|words| (text, words)))
        .collect();
    let text = texts
        .iter()
        .enumerate()
        .find(|(at, (raw, _))| at + 1 == texts.len() || !one_element(raw))
        .map(|(_, (_, words))| words.as_str())
        .unwrap_or_default();
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut title: String = line.chars().take(80).collect();
    if line.chars().count() > 80 {
        title.push('…');
    }
    title
}

/// Whether `text` is one XML-like element and nothing more:
/// `^<([a-z][a-z0-9-]*)>[\s\S]*</\1>\s*$`.
fn one_element(text: &str) -> bool {
    let Some((name, body)) = text.strip_prefix('<').and_then(|rest| rest.split_once('>')) else {
        return false;
    };
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && body.trim_end().ends_with(&format!("</{name}>"))
}

#[cfg(test)]
mod tests;
