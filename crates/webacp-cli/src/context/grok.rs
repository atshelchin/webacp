//! Grok Build's own account of what it gave the model, read from its session
//! folder (`<GROK_HOME>/sessions/<the folder it worked in>/<session>/`).
//!
//! The folder holds the conversation as the model reads it and, beside it,
//! what it was set up with (seen with Grok Build 1.0.112, `chat_format_version`
//! 1):
//!
//! - `chat_history.jsonl`: a line each, in order: the system prompt first
//!   (`type: "system"`), then what came in as the user's (`user`, with
//!   `synthetic_reason` on the ones Grok wrote itself: a reminder, a note
//!   about a history it summed up; a prompt's blocks are one text between
//!   `<user_query>` tags), the model's messages with their tool
//!   calls (`assistant`), its reasoning (`reasoning`: a summary in words, the
//!   rest encrypted), tool output (`tool_result`) and tools xAI runs on its
//!   own side (`backend_tool_call`).
//! - `tool_definitions.json`: the tools, as sent (newer sessions only).
//! - `prompt_context.json`: the instruction files Grok read (`agents_md_files`,
//!   each with its path and whether it is the person's or the project's).
//!   Their text is in a reminder of the history, so that is where they are
//!   told apart from Grok's own words.
//!
//! Grok records no digest of a request and no request one by one, so this is
//! its record and nothing checks it. Reasoning is kept encrypted but for its
//! summary.

use std::io::BufRead as _;
use std::path::{Path, PathBuf};

use serde_json::Value;

/// One line of the history, as the model reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    /// `system`, `user`, `assistant`, or `tool` for a tool's output.
    pub role: String,
    /// `message`, `image`, `reasoning`, `tool_call`, `tool_result`,
    /// `backend_tool`, or Grok's own name for a kind this reader does not
    /// know.
    pub kind: String,
    /// Why Grok wrote a user message itself (`system_reminder`,
    /// `compaction_meta`, `interjection`); empty for what came from outside.
    pub why: String,
    /// The tool, for a call and for its output.
    pub name: String,
    /// What a call was called with, in one line (for its output's name).
    pub about: String,
    /// What the model reads; JSON for the kinds that are not text.
    pub text: String,
    /// The content is encrypted: only its size is known.
    pub sealed: bool,
}

/// An instruction file Grok read for the session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct File {
    pub path: String,
    /// `home` (the person's own) or `project`.
    pub scope: String,
    pub content: String,
}

/// A session folder, read. (A session does not say which version of Grok
/// Build wrote it.)
pub struct Record {
    pub items: Vec<Item>,
    /// The tool definitions (`name`, `description`, `parameters`); none
    /// where the session has no `tool_definitions.json`.
    pub tools: Option<Vec<Value>>,
    pub files: Vec<File>,
    /// Lines that were not JSON.
    pub broken: usize,
}

/// Grok's folder: `GROK_HOME`, else `~/.grok`.
fn home() -> Option<PathBuf> {
    std::env::var_os("GROK_HOME")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::device::home::home_dir().map(|home| home.join(".grok")))
}

/// The session folder of `session`, whatever folder it worked in.
pub fn locate(session: &str) -> Option<PathBuf> {
    locate_in(&home()?, session)
}

pub(super) fn locate_in(home: &Path, session: &str) -> Option<PathBuf> {
    if !super::plain_id(session) {
        return None;
    }
    std::fs::read_dir(home.join("sessions"))
        .ok()?
        .filter_map(Result::ok)
        .map(|folder| folder.path().join(session))
        .find(|dir| dir.join("chat_history.jsonl").is_file())
}

