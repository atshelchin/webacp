//! Claude Code's own account of what it sent to the model, read from its
//! session file (`<config>/projects/<folder>/<session>.jsonl`).
//!
//! Beside the conversation, Claude Code writes a line for each request (seen
//! in 2.1.332 and 2.1.347):
//!
//! - `api-request-shape {shapeHash, shape: {system, tools}}`: the system
//!   prompt and the tool definitions, once for each distinct pair;
//! - `api-request-blob {hash, message}`: one message as it went out;
//! - `api-request {id, shapeHash, params, base?, keep, tail, cacheControl,
//!   requestDigest}`: the request. Its messages are the first `keep` messages
//!   of the request `base`, then `tail` (hashes of messages).
//!
//! A message with no blob is one the conversation's own lines already hold:
//! an assistant message is the blocks of the `assistant` lines that share its
//! id, a user message is one `user` line (a string, or that string as one
//! text block), or the tool results that answer one assistant message, and a
//! system message is a note (`attachment` with `renderedRole: "system"`)
//! without its reminder tags. A hash is the SHA-256 of the message as JSON with
//! sorted keys and no spaces ([`canonical`]), taken of the message as it
//! went out: a blob may hold its content as a string where one text block
//! was sent ([`as_sent`]).
//!
//! `requestDigest` is the same hash over the whole body: `params`, `system`,
//! `tools` and `messages`, each `cache_control` put back where `cacheControl`
//! says. So a rebuilt request can be checked, and [`Check::Verified`] means
//! it is, to the byte, what Claude Code recorded having sent.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead as _, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value, json};
use sha2::{Digest as _, Sha256};

/// How a rebuilt request stands against Claude Code's digest of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Check {
    /// The rebuilt body has the recorded digest.
    Verified,
    /// Every part was found, but the body's digest is another: what is shown
    /// is Claude Code's record, not proven to be what went out.
    Mismatch,
    /// `missing` messages could not be found (the session file starts after
    /// the request they came with, or a line did not parse).
    Incomplete { missing: usize },
    /// The system prompt and tools of this request are not in the file.
    NoShape,
}

/// One request to the model, rebuilt.
#[derive(Debug, Clone)]
pub struct Request {
    pub id: String,
    /// When it was sent (ISO 8601, as recorded).
    pub at: String,
    /// What asked: `sdk` for the conversation itself, `agent:…` for a
    /// subagent, and Claude Code's own names for its side requests.
    pub source: String,
    pub model: String,
    /// The system prompt's blocks; empty with [`Check::NoShape`].
    pub system: Vec<Value>,
    /// The tool definitions; empty with [`Check::NoShape`].
    pub tools: Vec<Value>,
    /// The messages in order; `None` where one could not be found.
    pub messages: Vec<Option<Arc<Value>>>,
    /// For each message, the request (from 0) that first carried it.
    pub since: Vec<usize>,
    /// The input tokens the model counted for this request (what it read,
    /// cached or not), from the answer's usage; none before the answer.
    pub input_tokens: Option<u64>,
    pub check: Check,
    /// Bytes of the body the digest was taken over; 0 when it was not built.
    pub bytes: usize,
}

/// Something Claude Code put into the conversation by itself (it calls
/// these attachments): a skill listing, instruction files, MCP servers'
/// instructions, a reminder. It records what kind each is and the text the
/// model was given for it.
#[derive(Debug, Clone)]
pub struct Note {
    /// Claude Code's name for the kind: `skill_listing`, `instructions`,
    /// `mcp_instructions_delta`, `environment`, …
    pub kind: String,
    /// The texts as given to the model, in order.
    pub texts: Vec<String>,
    /// The rest of what Claude Code recorded about it (file paths, names).
    pub about: Value,
}

/// A session file, read.
pub struct Session {
    pub file: PathBuf,
    /// Claude Code's version, from the last request.
    pub version: Option<String>,
    /// Lines that were not JSON (a message in one of them cannot be found).
    pub broken: usize,
    /// What Claude Code added by itself, in the order it did.
    pub notes: Vec<Note>,
    /// Texts Claude Code put in as user messages and marks as not the
    /// person's (a command it ran itself, its caveat about one), with the
    /// name it gives their source (`harness`, `local`, `meta`).
    pub own: HashMap<String, String>,
    requests: Vec<Value>,
    by_id: HashMap<String, usize>,
    shapes: HashMap<String, Value>,
    messages: HashMap<String, Arc<Value>>,
    /// Input tokens by request id.
    usage: HashMap<String, u64>,
    /// The assistant messages that answered each request, by request id.
    answers: HashMap<String, Vec<Arc<Value>>>,
}

