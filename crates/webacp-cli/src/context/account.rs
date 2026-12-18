//! A conversation's context as a list of items, each with who wrote it.
//!
//! An [`Account`] is made from the best source there is for a session: the
//! agent's own record of a request ([`claude`], [`codex`]), read together
//! with what passed through this device ([`ledger`]), or the latter alone.
//!
//! Who wrote an item is decided from evidence, never from how a text looks:
//!
//! - the agent's record says what kind each of its own additions is (a skill
//!   listing, an instruction file with its path, an MCP server's
//!   instructions), and a tool's name says where the tool comes from;
//! - the device's record and ledger say which texts the page sent as the
//!   person's, which as its own, and which the device added.
//!
//! A text nothing accounts for is [`Author::Unknown`], which the rules of
//! [`super::scan`] treat as the least trusted.

use serde::Serialize;
use serde_json::Value;

use super::claude::{self, Check, Note};
use super::codex;
use super::grok;
use super::ledger::{Relayed, Said, Step, Wrote};
use super::pi;

/// Who wrote an item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Author {
    /// The person: typed, said, attached.
    You,
    /// The model: replies, thinking, tool calls.
    Model,
    /// The agent itself: its system prompt, built-in tools, reminders.
    Agent,
    /// This device.
    Webacp,
    /// The web app the conversation is held in.
    App,
    /// What is installed on this computer for the agent: skills, plugins,
    /// MCP servers, hooks, instruction files, memory.
    Installed,
    /// What tools brought back: files, web pages, command output.
    World,
    /// Nothing accounts for it.
    Unknown,
}

/// How far an account can be trusted to be what the model was given.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Evidence {
    /// The agent's record of the request, checked against its own digest.
    Verified,
    /// The agent's record, with nothing to check it against, or with a
    /// digest that differs.
    Recorded,
    /// The agent's record with parts missing.
    Partial,
    /// Only what passed through this device: no system prompt, no tools of
    /// the agent's own, nothing the agent added by itself.
    Relayed,
}

/// One thing in the context.
#[derive(Debug, Clone)]
pub struct Item {
    pub author: Author,
    /// `system_prompt`, `tool`, `mcp_instructions`, `skills`, `skill`,
    /// `instructions_file`, `memory`, `hook`, `subagents`, `reminder`,
    /// `device_context`, `handoff`, `voice_note`, `app_context`, `message`,
    /// `attachment`, `task`, `subagent_prompt`, `reply`, `thinking`,
    /// `tool_call`, `tool_result`, `compaction`, `other`.
    pub kind: &'static str,
    /// A proper name, where there is one: the tool, the file's path, the
    /// MCP server.
    pub title: String,
    /// More about where it comes from: the MCP server of a tool, what a
    /// tool was called with, an instruction file's scope.
    pub detail: String,
    /// The agent's own name for it (`skill_listing`,
    /// `host_skills.instructions`), where it gives one.
    pub label: String,
    pub text: String,
    /// The request (from 1) that first carried it; 0 where requests are
    /// not known apart.
    pub since: usize,
    /// The chat shows it (the person's words, replies, tool calls).
    pub shown: bool,
    /// Encrypted by the agent: `text` only says how long it is.
    pub sealed: bool,
    /// The model's answer to this request: not in the request itself (the
    /// model was not given it), in the context from the next one on.
    pub answer: bool,
    /// For a skill listing: the skills' names in order, where the agent
    /// gives them.
    pub names: Vec<String>,
    /// For a tool call and its result: the call's id, where the agent
    /// records one (what a subagent is known by to the call that started it).
    pub call: String,
    /// Not for an app's page to read, whoever wrote it: it never passed
    /// through the page (what a subagent read and said to itself).
    pub closed: bool,
    /// For a subagent's report the agent hands over apart from the call
    /// that started it: the subagent's id, as the agent names it.
    pub subagent: String,
}

/// A conversation's context at one request.
#[derive(Debug, Clone)]
pub struct Account {
    pub agent: String,
    pub version: Option<String>,
    pub evidence: Evidence,
    /// Why the evidence is not the best: `digest-differs`,
    /// `messages-missing`, `no-system-prompt`, `no-tools`, `no-digest`,
    /// `no-record`.
    pub why: Option<&'static str>,
    /// How many requests the agent recorded, and which this is (from 1);
    /// both 0 where requests are not known apart.
    pub requests: usize,
    pub request: usize,
    pub at: String,
    pub model: String,
    /// What the model counted reading this request, where the agent says.
    pub input_tokens: Option<u64>,
    pub items: Vec<Item>,
}

fn item(author: Author, kind: &'static str, text: impl Into<String>) -> Item {
    Item {
        author,
        kind,
        title: String::new(),
        detail: String::new(),
        label: String::new(),
        text: text.into(),
        since: 0,
        shown: false,
        sealed: false,
        answer: false,
        names: Vec::new(),
        call: String::new(),
        closed: false,
        subagent: String::new(),
    }
}

impl Item {
    fn title(mut self, title: impl Into<String>) -> Item {
        self.title = title.into();
        self
    }
    fn detail(mut self, detail: impl Into<String>) -> Item {
        self.detail = detail.into();
        self
    }
    fn label(mut self, label: impl Into<String>) -> Item {
        self.label = label.into();
        self
    }
    fn shown(mut self) -> Item {
        self.shown = true;
        self
    }
}

// ---- what the device wrote -----------------------------------------------------

/// How the device opens the app's own rules, and the page's instructions,
/// inside a text of its own.
const RULES_START: &str = "The app's own rules for this folder:\n";
const PAGE_START: &str = "The page says:\n";

