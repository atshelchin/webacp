//! What passed through this device on its way to the agent, by who wrote it.
//!
//! The conversation's record (`.webacp/conversations/<session>.jsonl`) holds
//! what the page sent, with the blocks the page marked as its own context
//! (`_meta.webacp.context`), and what the agent answered. It does not hold
//! what the device itself gives the agent: the rules of the app's folder in
//! front of the first prompt, the conversation handed over from another
//! agent, its words in a voice call, and what its MCP server offers (the
//! page's tools and instructions). Those are in the model's context too, so
//! the device writes them down here, beside the record:
//! `.webacp/context/<session>.jsonl`, a line each:
//!
//! - `{t, what: "context" | "earlier" | "voice" | "task", text}`: a block
//!   the device put into a prompt;
//! - `{t, what: "offer", workspace?, docs, page?, tools}`: what the `webacp`
//!   MCP server offered when the session started.
//!
//! Read back, both files say who wrote a text the agent was given: the
//! person, the app, or this device. A text in neither is nobody's here.

use std::collections::HashMap;
use std::io::{BufRead as _, Write as _};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::workspace::record::{is_context, session_file};

/// The file for `session`, given the app's `.webacp/conversations` folder.
fn file(conversations: &Path, session: &str) -> Option<PathBuf> {
    Some(
        conversations
            .parent()?
            .join("context")
            .join(session_file(session)),
    )
}

/// Write down a line for `session` (`what` and its fields).
pub fn append(conversations: &Path, session: &str, mut line: Value) {
    let Some(path) = file(conversations, session) else {
        return;
    };
    line["t"] = json!(crate::device::home::now_ms());
    let written = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
        })
        .and_then(|mut file| {
            let mut bytes = serde_json::to_vec(&line)?;
            bytes.push(b'\n');
            // One write for the line: two runs of a session do not interleave.
            file.write_all(&bytes)
        });
    if let Err(error) = written {
        tracing::warn!(file = %path.display(), "could not write down what the device told the agent: {error}");
    }
}

/// Who gave the agent a text, as far as this device saw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Said {
    /// The page, as the person's words.
    Person,
    /// The page, marked as its own context.
    App,
    /// This device.
    Device(Wrote),
}

/// What a text of the device's was.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wrote {
    /// The rules of the app's folder, in front of the first prompt.
    Context,
    /// The conversation so far, handed over from another session.
    Earlier,
    /// Its words to the agent in a voice call.
    Voice,
    /// Its words about a scheduled run, in front of the task's prompt.
    Task,
}

/// One thing that passed, in order, for a conversation no agent recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Said(Said, String),
    /// A block of a prompt that is not text (an image, a file).
    Attached(String),
    Reply(String),
    Thought(String),
    /// A tool call as the agent reported it: title, input, output.
    Tool {
        title: String,
        input: String,
        output: String,
    },
}

/// What the `webacp` MCP server offered a session.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Offer {
    /// The rules of the app's folder (the device's words, with the app's own
    /// rules in them).
    pub workspace: Option<String>,
    /// The page's instructions.
    pub page: Option<String>,
    /// The tool definitions (`name`, `description`, `inputSchema`).
    pub tools: Vec<Value>,
}

/// What passed through the device for one session.
#[derive(Debug, Default)]
pub struct Relayed {
    /// Each text given to the agent, by who gave it.
    said: HashMap<String, Said>,
    pub steps: Vec<Step>,
    pub offer: Option<Offer>,
}

impl Relayed {
    /// Who gave the agent exactly this text.
    pub fn who(&self, text: &str) -> Option<Said> {
        self.said.get(text).copied()
    }

    /// The text this device saw that `text` starts with, where an agent put
    /// a prompt's blocks one after the other into one text: how long it is
    /// and who gave it. The longest wins (the device's block before a short
    /// message that happens to start the same), and it must end where a
    /// block ends: at the end of `text` or before white space. Never a text
    /// found further in: a short message is in many longer texts.
    pub fn leading(&self, text: &str) -> Option<(usize, Said)> {
        self.said
            .iter()
            .flat_map(|(known, who)| [(known.as_str(), *who), (known.trim(), *who)])
            .filter(|(known, _)| {
                !known.is_empty()
                    && text.starts_with(known)
                    && text[known.len()..]
                        .chars()
                        .next()
                        .is_none_or(char::is_whitespace)
            })
            .max_by_key(|(known, _)| known.len())
            .map(|(known, who)| (known.len(), who))
    }

    /// Nobody was at the page (a scheduled run): what the record holds as
    /// the person's words is the prompt the app registered for the task.
    pub fn nobody_typed(&mut self) {
        let app = |who: &mut Said| {
            if *who == Said::Person {
                *who = Said::App;
            }
        };
        self.said.values_mut().for_each(app);
        for step in &mut self.steps {
            if let Step::Said(who, _) = step {
                app(who);
            }
        }
    }

