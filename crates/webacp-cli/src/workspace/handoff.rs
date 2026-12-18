//! The conversation so far, as the next agent reads it: when a page goes
//! on with another agent (or the same one where it cannot reopen its own
//! session), the device puts the whole earlier conversation in front of
//! the first prompt: what the person said, what the agents said, and every
//! tool they ran with its input and output. The memory distiller reads the
//! same text.
//!
//! What an agent saw is what the ACP messages carried. Codex does not send
//! the output of its commands over ACP; its own session file has them, so
//! for Codex the device fills its turns from there (`~/.codex/sessions`).

use std::io::BufRead as _;
use std::path::{Path, PathBuf};

use serde_json::Value;

/// A tool's output is cut to this many characters (its start and end).
const OUTPUT_MAX: usize = 6_000;
/// The whole text, at most: older turns give way first (the first one stays).
pub const BUDGET: usize = 150_000;

#[derive(Debug, Default, Clone)]
pub struct Turn {
    pub agent: String,
    /// What the person said.
    pub prompt: String,
    /// What the page added to the prompt as context, not the person's
    /// words (blocks with `_meta.webacp.context`).
    pub context: String,
    pub steps: Vec<Step>,
}

impl Turn {
    /// Whether the turn began with a prompt (the person's, or only context).
    fn prompted(&self) -> bool {
        !self.prompt.is_empty() || !self.context.is_empty()
    }
}

#[derive(Debug, Clone)]
pub enum Step {
    Said(String),
    Ran {
        title: String,
        input: String,
        output: String,
        status: String,
    },
}

/// Handoff can use the turns before a read error. Memory upkeep needs an
/// accurate line count from the very same pass before moving its cursor.
fn read_turns(
    mut record: impl std::io::BufRead,
    from: usize,
    turns: &mut Vec<Turn>,
) -> std::io::Result<usize> {
    // Tool calls by id: (turn, step) to update.
    let mut tools: std::collections::HashMap<String, (usize, usize)> =
        std::collections::HashMap::new();
    let mut lines = 0;
    let mut line = String::new();
    loop {
        line.clear();
        if record.read_line(&mut line)? == 0 {
            return Ok(lines);
        }
        lines += 1;
        if lines <= from {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let msg = &entry["msg"];
        let agent = entry["agent"].as_str().unwrap_or_default();
        if entry["from"] == "page" && msg["method"] == "session/prompt" {
            turns.push(Turn {
                agent: agent.to_string(),
                prompt: prompt_text(msg, false),
                context: prompt_text(msg, true),
                steps: Vec::new(),
            });
            continue;
        }
        if msg["method"] != "session/update" {
            continue;
        }
        if turns.is_empty() {
            turns.push(Turn {
                agent: agent.to_string(),
                ..Turn::default()
            });
        }
        let at = turns.len() - 1;
        let u = &msg["params"]["update"];
        match u["sessionUpdate"].as_str().unwrap_or_default() {
            "agent_message_chunk" => {
                if let Some(text) = u.pointer("/content/text").and_then(Value::as_str) {
                    match turns[at].steps.last_mut() {
                        Some(Step::Said(said)) => said.push_str(text),
                        _ => turns[at].steps.push(Step::Said(text.to_string())),
                    }
                }
            }
            "tool_call" => {
                let id = u["toolCallId"].as_str().unwrap_or_default().to_string();
                turns[at].steps.push(Step::Ran {
                    title: String::new(),
                    input: String::new(),
                    output: String::new(),
                    status: String::new(),
                });
                tools.insert(id, (at, turns[at].steps.len() - 1));
                apply_tool(turns, &tools, u);
            }
            "tool_call_update" => apply_tool(turns, &tools, u),
            _ => {}
        }
    }
}

fn apply_tool(
    turns: &mut [Turn],
    tools: &std::collections::HashMap<String, (usize, usize)>,
    u: &Value,
) {
    let Some(&(t, s)) = u["toolCallId"].as_str().and_then(|id| tools.get(id)) else {
        return;
    };
    let Some(Step::Ran {
        title,
        input,
        output,
        status,
    }) = turns.get_mut(t).and_then(|turn| turn.steps.get_mut(s))
    else {
        return;
    };
    if let Some(new) = u["title"].as_str().filter(|t| !t.is_empty()) {
        *title = new.to_string();
    }
    if let Some(new) = u["status"].as_str() {
        *status = new.to_string();
    }
    if let Some(raw) = u.get("rawInput").filter(|v| !v.is_null()) {
        *input = match raw.get("command").and_then(Value::as_str) {
            Some(command) => command.to_string(),
            None => compact(raw),
        };
    }
    let from_content = content_text(&u["content"]);
    if let Some(raw) = u.get("rawOutput").filter(|v| !v.is_null()) {
        *output = raw
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| compact(raw));
    } else if !from_content.is_empty() && !status.is_empty() {
        *output = from_content;
    }
}