/// A text of the device's as items: its own words, the app's rules where it
/// quotes them, the page's instructions where it quotes those.
///
/// Only what the device certainly wrote counts as its own: the text up to
/// where it first quotes the app, and after that only its own fixed
/// sentences, word for word. Anything else from there on is the app's, so
/// an app cannot have its words pass as the device's by imitating them.
fn device_text(kind: &'static str, text: &str, out: &mut Vec<Item>) {
    let own = |from: usize, to: usize, out: &mut Vec<Item>| {
        if !text[from..to].trim().is_empty() {
            out.push(item(Author::Webacp, kind, &text[from..to]));
        }
    };
    let page_from = |from: usize| text[from..].find(PAGE_START).map(|at| from + at);
    let rules = text.find(RULES_START).map(|at| at + RULES_START.len());
    // The page's part comes last; rules, if any, before it.
    let (rules, page) = match (rules, page_from(0)) {
        (Some(rules), Some(page)) if page < rules => (None, Some(page)),
        (Some(rules), _) => (Some(rules), page_from(rules)),
        (None, page) => (None, page),
    };
    let mut done = 0;
    if let Some(rules) = rules {
        own(0, rules, out);
        let mut end = page.unwrap_or(text.len());
        let region_end = end;
        // After the rules the device says a few fixed things: its own.
        loop {
            let trimmed = text[rules..end].trim_end();
            let cut = [
                "</webacp-context>",
                crate::agents::mcp::DOCS_NOTE,
                crate::agents::mcp::TOOLS_NOTE,
            ]
            .iter()
            .find_map(|said| trimmed.strip_suffix(said));
            match cut {
                Some(rest) => end = rules + rest.len(),
                None => {
                    end = rules + trimmed.len();
                    break;
                }
            }
        }
        if end > rules {
            out.push(item(Author::App, "app_context", &text[rules..end]).detail(kind));
        }
        own(end, region_end, out);
        done = region_end;
    }
    match page {
        Some(page) => {
            let said = page + PAGE_START.len();
            own(done, said, out);
            if !text[said..].trim().is_empty() {
                out.push(item(Author::App, "mcp_instructions", &text[said..]));
            }
        }
        None => own(done, text.len(), out),
    }
}

/// The device's own wrappers. A text is taken for the device's by these
/// only when the page did not send it (`Relayed::who` comes first): for
/// conversations from before the ledger was kept.
fn device_kind(text: &str) -> Option<Wrote> {
    let text = text.trim_start();
    if text.starts_with("<webacp-context>") {
        Some(Wrote::Context)
    } else if text.starts_with("<earlier-conversation") {
        Some(Wrote::Earlier)
    } else if text.starts_with("(Voice conversation:") {
        Some(Wrote::Voice)
    } else if text.starts_with("<webacp-task>") {
        Some(Wrote::Task)
    } else {
        None
    }
}

fn wrote(what: Wrote, text: &str, out: &mut Vec<Item>) {
    match what {
        Wrote::Context => device_text("device_context", text, out),
        // The conversation so far: the device put it together, from what
        // the person, the earlier agent and its tools said.
        Wrote::Earlier => out.push(item(Author::Webacp, "handoff", text)),
        Wrote::Voice => out.push(item(Author::Webacp, "voice_note", text)),
        Wrote::Task => out.push(item(Author::Webacp, "device_context", text)),
    }
}

/// The fewest characters of a row of the agent's own for a text built around
/// it to count as the agent's ([`wraps_own`]).
const OWN_MIN: usize = 24;

/// The agent's name for the source of a row of its own that `text` is built
/// around, when the text is one of the agent's reminders
/// (`<system-reminder>…</system-reminder>`) holding the whole row. Claude
/// Code records what a background task reports as a row of its own
/// (`rowSource: "harness"`) and gives it to the model inside a reminder with
/// words of its own in front. Only for a text the device did not pass on: a
/// page's block is known as the page's before this is asked.
fn wraps_own<'a>(
    text: &str,
    own: &'a std::collections::HashMap<String, String>,
) -> Option<&'a str> {
    let inner = text
        .trim()
        .strip_prefix("<system-reminder>")?
        .strip_suffix("</system-reminder>")?;
    own.iter()
        .filter(|(row, source)| source.as_str() == "harness" && row.trim().len() >= OWN_MIN)
        .find(|(row, _)| inner.contains(row.trim()))
        .map(|(_, source)| source.as_str())
}

/// A text that came to the agent as the user's, by what the device saw;
/// then by what the agent marks as its own (`own`: text → its name for the
/// source); else nobody's.
fn from_page(
    text: &str,
    relayed: &Relayed,
    own: &std::collections::HashMap<String, String>,
    out: &mut Vec<Item>,
) {
    match relayed.who(text).or_else(|| relayed.who(text.trim())) {
        Some(Said::Person) => out.push(item(Author::You, "message", text).shown()),
        Some(Said::App) => out.push(item(Author::App, "app_context", text)),
        Some(Said::Device(what)) => wrote(what, text, out),
        None => match (
            own.get(text).or_else(|| own.get(text.trim())),
            device_kind(text),
        ) {
            (Some(source), _) => out.push(item(Author::Agent, "reminder", text).label(source)),
            (None, Some(what)) => wrote(what, text, out),
            (None, None) => match wraps_own(text, own) {
                Some(source) => out.push(item(Author::Agent, "reminder", text).label(source)),
                None => out.push(item(Author::Unknown, "other", text)),
            },
        },
    }
}

/// A text an agent made of a prompt's blocks, one after the other: each
/// block by who sent it, as far as this device saw them in that order; from
/// the first thing it did not see, the rest is nobody's.
fn from_page_joined(text: &str, relayed: &Relayed, out: &mut Vec<Item>) {
    let mut rest = text.trim_start();
    while !rest.is_empty() {
        let Some((len, who)) = relayed.leading(rest) else {
            // A conversation from before the ledger was kept: the device's
            // own wrapper, which the page did not send (it would be known).
            const WRAPPED: [(&str, Wrote); 3] = [
                ("</webacp-context>", Wrote::Context),
                ("</earlier-conversation>", Wrote::Earlier),
                ("</webacp-task>", Wrote::Task),
            ];
            let wrapped = device_kind(rest).and_then(|what| {
                let (close, _) = WRAPPED.iter().find(|(_, wrote)| *wrote == what)?;
                Some((rest.find(close)? + close.len(), what))
            });
            match wrapped {
                Some((end, what)) => {
                    wrote(what, &rest[..end], out);
                    rest = rest[end..].trim_start();
                    continue;
                }
                None => {
                    out.push(item(Author::Unknown, "other", rest.trim_end()));
                    return;
                }
            }
        };
        let block = &rest[..len];
        match who {
            Said::Person => out.push(item(Author::You, "message", block).shown()),
            Said::App => out.push(item(Author::App, "app_context", block)),
            Said::Device(what) => wrote(what, block, out),
        }
        rest = rest[len..].trim_start();
    }
}

