use super::*;

#[test]
fn titles_are_what_was_said() {
    assert_eq!(
        said("(Voice conversation: your reply will be read aloud.)"),
        None
    );
    assert_eq!(
        said("[Voice message, transcribed on this computer] 今天下午三点"),
        Some("今天下午三点".into())
    );
    assert_eq!(
        said(
            "(A voice message, as speech recognition on this computer heard it; a word may be misheard:)\n你好"
        ),
        Some("你好".into())
    );
    assert_eq!(
        said("[The person sent a voice message. It is saved at /tmp/x.wav]"),
        Some("Voice message".into())
    );
    assert_eq!(
        said("Plan the trip (two days)"),
        Some("Plan the trip (two days)".into())
    );
    let prompt = json!({ "params": { "prompt": [
        { "type": "text", "text": "(Voice conversation: answer briefly.)" },
        { "type": "text", "text": "[Voice message, transcribed on this computer] Book a table" }
    ] } });
    assert_eq!(prompt_title(&prompt), "Book a table");
}
use crate::workspace::ensure;

#[test]
fn session_files_stay_in_the_folder() {
    assert_eq!(session_file("3c8f-11"), "3c8f-11.jsonl");
    assert_eq!(session_file("../x/y"), "_x_y.jsonl");
}

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("webacp-rec-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn chunk(session: &str, kind: &str, text: &str) -> Value {
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session,
        "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } } })
}

#[test]
fn records_a_conversation_and_skips_the_replay() {
    let apps = temp("record");
    let (dir, _) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
    let mut rec = Recorder::new("claude", None);
    // session/new → s1
    rec.setup(
        &json!(1),
        &dir,
        None,
        false,
        None,
        Some("/code/project".into()),
    );
    rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
    rec.agent_said(
        &json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
        "update": { "sessionUpdate": "available_commands_update", "availableCommands": [] } } }),
    );
    rec.page_said(&json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt",
        "params": { "sessionId": "s1", "prompt": [{ "type": "text", "text": "Track my   reading list" }] } }));
    rec.agent_said(&chunk("s1", "agent_thought_chunk", "Hmm"));
    rec.agent_said(&chunk("s1", "agent_message_chunk", "Sure, "));
    rec.agent_said(&chunk("s1", "agent_message_chunk", "done."));
    rec.agent_said(&chunk("other", "agent_message_chunk", "not this one"));
    rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } }));
    drop(rec);

    // A later run loads s1: the replay is not recorded again.
    let mut rec = Recorder::new("claude", None);
    rec.setup(&json!(7), &dir, Some("s1".into()), true, None, None);
    rec.agent_said(&chunk("s1", "agent_message_chunk", "Sure, done."));
    rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 7, "result": {} }));
    rec.agent_said(&chunk("s1", "agent_message_chunk", "later"));
    drop(rec);

    let read = read(&dir, &json!({ "sessionId": "s1" })).unwrap();
    let entries = read["entries"].as_array().unwrap();
    let kinds: Vec<String> = entries
        .iter()
        .map(|e| {
            e["msg"]["params"]["update"]["sessionUpdate"]
                .as_str()
                .or(e["msg"]["method"].as_str())
                .unwrap_or("result")
                .to_string()
        })
        .collect();
    assert_eq!(
        kinds,
        [
            "session/prompt",
            "agent_thought_chunk",
            "agent_message_chunk",
            "result",
            "agent_message_chunk"
        ]
    );
    assert_eq!(
        entries[2]["msg"]["params"]["update"]["content"]["text"],
        "Sure, done."
    );
    assert_eq!(
        entries[4]["msg"]["params"]["update"]["content"]["text"],
        "later"
    );
    assert_eq!(read["next"], Value::Null);

    let listed = list(&dir);
    let conv = &listed["conversations"][0];
    assert_eq!(conv["sessionId"], "s1");
    assert_eq!(conv["title"], "Track my reading list");
    assert_eq!(
        conv["cwd"], "/code/project",
        "where it worked, for a page on another device"
    );
    assert_eq!(conv["agent"], "claude");

    let page = super::read(&dir, &json!({ "sessionId": "s1", "limit": 2 })).unwrap();
    assert_eq!(page["entries"].as_array().unwrap().len(), 2);
    assert_eq!(page["next"], 2);
    std::fs::remove_dir_all(&apps).unwrap();
}

