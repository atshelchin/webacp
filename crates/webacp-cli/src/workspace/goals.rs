//! The goal loop as a page sees it (`docs/DESIGN.md` §12): the goals in an
//! app folder with their progress, the steps waiting on the person, the
//! rechecks due, and the proposals waiting for the person's answer. The
//! files are the agents' and the person's; the device only reads them, and
//! writes the person's answer on a proposal (applying it is an agent's work,
//! in a conversation).

use std::path::Path;

use serde_json::{Value, json};

/// The `Key: value` lines at the top of a goal or proposal file (before
/// its first `##`), and its `# title`.
fn head(text: &str) -> (String, Vec<(String, String)>) {
    let mut title = String::new();
    let mut fields = Vec::new();
    for line in text.lines() {
        if line.starts_with("## ") {
            break;
        }
        if let Some(t) = line.strip_prefix("# ") {
            if title.is_empty() {
                title = t.trim().to_string();
            }
        } else if let Some((key, value)) = line.split_once(':')
            && !key.is_empty()
            && key.len() <= 24
            && !key.contains('|')
            && !key.starts_with(['-', '*', ' '])
        {
            fields.push((key.trim().to_lowercase(), value.trim().to_string()));
        }
    }
    (title, fields)
}

fn field<'a>(fields: &'a [(String, String)], key: &str) -> Option<&'a str> {
    fields
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
}

/// The `Key: value` lines of the section `## <name>`.
fn section_fields(text: &str, name: &str) -> Vec<(String, String)> {
    let mut inside = false;
    let mut out = Vec::new();
    for line in text.lines() {
        if let Some(heading) = line.strip_prefix("## ") {
            inside = heading.trim().eq_ignore_ascii_case(name);
            continue;
        }
        if inside
            && let Some((key, value)) = line.split_once(':')
            && !key.is_empty()
            && key.len() <= 24
            && !key.starts_with(['-', '*', '|'])
        {
            out.push((key.trim().to_lowercase(), value.trim().to_string()));
        }
    }
    out
}

/// The rows of the table under `## Plan`: (step, who, state, evidence).
fn plan(text: &str) -> Vec<[String; 4]> {
    let mut rows = Vec::new();
    let mut in_plan = false;
    let mut columns: Option<[usize; 4]> = None;
    for line in text.lines() {
        if let Some(heading) = line.strip_prefix("## ") {
            in_plan = heading.trim().eq_ignore_ascii_case("plan");
            columns = None;
            continue;
        }
        let line = line.trim();
        if !in_plan || !line.starts_with('|') {
            continue;
        }
        let cells: Vec<String> = line
            .trim_matches('|')
            .split('|')
            .map(|c| c.trim().to_string())
            .collect();
        if cells
            .iter()
            .all(|c| c.chars().all(|ch| matches!(ch, '-' | ':' | ' ')))
        {
            continue; // the separator row
        }
        match columns {
            None => {
                let at = |name: &str| {
                    cells
                        .iter()
                        .position(|c| c.to_lowercase().starts_with(name))
                };
                columns = Some([
                    at("step").unwrap_or(1),
                    at("who").unwrap_or(2),
                    at("state").unwrap_or(3),
                    at("evidence").unwrap_or(4),
                ]);
            }
            Some(cols) => rows.push(cols.map(|i| cells.get(i).cloned().unwrap_or_default())),
        }
    }
    rows
}