// ---- tools ---------------------------------------------------------------------

/// Whose a tool is, by its name: `mcp__<server>__<tool>` is an MCP
/// server's, and the server named `webacp` is this device's, which offers
/// the page's tools.
fn tool_owner(name: &str) -> (Author, String, String) {
    let Some(rest) = name.strip_prefix("mcp__") else {
        return (Author::Agent, name.to_string(), String::new());
    };
    let (server, tool) = rest.split_once("__").unwrap_or((rest, ""));
    let author = match (server, tool) {
        ("webacp", "read_document") => Author::Webacp,
        ("webacp", _) => Author::App,
        _ => Author::Installed,
    };
    (author, tool.to_string(), server.to_string())
}

/// A tool definition as the text a person can read: its name, what it says
/// of itself, and its arguments.
fn tool_item(tool: &Value) -> Item {
    // Announced mid-conversation, a definition sits one level down.
    let tool = if tool["definition"].is_object() {
        &tool["definition"]
    } else {
        tool
    };
    let name = tool["name"].as_str().unwrap_or_default();
    let (author, short, server) = tool_owner(name);
    let schema = [
        &tool["input_schema"],
        &tool["inputSchema"],
        &tool["parameters"],
    ]
    .into_iter()
    .find(|schema| !schema.is_null());
    let mut text = tool["description"].as_str().unwrap_or_default().to_string();
    if let Some(schema) = schema {
        text.push_str("\n\n");
        text.push_str(&serde_json::to_string_pretty(schema).unwrap_or_default());
    } else if text.is_empty() {
        // A tool the provider defines (no description travels): as recorded.
        text = serde_json::to_string_pretty(tool).unwrap_or_default();
    }
    let title = if short.is_empty() { name } else { &short };
    item(author, "tool", text).title(title).detail(server)
}

/// The one argument that says what a call was about.
fn call_about(input: &Value) -> String {
    const KEYS: [&str; 10] = [
        "file_path",
        "path",
        "url",
        "command",
        "pattern",
        "query",
        "skill",
        "prompt",
        "description",
        "name",
    ];
    let about = KEYS
        .iter()
        .find_map(|key| input[*key].as_str())
        .unwrap_or_default();
    about.chars().take(200).collect()
}

/// A tool's output, by the tool: a skill's body is what is installed, a
/// page tool's result is the page's, the rest came from outside.
fn result_item(name: &str, about: &str, text: String) -> Item {
    let (owner, short, server) = tool_owner(name);
    let made = match (name, owner) {
        ("Skill", _) => item(Author::Installed, "skill", text).title(about),
        (_, Author::App) => item(Author::App, "tool_result", text).title(short),
        (_, Author::Installed) => item(Author::World, "tool_result", text)
            .title(short)
            .detail(server),
        _ => item(Author::World, "tool_result", text)
            .title(name)
            .detail(about),
    };
    made.shown()
}

// ---- Claude Code ---------------------------------------------------------------

const REMINDER: (&str, &str) = ("<system-reminder>\n", "\n</system-reminder>");

/// A note's text without the reminder tags around it: in some places Claude
/// Code gives the model the text bare.
pub(super) fn bare(text: &str) -> &str {
    text.strip_prefix(REMINDER.0)
        .and_then(|rest| rest.strip_suffix(REMINDER.1))
        .unwrap_or(text)
}

/// Where `part` is in `text`, when `text` may have `<`, `>` and `&` of the
/// part written as `&lt;`, `&gt;` and `&amp;` (Claude Code writes some so
/// when it quotes a file or a server's instructions): start and end.
fn find_quoted(text: &str, part: &str) -> Option<(usize, usize)> {
    if let Some(at) = text.find(part) {
        return Some((at, at + part.len()));
    }
    const WRITTEN: [(u8, &str); 3] = [(b'<', "&lt;"), (b'>', "&gt;"), (b'&', "&amp;")];
    // The part up to its first such character is in the text as it is.
    let plain = part.find(['<', '>', '&'])?;
    let (text_bytes, part_bytes) = (text.as_bytes(), part.as_bytes());
    for (at, _) in text.match_indices(&part[..plain]) {
        let (mut i, mut j) = (at + plain, plain);
        while j < part_bytes.len() && i < text_bytes.len() {
            if text_bytes[i] == part_bytes[j] {
                i += 1;
                j += 1;
            } else if let Some((_, written)) = WRITTEN
                .iter()
                .find(|(c, written)| *c == part_bytes[j] && text[i..].starts_with(written))
            {
                i += written.len();
                j += 1;
            } else {
                break;
            }
        }
        if j == part_bytes.len() {
            return Some((at, i));
        }
        // An empty start matches everywhere: one try is enough then.
        if plain == 0 {
            break;
        }
    }
    None
}