fn json(file: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

fn made(role: &str, kind: &str, text: impl Into<String>) -> Item {
    Item {
        role: role.into(),
        kind: kind.into(),
        why: String::new(),
        name: String::new(),
        about: String::new(),
        text: text.into(),
        sealed: false,
    }
}

impl Record {
    pub fn read(dir: &Path) -> std::io::Result<Record> {
        let reader = std::io::BufReader::new(std::fs::File::open(dir.join("chat_history.jsonl"))?);
        let mut record = Record {
            items: Vec::new(),
            tools: None,
            files: Vec::new(),
            broken: 0,
        };
        // What each tool call was, for its output.
        let mut calls: std::collections::HashMap<String, (String, String)> =
            std::collections::HashMap::new();
        for line in reader.split(b'\n') {
            let line = line?;
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(entry) = serde_json::from_slice::<Value>(&line) else {
                record.broken += 1;
                continue;
            };
            let kind = entry["type"].as_str().unwrap_or_default();
            match kind {
                "system" => record.items.push(made(
                    "system",
                    "message",
                    entry["content"].as_str().unwrap_or_default(),
                )),
                "user" => {
                    let why = entry["synthetic_reason"].as_str().unwrap_or_default();
                    let parts: &[Value] = match &entry["content"] {
                        Value::Array(parts) => parts,
                        _ => &[],
                    };
                    if let Value::String(text) = &entry["content"] {
                        let mut item = made("user", "message", text.as_str());
                        item.why = why.into();
                        record.items.push(item);
                    }
                    for part in parts {
                        let mut item = match part["text"].as_str() {
                            Some(text) => made("user", "message", text),
                            None => {
                                let what = part["type"].as_str().unwrap_or("part");
                                let mut item = made("user", "image", format!("[{what}]"));
                                item.name = what.into();
                                item
                            }
                        };
                        item.why = why.into();
                        record.items.push(item);
                    }
                }
                "assistant" => {
                    if let Some(text) = entry["content"].as_str().filter(|text| !text.is_empty()) {
                        record.items.push(made("assistant", "message", text));
                    }
                    for call in entry["tool_calls"].as_array().into_iter().flatten() {
                        let name = call["name"].as_str().unwrap_or_default();
                        // The arguments are JSON in a string: shown as JSON.
                        let arguments = call["arguments"].as_str().unwrap_or_default();
                        let parsed: Option<Value> = serde_json::from_str(arguments).ok();
                        let about = parsed.as_ref().map(about).unwrap_or_default();
                        let text = parsed
                            .and_then(|value| serde_json::to_string_pretty(&value).ok())
                            .unwrap_or_else(|| arguments.to_string());
                        if let Some(id) = call["id"].as_str() {
                            calls.insert(id.to_string(), (name.to_string(), about.clone()));
                        }
                        let mut item = made("assistant", "tool_call", text);
                        item.name = name.into();
                        item.about = about;
                        record.items.push(item);
                    }
                }
                "reasoning" => {
                    let summary: Vec<&str> = entry["summary"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|part| part["text"].as_str())
                        .collect();
                    if !summary.is_empty() {
                        record
                            .items
                            .push(made("assistant", "reasoning", summary.join("\n\n")));
                    }
                    if let Some(hidden) = entry["encrypted_content"]
                        .as_str()
                        .filter(|h| !h.is_empty())
                    {
                        let mut item = made(
                            "assistant",
                            "reasoning",
                            format!("[{} encrypted characters]", hidden.len()),
                        );
                        item.sealed = true;
                        record.items.push(item);
                    }
                }
                "tool_result" => {
                    let (name, about) = entry["tool_call_id"]
                        .as_str()
                        .and_then(|id| calls.get(id))
                        .cloned()
                        .unwrap_or_default();
                    let text = match &entry["content"] {
                        Value::String(text) => text.clone(),
                        Value::Null => String::new(),
                        other => serde_json::to_string_pretty(other).unwrap_or_default(),
                    };
                    let mut item = made("tool", "tool_result", text);
                    item.name = name;
                    item.about = about;
                    record.items.push(item);
                }
                // A tool xAI runs on its side (a web search): the call and
                // what it brought back are one record.
                "backend_tool_call" => {
                    let mut item = made(
                        "assistant",
                        "backend_tool",
                        serde_json::to_string_pretty(&entry["kind"]["action"]).unwrap_or_default(),
                    );
                    item.name = entry["kind"]["tool_type"]
                        .as_str()
                        .unwrap_or_default()
                        .into();
                    record.items.push(item);
                }
                other => {
                    let text = serde_json::to_string_pretty(&entry).unwrap_or_default();
                    record.items.push(made("", other, text));
                }
            }
        }
        // The tools: `[{type: "function", function: {name, description,
        // parameters}}]`.
        record.tools = json(&dir.join("tool_definitions.json")).and_then(|listed| {
            let tools: Vec<Value> = listed
                .as_array()?
                .iter()
                .map(|tool| {
                    if tool["function"].is_object() {
                        tool["function"].clone()
                    } else {
                        tool.clone()
                    }
                })
                .collect();
            Some(tools)
        });
        if let Some(context) = json(&dir.join("prompt_context.json")) {
            for file in context["agents_md_files"].as_array().into_iter().flatten() {
                let Some(content) = file["content"].as_str().filter(|c| !c.trim().is_empty())
                else {
                    continue;
                };
                record.files.push(File {
                    path: file["file_path"]
                        .as_str()
                        .or(file["file_name"].as_str())
                        .unwrap_or_default()
                        .to_string(),
                    scope: file["source"].as_str().unwrap_or_default().to_string(),
                    content: content.to_string(),
                });
            }
        }
        Ok(record)
    }
}

/// The one argument that says what a call was about.
fn about(input: &Value) -> String {
    const KEYS: [&str; 8] = [
        "target_file",
        "file_path",
        "path",
        "url",
        "command",
        "pattern",
        "query",
        "description",
    ];
    KEYS.iter()
        .find_map(|key| input[*key].as_str())
        .unwrap_or_default()
        .chars()
        .take(200)
        .collect()
}