/// `_webacp/goals {today?}` → `{goals}`: each goal with its status, what
/// "done" is, its steps (counted by state), the steps waiting on the person,
/// the claims to verify, and its recheck (`due` when its date is `today` or
/// earlier; `today` is the page's date, `YYYY-MM-DD`).
pub fn list(dir: &Path, params: &Value) -> Value {
    let today = params
        .get("today")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| crate::ui::date(crate::home::now_ms()));
    let mut goals = Vec::new();
    let mut files: Vec<_> = std::fs::read_dir(dir.join("goals"))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|e| e.path())
        .collect();
    files.sort();
    for path in files {
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        if !name.ends_with(".md")
            || name.eq_ignore_ascii_case("README.md")
            || name.eq_ignore_ascii_case("PROBLEMS.md")
        {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let (title, fields) = head(&text);
        let rows = plan(&text);
        let profile = section_fields(&text, "profile");
        let state_is = |row: &[String; 4], s: &str| row[2].to_lowercase().contains(s);
        let recheck = field(&fields, "recheck").map(|r| {
            let date: String = r.chars().take(10).collect();
            json!({ "text": r, "date": date, "due": date.len() == 10 && date <= today })
        });
        goals.push(json!({
            "file": name,
            "title": if title.is_empty() { name.trim_end_matches(".md").to_string() } else { title },
            "status": field(&fields, "status"),
            "doneWhen": field(&fields, "done when"),
            "kind": field(&profile, "kind"),
            "feedback": field(&profile, "feedback"),
            "steps": {
                "total": rows.len(),
                "verified": rows.iter().filter(|r| state_is(r, "verified")).count(),
                "selfReported": rows.iter().filter(|r| state_is(r, "self-reported")).count(),
            },
            "waiting": rows.iter().filter(|r| state_is(r, "waiting on person")).map(|r| r[0].clone()).collect::<Vec<_>>(),
            "toVerify": rows.iter().filter(|r| state_is(r, "self-reported") || state_is(r, "to verify")).map(|r| r[0].clone()).collect::<Vec<_>>(),
            "recheck": recheck,
        }));
    }
    json!({ "goals": goals })
}

/// `_webacp/proposals` → `{proposals}`: each one's title, status, date and
/// what it changes and why; open ones first.
pub fn proposals(dir: &Path) -> Value {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir.join("proposals"))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
    {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".md") || name.eq_ignore_ascii_case("README.md") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(entry.path()) else {
            continue;
        };
        let (title, fields) = head(&text);
        let status = field(&fields, "status")
            .unwrap_or("open")
            .split_whitespace()
            .next()
            .unwrap_or("open")
            .to_lowercase();
        out.push(json!({
            "file": name,
            "title": title,
            "status": status,
            "date": field(&fields, "date"),
            "changes": field(&fields, "changes"),
            "why": field(&fields, "why"),
            "evidence": field(&fields, "evidence"),
            "note": field(&fields, "note"),
            "text": text,
        }));
    }
    out.sort_by_key(|p| {
        (
            p["status"] != "open",
            std::cmp::Reverse(p["date"].as_str().unwrap_or("").to_string()),
        )
    });
    json!({ "proposals": out })
}