    fn say(&mut self, who: Said, text: &str) {
        // The page's claim never replaces the device's own: a page that
        // sends a copy of the device's text has not written it.
        let who = match self.said.get(text) {
            Some(device @ Said::Device(_)) => *device,
            _ => {
                self.said.insert(text.to_string(), who);
                who
            }
        };
        self.steps.push(Step::Said(who, text.to_string()));
    }
}

fn lines(path: &Path) -> impl Iterator<Item = Value> {
    std::fs::File::open(path)
        .ok()
        .into_iter()
        .flat_map(|file| std::io::BufReader::new(file).split(b'\n'))
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_slice::<Value>(&line).ok())
}

/// What passed for `session` of the app whose folder is `dir`.
pub fn read(dir: &Path, session: &str) -> Relayed {
    let conversations = dir.join(".webacp/conversations");
    let mut relayed = Relayed::default();
    // The device's lines by time, to fall in place among the record's.
    let mut device: Vec<(u64, Wrote, String)> = Vec::new();
    for line in file(&conversations, session).iter().flat_map(|p| lines(p)) {
        let wrote = match line["what"].as_str().unwrap_or_default() {
            "context" => Wrote::Context,
            "earlier" => Wrote::Earlier,
            "voice" => Wrote::Voice,
            "task" => Wrote::Task,
            "offer" => {
                let text = |key: &str| line[key].as_str().map(str::to_owned);
                relayed.offer = Some(Offer {
                    workspace: text("workspace"),
                    page: text("page"),
                    tools: line["tools"].as_array().cloned().unwrap_or_default(),
                });
                continue;
            }
            _ => continue,
        };
        let Some(text) = line["text"].as_str() else {
            continue;
        };
        if wrote == Wrote::Task {
            // Also in the record, marked like a page's context: it falls in
            // place there, as the device's.
            relayed.said.insert(text.to_string(), Said::Device(wrote));
        } else {
            device.push((line["t"].as_u64().unwrap_or(0), wrote, text.to_string()));
        }
    }
    // A device's block goes in front of the prompt it was written for:
    // the device writes it down right after it records that prompt, so it
    // belongs to the last prompt recorded before it.
    let record: Vec<Value> = lines(&conversations.join(session_file(session))).collect();
    let prompts: Vec<u64> = record
        .iter()
        .filter(|entry| entry["from"] == "page")
        .map(|entry| entry["t"].as_u64().unwrap_or(0))
        .collect();
    let mut device = device.into_iter().peekable();
    let mut tools: HashMap<String, usize> = HashMap::new();
    let mut prompt = 0;
    for entry in &record {
        if entry["from"] == "page" {
            prompt += 1;
            let before = prompts.get(prompt).copied().unwrap_or(u64::MAX);
            while let Some((_, wrote, text)) = device.next_if(|(at, ..)| *at < before) {
                relayed.say(Said::Device(wrote), &text);
            }
        }
        let msg = &entry["msg"];
        if entry["from"] == "page" {
            for block in msg["params"]["prompt"].as_array().into_iter().flatten() {
                let who = if is_context(block) {
                    Said::App
                } else {
                    Said::Person
                };
                match block["text"]
                    .as_str()
                    .or(block["resource"]["text"].as_str())
                {
                    Some(text) => relayed.say(who, text),
                    None => relayed.steps.push(Step::Attached(
                        block["type"].as_str().unwrap_or("block").to_string(),
                    )),
                }
            }
            continue;
        }
        let update = &msg["params"]["update"];
        let text = || {
            update["content"]["text"]
                .as_str()
                .unwrap_or_default()
                .to_string()
        };
        match update["sessionUpdate"].as_str().unwrap_or_default() {
            "agent_message_chunk" => relayed.steps.push(Step::Reply(text())),
            "agent_thought_chunk" => relayed.steps.push(Step::Thought(text())),
            kind @ ("tool_call" | "tool_call_update") => {
                let Some(id) = update["toolCallId"].as_str() else {
                    continue;
                };
                let at = *tools.entry(id.to_string()).or_insert_with(|| {
                    relayed.steps.push(Step::Tool {
                        title: String::new(),
                        input: String::new(),
                        output: String::new(),
                    });
                    relayed.steps.len() - 1
                });
                let Step::Tool {
                    title,
                    input,
                    output,
                } = &mut relayed.steps[at]
                else {
                    continue;
                };
                if let Some(text) = update["title"].as_str()
                    && (kind == "tool_call" || title.is_empty())
                {
                    *title = text.to_string();
                }
                if !update["rawInput"].is_null() {
                    *input = serde_json::to_string_pretty(&update["rawInput"]).unwrap_or_default();
                }
                // An update's content replaces what came before (ACP).
                if let Some(content) = update["content"].as_array() {
                    *output = content
                        .iter()
                        .filter_map(|part| {
                            part["content"]["text"]
                                .as_str()
                                .or(part["newText"].as_str())
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                }
            }
            _ => {}
        }
    }
    for (_, wrote, text) in device {
        relayed.say(Said::Device(wrote), &text);
    }
    relayed
}