/// The text of a tool call's content: text blocks, and diffs as the new text.
fn content_text(content: &Value) -> String {
    let mut out = Vec::new();
    for item in content.as_array().into_iter().flatten() {
        match item["type"].as_str() {
            Some("content") => {
                if let Some(text) = item.pointer("/content/text").and_then(Value::as_str) {
                    out.push(strip_fence(text).to_string());
                }
            }
            Some("diff") => out.push(format!(
                "(wrote {})\n{}",
                item["path"].as_str().unwrap_or("a file"),
                item["newText"].as_str().unwrap_or_default()
            )),
            _ => {}
        }
    }
    out.join("\n")
}

fn strip_fence(text: &str) -> &str {
    let t = text.trim();
    match t.strip_prefix("```") {
        Some(rest) => rest
            .split_once('\n')
            .map(|(_, body)| body)
            .unwrap_or(rest)
            .trim_end_matches("```")
            .trim_end(),
        None => text,
    }
}

fn compact(value: &Value) -> String {
    let text = value.to_string();
    cut(&text, 2_000)
}

/// The text of a prompt's blocks: the person's words, or (`context`) what
/// the page marked as its own context.
fn prompt_text(msg: &Value, context: bool) -> String {
    let mut parts = Vec::new();
    for block in msg
        .pointer("/params/prompt")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| super::record::is_context(block) == context)
    {
        match block["type"].as_str() {
            Some("text") => parts.push(block["text"].as_str().unwrap_or_default().to_string()),
            Some("resource") => parts.push(format!(
                "(attached {})\n{}",
                block
                    .pointer("/resource/uri")
                    .and_then(Value::as_str)
                    .unwrap_or("a file"),
                cut(
                    block
                        .pointer("/resource/text")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    OUTPUT_MAX
                )
            )),
            Some(other) => parts.push(format!("(attached an {other})")),
            None => {}
        }
    }
    parts.join("\n\n")
}

/// `text` cut to about `max` characters, keeping its start and its end.
pub fn cut(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max * 2 / 3).collect();
    let tail: String = text.chars().skip(count - max / 4).collect();
    format!(
        "{head}\n… [{} characters left out] …\n{tail}",
        count - head.chars().count() - tail.chars().count()
    )
}

// ---- Codex's own session file -------------------------------------------------

/// Codex's turns of `session`, from its own session file: what it said and
/// each tool call with its output (which its ACP messages leave out).
pub fn codex_native(session: &str) -> Option<Vec<Vec<Step>>> {
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| crate::device::home::home_dir().map(|h| h.join(".codex")))?;
    let file = find_file(&home.join("sessions"), &format!("-{session}.jsonl"), 4)?;
    let reader = std::io::BufReader::new(std::fs::File::open(file).ok()?);
    let mut turns: Vec<Vec<Step>> = Vec::new();
    let mut calls: std::collections::HashMap<String, (usize, usize)> =
        std::collections::HashMap::new();
    for line in reader.lines().map_while(Result::ok) {
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let payload = &record["payload"];
        let kind = payload["type"].as_str().unwrap_or_default();
        if record["type"] == "event_msg" && kind == "task_started" {
            turns.push(Vec::new());
            continue;
        }
        if record["type"] != "response_item" {
            continue;
        }
        let Some(turn) = turns.last_mut() else {
            continue;
        };
        match kind {
            "message" if payload["role"] == "assistant" => {
                let text: Vec<&str> = payload["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c["text"].as_str())
                    .collect();
                if !text.is_empty() {
                    turn.push(Step::Said(text.join("")));
                }
            }
            "custom_tool_call" | "function_call" => {
                let input = payload["input"]
                    .as_str()
                    .or(payload["arguments"].as_str())
                    .unwrap_or_default()
                    .to_string();
                turn.push(Step::Ran {
                    title: payload["name"].as_str().unwrap_or("tool").to_string(),
                    input,
                    output: String::new(),
                    status: "completed".into(),
                });
                if let Some(id) = payload["call_id"].as_str() {
                    calls.insert(
                        id.to_string(),
                        (turns.len() - 1, turns.last().map_or(0, |t| t.len() - 1)),
                    );
                }
            }
            "custom_tool_call_output" | "function_call_output" => {
                let Some(&(t, s)) = payload["call_id"].as_str().and_then(|id| calls.get(id)) else {
                    continue;
                };
                let output = match &payload["output"] {
                    Value::String(text) => text.clone(),
                    Value::Array(items) => items
                        .iter()
                        .filter_map(|i| i["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n"),
                    other => other
                        .get("content")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| other.to_string()),
                };
                if let Some(Step::Ran { output: slot, .. }) =
                    turns.get_mut(t).and_then(|turn| turn.get_mut(s))
                {
                    *slot = output;
                }
            }
            _ => {}
        }
    }
    Some(turns)
}