/// `_webacp/proposals/answer {file, answer: "approved"|"declined", note?}`:
/// the person's answer on an open proposal, written into its Status line.
/// An agent applies an approved one in the next conversation.
pub fn answer(dir: &Path, params: &Value) -> Result<Value, String> {
    let file = params
        .get("file")
        .and_then(Value::as_str)
        .ok_or("`file` is required")?;
    if file.contains(['/', '\\'])
        || file.starts_with('.')
        || !file.ends_with(".md")
        || file.eq_ignore_ascii_case("README.md")
    {
        return Err(format!("{file:?} is not a proposal"));
    }
    let answer = params
        .get("answer")
        .and_then(Value::as_str)
        .ok_or("`answer` is required")?;
    if !matches!(answer, "approved" | "declined") {
        return Err("`answer` is approved or declined".into());
    }
    let path = dir.join("proposals").join(file);
    let text = std::fs::read_to_string(&path).map_err(|_| format!("No proposal {file:?}"))?;
    let (_, fields) = head(&text);
    let status = field(&fields, "status").unwrap_or("open").to_lowercase();
    if !status.starts_with("open") {
        return Err(format!("This proposal is {status}, not open"));
    }
    let note = params
        .get("note")
        .and_then(Value::as_str)
        .map(|n| n.replace('\n', " "))
        .filter(|n| !n.trim().is_empty());
    let date = crate::ui::date(crate::home::now_ms());
    let mut done = false;
    let mut lines: Vec<String> = Vec::new();
    for line in text.lines() {
        if !done && line.to_lowercase().starts_with("status:") {
            lines.push(format!("Status: {answer} ({date}, by the person)"));
            if let Some(note) = &note {
                lines.push(format!("Note: {note}"));
            }
            done = true;
        } else {
            lines.push(line.to_string());
        }
    }
    if !done {
        // No Status line: put it under the title.
        let at = lines
            .iter()
            .position(|l| l.starts_with("# "))
            .map_or(0, |i| i + 1);
        lines.insert(at, format!("Status: {answer} ({date}, by the person)"));
    }
    let temp = path.with_extension("md.tmp");
    std::fs::write(&temp, lines.join("\n") + "\n")
        .and_then(|()| std::fs::rename(&temp, &path))
        .map_err(|e| format!("Could not write {file}: {e}"))?;
    Ok(json!({ "file": file, "status": answer }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("webacp-goals-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("goals")).unwrap();
        std::fs::create_dir_all(dir.join("proposals")).unwrap();
        dir
    }

    #[test]
    fn goals_show_progress_waiting_steps_and_rechecks() {
        let dir = folder("list");
        std::fs::write(dir.join("goals/README.md"), "# Goals\nStatus: not a goal\n").unwrap();
        std::fs::write(
            dir.join("goals/PROBLEMS.md"),
            "# What kind of problem is this?\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("goals/sell-ebook.md"),
            "# Sell 100 copies\nStatus: doing\n\n## Profile\nKind: competition, with a gate (seller account)\nFeedback: weeks; leading: visits, sign-ups; noisy\n\n\
             ## Plan\n| # | Step | Kind | Who | State | Evidence |\n|---|---|---|---|---|---|\n| 1 | Open a seller account | gate | person | waiting on person | — |\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("goals/run-5k.md"),
            "# Run 5 km under 30 minutes\nWhy: health\nDone when: a logged 5 km run under 30:00\nStatus: doing · 2026-12-07\nRecheck: 2026-12-10 (ask about pacing)\n\n\
             ## Plan\n| # | Step | Who | State | Evidence |\n|---|---|---|---|---|\n\
             | 1 | Set up the run log | agent | verified | data/runs.db |\n\
             | 2 | Pick a 6-week plan | agent + person | waiting on person | — |\n\
             | 3 | Run 3 times a week | person | self-reported | — |\n\n## Attempts\n- 2026-12-07 · Status: not a field here\n",
        )
        .unwrap();
        let listed = list(&dir, &json!({ "today": "2026-12-12" }));
        let goals = listed["goals"].as_array().unwrap();
        assert_eq!(goals.len(), 2, "README.md and PROBLEMS.md are not goals");
        let g = &goals[0];
        assert_eq!(g["title"], "Run 5 km under 30 minutes");
        assert_eq!(g["status"], "doing · 2026-12-07");
        assert_eq!(g["doneWhen"], "a logged 5 km run under 30:00");
        assert_eq!(
            g["steps"],
            json!({ "total": 3, "verified": 1, "selfReported": 1 })
        );
        assert_eq!(g["waiting"], json!(["Pick a 6-week plan"]));
        assert_eq!(g["toVerify"], json!(["Run 3 times a week"]));
        assert_eq!(g["recheck"]["due"], true);
        let sell = &goals[1];
        assert_eq!(sell["kind"], "competition, with a gate (seller account)");
        assert_eq!(sell["feedback"], "weeks; leading: visits, sign-ups; noisy");
        assert_eq!(
            sell["waiting"],
            json!(["Open a seller account"]),
            "the Kind column does not shift the others"
        );
        let early = list(&dir, &json!({ "today": "2026-12-08" }));
        assert_eq!(early["goals"][0]["recheck"]["due"], false);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_person_answers_an_open_proposal_once() {
        let dir = folder("answer");
        std::fs::write(
            dir.join("proposals/relax-r2.md"),
            "# Let a run count with its distance only\nStatus: open\nDate: 2026-12-07\nWhy: …\n",
        )
        .unwrap();
        let listed = proposals(&dir);
        assert_eq!(listed["proposals"][0]["status"], "open");
        assert_eq!(
            listed["proposals"][0]["title"],
            "Let a run count with its distance only"
        );

        assert!(
            answer(
                &dir,
                &json!({ "file": "../goals/x.md", "answer": "approved" })
            )
            .is_err(),
            "only files in proposals/"
        );
        assert!(answer(&dir, &json!({ "file": "relax-r2.md", "answer": "maybe" })).is_err());
        answer(
            &dir,
            &json!({ "file": "relax-r2.md", "answer": "approved", "note": "only for easy runs" }),
        )
        .unwrap();
        let text = std::fs::read_to_string(dir.join("proposals/relax-r2.md")).unwrap();
        assert!(
            text.contains("Status: approved (") && text.contains("Note: only for easy runs"),
            "{text}"
        );
        assert_eq!(proposals(&dir)["proposals"][0]["status"], "approved");
        assert!(
            answer(
                &dir,
                &json!({ "file": "relax-r2.md", "answer": "declined" })
            )
            .is_err(),
            "answered already"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