/// Claude Code's folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`.
pub fn config_dir() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::device::home::home_dir().map(|home| home.join(".claude")))
}

/// The session file of `session`, whatever folder it ran in.
pub fn locate(session: &str) -> Option<PathBuf> {
    locate_in(&config_dir()?, session)
}

pub(super) fn locate_in(config: &Path, session: &str) -> Option<PathBuf> {
    if !super::plain_id(session) {
        return None;
    }
    let name = format!("{session}.jsonl");
    std::fs::read_dir(config.join("projects"))
        .ok()?
        .filter_map(Result::ok)
        .map(|folder| folder.path().join(&name))
        .find(|file| file.is_file())
}

/// The session file `file`, read; the last few are kept while they do not
/// change (their size and time), so the questions a page asks one after the
/// other about one conversation read a long file once.
pub fn read_kept(file: &Path) -> std::io::Result<Arc<Session>> {
    type Kept = (PathBuf, u64, Option<std::time::SystemTime>, Arc<Session>);
    static KEPT: std::sync::Mutex<Vec<Kept>> = std::sync::Mutex::new(Vec::new());
    /// Sessions kept at once: the one looked at, and one beside it.
    const MOST: usize = 2;
    let about = std::fs::metadata(file)?;
    let (len, modified) = (about.len(), about.modified().ok());
    let mut kept = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(at) = kept.iter().position(|(path, ..)| path == file) {
        let (_, was_len, was_modified, session) = &kept[at];
        if (*was_len, *was_modified) == (len, modified) {
            return Ok(session.clone());
        }
        kept.remove(at);
    }
    let session = Arc::new(Session::read(file)?);
    if kept.len() >= MOST {
        kept.remove(0);
    }
    kept.push((file.to_path_buf(), len, modified, session.clone()));
    Ok(session)
}

/// A subagent a session started: a conversation of its own with the model,
/// which reads things the conversation that started it never sees (only its
/// report comes back, as a tool's result).
#[derive(Debug, Clone)]
pub struct Subagent {
    /// Claude Code's id for it (`agent-<id>.jsonl`).
    pub id: String,
    pub file: PathBuf,
    /// Its type (`Explore`, `general-purpose`, one that is installed).
    pub kind: String,
    /// Whether the type is Claude Code's own; `None` where it does not say.
    pub builtin: Option<bool>,
    /// What the model called the task when it started it.
    pub description: String,
    /// The tool call that started it.
    pub call: String,
    /// 1 for one the conversation started, 2 for one a subagent started.
    pub depth: u64,
    pub finished: Option<bool>,
}

