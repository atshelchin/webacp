//! pi's own account of what it gave the model, read from its session file
//! (`~/.pi/agent/sessions/<the folder it worked in>/<time>_<session>.jsonl`;
//! its ACP adapter, pi-acp, keeps which file a session is in
//! `~/.pi/pi-acp/session-map.json`).
//!
//! A line each, each with an `id` and the `parentId` it follows (seen with
//! pi 1.5.2, session format 3):
//!
//! - `message` with `role: "system"`: the system prompt in named sections
//!   (`preamble`, `tools`, `rules`, `docs`, `skills`, `cwd`) and the tools it
//!   offers (`toolsAdded`: name, description, parameters);
//! - `message` with `role: "user"`, `"assistant"` (text, thinking in plain
//!   words, tool calls) and `"toolResult"`;
//! - `context_edit`: an earlier line taken out of the context, or replaced;
//! - `session`, `model_change`, `thinking_level_change`, `session_info`:
//!   about the session, not given to the model.
//!
//! The lines are a tree: going back from an earlier line starts a branch.
//! What the model reads is the last line's ancestry, so that is what is read
//! here. pi records no digest of a request and no request one by one: this
//! is its record and nothing checks it.

use std::collections::{HashMap, HashSet};
use std::io::BufRead as _;
use std::path::{Path, PathBuf};

use serde_json::Value;

/// One thing the model reads, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    /// `system`, `user`, `assistant`, or `tool` for a tool's output.
    pub role: String,
    /// `section` (of the system prompt), `tool` (a definition), `message`,
    /// `image`, `thinking`, `tool_call`, `tool_result`, or pi's own name for
    /// a kind this reader does not know.
    pub kind: String,
    /// The section's name, the tool's name, an image's type.
    pub name: String,
    /// What a call was called with, in one line (for its output's name).
    pub about: String,
    /// What the model reads; JSON for the kinds that are not text.
    pub text: String,
}

/// A session file, read.
pub struct Record {
    pub items: Vec<Item>,
    /// What the model counted reading the request the last message answers
    /// (its input, with what was read from and written to the cache), when
    /// the file ends with that answer; and the model that answered.
    pub input_tokens: Option<u64>,
    pub model: String,
    /// How many items at the end are that answer.
    pub answer: usize,
}

/// pi's folder.
fn home() -> Option<PathBuf> {
    crate::device::home::home_dir().map(|home| home.join(".pi"))
}

/// The session file of `session`.
pub fn locate(session: &str) -> Option<PathBuf> {
    locate_in(&home()?, session)
}

pub(super) fn locate_in(home: &Path, session: &str) -> Option<PathBuf> {
    if !super::plain_id(session) {
        return None;
    }
    let sessions = home.join("agent/sessions");
    // Where pi-acp says it is, if that is one of pi's own session files.
    let mapped = std::fs::read(home.join("pi-acp/session-map.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|map| {
            map["sessions"][session]["sessionFile"]
                .as_str()
                .map(PathBuf::from)
        })
        .filter(|file| file.is_file() && file.starts_with(&sessions));
    mapped.or_else(|| {
        crate::workspace::handoff::find_file(&sessions, &format!("_{session}.jsonl"), 1)
    })
}

fn made(role: &str, kind: &str, text: impl Into<String>) -> Item {
    Item {
        role: role.into(),
        kind: kind.into(),
        name: String::new(),
        about: String::new(),
        text: text.into(),
    }
}

/// The sections of the system prompt, in the order pi puts them.
const SECTIONS: [&str; 6] = ["preamble", "tools", "rules", "docs", "skills", "cwd"];

impl Record {
    pub fn read(file: &Path) -> std::io::Result<Record> {
        let reader = std::io::BufReader::new(std::fs::File::open(file)?);
        // A line that is not JSON (cut off while pi writes) is as if absent.
        let mut lines: Vec<Value> = Vec::new();
        for line in reader.split(b'\n') {
            if let Ok(entry) = serde_json::from_slice::<Value>(&line?) {
                lines.push(entry);
            }
        }
        // What the model reads: the last line and the lines it follows. A
        // file whose lines do not say (no ids) is read whole.
        let parents: HashMap<&str, Option<&str>> = lines
            .iter()
            .filter_map(|line| Some((line["id"].as_str()?, line["parentId"].as_str())))
            .collect();
        let mut kept: HashSet<&str> = HashSet::new();
        let mut at = lines.last().and_then(|line| line["id"].as_str());
        while let Some(id) = at {
            if !kept.insert(id) {
                break;
            }
            at = parents.get(id).copied().flatten();
        }
        let on_branch = |line: &Value| match line["id"].as_str() {
            Some(id) => kept.is_empty() || kept.contains(id),
            None => true,
        };
        // Lines taken out of the context or replaced since, by the edits on
        // the branch: the latest for a line wins.
        let mut edits: HashMap<&str, &Value> = HashMap::new();
        for line in lines.iter().filter(|line| on_branch(line)) {
            if line["type"] == "context_edit"
                && let Some(target) = line["targetId"].as_str()
            {
                edits.insert(target, &line["replacement"]);
            }
        }
        let mut record = Record {
            items: Vec::new(),
            input_tokens: None,
            model: String::new(),
            answer: 0,
        };
        // What each tool call was, for its output.
        let mut calls: HashMap<String, String> = HashMap::new();
        let mut last = (0, None::<&Value>);
        for line in lines.iter().filter(|line| on_branch(line)) {
            if line["type"] != "message" {
                continue;
            }
            let message = match line["id"].as_str().and_then(|id| edits.get(id)) {
                Some(Value::Null) => continue,
                // A replacement is a message, or the text of one.
                Some(Value::String(text)) => {
                    let role = line["message"]["role"].as_str().unwrap_or_default();
                    let role = if role == "toolResult" { "tool" } else { role };
                    record.items.push(made(role, "message", text.as_str()));
                    continue;
                }
                Some(replacement) if replacement["role"].is_string() => replacement,
                _ => &line["message"],
            };
            let from = record.items.len();
            record.message(message, &mut calls);
            last = (from, Some(message));
        }
        // The file ends with the model's answer: what it counted reading
        // the request is that request's size, and the answer is not in it.
        if let (from, Some(message)) = last
            && message["role"] == "assistant"
        {
            let usage = &message["usage"];
            let read = |key: &str| usage[key].as_u64().unwrap_or(0);
            let counted = read("input") + read("cacheRead") + read("cacheWrite");
            if counted > 0 {
                record.input_tokens = Some(counted);
                record.answer = record.items.len() - from;
            }
            record.model = message["model"].as_str().unwrap_or_default().to_string();
        }
        Ok(record)
    }