/// The first file under `dir` (at most `depth` levels down) whose name
/// ends with `suffix`.
pub(crate) fn find_file(dir: &Path, suffix: &str, depth: usize) -> Option<PathBuf> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .collect();
    // Newest first: session folders are dated.
    entries.sort_by_key(|e| std::cmp::Reverse(e.file_name()));
    for entry in entries {
        let path = entry.path();
        if path.is_dir() {
            if depth > 0
                && let Some(found) = find_file(&path, suffix, depth - 1)
            {
                return Some(found);
            }
        } else if entry.file_name().to_string_lossy().ends_with(suffix) {
            return Some(path);
        }
    }
    None
}

pub struct SessionTurns {
    pub file: PathBuf,
    pub lines: Option<usize>,
    pub turns: Vec<Turn>,
}

/// The turns of one recorded session, complete where the agent's own
/// session file has more than its ACP messages carried.
pub fn session_turns(conversations: &Path, entry: &Value, from: usize) -> SessionTurns {
    let session = entry["sessionId"].as_str().unwrap_or_default();
    let file = entry["file"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| super::record::session_file(session));
    let file = conversations.join(file);
    let mut turns = Vec::new();
    let lines = std::fs::File::open(&file)
        .and_then(|f| {
            read_turns(
                std::io::BufReader::with_capacity(64 * 1024, f),
                from,
                &mut turns,
            )
        })
        .ok();
    let prompted = turns.iter().filter(|t| t.prompted()).count();
    if prompted > 0
        && entry["agent"] == "codex"
        && let Some(native) = codex_native(session)
    {
        // Codex's turns line up with the prompts, in order; the record may
        // start later (`from`), so match from the end.
        if native.len() >= prompted {
            let skip = native.len() - prompted;
            let mut native = native.into_iter().skip(skip);
            for turn in turns.iter_mut().filter(|t| t.prompted()) {
                if let Some(steps) = native.next().filter(|s| !s.is_empty()) {
                    turn.steps = steps;
                }
            }
        }
    }
    SessionTurns { file, lines, turns }
}

/// The turns as text for an agent, within [`BUDGET`]: the first turn and
/// as many of the latest as fit; each tool output cut to [`OUTPUT_MAX`].
pub fn render(turns: &[Turn], record_note: &str) -> String {
    let blocks: Vec<String> = turns.iter().map(render_turn).collect();
    let total: usize = blocks.iter().map(String::len).sum();
    if total <= BUDGET {
        return blocks.concat();
    }
    let mut kept_tail = Vec::new();
    let mut used = blocks.first().map_or(0, String::len);
    for block in blocks.iter().skip(1).rev() {
        if used + block.len() > BUDGET {
            break;
        }
        used += block.len();
        kept_tail.push(block.clone());
    }
    kept_tail.reverse();
    let left_out = blocks.len() - 1 - kept_tail.len();
    let mut out = blocks.first().cloned().unwrap_or_default();
    out.push_str(&format!("\n<left-out turns=\"{left_out}\">These turns are left out here for length; {record_note}</left-out>\n"));
    out.push_str(&kept_tail.concat());
    out
}