#[test]
fn a_conversation_goes_on_in_another_session() {
    let apps = temp("continues");
    let (dir, _) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
    let mut claude = Recorder::new("claude", None);
    claude.setup(&json!(1), &dir, None, false, None, None);
    claude.agent_said(&json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": "s1" } }));
    claude.page_said(&json!({ "jsonrpc": "2.0", "id": 2, "method": "session/prompt",
        "params": { "sessionId": "s1", "prompt": [{ "type": "text", "text": "Start a reading list" }] } }));
    claude.agent_said(&chunk("s1", "agent_message_chunk", "Made it, with Dune."));
    claude
        .agent_said(&json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } }));
    drop(claude);

    // Codex goes on from s1 in s2.
    let mut codex = Recorder::new("codex", None);
    codex.setup(&json!(5), &dir, None, false, Some("s1".into()), None);
    codex.agent_said(&json!({ "jsonrpc": "2.0", "id": 5, "result": { "sessionId": "s2" } }));
    let prompt = json!({ "jsonrpc": "2.0", "id": 6, "method": "session/prompt",
        "params": { "sessionId": "s2", "prompt": [{ "type": "text", "text": "Add Hyperion" }] } });
    codex.page_said(&prompt);
    let earlier = codex
        .take_handoff(&prompt)
        .expect("the conversation so far");
    assert!(
        earlier.contains("Start a reading list") && earlier.contains("Made it, with Dune."),
        "{earlier}"
    );
    assert!(codex.take_handoff(&prompt).is_none(), "only once");
    codex.agent_said(&json!({ "jsonrpc": "2.0", "id": 6, "result": { "stopReason": "end_turn" } }));
    drop(codex);

    // The record of s2 holds the person's words, not the handover.
    let s2 = read(&dir, &json!({ "sessionId": "s2" })).unwrap();
    assert!(!s2.to_string().contains("Made it, with Dune."));

    let listed = list(&dir);
    let conversations = listed["conversations"].as_array().unwrap();
    assert_eq!(conversations.len(), 1, "{listed}");
    assert_eq!(conversations[0]["sessionId"], "s2");
    assert_eq!(conversations[0]["agent"], "codex");
    assert_eq!(conversations[0]["title"], "Start a reading list");
    let segments: Vec<&str> = conversations[0]["segments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["sessionId"].as_str().unwrap())
        .collect();
    assert_eq!(segments, ["s1", "s2"]);
    assert_eq!(chain(&dir.join(".webacp/conversations"), "s2").len(), 2);

    // A session opened and never written in is not listed.
    let mut empty = Recorder::new("claude", None);
    empty.setup(&json!(11), &dir, None, false, None, None);
    empty.agent_said(&json!({ "jsonrpc": "2.0", "id": 11, "result": { "sessionId": "s9" } }));
    drop(empty);
    assert_eq!(
        list(&dir)["conversations"].as_array().unwrap().len(),
        1,
        "no empty conversation"
    );

    // A session that names an unknown one is not linked.
    let mut other = Recorder::new("claude", None);
    other.setup(&json!(9), &dir, None, false, Some("nope".into()), None);
    other.agent_said(&json!({ "jsonrpc": "2.0", "id": 9, "result": { "sessionId": "s3" } }));
    assert!(
        other
            .take_handoff(&json!({ "method": "session/prompt", "params": { "sessionId": "s3" } }))
            .is_none()
    );
    std::fs::remove_dir_all(&apps).unwrap();
}

fn prompt(session: &str, id: u64, blocks: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "session/prompt",
        "params": { "sessionId": session, "prompt": blocks } })
}

