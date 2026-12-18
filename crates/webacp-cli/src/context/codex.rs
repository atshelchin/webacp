//! Codex's own account of what it gave the model, read from its session file
//! (`<CODEX_HOME>/sessions/<date>/rollout-<time>-<session>.jsonl`).
//!
//! Each `response_item` line is one item of the model's input, in order: the
//! base instructions and other developer messages, tool definitions, the
//! person's messages with what Codex put around them (`AGENTS.md`, the
//! environment), the model's messages, tool calls and their output. Codex
//! tags a message's parts with what they are (`content_item_kinds`:
//! `model.base_instructions`, `host_skills.instructions`, `user.text`, …;
//! seen in 0.172 to 0.178).
//!
//! Codex records no digest of a request, so this is its record and nothing
//! checks it. Reasoning and a compacted history are kept encrypted: the model
//! reads them and nobody else can ([`Item::sealed`]).

use std::io::BufRead as _;
use std::path::{Path, PathBuf};

use serde_json::Value;

/// One item of the model's input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    /// `system` (the base instructions), `developer`, `user`, `assistant`,
    /// or `tool` for a tool's output.
    pub role: String,
    /// `message`, `tools`, `tool_call`, `tool_result`, `reasoning`,
    /// `compaction`, or Codex's own name for a kind this reader does not know.
    pub kind: String,
    /// What Codex says the parts are, in order; empty where it does not say.
    pub tags: Vec<String>,
    /// The tool, for a call and for its output.
    pub name: String,
    /// What the model reads; JSON for the kinds that are not text.
    pub text: String,
    /// The content is encrypted: only its size is known.
    pub sealed: bool,
}

/// A session file, read.
pub struct Rollout {
    /// Codex's version.
    pub version: Option<String>,
    pub items: Vec<Item>,
    /// Lines that were not JSON.
    pub broken: usize,
}

/// The session file of `session`.
pub fn locate(session: &str) -> Option<PathBuf> {
    if !super::plain_id(session) {
        return None;
    }
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| crate::device::home::home_dir().map(|home| home.join(".codex")))?;
    crate::workspace::handoff::find_file(&home.join("sessions"), &format!("-{session}.jsonl"), 4)
}

impl Rollout {
    pub fn read(file: &Path) -> std::io::Result<Rollout> {
        let reader = std::io::BufReader::new(std::fs::File::open(file)?);
        let mut rollout = Rollout {
            version: None,
            items: Vec::new(),
            broken: 0,
        };
        // The session's first line also holds the base instructions; newer
        // versions repeat them as a tagged developer message.
        let mut base: Option<String> = None;
        let mut calls: std::collections::HashMap<String, String> = std::collections::HashMap::new();
        for line in reader.split(b'\n') {
            let line = line?;
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(record) = serde_json::from_slice::<Value>(&line) else {
                rollout.broken += 1;
                continue;
            };
            let payload = &record["payload"];
            match record["type"].as_str().unwrap_or_default() {
                "session_meta" => {
                    rollout.version = payload["cli_version"].as_str().map(str::to_owned);
                    base = payload["base_instructions"]["text"]
                        .as_str()
                        .map(str::to_owned);
                }
                "response_item" => {
                    let mut item = item(payload);
                    // An output says which call it answers, not which tool.
                    if let Some(call) = payload["call_id"].as_str() {
                        if item.kind == "tool_call" {
                            calls.insert(call.to_string(), item.name.clone());
                        } else if let Some(name) = calls.get(call) {
                            item.name = name.clone();
                        }
                    }
                    // A message whose parts Codex tagged one by one is as
                    // many items: its parts can have different authors.
                    let parts = payload["content"].as_array().map_or(&[][..], Vec::as_slice);
                    if item.kind == "message" && parts.len() > 1 && parts.len() == item.tags.len() {
                        for (part, tag) in parts.iter().zip(&item.tags) {
                            rollout.items.push(Item {
                                tags: vec![tag.clone()],
                                text: self::parts(&Value::Array(vec![part.clone()])),
                                ..item.clone()
                            });
                        }
                    } else {
                        rollout.items.push(item);
                    }
                }
                _ => {}
            }
        }
        let tagged = rollout
            .items
            .iter()
            .any(|item| item.tags.iter().any(|tag| tag == "model.base_instructions"));
        if let Some(text) = base.filter(|_| !tagged) {
            rollout.items.insert(
                0,
                Item {
                    role: "system".into(),
                    kind: "message".into(),
                    tags: vec!["model.base_instructions".into()],
                    name: String::new(),
                    text,
                    sealed: false,
                },
            );
        }
        Ok(rollout)
    }
}

/// The text of a message's or an output's parts, joined.
fn parts(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|part| match part["text"].as_str() {
                Some(text) => text.to_string(),
                // An image, say: its kind stands for it.
                None => format!("[{}]", part["type"].as_str().unwrap_or("part")),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn item(payload: &Value) -> Item {
    let kind = payload["type"].as_str().unwrap_or_default();
    let role = payload["role"].as_str().unwrap_or_default();
    let tags = payload["internal_chat_message_metadata_passthrough"]["content_item_kinds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let made = |role: &str, kind: &str, text: String, sealed: bool| Item {
        role: role.to_string(),
        kind: kind.to_string(),
        tags,
        name: String::new(),
        text,
        sealed,
    };
    match kind {
        "message" => made(role, "message", parts(&payload["content"]), false),
        "additional_tools" => made("developer", "tools", payload["tools"].to_string(), false),
        "custom_tool_call" | "function_call" => {
            let input = payload["input"]
                .as_str()
                .or(payload["arguments"].as_str())
                .unwrap_or_default();
            let name = payload["name"].as_str().unwrap_or("tool");
            let mut call = made("assistant", "tool_call", input.to_string(), false);
            call.name = name.to_string();
            call
        }
        "custom_tool_call_output" | "function_call_output" => {
            made("tool", "tool_result", parts(&payload["output"]), false)
        }
        "reasoning" | "compaction" => {
            let shown = parts(&payload["summary"]);
            let hidden = payload["encrypted_content"].as_str().unwrap_or_default();
            let sealed = !hidden.is_empty();
            let role = if kind == "reasoning" {
                "assistant"
            } else {
                "developer"
            };
            // The encrypted text itself tells nothing; its length does.
            let text = if sealed {
                format!("{shown}[{} encrypted characters]", hidden.len())
            } else {
                shown
            };
            made(role, kind, text, sealed)
        }
        // A kind this reader does not know: Codex's record of it, whole.
        other => {
            let mut rest = payload.clone();
            if let Some(map) = rest.as_object_mut() {
                map.remove("internal_chat_message_metadata_passthrough");
            }
            made(role, other, rest.to_string(), false)
        }
    }
}
