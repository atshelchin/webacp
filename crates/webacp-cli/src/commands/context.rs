//! `webacp context <session>`: what an agent recorded having given the model
//! in a conversation, read from the agent's own session file on this computer.

use std::path::PathBuf;

use serde_json::{Value, json};

use crate::context::claude::{self, Check, Session};
use crate::context::codex::{self, Rollout};

pub fn context(session: String, request: Option<usize>, as_json: bool) -> anyhow::Result<()> {
    // A path names the file itself; otherwise it is a session id.
    let given = PathBuf::from(&session);
    let named = given.is_file().then_some(given);
    let is_codex = |file: &PathBuf| {
        file.file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with("rollout-"))
    };
    match named {
        Some(file) if is_codex(&file) => codex_report(file, as_json),
        Some(file) => claude_report(file, request, as_json),
        None => {
            if let Some(file) = claude::locate(&session) {
                claude_report(file, request, as_json)
            } else if let Some(file) = codex::locate(&session) {
                codex_report(file, as_json)
            } else {
                anyhow::bail!(
                    "no Claude Code or Codex session file for {session} on this computer \
                     (other agents do not record what they send)"
                )
            }
        }
    }
}

/// What a page that may read everything is answered for a conversation of
/// the app whose folder is `app`; `sources`: its standing sources, and
/// `review`: mark them (`all`, or a source's key) as looked at.
#[allow(clippy::too_many_arguments)]
pub fn for_app(
    home: &crate::device::home::Home,
    app: PathBuf,
    session: String,
    request: Option<usize>,
    item: Option<u64>,
    sources: bool,
    review: Option<String>,
    subagent: Option<String>,
) -> anyhow::Result<()> {
    use crate::context::api::{self, Asker, Refused};
    let asker = Asker {
        full: true,
        home: home.dir(),
        by: "cli",
    };
    let mut params = json!({ "sessionId": session });
    if let Some(request) = request {
        params["request"] = json!(request);
    }
    if let Some(subagent) = subagent {
        params["subagent"] = json!(subagent);
    }
    let answer = if let Some(which) = review {
        if which == "all" {
            params["all"] = json!(true);
        } else {
            // As it is now: the command reads it and marks it in one go.
            let now = api::source(
                &app,
                &{
                    let mut asks = params.clone();
                    asks["key"] = json!(which);
                    asks
                },
                &asker,
            );
            let fingerprint = match now {
                Ok(now) => now["fingerprint"].clone(),
                Err(Refused::Invalid(why) | Refused::Denied(why)) => anyhow::bail!("{why}"),
            };
            params["sources"] = json!([{ "key": which, "fingerprint": fingerprint }]);
        }
        api::review(&app, &params, &asker)
    } else if sources {
        api::sources(&app, &params, &asker)
    } else if let Some(id) = item {
        params["id"] = json!(id);
        api::item(&app, &params, &asker)
    } else {
        api::summary(&app, &params, &asker)
    };
    match answer {
        Ok(answer) => println!("{}", serde_json::to_string_pretty(&answer)?),
        Err(Refused::Invalid(why) | Refused::Denied(why)) => anyhow::bail!("{why}"),
    }
    Ok(())
}

fn size(bytes: usize) -> String {
    match bytes {
        0..1_000 => format!("{bytes} B"),
        1_000..1_000_000 => format!("{:.1} KB", bytes as f64 / 1e3),
        _ => format!("{:.1} MB", bytes as f64 / 1e6),
    }
}

fn check_text(check: &Check) -> String {
    match check {
        Check::Verified => "verified".into(),
        Check::Mismatch => "digest differs".into(),
        Check::Incomplete { missing } => format!("{missing} messages missing"),
        Check::NoShape => "system prompt and tools missing".into(),
    }
}

/// One line for a part of a request: its size and how it starts.
fn outline(what: &str, value: &Value) -> String {
    let text = match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    let start: String = text
        .chars()
        .take(72)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    format!("  {what:<22} {:>10}  {start}", size(text.len()))
}