fn render_turn(turn: &Turn) -> String {
    let mut out = String::from("<turn>\n");
    if !turn.context.is_empty() {
        out.push_str(&format!(
            "<context from=\"app\">\n{}\n</context>\n",
            cut(turn.context.trim(), OUTPUT_MAX)
        ));
    }
    if !turn.prompt.is_empty() {
        out.push_str(&format!("<person>\n{}\n</person>\n", turn.prompt.trim()));
    }
    for step in &turn.steps {
        match step {
            Step::Said(text) if !text.trim().is_empty() => out.push_str(&format!(
                "<agent name=\"{}\">\n{}\n</agent>\n",
                turn.agent,
                text.trim()
            )),
            Step::Said(_) => {}
            Step::Ran {
                title,
                input,
                output,
                status,
            } => {
                out.push_str(&format!(
                    "<tool agent=\"{}\" title=\"{}\" status=\"{}\">\n",
                    turn.agent,
                    title.replace('"', "'"),
                    status
                ));
                if !input.is_empty() && input != title {
                    out.push_str(&format!("<input>\n{}\n</input>\n", cut(input, OUTPUT_MAX)));
                }
                if !output.is_empty() {
                    out.push_str(&format!(
                        "<output>\n{}\n</output>\n",
                        cut(output.trim_end(), OUTPUT_MAX)
                    ));
                }
                out.push_str("</tool>\n");
            }
        }
    }
    out.push_str("</turn>\n");
    out
}