/// The subagents `file`'s session started
/// (`<session>/subagents/agent-<id>.jsonl` beside it, each with what Claude
/// Code notes about it in `agent-<id>.meta.json`), by name.
pub fn subagents(file: &Path) -> Vec<Subagent> {
    let dir = file.with_extension("").join("subagents");
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    files.sort();
    files
        .into_iter()
        .filter_map(|file| {
            let name = file.file_stem()?.to_string_lossy().into_owned();
            let id = name.strip_prefix("agent-").unwrap_or(&name).to_string();
            if !super::plain_id(&id) {
                return None;
            }
            let about: Value = std::fs::read(file.with_extension("meta.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default();
            let text = |key: &str| about[key].as_str().unwrap_or_default().to_string();
            Some(Subagent {
                id,
                kind: text("agentType"),
                builtin: about["isBuiltIn"].as_bool(),
                description: text("description"),
                call: text("toolUseId"),
                depth: about["spawnDepth"].as_u64().unwrap_or(1),
                finished: about["finished"].as_bool(),
                file,
            })
        })
        .collect()
}

/// What the model wrote when it made the tool call `call`, as `file`
/// records it: the task it gave a subagent is the call's `prompt`. Read
/// from the lines that name the call, so a long file is not parsed whole.
pub fn call_prompt(file: &Path, call: &str) -> Option<String> {
    if call.is_empty() {
        return None;
    }
    let reader = std::io::BufReader::new(std::fs::File::open(file).ok()?);
    for line in reader.lines().map_while(Result::ok) {
        if !line.contains(call) {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if entry["type"] != "assistant" {
            continue;
        }
        let blocks = entry["message"]["content"].as_array();
        let prompt = blocks.into_iter().flatten().find_map(|block| {
            (block["type"] == "tool_use" && block["id"] == call)
                .then(|| block["input"]["prompt"].as_str().map(str::to_owned))
                .flatten()
        });
        if prompt.is_some() {
            return prompt;
        }
    }
    None
}

/// Sentences Claude Code puts into a message by itself and records nowhere
/// but in the request: after the tool results of a search for tools, that
/// the tools are loaded. A block that is exactly one of them is Claude
/// Code's (a page's block of the same words is known as the page's first).
const FILLERS: [&str; 1] = ["Tool loaded."];

impl Session {
    pub fn read(file: &Path) -> std::io::Result<Session> {
        let reader = std::io::BufReader::new(std::fs::File::open(file)?);
        let mut session = Session {
            file: file.to_path_buf(),
            version: None,
            broken: 0,
            notes: Vec::new(),
            own: FILLERS
                .iter()
                .map(|text| (text.to_string(), "filler".to_string()))
                .collect(),
            requests: Vec::new(),
            by_id: HashMap::new(),
            shapes: HashMap::new(),
            messages: HashMap::new(),
            usage: HashMap::new(),
            answers: HashMap::new(),
        };
        // The conversation's own lines, for the messages that have no blob.
        let mut said: Vec<(String, Vec<(u64, Value)>)> = Vec::new();
        let mut said_at: HashMap<String, usize> = HashMap::new();
        // Which request each assistant message answered (message id → request id).
        let mut answered: HashMap<String, String> = HashMap::new();
        let mut users: Vec<Value> = Vec::new();
        for line in reader.split(b'\n') {
            let line = line?;
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(mut entry) = serde_json::from_slice::<Value>(&line) else {
                session.broken += 1;
                continue;
            };
            match entry["type"].as_str().unwrap_or_default() {
                "api-request" => {
                    if let Some(id) = entry["id"].as_str() {
                        session.by_id.insert(id.to_string(), session.requests.len());
                    }
                    if let Some(version) = entry["version"].as_str() {
                        session.version = Some(version.to_string());
                    }
                    session.requests.push(entry);
                }
                "api-request-shape" => {
                    if let Some(hash) = entry["shapeHash"].as_str() {
                        session
                            .shapes
                            .insert(hash.to_string(), entry["shape"].take());
                    }
                }
                "api-request-blob" => {
                    if let Some(hash) = entry["hash"].as_str().map(str::to_owned) {
                        let message = as_sent(entry["message"].take(), &hash);
                        session.messages.insert(hash, Arc::new(message));
                    }
                }
                "assistant" => {
                    let Some(id) = entry["message"]["id"].as_str().map(str::to_owned) else {
                        continue;
                    };
                    // Every line of an answer repeats its usage; the model
                    // read the request once.
                    if let Some(request) = entry["requestRef"].as_str() {
                        answered.insert(id.clone(), request.to_string());
                        let usage = &entry["message"]["usage"];
                        let read: u64 = [
                            "input_tokens",
                            "cache_creation_input_tokens",
                            "cache_read_input_tokens",
                        ]
                        .iter()
                        .filter_map(|key| usage[*key].as_u64())
                        .sum();
                        if read > 0 {
                            session.usage.insert(request.to_string(), read);
                        }
                    }
                    let block = entry["apiBlockIndex"].as_u64().unwrap_or(0);
                    let content = entry["message"]["content"].take();
                    let at = *said_at.entry(id.clone()).or_insert_with(|| {
                        said.push((id, Vec::new()));
                        said.len() - 1
                    });
                    said[at].1.push((block, content));
                }
                "user" => {
                    let source = match entry["rowSource"].as_str() {
                        Some("harness") => Some("harness"),
                        Some("local") => Some("local"),
                        _ if entry["isMeta"] == true => Some("meta"),
                        _ => None,
                    };
                    let content = entry["message"]["content"].take();
                    if let Some(source) = source {
                        let texts: Vec<&str> = match &content {
                            Value::String(text) => vec![text.as_str()],
                            Value::Array(blocks) => {
                                blocks.iter().filter_map(|b| b["text"].as_str()).collect()
                            }
                            _ => Vec::new(),
                        };
                        for text in texts {
                            session.own.insert(text.to_string(), source.to_string());
                        }
                    }
                    users.push(content);
                }
                "attachment" => {
                    // A note given as a system message goes out as one
                    // message, without the reminder tags Claude Code keeps
                    // around its text; it does not always write a blob for
                    // it (seen with the note that the working folder changed).
                    if entry["renderedRole"] == "system" {
                        let blocks: Option<Vec<Value>> =
                            entry["rendered"].as_array().and_then(|parts| {
                                parts
                                    .iter()
                                    .map(|part| {
                                        let text = part["content"].as_str()?;
                                        Some(json!({ "type": "text", "text": untagged(text) }))
                                    })
                                    .collect()
                            });
                        if let Some(blocks) = blocks.filter(|blocks| !blocks.is_empty()) {
                            session.hold(json!({ "role": "system", "content": blocks }));
                        }
                    }
                    let texts: Vec<String> = entry["rendered"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|part| part["content"].as_str())
                        .map(str::to_owned)
                        .collect();
                    // One that was never given to the model is not context.
                    if texts.is_empty() {
                        continue;
                    }
                    let mut about = entry["attachment"].take();
                    let kind = about["type"].as_str().unwrap_or_default().to_string();
                    if let Some(map) = about.as_object_mut() {
                        map.remove("type");
                    }
                    session.notes.push(Note { kind, texts, about });
                }
                _ => {}
            }
        }
        for (id, mut parts) in said {
            // Stable: lines of one block keep the order they were written in.
            parts.sort_by_key(|(block, _)| *block);
            let content: Vec<Value> = parts
                .into_iter()
                .flat_map(|(_, content)| match content {
                    Value::Array(blocks) => blocks,
                    other => vec![other],
                })
                .collect();
            // The tool results that answer this message make one user message.
            let asked: HashSet<&str> = content
                .iter()
                .filter(|block| block["type"] == "tool_use")
                .filter_map(|block| block["id"].as_str())
                .collect();
            if !asked.is_empty() {
                let answers: Vec<Value> = users
                    .iter()
                    .filter_map(Value::as_array)
                    .filter(|blocks| {
                        blocks.iter().any(|block| {
                            block["tool_use_id"]
                                .as_str()
                                .is_some_and(|id| asked.contains(id))
                        })
                    })
                    .flatten()
                    .cloned()
                    .collect();
                session.hold(json!({ "role": "user", "content": answers }));
            }
            let message = Arc::new(json!({ "role": "assistant", "content": content }));
            if let Some(request) = answered.remove(&id) {
                session
                    .answers
                    .entry(request)
                    .or_default()
                    .push(message.clone());
            }
            session.messages.entry(digest(&message)).or_insert(message);
        }
        for content in users {
            // Words written down as a string may have gone out as one text
            // block ([`as_sent`]): a request names the one that did.
            if let Some(text) = content.as_str() {
                session
                    .hold(json!({ "role": "user", "content": [{ "type": "text", "text": text }] }));
            }
            session.hold(json!({ "role": "user", "content": content }));
        }
        Ok(session)
    }

    /// Keep a message made from the conversation's lines, under its hash. A
    /// blob with that hash stays: it is the same message.
    fn hold(&mut self, message: Value) {
        self.messages
            .entry(digest(&message))
            .or_insert_with(|| Arc::new(message));
    }

    /// What the model answered request `index`: not part of that request, and
    /// part of the next one. As Claude Code recorded it; nothing checks it.
    pub fn answer(&self, index: usize) -> &[Arc<Value>] {
        self.requests
            .get(index)
            .and_then(|record| record["id"].as_str())
            .and_then(|id| self.answers.get(id))
            .map_or(&[], Vec::as_slice)
    }

    /// How many requests the file records.
    pub fn len(&self) -> usize {
        self.requests.len()
    }

    /// The hashes of the first `count` messages of request `index`; `None`
    /// where the request they came with is not in the file.
    ///
    /// With each, the request that first carried it.
    fn hashes(&self, mut index: usize, mut count: usize) -> Vec<(Option<&str>, usize)> {
        // Walk back through the bases, collecting each request's own share,
        // last first. A base always comes earlier in the file, so this ends.
        let mut shares: Vec<(&[Value], usize)> = Vec::new();
        let mut unknown = 0;
        loop {
            let request = &self.requests[index];
            let keep = request["keep"].as_u64().unwrap_or(0) as usize;
            let tail = request["tail"].as_array().map_or(&[][..], Vec::as_slice);
            if count > keep {
                shares.push((&tail[..(count - keep).min(tail.len())], index));
                count = keep;
            }
            if count == 0 {
                break;
            }
            match request["base"].as_str().and_then(|id| self.by_id.get(id)) {
                Some(&base) if base < index => index = base,
                _ => {
                    unknown = count;
                    break;
                }
            }
        }
        std::iter::repeat_n((None, index), unknown)
            .chain(
                shares
                    .into_iter()
                    .rev()
                    .flat_map(|(share, from)| share.iter().map(move |hash| (hash.as_str(), from))),
            )
            .collect()
    }

    /// Request `index` (from 0, in the order sent), rebuilt and checked.
    pub fn request(&self, index: usize) -> Option<Request> {
        let record = self.requests.get(index)?;
        let text = |key: &str| record[key].as_str().unwrap_or_default().to_string();
        let keep = record["keep"].as_u64().unwrap_or(0) as usize;
        let own = record["tail"].as_array().map_or(0, Vec::len);
        let (messages, since): (Vec<Option<Arc<Value>>>, Vec<usize>) = self
            .hashes(index, keep + own)
            .into_iter()
            .map(|(hash, from)| (hash.and_then(|hash| self.messages.get(hash)).cloned(), from))
            .unzip();
        let mut request = Request {
            id: text("id"),
            at: text("timestamp"),
            source: text("querySource"),
            model: record["params"]["model"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            system: Vec::new(),
            tools: Vec::new(),
            messages,
            since,
            input_tokens: record["id"]
                .as_str()
                .and_then(|id| self.usage.get(id))
                .copied(),
            check: Check::NoShape,
            bytes: 0,
        };
        let Some(shape) = record["shapeHash"]
            .as_str()
            .and_then(|hash| self.shapes.get(hash))
        else {
            return Some(request);
        };
        let list = |key: &str| shape[key].as_array().cloned().unwrap_or_default();
        request.system = list("system");
        request.tools = list("tools");
        let missing = request.messages.iter().filter(|m| m.is_none()).count();
        if missing > 0 {
            request.check = Check::Incomplete { missing };
            return Some(request);
        }
        let (bytes, digest) = body_digest(record, shape, &request.messages);
        request.bytes = bytes;
        request.check = match digest {
            Some(digest) if record["requestDigest"] == digest.as_str() => Check::Verified,
            _ => Check::Mismatch,
        };
        Some(request)
    }
}

/// A note's text without the reminder tags Claude Code keeps around it.
fn untagged(text: &str) -> &str {
    text.strip_prefix("<system-reminder>\n")
        .and_then(|text| text.strip_suffix("\n</system-reminder>"))
        .unwrap_or(text)
}

/// A recorded message as it went out. Claude Code writes some messages down
/// with their content as a string and sends them, and hashes them, with it
/// as one text block (seen where a conversation goes on after it was summed
/// up: its note of the date, the person's next words). The hash is of what
/// was sent: where the recorded form does not have it and the other has, the
/// other is the message.
fn as_sent(message: Value, hash: &str) -> Value {
    let Some(text) = message["content"].as_str() else {
        return message;
    };
    if digest(&message) == hash {
        return message;
    }
    let mut sent = message.clone();
    sent["content"] = json!([{ "type": "text", "text": text }]);
    if digest(&sent) == hash { sent } else { message }
}

/// The size and digest of the body `record` describes; no digest when a
/// `cacheControl` path leads nowhere.
fn body_digest(
    record: &Value,
    shape: &Value,
    messages: &[Option<Arc<Value>>],
) -> (usize, Option<String>) {
    let mut body = Map::new();
    for (key, value) in record["params"].as_object().into_iter().flatten() {
        body.insert(key.clone(), value.clone());
    }
    body.insert("system".into(), shape["system"].clone());
    body.insert("tools".into(), shape["tools"].clone());
    // Only the messages a `cache_control` lands in are copied.
    let mut marked: HashMap<usize, Value> = HashMap::new();
    for mark in record["cacheControl"].as_array().into_iter().flatten() {
        let path = mark["path"].as_array().map_or(&[][..], Vec::as_slice);
        let target = match path {
            [first, at, rest @ ..] if first == "messages" => {
                let Some(at) = at.as_u64().map(|at| at as usize) else {
                    return (0, None);
                };
                let Some(Some(message)) = messages.get(at) else {
                    return (0, None);
                };
                follow(
                    marked.entry(at).or_insert_with(|| (**message).clone()),
                    rest,
                )
            }
            [first, rest @ ..] => first
                .as_str()
                .and_then(|key| body.get_mut(key))
                .and_then(|value| follow(value, rest)),
            [] => None,
        };
        let Some(target) = target.and_then(Value::as_object_mut) else {
            return (0, None);
        };
        target.insert("cache_control".into(), mark["value"].clone());
    }
    // The body as canonical JSON, without holding it: its keys in order, the
    // messages written one by one where `messages` sorts.
    let mut keys: Vec<&str> = body.keys().map(String::as_str).collect();
    keys.push("messages");
    keys.sort_unstable();
    let mut out = Counted {
        hash: Sha256::new(),
        bytes: 0,
    };
    let mut write = || -> std::io::Result<()> {
        out.write_all(b"{")?;
        for (i, key) in keys.iter().enumerate() {
            if i > 0 {
                out.write_all(b",")?;
            }
            serde_json::to_writer(&mut out, key)?;
            out.write_all(b":")?;
            if *key != "messages" {
                canonical(&body[*key], &mut out)?;
                continue;
            }
            out.write_all(b"[")?;
            for (at, message) in messages.iter().enumerate() {
                if at > 0 {
                    out.write_all(b",")?;
                }
                match (marked.get(&at), message) {
                    (Some(message), _) => canonical(message, &mut out)?,
                    (None, Some(message)) => canonical(message, &mut out)?,
                    (None, None) => out.write_all(b"null")?,
                }
            }
            out.write_all(b"]")?;
        }
        out.write_all(b"}")
    };
    // A hasher takes every write.
    let _ = write();
    (out.bytes, Some(hex(&out.hash.finalize())))
}

/// The value at `path` (object keys and list indexes) under `value`.
fn follow<'a>(value: &'a mut Value, path: &[Value]) -> Option<&'a mut Value> {
    path.iter().try_fold(value, |value, step| match step {
        Value::String(key) => value.get_mut(key.as_str()),
        Value::Number(at) => value.get_mut(at.as_u64()? as usize),
        _ => None,
    })
}

struct Counted {
    hash: Sha256,
    bytes: usize,
}

impl Write for Counted {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.hash.update(bytes);
        self.bytes += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The hash Claude Code gives `value`: SHA-256 of its [`canonical`] JSON.
pub fn digest(value: &Value) -> String {
    let mut hash = Sha256::new();
    // A hasher takes every write.
    let _ = canonical(value, &mut hash);
    hex(&hash.finalize())
}

/// `value` as Claude Code writes it before hashing: object keys sorted, no
/// spaces, text as `JSON.stringify` escapes it (which is how serde_json
/// does), numbers as JavaScript prints them.
pub fn canonical(value: &Value, out: &mut impl Write) -> std::io::Result<()> {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_unstable();
            out.write_all(b"{")?;
            for (i, key) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.write_all(b",")?;
                }
                serde_json::to_writer(&mut *out, key)?;
                out.write_all(b":")?;
                canonical(&map[key], out)?;
            }
            out.write_all(b"}")
        }
        Value::Array(items) => {
            out.write_all(b"[")?;
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.write_all(b",")?;
                }
                canonical(item, out)?;
            }
            out.write_all(b"]")
        }
        Value::Number(number) => match number.as_f64() {
            // 1.0 is `1` there, and an exponent has its sign: `1e+21`.
            Some(float) if number.is_f64() => {
                if float == 0.0 {
                    out.write_all(b"0")
                } else if float.fract() == 0.0 && float.abs() < 1e21 {
                    write!(out, "{float:.0}")
                } else {
                    let text = number.to_string();
                    match text.split_once('e') {
                        Some((digits, exponent))
                            if exponent.starts_with(|c: char| c.is_ascii_digit()) =>
                        {
                            write!(out, "{digits}e+{exponent}")
                        }
                        _ => out.write_all(text.as_bytes()),
                    }
                }
            }
            _ => write!(out, "{number}"),
        },
        other => Ok(serde_json::to_writer(out, other)?),
    }
}