fn text(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

fn context(text: &str) -> Value {
    json!({ "type": "text", "text": text, "_meta": { "webacp": { "context": true } } })
}

/// A recorded session `session` of `agent` in `dir` (going on from
/// `continues`), its first prompt sent; the recorder, to go on.
fn opened(dir: &Path, agent: &str, session: &str, continues: Option<&str>) -> Recorder {
    let mut rec = Recorder::new(agent, None);
    rec.setup(
        &json!(1),
        dir,
        None,
        false,
        continues.map(str::to_owned),
        None,
    );
    rec.agent_said(&json!({ "jsonrpc": "2.0", "id": 1, "result": { "sessionId": session } }));
    rec
}

#[test]
fn titles_come_from_the_persons_words() {
    let title = |blocks: Value| prompt_title(&prompt("s", 1, blocks));
    let guide = "<genui-guide>\nGenUI Protocol v1. You build the user's UI by…\n</genui-guide>\n";
    assert_eq!(
        title(json!([context(guide), text("Plan my week")])),
        "Plan my week"
    );
    assert_eq!(
        title(json!([context("Plan my week")])),
        "",
        "never from a marked block"
    );
    assert_eq!(
        title(json!([text(guide), text("Plan  my\nweek")])),
        "Plan my week",
        "an app's wrapped instructions in front"
    );
    assert_eq!(
        title(json!([text("<b>hi</b>")])),
        "<b>hi</b>",
        "the only text stays"
    );
    assert_eq!(title(json!([text("Hello"), text("<x>y</x>")])), "Hello");
    assert_eq!(title(json!([text("  "), text("Hello")])), "Hello");
    // With 0.10's `said`: a page's note in parentheses says nothing, a
    // voice message is its words; the marks and the guide in front are
    // passed over as before.
    assert_eq!(
        title(json!([
            context(guide),
            text("(Voice conversation: answer briefly.)"),
            text("[Voice message, transcribed on this computer] Book a table")
        ])),
        "Book a table"
    );
    assert_eq!(
        title(json!([
            text(guide),
            text("[Voice message, transcribed on this computer] Book a table")
        ])),
        "Book a table"
    );
    assert_eq!(
        title(json!([context(
            "[Voice message, transcribed on this computer] Book a table"
        )])),
        "",
        "a marked block is not the person's, whatever it holds"
    );
    assert_eq!(
        title(json!([
            context(guide),
            text("(Voice conversation: answer briefly.)")
        ])),
        "",
        "nothing said yet: a later prompt names it"
    );
    assert!(one_element("<genui-guide>a\n<b>c</b></genui-guide>  \n"));
    assert!(
        !one_element("<Guide>a</Guide>") && !one_element("<a>x</b>") && !one_element(" <a>x</a>")
    );
    assert!(
        !one_element("<a>x</a> and more")
            && !one_element("<a href=\"x\">y</a>")
            && !one_element("<a>")
    );
}

#[test]
fn context_is_recorded_but_is_not_the_title_nor_the_persons_words() {
    let apps = temp("context");
    let (dir, _) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
    let mut claude = opened(&dir, "claude", "s1", None);
    claude.page_said(&prompt(
        "s1",
        2,
        json!([context("<app-guide>Draw with show_ui.</app-guide>")]),
    ));
    claude
        .agent_said(&json!({ "jsonrpc": "2.0", "id": 2, "result": { "stopReason": "end_turn" } }));
    assert_eq!(
        list(&dir)["conversations"][0]["title"],
        "",
        "no words of the person yet"
    );
    claude.page_said(&prompt(
        "s1",
        3,
        json!([
            context("<app-guide>Draw with show_ui.</app-guide>"),
            text("Plan my week")
        ]),
    ));
    claude.agent_said(&chunk("s1", "agent_message_chunk", "Here is a plan."));
    claude
        .agent_said(&json!({ "jsonrpc": "2.0", "id": 3, "result": { "stopReason": "end_turn" } }));
    drop(claude);
    assert_eq!(list(&dir)["conversations"][0]["title"], "Plan my week");
    let record = read(&dir, &json!({ "sessionId": "s1" })).unwrap();
    assert_eq!(
        record["entries"][0]["msg"]["params"]["prompt"][0]["_meta"]["webacp"]["context"], true,
        "the record keeps the mark, for readers to skip it"
    );

    // Codex goes on: the handover tells the app's context from the person's words.
    let mut codex = opened(&dir, "codex", "s2", Some("s1"));
    let next = prompt("s2", 4, json!([text("Add Sunday")]));
    codex.page_said(&next);
    let earlier = codex.take_handoff(&next).unwrap();
    assert!(
        earlier.contains(
            "<context from=\"app\">\n<app-guide>Draw with show_ui.</app-guide>\n</context>"
        ),
        "{earlier}"
    );
    assert!(
        earlier.contains("<person>\nPlan my week\n</person>"),
        "{earlier}"
    );
    assert!(!earlier.contains("<person>\n<app-guide>"), "{earlier}");
    let turns = super::super::handoff::turns(&dir.join(".webacp/conversations/s1.jsonl"), 0);
    assert_eq!(
        turns.iter().map(|t| t.prompt.as_str()).collect::<Vec<_>>(),
        ["", "Plan my week"],
        "what the memory upkeep counts as the person's"
    );
    drop(codex);
    std::fs::remove_dir_all(&apps).unwrap();
}

#[test]
fn the_devices_marks_are_taken_off_for_the_agent() {
    let mut block = json!({ "type": "text", "text": "x", "_meta": { "webacp": { "context": true }, "other": 1 } });
    assert!(is_context(&block));
    unmark(&mut block);
    assert_eq!(
        block,
        json!({ "type": "text", "text": "x", "_meta": { "other": 1 } })
    );
    let mut block = context("x");
    unmark(&mut block);
    assert_eq!(block, text("x"));
    assert!(!is_context(&block));
    assert!(!is_context(
        &json!({ "type": "text", "text": "x", "_meta": { "webacp": { "context": "yes" } } })
    ));
}

#[test]
fn titles_are_cleaned_like_the_pages_do() {
    assert_eq!(
        clean_title("  Plan\u{0}my \t\n week\u{3000}\u{7f}ahead  "),
        "Plan my week ahead"
    );
    assert_eq!(clean_title(&"word ".repeat(40)).chars().count(), 80);
    assert_eq!(clean_title("书单".repeat(50).as_str()).chars().count(), 80);
    assert_eq!(clean_title("\u{1}\u{2} \n"), "");
}

#[test]
fn a_conversation_is_named_once_for_every_browser() {
    let apps = temp("rename");
    let (dir, _) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
    let mut claude = opened(&dir, "claude", "s1", None);
    claude.page_said(&prompt("s1", 2, json!([text("Start a reading list")])));
    drop(claude);
    let mut codex = opened(&dir, "codex", "s2", Some("s1"));
    codex.page_said(&prompt("s2", 2, json!([text("Add Hyperion")])));
    let listed = |field: &str| list(&dir)["conversations"][0][field].clone();
    assert_eq!(
        (listed("title"), listed("titleBy")),
        (json!("Start a reading list"), Value::Null)
    );
    assert!(
        !list(&dir)["conversations"][0]
            .as_object()
            .unwrap()
            .contains_key("titleBy")
    );

    // The agent names it, by the conversation's latest session: the whole conversation is named.
    let named = rename(
        &dir,
        &json!({ "sessionId": "s2", "title": "Books\nto read", "by": "agent" }),
    )
    .unwrap();
    assert_eq!(
        named,
        json!({ "sessionId": "s2", "title": "Books to read", "titleBy": "agent" })
    );
    assert_eq!(
        (listed("title"), listed("titleBy")),
        (json!("Books to read"), json!("agent"))
    );

    // The person renames it (`by` defaults to the person); the agent cannot change that.
    let named = rename(&dir, &json!({ "sessionId": "s1", "title": "My books" })).unwrap();
    assert_eq!(named["titleBy"], "person");
    let tried = rename(
        &dir,
        &json!({ "sessionId": "s2", "title": "Reading", "by": "agent" }),
    )
    .unwrap();
    assert_eq!(
        tried,
        json!({ "sessionId": "s2", "title": "My books", "titleBy": "person" })
    );
    let renamed = rename(
        &dir,
        &json!({ "sessionId": "s2", "title": "Novels", "by": "person" }),
    )
    .unwrap();
    assert_eq!(renamed["title"], "Novels", "the person may rename it again");

    // Later prompts and a device restart (the index is read afresh) keep it.
    codex.page_said(&prompt("s2", 3, json!([text("And Dune")])));
    drop(codex);
    let mut claude = Recorder::new("claude", None);
    claude.setup(&json!(1), &dir, Some("s1".into()), true, None, None);
    claude.agent_said(&json!({ "jsonrpc": "2.0", "id": 1, "result": {} }));
    claude.page_said(&prompt("s1", 2, json!([text("Something else")])));
    drop(claude);
    assert_eq!(
        (listed("title"), listed("titleBy")),
        (json!("Novels"), json!("person"))
    );

    // Refused: unknown session, empty title, unknown `by`.
    assert!(
        rename(&dir, &json!({ "sessionId": "nope", "title": "x" }))
            .unwrap_err()
            .contains("No conversation")
    );
    assert!(rename(&dir, &json!({ "sessionId": "s1", "title": " \u{0} " })).is_err());
    assert!(rename(&dir, &json!({ "sessionId": "s1" })).is_err());
    assert!(
        rename(
            &dir,
            &json!({ "sessionId": "s1", "title": "x", "by": "user" })
        )
        .is_err()
    );
    assert!(rename(&dir, &json!({ "title": "x" })).is_err());
    std::fs::remove_dir_all(&apps).unwrap();
}

#[test]
fn conversation_list_scaling() {
    let dir = temp("list-scaling");
    let conversations = dir.join(".webacp/conversations");
    std::fs::create_dir_all(&conversations).unwrap();
    let bench = std::env::var_os("WEBACP_BENCH").is_some();
    for linked in [false, true] {
        let n = if bench { 600 } else { 20 };
        let mut entries = Vec::new();
        for i in 0..n {
            let file = format!("{i}.jsonl");
            std::fs::write(conversations.join(&file), "").unwrap();
            let mut row = json!({"file": file, "sessionId": i.to_string(), "title": format!("Title {i}"), "agent": "test", "started": i, "updated": i});
            if linked && i > 0 {
                row["continues"] = json!((i - 1).to_string());
            }
            entries.push(row);
        }
        std::fs::write(
            index_path(&conversations),
            serde_json::to_vec(&entries).unwrap(),
        )
        .unwrap();
        let mut samples = Vec::new();
        for _ in 0..if bench { 6 } else { 1 } {
            let start = std::time::Instant::now();
            let result = list(&dir);
            samples.push(start.elapsed());
            assert_eq!(result.as_object().unwrap().len(), 1);
            let rows = result["conversations"].as_array().unwrap();
            assert_eq!(rows.len(), if linked { 1 } else { n });
            for (i, row) in rows.iter().enumerate() {
                let latest = n - 1 - i;
                let first = if linked { 0 } else { latest };
                let segments: Vec<_> = (first..=latest)
                    .map(|j| {
                        json!({
                            "sessionId": j.to_string(), "file": entries[j]["file"], "agent": "test"
                        })
                    })
                    .collect();
                assert_eq!(
                    *row,
                    json!({"file": entries[latest]["file"], "sessionId": latest.to_string(),
                    "title": format!("Title {first}"), "agent": "test", "started": first, "updated": latest, "segments": segments})
                );
            }
        }
        if bench {
            samples.remove(0);
            samples.sort();
            println!(
                "list n={n} linked={linked} median={:?} samples={samples:?}",
                samples[2]
            );
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

// Compare the accelerated traversal with the original definition on every
// graph of three sessions, including self-loops, cycles and missing parents.
#[test]
fn thread_roots_match_bounded_walk() {
    let ids = ["a", "b", "c"];
    for mut graph in 0..125 {
        let rows: Vec<_> = ids
            .iter()
            .map(|id| {
                let parent = ["a", "b", "c", "missing", ""][graph % 5];
                graph /= 5;
                json!({"sessionId": id, "continues": parent})
            })
            .collect();
        for (i, root) in thread_roots(&rows).into_iter().enumerate() {
            let mut at = i;
            for _ in 0..1000 {
                let Some(next) = ids.iter().position(|id| rows[at]["continues"] == *id) else {
                    break;
                };
                at = next;
            }
            assert_eq!(root, at, "{rows:?}");
        }
    }
    let rows: Vec<_> = (0..1003)
        .map(|i| json!({"sessionId": i.to_string(), "continues": (i-1).to_string()}))
        .collect();
    assert_eq!(&thread_roots(&rows)[999..], &[0, 0, 1, 2]);
}

#[test]
fn chain_stops_at_first_repeat_and_uses_first_duplicate() {
    let dir = temp("cyclic");
    std::fs::create_dir_all(&dir).unwrap();
    let rows = [
        json!({"sessionId": "a", "continues": "b"}),
        json!({"sessionId": "b", "continues": "a"}),
        json!({"sessionId": "a", "continues": "missing"}),
    ];
    std::fs::write(index_path(&dir), serde_json::to_vec(&rows).unwrap()).unwrap();
    assert_eq!(chain(&dir, "a"), [rows[1].clone(), rows[0].clone()]);
    assert!(chain(&dir, "missing").is_empty());
    assert_eq!(thread_roots(&rows), [0, 1, 0]);
    let mut broken = vec![json!({"sessionId":"a"}), json!({"continues":"a"})];
    assert_eq!(thread_roots(&broken), [0, 1]);
    broken.push(json!({"sessionId":"", "continues":"a"}));
    assert_eq!(thread_roots(&broken), [0, 0, 0]);
    std::fs::remove_dir_all(dir).unwrap();
}