/// What the device puts in front of the first prompt of a session that
/// goes on from `segments` (oldest first): the conversation so far.
pub fn handoff_text(conversations: &Path, segments: &[Value]) -> Option<String> {
    let turns: Vec<Turn> = segments
        .iter()
        .flat_map(|entry| session_turns(conversations, entry, 0).turns)
        .collect();
    if turns.is_empty() {
        return None;
    }
    let files: Vec<String> = segments
        .iter()
        .filter_map(|e| {
            e["file"]
                .as_str()
                .map(|f| format!(".webacp/conversations/{f}"))
        })
        .collect();
    let agents: Vec<String> = {
        let mut seen = Vec::new();
        for t in &turns {
            if !t.agent.is_empty() && !seen.contains(&t.agent) {
                seen.push(t.agent.clone());
            }
        }
        seen
    };
    let note = format!("the full record is in {}", files.join(", "));
    Some(format!(
        "<earlier-conversation agents=\"{}\">\n\
         This conversation started earlier in this app's folder ({}). Here it is as it happened: what the person said, \
         what was answered, and each tool run with its input and output (<context from=\"app\"> is what the app added to a \
         prompt, not the person's words). You take it over now: go on from where it ended, \
         as if you had been there; do not redo what was done, and do not mention this handover unless asked.\n\n{}</earlier-conversation>",
        agents.join(", "),
        note,
        render(&turns, &note)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(from: &str, msg: Value) -> String {
        json!({ "t": 1, "from": from, "agent": "claude", "msg": msg }).to_string()
    }

    fn update(u: Value) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s", "update": u } })
    }

    #[test]
    fn memory_counts_the_lines_it_read_and_never_advances_past_invalid_utf8() {
        let prompt = line(
            "page",
            json!({"method":"session/prompt", "params":{"prompt":[{"type":"text","text":"next"}]}}),
        );
        let data = format!("{prompt}\r\n\nbad JSON\n{prompt}");
        let mut turns = Vec::new();
        assert_eq!(read_turns(data.as_bytes(), 1, &mut turns).unwrap(), 4);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].prompt, "next");

        // A handoff can still use the valid prefix. Even a malformed
        // byte before the cursor prevents publishing a new line count.
        let mut bytes = data.into_bytes();
        bytes.extend_from_slice(b"\n\xff\n");
        for from in [1, 5] {
            turns.clear();
            let err = read_turns(&bytes[..], from, &mut turns).unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
            assert_eq!(turns.len(), usize::from(from == 1));
        }
    }

    #[test]
    fn a_record_becomes_turns_with_tool_input_and_output() {
        let dir = std::env::temp_dir().join(format!("webacp-handoff-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let record = dir.join("s.jsonl");
        let lines = [
            line(
                "page",
                json!({ "method": "session/prompt", "params": { "prompt": [{ "type": "text", "text": "Track my books" }] } }),
            ),
            line(
                "agent",
                update(
                    json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Terminal", "rawInput": { "command": "sqlite3 a.db 'select 1'" } }),
                ),
            ),
            line(
                "agent",
                update(
                    json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "title": "sqlite3 a.db", "status": "completed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "```console\n1|Dune\n```" } }] }),
                ),
            ),
            line(
                "agent",
                update(
                    json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Done: " } }),
                ),
            ),
            line(
                "agent",
                update(
                    json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Dune is in." } }),
                ),
            ),
            line(
                "agent",
                json!({ "id": 2, "result": { "stopReason": "end_turn" } }),
            ),
        ];
        std::fs::write(&record, lines.join("\n")).unwrap();
        let turns = session_turns(&dir, &json!({"sessionId":"s"}), 0).turns;
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].prompt, "Track my books");
        let Step::Ran {
            title,
            input,
            output,
            status,
        } = &turns[0].steps[0]
        else {
            panic!("{:?}", turns[0].steps)
        };
        assert_eq!(
            (
                title.as_str(),
                input.as_str(),
                output.as_str(),
                status.as_str()
            ),
            (
                "sqlite3 a.db",
                "sqlite3 a.db 'select 1'",
                "1|Dune",
                "completed"
            )
        );
        assert!(matches!(&turns[0].steps[1], Step::Said(s) if s == "Done: Dune is in."));

        let text = handoff_text(
            &dir,
            &[json!({ "sessionId": "s", "agent": "claude", "file": "s.jsonl" })],
        )
        .unwrap();
        assert!(
            text.contains("<person>\nTrack my books\n</person>"),
            "{text}"
        );
        assert!(text.contains("<output>\n1|Dune\n</output>"), "{text}");
        assert!(text.contains(".webacp/conversations/s.jsonl"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn long_conversations_keep_the_first_and_the_latest_turns() {
        let turns: Vec<Turn> = (0..400)
            .map(|i| Turn {
                agent: "claude".into(),
                prompt: format!("question {i}"),
                context: String::new(),
                steps: vec![Step::Said("x".repeat(1_000))],
            })
            .collect();
        let text = render(&turns, "see the record");
        assert!(text.len() <= BUDGET + 2_000, "{}", text.len());
        assert!(text.contains("question 0\n") && text.contains("question 399\n"));
        assert!(!text.contains("question 1\n"));
        assert!(text.contains("<left-out turns="));
    }

    #[test]
    fn outputs_are_cut_in_the_middle() {
        let long = format!("start{}end", "x".repeat(20_000));
        let short = cut(&long, 600);
        assert!(
            short.starts_with("start")
                && short.ends_with("end")
                && short.contains("characters left out")
        );
    }

    #[test]
    fn codex_turns_come_from_its_session_file() {
        let home = std::env::temp_dir().join(format!("webacp-codex-{}", std::process::id()));
        let day = home.join("sessions/2026/12/07");
        std::fs::create_dir_all(&day).unwrap();
        let records = [
            json!({ "type": "session_meta", "payload": {} }),
            json!({ "type": "event_msg", "payload": { "type": "task_started" } }),
            json!({ "type": "response_item", "payload": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "# AGENTS.md instructions" }] } }),
            json!({ "type": "response_item", "payload": { "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "Checking." }] } }),
            json!({ "type": "response_item", "payload": { "type": "custom_tool_call", "name": "exec", "call_id": "c1", "input": "sqlite3 a.db 'select *'" } }),
            json!({ "type": "response_item", "payload": { "type": "custom_tool_call_output", "call_id": "c1", "output": [{ "type": "input_text", "text": "1|Dune" }] } }),
            json!({ "type": "event_msg", "payload": { "type": "task_complete" } }),
        ];
        let text: Vec<String> = records.iter().map(Value::to_string).collect();
        std::fs::write(
            day.join("rollout-2026-12-07T15-46-48-abc-123.jsonl"),
            text.join("\n"),
        )
        .unwrap();
        // SAFETY: tests in this module do not read CODEX_HOME concurrently.
        unsafe { std::env::set_var("CODEX_HOME", &home) };
        let turns = codex_native("abc-123").unwrap();
        unsafe { std::env::remove_var("CODEX_HOME") };
        assert_eq!(turns.len(), 1);
        assert!(matches!(&turns[0][0], Step::Said(s) if s == "Checking."));
        assert!(
            matches!(&turns[0][1], Step::Ran { input, output, .. } if input == "sqlite3 a.db 'select *'" && output == "1|Dune")
        );
        std::fs::remove_dir_all(&home).unwrap();
    }
}