fn claude_report(file: PathBuf, request: Option<usize>, as_json: bool) -> anyhow::Result<()> {
    let session = Session::read(&file)?;
    if let Some(number) = request {
        let index = number.checked_sub(1).filter(|index| *index < session.len());
        let Some(request) = index.and_then(|index| session.request(index)) else {
            anyhow::bail!("this session has requests 1 to {}", session.len());
        };
        if as_json {
            let body = json!({
                "id": request.id, "at": request.at, "source": request.source,
                "model": request.model, "check": check_text(&request.check),
                "system": request.system, "tools": request.tools,
                "messages": request.messages.iter().map(|m| m.as_deref().cloned()).collect::<Vec<_>>(),
            });
            println!("{}", serde_json::to_string_pretty(&body)?);
            return Ok(());
        }
        println!(
            "request {number}: {} · {} · {} · {}",
            request.at,
            request.source,
            request.model,
            check_text(&request.check)
        );
        for block in &request.system {
            println!("{}", outline("system", &block["text"]));
        }
        for tool in &request.tools {
            let name = tool["name"].as_str().unwrap_or("?");
            println!("{}", outline(&format!("tool {name}"), tool));
        }
        for message in &request.messages {
            let Some(message) = message else {
                println!("  (a message that is not in the file)");
                continue;
            };
            let role = message["role"].as_str().unwrap_or("?");
            match &message["content"] {
                Value::Array(blocks) => {
                    for block in blocks {
                        let kind = block["type"].as_str().unwrap_or("?");
                        let shown = match kind {
                            "text" => &block["text"],
                            "thinking" => &block["thinking"],
                            "tool_result" => &block["content"],
                            _ => block,
                        };
                        println!("{}", outline(&format!("{role} {kind}"), shown));
                    }
                }
                other => println!("{}", outline(&format!("{role} text"), other)),
            }
        }
        return Ok(());
    }
    let mut files = vec![file.clone()];
    files.extend(
        claude::subagents(&file)
            .into_iter()
            .map(|started| started.file),
    );
    let mut report = Vec::new();
    for file in &files {
        let other = if *file == session.file {
            None
        } else {
            Some(Session::read(file)?)
        };
        let session = other.as_ref().unwrap_or(&session);
        let requests: Vec<_> = (0..session.len())
            .filter_map(|index| session.request(index))
            .collect();
        let verified = requests
            .iter()
            .filter(|r| r.check == Check::Verified)
            .count();
        if as_json {
            report.push(json!({
                "file": file, "version": session.version, "brokenLines": session.broken,
                "requests": requests.iter().map(|r| json!({
                    "id": r.id, "at": r.at, "source": r.source, "model": r.model,
                    "system": r.system.len(), "tools": r.tools.len(),
                    "messages": r.messages.len(), "bytes": r.bytes, "check": check_text(&r.check),
                })).collect::<Vec<_>>(),
            }));
            continue;
        }
        println!(
            "Claude Code {} · {}",
            session.version.as_deref().unwrap_or("?"),
            crate::ui::tilde(file)
        );
        println!(
            "{} requests, {verified} verified against Claude Code's own digest{}",
            requests.len(),
            match session.broken {
                0 => String::new(),
                broken => format!(" · {broken} lines could not be read"),
            }
        );
        for (i, r) in requests.iter().enumerate() {
            println!(
                "  {:>3}  {}  {:<24} {:<18} {:>3} tools {:>4} messages {:>10}  {}",
                i + 1,
                r.at.get(11..19).unwrap_or(&r.at),
                r.source,
                r.model,
                r.tools.len(),
                r.messages.len(),
                size(r.bytes),
                check_text(&r.check)
            );
        }
        println!();
    }
    if as_json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    }
    Ok(())
}

fn codex_report(file: PathBuf, as_json: bool) -> anyhow::Result<()> {
    let rollout = Rollout::read(&file)?;
    if as_json {
        let items: Vec<Value> = rollout
            .items
            .iter()
            .map(|item| {
                json!({
                    "role": item.role, "kind": item.kind, "tags": item.tags,
                    "sealed": item.sealed, "text": item.text,
                })
            })
            .collect();
        let report = json!({ "file": file, "version": rollout.version, "brokenLines": rollout.broken, "items": items });
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }
    println!(
        "Codex {} · {}",
        rollout.version.as_deref().unwrap_or("?"),
        crate::ui::tilde(&file)
    );
    println!(
        "{} items, as Codex recorded them (it keeps no digest to check them against)",
        rollout.items.len()
    );
    for item in &rollout.items {
        // Codex tags what it does not classify `unknown`: the kind says more.
        let what = match item.tags.first().filter(|tag| *tag != "unknown") {
            Some(tag) => format!("{} {tag}", item.role),
            None => format!("{} {}", item.role, item.kind),
        };
        println!("{}", outline(&what, &Value::String(item.text.clone())));
    }
    Ok(())
}