    fn message(&mut self, message: &Value, calls: &mut HashMap<String, String>) {
        let role = message["role"].as_str().unwrap_or_default();
        let parts: &[Value] = match &message["content"] {
            Value::Array(parts) => parts,
            _ => &[],
        };
        match role {
            "system" => {
                if let Some(text) = message["content"].as_str().filter(|text| !text.is_empty()) {
                    self.items.push(made("system", "section", text));
                }
                let sections = message["sections"].as_object();
                let named = SECTIONS.iter().copied().chain(
                    sections
                        .into_iter()
                        .flat_map(|sections| sections.keys())
                        .map(String::as_str)
                        .filter(|name| !SECTIONS.contains(name)),
                );
                for name in named {
                    let Some(text) = message["sections"][name]
                        .as_str()
                        .filter(|text| !text.is_empty())
                    else {
                        continue;
                    };
                    let mut item = made("system", "section", text);
                    item.name = name.into();
                    self.items.push(item);
                }
                for tool in message["toolsAdded"].as_array().into_iter().flatten() {
                    let mut item = made(
                        "system",
                        "tool",
                        serde_json::to_string(tool).unwrap_or_default(),
                    );
                    item.name = tool["name"].as_str().unwrap_or_default().into();
                    self.items.push(item);
                }
            }
            "user" => {
                if let Some(text) = message["content"].as_str() {
                    self.items.push(made("user", "message", text));
                }
                for part in parts {
                    self.items.push(match part["text"].as_str() {
                        Some(text) => made("user", "message", text),
                        None => image("user", part),
                    });
                }
            }
            "assistant" => {
                for part in parts {
                    match part["type"].as_str().unwrap_or_default() {
                        "text" => self.items.push(made(
                            "assistant",
                            "message",
                            part["text"].as_str().unwrap_or_default(),
                        )),
                        "thinking" => self.items.push(made(
                            "assistant",
                            "thinking",
                            part["thinking"].as_str().unwrap_or_default(),
                        )),
                        "toolCall" => {
                            let name = part["name"].as_str().unwrap_or_default();
                            let about = about(&part["arguments"]);
                            if let Some(id) = part["id"].as_str() {
                                calls.insert(id.to_string(), about.clone());
                            }
                            let mut item = made(
                                "assistant",
                                "tool_call",
                                serde_json::to_string_pretty(&part["arguments"])
                                    .unwrap_or_default(),
                            );
                            item.name = name.into();
                            item.about = about;
                            self.items.push(item);
                        }
                        other => self.items.push(made(
                            "assistant",
                            other,
                            serde_json::to_string_pretty(part).unwrap_or_default(),
                        )),
                    }
                }
            }
            "toolResult" => {
                let text: Vec<String> = parts
                    .iter()
                    .map(|part| match part["text"].as_str() {
                        Some(text) => text.to_string(),
                        None => image("tool", part).text,
                    })
                    .collect();
                let mut item = made("tool", "tool_result", text.join("\n"));
                item.name = message["toolName"].as_str().unwrap_or_default().into();
                item.about = message["toolCallId"]
                    .as_str()
                    .and_then(|id| calls.get(id))
                    .cloned()
                    .unwrap_or_default();
                self.items.push(item);
            }
            other => self.items.push(made(
                "",
                other,
                serde_json::to_string_pretty(message).unwrap_or_default(),
            )),
        }
    }
}

/// A part that is not text: what it is and how large, not its bytes.
fn image(role: &str, part: &Value) -> Item {
    let media = part["mimeType"]
        .as_str()
        .or(part["type"].as_str())
        .unwrap_or("part");
    let size = part["data"].as_str().map_or(0, str::len);
    let mut item = made(
        role,
        "image",
        format!("[{media}, {size} characters of base64]"),
    );
    item.name = media.into();
    item
}

/// The one argument that says what a call was about.
fn about(input: &Value) -> String {
    const KEYS: [&str; 6] = ["path", "file_path", "command", "pattern", "query", "url"];
    KEYS.iter()
        .find_map(|key| input[*key].as_str())
        .unwrap_or_default()
        .chars()
        .take(200)
        .collect()
}