/// Who a note of Claude Code's is by, from the name it gives the kind.
fn note_author(note: &Note) -> (Author, &'static str) {
    let kind = note.kind.as_str();
    let has = |word: &str| kind.contains(word);
    match kind {
        "skill_listing" => (Author::Installed, "skills"),
        "instructions" => (Author::Installed, "instructions_file"),
        "mcp_instructions_delta" => (Author::Installed, "mcp_instructions"),
        "agent_listing_delta" => {
            // Its own agent types, unless the listing adds others.
            let own: Vec<&str> = ["builtInTypes", "builtInPluginTypes"]
                .iter()
                .flat_map(|key| note.about[*key].as_array().into_iter().flatten())
                .filter_map(Value::as_str)
                .collect();
            let others = note.about["addedTypes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .any(|added| !own.contains(&added));
            if others {
                (Author::Installed, "subagents")
            } else {
                (Author::Agent, "reminder")
            }
        }
        // A message the person queued while the agent worked is theirs;
        // what a background task, another session or a subagent reports
        // came from outside the prompt.
        "queued_command" => match note.about["origin"]["kind"].as_str() {
            Some("human") => (Author::You, "message"),
            _ => (Author::World, "tool_result"),
        },
        _ if has("hook") => (Author::Installed, "hook"),
        _ if has("memory") => (Author::Installed, "memory"),
        _ if has("skill") => (Author::Installed, "skills"),
        _ if has("plugin") || has("mcp") => (Author::Installed, "other"),
        // Content of a file, an editor or a resource, quoted to the model.
        _ if has("file") || has("ide") || has("resource") || has("diagnostic") => {
            (Author::World, "tool_result")
        }
        _ => (Author::Agent, "reminder"),
    }
}

/// A note's text as items: the parts Claude Code names (each instruction
/// file, each MCP server's instructions) by their author, what is around
/// them by Claude Code.
fn note_items(note: &Note, text: &str, out: &mut Vec<Item>) {
    let (author, kind) = note_author(note);
    // (where it starts, how long, the item without its text)
    let mut named: Vec<(usize, usize, Item)> = Vec::new();
    match note.kind.as_str() {
        "instructions" => {
            for file in note.about["files"].as_array().into_iter().flatten() {
                let Some(content) = file["content"].as_str().filter(|c| !c.is_empty()) else {
                    continue;
                };
                if let Some((at, end)) = find_quoted(text, content) {
                    let scope = file["type"].as_str().unwrap_or_default();
                    let made = item(Author::Installed, "instructions_file", "")
                        .title(file["path"].as_str().unwrap_or_default())
                        .detail(scope);
                    named.push((at, end - at, made));
                }
            }
        }
        "mcp_instructions_delta" => {
            let names = note.about["addedNames"].as_array();
            for (i, block) in note.about["addedBlocks"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
            {
                let Some(block) = block.as_str().filter(|b| !b.is_empty()) else {
                    continue;
                };
                if let Some((at, end)) = find_quoted(text, block) {
                    let server = names
                        .and_then(|names| names.get(i))
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let made = item(Author::Installed, "mcp_instructions", "").title(server);
                    named.push((at, end - at, made));
                }
            }
        }
        // What came in is the command's own text. What Claude Code writes
        // around it, and in a text of its own beside it (which tools a
        // subagent used), is Claude Code's: only where the command's text is
        // found, so that nothing is taken from whoever sent it by a guess.
        "queued_command" => {
            let sent = note.about["prompt"]
                .as_str()
                .filter(|sent| !sent.trim().is_empty());
            if let Some(sent) = sent {
                if let Some((at, end)) = find_quoted(text, sent) {
                    let mut made = item(author, kind, "");
                    made.shown = author == Author::You;
                    let origin = &note.about["origin"];
                    if origin["handback"] == true {
                        made.subagent = origin["from"].as_str().unwrap_or_default().to_string();
                    }
                    named.push((at, end - at, made));
                } else if note
                    .texts
                    .iter()
                    .any(|other| find_quoted(other, sent).is_some())
                {
                    out.push(item(Author::Agent, "reminder", text).label(&note.kind));
                    return;
                }
            }
        }
        _ => {}
    }
    if named.is_empty() {
        let mut made = item(author, kind, text).label(&note.kind);
        made.shown = author == Author::You;
        if kind == "skills" {
            made.detail = note.about["skillCount"]
                .as_u64()
                .map(|n| n.to_string())
                .unwrap_or_default();
            made.names = note.about["names"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
        }
        out.push(made);
        return;
    }
    named.sort_by_key(|(at, ..)| *at);
    let mut done = 0;
    for (at, len, mut made) in named {
        if at < done {
            continue;
        }
        if !text[done..at].trim().is_empty() {
            out.push(item(Author::Agent, "reminder", &text[done..at]).label(&note.kind));
        }
        let part = &text[at..at + len];
        made.label.clone_from(&note.kind);
        // This device's own server: its words, then the app's.
        if made.kind == "mcp_instructions" && made.title == "webacp" {
            device_text("mcp_instructions", part, out);
        } else {
            made.text = part.to_string();
            out.push(made);
        }
        done = at + len;
    }
    if !text[done..].trim().is_empty() {
        out.push(item(Author::Agent, "reminder", &text[done..]).label(&note.kind));
    }
}

/// The notes of a session by their texts, longest first, each once.
struct Notes<'a> {
    /// (the text to look for, the note)
    needles: Vec<(&'a str, &'a Note)>,
}

impl<'a> Notes<'a> {
    fn new(notes: &'a [Note]) -> Notes<'a> {
        let mut needles: Vec<(&str, &Note)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for note in notes {
            for text in &note.texts {
                for needle in [text.as_str(), bare(text)] {
                    if !needle.trim().is_empty() && seen.insert(needle) {
                        needles.push((needle, note));
                    }
                }
            }
        }
        // The longest first: a text with its tags before the same without.
        needles.sort_by_key(|(needle, _)| std::cmp::Reverse(needle.len()));
        Notes { needles }
    }

    /// `text` cut where notes are found in it: `(start, end, the note)` in
    /// order, not overlapping.
    fn found(&self, text: &str) -> Vec<(usize, usize, &'a Note)> {
        let mut taken: Vec<(usize, usize, &Note)> = Vec::new();
        for (needle, note) in &self.needles {
            if needle.len() > text.len() {
                continue;
            }
            for (at, _) in text.match_indices(needle) {
                let end = at + needle.len();
                if taken.iter().all(|(a, b, _)| end <= *a || at >= *b) {
                    taken.push((at, end, note));
                }
            }
        }
        taken.sort_by_key(|(at, ..)| *at);
        taken
    }

    /// A text given to the model in a user or system message, as items:
    /// Claude Code's notes by what they are, and what is between them by
    /// `rest`.
    fn items(&self, text: &str, out: &mut Vec<Item>, mut rest: impl FnMut(&str, &mut Vec<Item>)) {
        let mut done = 0;
        for (at, end, note) in self.found(text) {
            if !text[done..at].trim().is_empty() {
                rest(&text[done..at], out);
            }
            note_items(note, &text[at..end], out);
            done = end;
        }
        if !text[done..].trim().is_empty() {
            rest(&text[done..], out);
        }
    }
}

/// The text of a tool result's content.
fn result_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|part| match part["text"].as_str() {
                Some(text) => text.to_string(),
                None => format!("[{}]", part["type"].as_str().unwrap_or("part")),
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// A block of an assistant message, as an item; a tool call is noted in
/// `calls` (id → the tool and what it was called with) for its result.
fn said(
    block: &Value,
    calls: &mut std::collections::HashMap<String, (String, String)>,
    items: &mut Vec<Item>,
) {
    let kind = block["type"].as_str().unwrap_or_default();
    match kind {
        "text" => {
            let text = block["text"].as_str().unwrap_or_default();
            items.push(item(Author::Model, "reply", text).shown());
        }
        "thinking" => {
            let text = block["thinking"].as_str().unwrap_or_default();
            items.push(item(Author::Model, "thinking", text).shown());
        }
        "redacted_thinking" => {
            let hidden = block["data"].as_str().map_or(0, str::len);
            let mut made = item(
                Author::Model,
                "thinking",
                format!("[{hidden} encrypted characters]"),
            );
            made.sealed = true;
            items.push(made);
        }
        "tool_use" | "server_tool_use" | "mcp_tool_use" => {
            let name = block["name"].as_str().unwrap_or_default();
            let about = call_about(&block["input"]);
            if let Some(id) = block["id"].as_str() {
                calls.insert(id.to_string(), (name.to_string(), about.clone()));
            }
            let (_, short, server) = tool_owner(name);
            let input = serde_json::to_string_pretty(&block["input"]).unwrap_or_default();
            let title = if short.is_empty() { name } else { &short };
            let mut made = item(Author::Model, "tool_call", input)
                .title(title)
                .detail(if server.is_empty() { about } else { server })
                .shown();
            made.call = block["id"].as_str().unwrap_or_default().to_string();
            items.push(made);
        }
        _ => {
            let text = serde_json::to_string_pretty(block).unwrap_or_default();
            items.push(item(Author::Unknown, "other", text).label(kind));
        }
    }
}

/// Request `index` (from 0) of a Claude Code session, as an account.
pub fn of_claude(session: &claude::Session, index: usize, relayed: &Relayed) -> Option<Account> {
    claude_account(session, index, &|text, out| {
        from_page(text, relayed, &session.own, out);
    })
}

/// Request `index` (from 0) of a subagent's session, as an account. Nothing
/// in it came through this device: what it was asked is what the model
/// wrote in the call that started it (`task`, from the record of the
/// conversation that made the call). A text given as a message that is not
/// that is nobody's, unless Claude Code marks it as its own.
pub fn of_claude_subagent(
    session: &claude::Session,
    index: usize,
    task: Option<&str>,
) -> Option<Account> {
    let nothing = Relayed::default();
    let mut account = claude_account(session, index, &|text, out| match task {
        Some(task) if task == text || task.trim() == text.trim() => {
            out.push(item(Author::Model, "task", text));
        }
        _ => from_page(text, &nothing, &session.own, out),
    })?;
    // An app's page saw the call that started it, so the task; nothing the
    // subagent then read or said went through the page.
    for item in &mut account.items {
        item.closed = item.kind != "task";
    }
    Some(account)
}

/// Says whose the system prompt of a subagent is when its type is not the
/// agent's own but one installed on the computer (`kind`). `definition`:
/// where the type is defined, in what scope, and its own words there, where
/// a file was found whose words are in the prompt. Those words are what is
/// installed (`subagent_prompt`, by the type's name, with the file's path);
/// what the agent wrote around them stays the agent's. With no such file,
/// nothing says which words are whose: the prompt is nobody's.
pub fn installed_type(account: &mut Account, kind: &str, definition: Option<(&str, &str, &str)>) {
    let prompt = |item: &Item| item.author == Author::Agent && item.kind == "system_prompt";
    let at = definition.and_then(|(_, _, body)| {
        account
            .items
            .iter()
            .position(|item| prompt(item) && !body.is_empty() && item.text.contains(body))
    });
    let (Some(at), Some((path, scope, body))) = (at, definition) else {
        for item in account.items.iter_mut().filter(|item| prompt(item)) {
            item.author = Author::Unknown;
        }
        return;
    };
    let whole = account.items.remove(at);
    let start = whole.text.find(body).unwrap_or(0);
    let parts = [
        (&whole.text[..start], false),
        (body, true),
        (&whole.text[start + body.len()..], false),
    ];
    let mut put = at;
    for (text, installed) in parts {
        if text.trim().is_empty() {
            continue;
        }
        let mut made = whole.clone();
        made.text = text.to_string();
        if installed {
            made.author = Author::Installed;
            made.kind = "subagent_prompt";
            made.title = kind.to_string();
            made.detail = path.to_string();
            made.label = scope.to_string();
        }
        account.items.insert(put, made);
        put += 1;
    }
}

/// `given`: a text given as a message, as items by who gave it.
fn claude_account(
    session: &claude::Session,
    index: usize,
    given: &dyn Fn(&str, &mut Vec<Item>),
) -> Option<Account> {
    let request = session.request(index)?;
    let notes = Notes::new(&session.notes);
    let mut items: Vec<Item> = Vec::new();
    for block in &request.system {
        let text = block["text"].as_str().unwrap_or_default();
        items.push(item(Author::Agent, "system_prompt", text));
    }
    items.extend(request.tools.iter().map(tool_item));
    for made in &mut items {
        made.since = 1;
    }
    // What each tool call was, for its result.
    let mut calls: std::collections::HashMap<String, (String, String)> =
        std::collections::HashMap::new();
    for (message, since) in request.messages.iter().zip(&request.since) {
        let from = items.len();
        let Some(message) = message else {
            let mut missing = item(Author::Unknown, "other", "");
            missing.label = "missing".into();
            missing.since = since + 1;
            items.push(missing);
            continue;
        };
        let role = message["role"].as_str().unwrap_or_default();
        let text_block;
        let blocks: &[Value] = match &message["content"] {
            Value::Array(blocks) => blocks,
            Value::String(text) => {
                text_block = [serde_json::json!({ "type": "text", "text": text })];
                &text_block
            }
            _ => &[],
        };
        for block in blocks {
            let kind = block["type"].as_str().unwrap_or_default();
            match (role, kind) {
                ("assistant", _) => said(block, &mut calls, &mut items),
                (_, "tool_result") => {
                    let (name, about) = block["tool_use_id"]
                        .as_str()
                        .and_then(|id| calls.get(id))
                        .cloned()
                        .unwrap_or_default();
                    let name = name.as_str();
                    let call = block["tool_use_id"].as_str().unwrap_or_default();
                    let text = result_text(&block["content"]);
                    // Claude Code appends reminders of its own to a result.
                    let mut first = true;
                    notes.items(&text, &mut items, |rest, out| {
                        let mut made = result_item(name, &about, rest.to_string());
                        made.call = call.to_string();
                        // Text after a reminder is the same result going on.
                        if !first {
                            made.shown = false;
                        }
                        first = false;
                        out.push(made);
                    });
                }
                ("user", "text") => {
                    let text = block["text"].as_str().unwrap_or_default();
                    notes.items(text, &mut items, |rest, out| given(rest, out));
                }
                // The agent's own voice between messages: its reminders, and
                // what the notes in them name.
                ("system", "text") => {
                    let text = block["text"].as_str().unwrap_or_default();
                    notes.items(text, &mut items, |rest, out| {
                        out.push(item(Author::Agent, "reminder", rest));
                    });
                }
                ("system", "tool_addition") => items.push(tool_item(&block["tool"])),
                // A tool taken away again: the agent's word that it is gone.
                ("system", "tool_removal") => {
                    let name = block["tool"]["name"].as_str().unwrap_or_default();
                    items.push(item(Author::Agent, "reminder", name).label(kind));
                }
                ("user", "image" | "document") => {
                    let size = block["source"]["data"].as_str().map_or(0, str::len);
                    let media = block["source"]["media_type"].as_str().unwrap_or(kind);
                    items.push(
                        item(
                            Author::You,
                            "attachment",
                            format!("[{media}, {size} characters of base64]"),
                        )
                        .title(media)
                        .shown(),
                    );
                }
                _ => {
                    let text = serde_json::to_string_pretty(block).unwrap_or_default();
                    items.push(item(Author::Unknown, "other", text).label(kind));
                }
            }
        }
        for made in &mut items[from..] {
            made.since = since + 1;
        }
    }
    // The latest request's answer is where the conversation stands now: it
    // is shown after the request, marked as not part of it. An earlier
    // request's answer is among the messages of the one after.
    if index + 1 == session.len() {
        let from = items.len();
        for message in session.answer(index) {
            for block in message["content"].as_array().into_iter().flatten() {
                said(block, &mut calls, &mut items);
            }
        }
        for made in &mut items[from..] {
            made.since = index + 1;
            made.answer = true;
        }
    }
    let (evidence, why) = match request.check {
        Check::Verified => (Evidence::Verified, None),
        Check::Mismatch => (Evidence::Recorded, Some("digest-differs")),
        Check::Incomplete { .. } => (Evidence::Partial, Some("messages-missing")),
        Check::NoShape => (Evidence::Partial, Some("no-system-prompt")),
    };
    Some(Account {
        agent: "claude".into(),
        version: session.version.clone(),
        evidence,
        why,
        requests: session.len(),
        request: index + 1,
        at: request.at,
        model: request.model,
        input_tokens: request.input_tokens,
        items,
    })
}

// ---- Codex ---------------------------------------------------------------------

/// A Codex session's input, as an account.
pub fn of_codex(rollout: &codex::Rollout, relayed: &Relayed) -> Account {
    let mut items: Vec<Item> = Vec::new();
    let none = std::collections::HashMap::new();
    for recorded in &rollout.items {
        let tag = recorded.tags.first().map_or("", String::as_str);
        let from = items.len();
        let text = recorded.text.as_str();
        match (recorded.kind.as_str(), recorded.role.as_str()) {
            ("tools", _) => {
                // Namespaces of tools (`mcp__<server>`), or tools.
                let listed: Value = serde_json::from_str(text).unwrap_or_default();
                for entry in listed.as_array().into_iter().flatten() {
                    match entry["tools"].as_array() {
                        Some(tools)
                            if entry["name"]
                                .as_str()
                                .is_some_and(|n| n.starts_with("mcp__")) =>
                        {
                            let space = entry["name"].as_str().unwrap_or_default();
                            for tool in tools {
                                let name = tool["name"].as_str().unwrap_or_default();
                                let mut whole = tool.clone();
                                whole["name"] = Value::String(format!("{space}__{name}"));
                                items.push(tool_item(&whole));
                            }
                        }
                        Some(tools) => items.extend(tools.iter().map(tool_item)),
                        None => items.push(tool_item(entry)),
                    }
                }
            }
            ("message", "assistant") => items.push(item(Author::Model, "reply", text).shown()),
            ("message", role) => match tag {
                "model.base_instructions" => items.push(item(Author::Agent, "system_prompt", text)),
                // What came in as the user's: the page's or this device's.
                "user.text" => from_page(text, relayed, &none, &mut items),
                "user.image" => items.push(item(Author::You, "attachment", text).shown()),
                _ if tag.starts_with("host_skills.") => {
                    items.push(item(Author::Installed, "skills", text));
                }
                _ if tag.starts_with("agents_md.") => {
                    items.push(
                        item(Author::Installed, "instructions_file", text).title("AGENTS.md"),
                    );
                }
                _ if tag.contains("memory") => items.push(item(Author::Installed, "memory", text)),
                _ if tag.contains("hook") => items.push(item(Author::Installed, "hook", text)),
                // What an editor or a file gave: quoted from outside.
                _ if tag.starts_with("additional_content.") => {
                    items.push(item(Author::World, "tool_result", text));
                }
                // An older Codex tags nothing: the user's messages are the
                // page's or the device's, the rest is its own.
                "" if role == "user" => from_page(text, relayed, &none, &mut items),
                _ if role == "system" => items.push(item(Author::Agent, "system_prompt", text)),
                _ => items.push(item(Author::Agent, "reminder", text)),
            },
            ("reasoning", _) => items.push(item(Author::Model, "thinking", text)),
            ("compaction", _) => items.push(item(Author::Agent, "compaction", text)),
            ("tool_call", _) => {
                let (_, short, server) = tool_owner(&recorded.name);
                let title = if short.is_empty() {
                    recorded.name.clone()
                } else {
                    short
                };
                items.push(
                    item(Author::Model, "tool_call", text)
                        .title(title)
                        .detail(server)
                        .shown(),
                );
            }
            ("tool_result", _) => items.push(result_item(&recorded.name, "", text.to_string())),
            // A message from another agent of a team, and what this reader
            // does not know: nobody here vouches for it.
            _ => items.push(item(Author::Unknown, "other", text)),
        }
        for made in &mut items[from..] {
            if made.label.is_empty() {
                made.label = if tag.is_empty() || tag == "unknown" {
                    String::new()
                } else {
                    recorded.tags.join(" ")
                };
            }
            made.sealed |= recorded.sealed;
        }
    }
    Account {
        agent: "codex".into(),
        version: rollout.version.clone(),
        evidence: Evidence::Recorded,
        why: Some("no-digest"),
        requests: 0,
        request: 0,
        at: String::new(),
        model: String::new(),
        input_tokens: None,
        items,
    }
}

// ---- Grok Build ----------------------------------------------------------------

/// A reminder of Grok's as items: the instruction files it quotes by their
/// own author, what is around them by Grok.
fn grok_reminder(text: &str, files: &[grok::File], label: &str, out: &mut Vec<Item>) {
    let mut named: Vec<(usize, usize, &grok::File)> = files
        .iter()
        .filter_map(|file| {
            find_quoted(text, &file.content)
                .or_else(|| find_quoted(text, file.content.trim()))
                .map(|(at, end)| (at, end, file))
        })
        .collect();
    named.sort_by_key(|(at, ..)| *at);
    let mut done = 0;
    for (at, end, file) in named {
        if at < done {
            continue;
        }
        if !text[done..at].trim().is_empty() {
            out.push(item(Author::Agent, "reminder", &text[done..at]).label(label));
        }
        out.push(
            item(Author::Installed, "instructions_file", &text[at..end])
                .title(&file.path)
                .detail(&file.scope)
                .label(label),
        );
        done = end;
    }
    if !text[done..].trim().is_empty() {
        out.push(item(Author::Agent, "reminder", &text[done..]).label(label));
    }
}

/// A Grok Build session's history, as an account.
pub fn of_grok(record: &grok::Record, relayed: &Relayed) -> Account {
    let mut items: Vec<Item> = Vec::new();
    let none = std::collections::HashMap::new();
    // The tools stand after the system prompt, before the first message.
    let mut tools = record.tools.as_deref();
    for recorded in &record.items {
        let text = recorded.text.as_str();
        if recorded.role != "system"
            && let Some(listed) = tools.take()
        {
            items.extend(listed.iter().map(tool_item));
        }
        let from = items.len();
        match (recorded.role.as_str(), recorded.kind.as_str()) {
            ("system", _) => items.push(item(Author::Agent, "system_prompt", text)),
            ("user", "message") => match recorded.why.as_str() {
                "system_reminder" => grok_reminder(text, &record.files, &recorded.why, &mut items),
                "compaction_meta" => {
                    items.push(item(Author::Agent, "compaction", text).label(&recorded.why));
                }
                // What came in as the user's (also a message the person
                // sent while it worked): the page's or this device's. Grok
                // puts a prompt's blocks into one text between its own
                // tags (left out here: a few characters of Grok's).
                _ => match text
                    .trim()
                    .strip_prefix("<user_query>")
                    .and_then(|inner| inner.strip_suffix("</user_query>"))
                {
                    Some(inner) => from_page_joined(inner, relayed, &mut items),
                    None => from_page(text, relayed, &none, &mut items),
                },
            },
            ("user", _) => items.push(
                item(Author::You, "attachment", text)
                    .title(&recorded.name)
                    .shown(),
            ),
            ("assistant", "message") => items.push(item(Author::Model, "reply", text).shown()),
            ("assistant", "reasoning") => {
                let mut made = item(Author::Model, "thinking", text);
                made.shown = !recorded.sealed;
                items.push(made);
            }
            ("assistant", "tool_call") => {
                let (_, short, server) = tool_owner(&recorded.name);
                let title = if short.is_empty() {
                    recorded.name.clone()
                } else {
                    short
                };
                items.push(
                    item(Author::Model, "tool_call", text)
                        .title(title)
                        .detail(if server.is_empty() {
                            recorded.about.clone()
                        } else {
                            server
                        })
                        .shown(),
                );
            }
            // A search run on xAI's side: what it asked and what came back
            // are one record, and what came back is from outside.
            ("assistant", "backend_tool") => items.push(
                item(Author::World, "tool_result", text)
                    .title(&recorded.name)
                    .shown(),
            ),
            ("tool", _) => items.push(result_item(
                &recorded.name,
                &recorded.about,
                text.to_string(),
            )),
            // What this reader does not know: nobody here vouches for it.
            (_, kind) => items.push(item(Author::Unknown, "other", text).label(kind)),
        }
        for made in &mut items[from..] {
            made.sealed |= recorded.sealed;
        }
    }
    if let Some(listed) = tools.take() {
        items.extend(listed.iter().map(tool_item));
    }
    Account {
        agent: "grok".into(),
        version: None,
        evidence: Evidence::Recorded,
        // No tool definitions in the folder (an older Grok Build): the
        // account lacks them, and says so before it says nothing checks it.
        why: Some(if record.tools.is_some() {
            "no-digest"
        } else {
            "no-tools"
        }),
        requests: 0,
        request: 0,
        at: String::new(),
        model: String::new(),
        input_tokens: None,
        items,
    }
}

// ---- pi ------------------------------------------------------------------------

/// A pi session's branch, as an account.
pub fn of_pi(record: &pi::Record, relayed: &Relayed) -> Account {
    let mut items: Vec<Item> = Vec::new();
    let answer_from = record.items.len() - record.answer;
    let mut answer_at = None;
    for (at, recorded) in record.items.iter().enumerate() {
        if at == answer_from && record.answer > 0 {
            answer_at = Some(items.len());
        }
        let text = recorded.text.as_str();
        match (recorded.role.as_str(), recorded.kind.as_str()) {
            // The skills it lists are what is installed for it; the other
            // sections are its own words.
            ("system", "section") if recorded.name == "skills" => {
                items.push(item(Author::Installed, "skills", text).label("sections.skills"));
            }
            ("system", "section") => items.push(
                item(Author::Agent, "system_prompt", text)
                    .label(format!("sections.{}", recorded.name)),
            ),
            ("system", "tool") => {
                let tool: Value = serde_json::from_str(text).unwrap_or_default();
                items.push(tool_item(&tool));
            }
            // What came in as the user's: the page's or this device's, block
            // by block as the device saw them.
            ("user", "message") => from_page_joined(text, relayed, &mut items),
            ("user", _) => items.push(
                item(Author::You, "attachment", text)
                    .title(&recorded.name)
                    .shown(),
            ),
            ("assistant", "message") => items.push(item(Author::Model, "reply", text).shown()),
            ("assistant", "thinking") => {
                items.push(item(Author::Model, "thinking", text).shown());
            }
            ("assistant", "tool_call") => {
                let (_, short, server) = tool_owner(&recorded.name);
                let title = if short.is_empty() {
                    recorded.name.clone()
                } else {
                    short
                };
                items.push(
                    item(Author::Model, "tool_call", text)
                        .title(title)
                        .detail(if server.is_empty() {
                            recorded.about.clone()
                        } else {
                            server
                        })
                        .shown(),
                );
            }
            ("tool", "tool_result") => items.push(result_item(
                &recorded.name,
                &recorded.about,
                text.to_string(),
            )),
            // A line replaced by an edit of the context, and what this
            // reader does not know: nobody here vouches for it.
            (_, kind) => items.push(item(Author::Unknown, "other", text).label(kind)),
        }
    }
    // The answer to the latest request: not in what the model counted.
    if let Some(from) = answer_at {
        for made in &mut items[from..] {
            made.answer = true;
        }
    }
    Account {
        agent: "pi".into(),
        version: None,
        evidence: Evidence::Recorded,
        why: Some("no-digest"),
        requests: 0,
        request: 0,
        at: String::new(),
        model: record.model.clone(),
        input_tokens: record.input_tokens.filter(|_| answer_at.is_some()),
        items,
    }
}

// ---- what passed through this device -------------------------------------------

/// The account of a conversation whose agent records nothing: what the page
/// and this device gave the agent, and what the agent showed.
pub fn of_relayed(agent: String, relayed: &Relayed) -> Account {
    let mut items: Vec<Item> = Vec::new();
    if let Some(offer) = &relayed.offer {
        if let Some(workspace) = &offer.workspace {
            device_text("mcp_instructions", workspace, &mut items);
        }
        if let Some(page) = &offer.page {
            items.push(item(Author::App, "mcp_instructions", page));
        }
        for tool in &offer.tools {
            let mut made = tool_item(tool);
            // Offered by this device's server: the page's, but for the one
            // the device adds itself.
            made.author = match made.title.as_str() {
                "read_document" => Author::Webacp,
                _ => Author::App,
            };
            items.push(made);
        }
    }
    for step in &relayed.steps {
        match step {
            Step::Said(Said::Person, text) => {
                items.push(item(Author::You, "message", text).shown())
            }
            Step::Said(Said::App, text) => items.push(item(Author::App, "app_context", text)),
            Step::Said(Said::Device(what), text) => wrote(*what, text, &mut items),
            Step::Attached(kind) => {
                items.push(
                    item(Author::You, "attachment", format!("[{kind}]"))
                        .title(kind)
                        .shown(),
                );
            }
            Step::Reply(text) => items.push(item(Author::Model, "reply", text).shown()),
            Step::Thought(text) => items.push(item(Author::Model, "thinking", text).shown()),
            Step::Tool {
                title,
                input,
                output,
            } => {
                items.push(item(Author::Model, "tool_call", input).title(title).shown());
                if !output.is_empty() {
                    items.push(
                        item(Author::World, "tool_result", output)
                            .title(title)
                            .shown(),
                    );
                }
            }
        }
    }
    Account {
        agent,
        version: None,
        evidence: Evidence::Relayed,
        why: Some("no-record"),
        requests: 0,
        request: 0,
        at: String::new(),
        model: String::new(),
        input_tokens: None,
        items,
    }
}
