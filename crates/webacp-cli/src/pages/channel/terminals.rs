//! Several pages on one agent (`docs/PROTOCOL.md` §3.13).

use super::harness::*;
use super::*;
use crate::agents::run::scripted::Agent;

fn update(update: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": update } })
}

fn chunk(kind: &str, text: &str) -> Value {
    update(json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } }))
}

fn says(text: &str) -> Value {
    json!({ "sessionId": "s1", "prompt": [{ "type": "text", "text": text }] })
}

fn permission(id: u64) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": { "sessionId": "s1",
        "toolCall": { "toolCallId": "t1" }, "options": [{ "optionId": "allow", "name": "Yes", "kind": "allow_once" }] } })
}

fn ends(id: &Value, reason: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": reason } })
}

/// The person's words in a prompt (blocks the page marked as context left out).
fn words(prompt: &Value) -> String {
    prompt
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "text" && !crate::workspace::record::is_context(b))
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

/// What a page shows of a conversation, from the messages it got:
/// prompts, joined message and thought chunks, tool calls as their
/// updates leave them, and the end of each turn. `notices`: a page that
/// did not send the prompt learns of turns from `_webacp/turn_*`.
fn shown(messages: &[Value], notices: bool) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    for m in messages {
        match m["method"].as_str() {
            Some("session/prompt") => {
                items.push(json!({ "prompt": words(&m["params"]["prompt"]) }))
            }
            Some("_webacp/turn_started") if notices => {
                items.push(json!({ "prompt": words(&m["params"]["prompt"]) }))
            }
            Some("_webacp/turn_ended") if notices => {
                items.push(json!({ "end": m["params"]["stopReason"] }))
            }
            Some("session/update") => {
                let u = &m["params"]["update"];
                match u["sessionUpdate"].as_str() {
                    Some(kind @ ("agent_message_chunk" | "agent_thought_chunk")) => {
                        let text = u["content"]["text"].as_str().unwrap_or_default();
                        match items.last_mut() {
                            Some(last) if last.get(kind).is_some() => {
                                last[kind] =
                                    json!(format!("{}{text}", last[kind].as_str().unwrap()));
                            }
                            _ => items.push(json!({ kind: text })),
                        }
                    }
                    Some("tool_call") => {
                        let mut call = u.clone();
                        call.as_object_mut().unwrap().remove("sessionUpdate");
                        items.push(json!({ "tool": call }));
                    }
                    Some("tool_call_update") => {
                        let call = items
                            .iter_mut()
                            .find(|i| i["tool"]["toolCallId"] == u["toolCallId"])
                            .expect("an update of a known tool call");
                        for (key, value) in u.as_object().unwrap() {
                            if key != "sessionUpdate" {
                                call["tool"][key] = value.clone();
                            }
                        }
                    }
                    _ => {}
                }
            }
            None if m["result"]["stopReason"].is_string() => {
                items.push(json!({ "end": m["result"]["stopReason"] }))
            }
            _ => {}
        }
    }
    items
}

/// The next message from the agent's side, past the device's own notices.
async fn next_from_agent(page: &mut Page) -> Value {
    loop {
        let message = page.recv().await;
        if !message["method"]
            .as_str()
            .is_some_and(|m| m.starts_with("_webacp/"))
        {
            return message;
        }
    }
}

/// Attach page `page` to session s1; the answer's result.
async fn attach(page: &mut Page, label: &str) -> Value {
    let id = page.request(
        "_webacp/attach",
        json!({ "sessionId": "s1", "label": label }),
    );
    let (answer, _) = page.answer(id).await;
    assert!(answer.get("result").is_some(), "{answer}");
    answer["result"].clone()
}

/// A page that started the agent with session s1 in the app folder, and a
/// second page of the same app attached to it.
async fn two(device: &Device, agent: &str) -> (Page, Page, Agent) {
    let mut a = device.connect(1, "k1").await;
    let played = started(device, &mut a, agent, "s1").await;
    let mut b = device.connect(2, "k2").await;
    attach(&mut b, "phone").await;
    let (terminals, _) = a.notice("_webacp/terminals").await;
    assert_eq!(
        terminals["params"]["terminals"].as_array().unwrap().len(),
        2
    );
    (a, b, played)
}

#[tokio::test]
async fn every_page_on_the_agent_hears_it() {
    let device = Device::new("fanout");
    let (mut a, mut b, played) = two(&device, "fanout").await;
    let mut c = device.connect(3, "k3").await;
    let r = attach(&mut c, "laptop").await;
    assert_eq!(r["terminal"], 3);
    assert_eq!(
        r["terminals"],
        json!([
        { "terminal": 1, "label": "" }, { "terminal": 2, "label": "phone" }, { "terminal": 3, "label": "laptop" }])
    );
    assert_eq!(r["run"]["sessions"], json!(["s1"]));
    assert_eq!(r["initialize"]["agentCapabilities"]["loadSession"], true);
    assert_eq!(
        r["session"]["sessionId"], "s1",
        "the agent's answer to session/new"
    );
    assert_eq!(
        (r["turn"].clone(), r["queue"].clone()),
        (Value::Null, json!([]))
    );
    assert_eq!(r["record"], json!({ "sessionId": "s1", "lines": 0 }));
    assert_eq!(r["following"], 0);
    assert_eq!(
        device.cfg.running.count(),
        1,
        "one agent, however many pages"
    );
    a.notice("_webacp/terminals").await;
    b.notice("_webacp/terminals").await;
    let line = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"plan","entries":[]}}}"#;
    played.says_line(line.into());
    for page in [&mut a, &mut b, &mut c] {
        assert_eq!(page.recv_raw().await, line, "page {}", page.channel);
    }
}

#[tokio::test]
async fn a_page_of_another_app_cannot_attach() {
    let device = Device::new("isolation");
    let mut a = device.connect(1, "k1").await;
    let played = started(&device, &mut a, "isolation", "s1").await;
    let mut other = device.connect(2, "other").await;
    let id = other.request("_webacp/attach", json!({ "sessionId": "s1" }));
    let (refused, _) = other.answer(id).await;
    assert_eq!(
        refused["error"]["code"], AGENT_UNAVAILABLE,
        "as if nothing ran: {refused}"
    );
    let id = other.request("_webacp/queue/remove", json!({ "id": "q1" }));
    assert_eq!(other.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
    // A page of the app asking for a session nobody runs: the same answer.
    let mut b = device.connect(3, "k2").await;
    let id = b.request("_webacp/attach", json!({ "sessionId": "nope" }));
    assert_eq!(b.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
    played.say(chunk("agent_message_chunk", "only for a.example"));
    assert_eq!(
        next_from_agent(&mut a).await["params"]["update"]["content"]["text"],
        "only for a.example"
    );
    assert!(other.quiet(200).await && b.quiet(50).await);
}

async fn close_and_park(device: &Device, page: &mut Page) {
    page.close();
    tokio::time::timeout(Duration::from_secs(5), async {
        while device.cfg.lot.len() != 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the agent parks when the last page leaves");
    assert_eq!(device.cfg.running.count(), 0, "parked");
}

#[tokio::test]
async fn initialize_ends_parked_sessions_only_on_their_owners_explicit_request() {
    let device = Device::new("end-parked");
    let mut first = device.connect(1, "k1").await;
    let _old = started(&device, &mut first, "end-parked", "old").await;
    close_and_park(&device, &mut first).await;
    for (channel, owner, flag, stays) in [
        (2, "k1", None, true),
        (3, "k1", Some(false), true),
        (4, "k2", Some(true), true),
        (5, "k1", Some(true), false),
    ] {
        let mut page = device.connect(channel, owner).await;
        let _agent = initialized(&mut page, "end-parked-2", flag).await;
        let parked = device.cfg.lot.list(&key("k1"));
        let has_old = parked.iter().any(|r| r["sessions"] == json!(["old"]));
        assert_eq!(has_old, stays, "{owner} {flag:?}");
    }
}

#[tokio::test]
async fn the_agent_waits_when_the_last_page_leaves_and_another_page_takes_it_up() {
    let device = Device::new("parked");
    let mut a = device.connect(1, "k1").await;
    let mut played = started(&device, &mut a, "parked", "s1").await;
    a.request("session/prompt", says("Plan my week"));
    let prompt = played.next().await;
    played.say(chunk("agent_message_chunk", "Here is"));
    next_from_agent(&mut a).await;
    close_and_park(&device, &mut a).await;
    played.say(chunk("agent_message_chunk", " a plan"));
    tokio::time::sleep(Duration::from_millis(300)).await;

    let mut b = device.connect(2, "k2").await;
    let r = attach(&mut b, "phone").await;
    assert_eq!(
        (device.cfg.lot.len(), device.cfg.running.count()),
        (0, 1),
        "taken up again"
    );
    assert_eq!(r["turn"]["from"]["terminal"], 1);
    assert_eq!(r["record"]["lines"], 1, "the prompt");
    assert_eq!(r["following"], 1);
    let tail = b.recv().await;
    assert_eq!(
        tail["params"]["update"]["content"]["text"], "Here is a plan",
        "the words not recorded yet"
    );
    played.say(ends(&prompt["id"], "end_turn"));
    let (ended, _) = b.notice("_webacp/turn_ended").await;
    assert_eq!(
        (
            ended["params"]["stopReason"].clone(),
            ended["params"]["mine"].clone()
        ),
        (json!("end_turn"), json!(false))
    );
    // The page that started it can no longer resume it: it is taken.
    let mut a2 = device.connect(3, "k1").await;
    let id = a2.request("_webacp/resume", json!({}));
    assert_eq!(a2.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
    // B goes on with it.
    b.request("session/prompt", says("Thanks"));
    assert_eq!(words(&played.next().await["params"]["prompt"]), "Thanks");
}

/// The turn of [`attach_at`]: thinking, talking, a tool call whose input
/// streams in, a permission, the end.
fn script() -> Vec<Value> {
    vec![
        update(
            json!({ "sessionUpdate": "available_commands_update", "availableCommands": [{ "name": "plan" }] }),
        ),
        chunk("agent_thought_chunk", "Let me "),
        chunk("agent_thought_chunk", "think."),
        chunk("agent_message_chunk", "Here "),
        chunk("agent_message_chunk", "is "),
        update(
            json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Write plan.md", "status": "pending", "rawInput": {} }),
        ),
        update(
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawInput": { "path": "plan.md" } }),
        ),
        update(
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawInput": { "path": "plan.md", "text": "Mon: run" } }),
        ),
        json!("permission"),
        update(
            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed",
            "content": [{ "type": "content", "content": { "type": "text", "text": "written" } }] }),
        ),
        chunk("agent_message_chunk", "Done: "),
        chunk("agent_message_chunk", "see plan.md."),
        json!("end"),
    ]
}

/// Page B attaches before step `at` of the turn; what it shows (the
/// record so far, then what follows the answer) is what page A shows.
async fn attach_at(at: usize) {
    let name = format!("catchup{at}");
    let device = Device::new(&name);
    let mut a = device.connect(1, "k1").await;
    let mut played = started(&device, &mut a, &name, "s1").await;
    let blocks = json!([{ "type": "text", "text": "<guide>Plan with care.</guide>", "_meta": { "webacp": { "context": true } } },
                        { "type": "text", "text": "Plan my week" }]);
    let pid = a.request(
        "session/prompt",
        json!({ "sessionId": "s1", "prompt": blocks }),
    );
    let mut seen_by_a = vec![
        json!({ "jsonrpc": "2.0", "id": pid, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": blocks } }),
    ];
    let prompt = played.next().await;
    let mut b = device.connect(2, "k2").await;
    let mut answer = Value::Null;
    let mut b_got = Vec::new();
    let steps = script();
    for (step, line) in steps.iter().enumerate() {
        if step == at {
            answer = attach(&mut b, "phone").await;
        }
        match line.as_str() {
            Some("permission") => {
                played.say(permission(0));
                assert_eq!(
                    next_from_agent(&mut a).await["method"],
                    "session/request_permission"
                );
                a.send(json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
                assert_eq!(played.next().await["id"], 0);
            }
            Some("end") => {
                played.say(ends(&prompt["id"], "end_turn"));
                seen_by_a.push(next_from_agent(&mut a).await);
            }
            _ => {
                played.say(line.clone());
                seen_by_a.push(next_from_agent(&mut a).await);
            }
        }
    }
    if at == steps.len() {
        answer = attach(&mut b, "phone").await;
    }
    // B: what came after the answer, up to the end of the turn.
    let following = answer["following"].as_u64().unwrap() as usize;
    for _ in 0..following {
        b_got.push(b.recv().await);
    }
    if !answer["turn"].is_null() {
        let (ended, before) = b.notice("_webacp/turn_ended").await;
        b_got.extend(before);
        b_got.push(ended);
    }
    // Then the record up to where the answer said.
    let lines = answer["record"]["lines"].as_u64().unwrap();
    let mut record = Vec::new();
    if lines > 0 {
        let id = b.request(
            "_webacp/conversations/read",
            json!({ "sessionId": "s1", "limit": lines }),
        );
        let (read, _) = b.answer(id).await;
        record = read["result"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["msg"].clone())
            .collect();
        assert_eq!(record.len() as u64, lines);
    }
    let mut b_all = record.clone();
    b_all.extend(b_got.iter().cloned());
    assert_eq!(
        shown(&b_all, true),
        shown(&seen_by_a, false),
        "attached before step {at}: {b_all:#?}"
    );
    // The agent's commands (not in the record) reach it either way.
    assert!(
        b_got
            .iter()
            .chain(record.iter())
            .any(|m| m["params"]["update"]["sessionUpdate"] == "available_commands_update")
            || at == 0,
        "before step {at}"
    );
    // So does the permission request, while it is open (step 8 is the request).
    let asked = b_got
        .iter()
        .any(|m| m["method"] == "session/request_permission");
    assert_eq!(asked, at <= 8, "attached before step {at}");
    assert!(b.quiet(100).await, "nothing twice");
}

#[tokio::test]
async fn a_page_that_attaches_mid_turn_misses_nothing_and_sees_nothing_twice() {
    for at in 0..=script().len() {
        attach_at(at).await;
    }
}

/// The agent talks as fast as it can while B attaches at some point: the
/// lock makes every point one of those of [`attach_at`].
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn attaching_while_the_agent_streams() {
    for round in 0..20u64 {
        let name = format!("race{round}");
        let device = Device::new(&name);
        let mut a = device.connect(1, "k1").await;
        let mut played = started(&device, &mut a, &name, "s1").await;
        let pid = a.request("session/prompt", says("Go"));
        let mut seen_by_a = vec![
            json!({ "jsonrpc": "2.0", "id": pid, "method": "session/prompt", "params": says("Go") }),
        ];
        let prompt = played.next().await;
        let lines: Vec<Value> = script()
            .into_iter()
            .filter(|l| !l.is_string())
            .chain(std::iter::once(ends(&prompt["id"], "end_turn")))
            .collect();
        let count = lines.len();
        let agent = tokio::spawn(async move {
            for line in lines {
                played.say(line);
                tokio::task::yield_now().await;
            }
            played
        });
        tokio::time::sleep(Duration::from_micros(round * 150)).await;
        let mut b = device.connect(2, "k2").await;
        let answer = attach(&mut b, "phone").await;
        for _ in 0..count {
            seen_by_a.push(next_from_agent(&mut a).await);
        }
        let _played = agent.await.unwrap();
        let mut b_got = Vec::new();
        for _ in 0..answer["following"].as_u64().unwrap() {
            b_got.push(b.recv().await);
        }
        if !answer["turn"].is_null() {
            let (ended, before) = b.notice("_webacp/turn_ended").await;
            b_got.extend(before);
            b_got.push(ended);
        }
        let lines = answer["record"]["lines"].as_u64().unwrap();
        let id = b.request(
            "_webacp/conversations/read",
            json!({ "sessionId": "s1", "limit": lines.max(1) }),
        );
        let (read, _) = b.answer(id).await;
        let mut b_all: Vec<Value> = read["result"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .take(lines as usize)
            .map(|e| e["msg"].clone())
            .collect();
        b_all.extend(b_got);
        assert_eq!(
            shown(&b_all, true),
            shown(&seen_by_a, false),
            "round {round}"
        );
    }
}

#[tokio::test]
async fn prompts_sent_while_the_agent_works_wait_their_turn() {
    let device = Device::new("queue");
    let (mut a, mut b, mut played) = two(&device, "queue").await;
    let p1 = a.request("session/prompt", says("first"));
    let first = played.next().await;
    let (started, _) = b.notice("_webacp/turn_started").await;
    assert_eq!(words(&started["params"]["prompt"]), "first");
    assert_eq!(
        (
            started["params"]["from"]["terminal"].clone(),
            started["params"]["mine"].clone()
        ),
        (json!(1), json!(false))
    );
    let turn1 = started["params"]["turn"].clone();
    let (mine, _) = a.notice("_webacp/turn_started").await;
    assert_eq!(
        (
            mine["params"]["mine"].clone(),
            mine["params"]["turn"].clone()
        ),
        (json!(true), turn1.clone())
    );

    let p2 = b.request("session/prompt", says("second"));
    let (queue, _) = a.notice("_webacp/queue").await;
    let item = &queue["params"]["items"][0];
    assert_eq!(
        (
            item["id"].clone(),
            item["from"]["label"].clone(),
            item["mine"].clone()
        ),
        (json!("q1"), json!("phone"), json!(false))
    );
    assert_eq!(words(&item["prompt"]), "second");
    assert!(
        item.get("request").is_none(),
        "only the sender learns its request id"
    );
    let (queue, _) = b.notice("_webacp/queue").await;
    assert_eq!(
        (
            queue["params"]["items"][0]["mine"].clone(),
            queue["params"]["items"][0]["request"].clone()
        ),
        (json!(true), json!(p2))
    );
    // The page that started the turn sends again: it waits too.
    let p3 = a.request("session/prompt", says("third"));
    let (queue, _) = b.notice("_webacp/queue").await;
    assert_eq!(queue["params"]["items"].as_array().unwrap().len(), 2);
    assert!(played.quiet(200).await, "one turn at a time");

    played.say(ends(&first["id"], "end_turn"));
    let (r1, _) = a.answer(p1).await;
    assert_eq!(r1["result"]["stopReason"], "end_turn");
    let (ended, _) = b.notice("_webacp/turn_ended").await;
    assert_eq!(
        (
            ended["params"]["turn"].clone(),
            ended["params"]["stopReason"].clone()
        ),
        (turn1, json!("end_turn"))
    );
    let second = played.next().await;
    assert_eq!(
        words(&second["params"]["prompt"]),
        "second",
        "first come, first served"
    );
    let (started, _) = b.notice("_webacp/turn_started").await;
    assert_eq!(
        (
            started["params"]["queued"].clone(),
            started["params"]["mine"].clone()
        ),
        (json!("q1"), json!(true))
    );
    assert!(played.quiet(100).await);
    played.say(ends(&second["id"], "max_tokens"));
    let (r2, _) = b.answer(p2).await;
    assert_eq!(
        r2["result"]["stopReason"], "max_tokens",
        "each sender hears how its turn ended"
    );
    let third = played.next().await;
    assert_eq!(words(&third["params"]["prompt"]), "third");
    played.say(ends(&third["id"], "end_turn"));
    assert_eq!(a.answer(p3).await.0["result"]["stopReason"], "end_turn");

    // The record holds them in the order they ran.
    let folder = device
        .base
        .join("apps/a.example/.webacp/conversations/s1.jsonl");
    let record = std::fs::read_to_string(folder).unwrap();
    let prompts: Vec<String> = record
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|e| e["msg"]["method"] == "session/prompt")
        .map(|e| words(&e["msg"]["params"]["prompt"]))
        .collect();
    assert_eq!(prompts, ["first", "second", "third"]);
}

#[tokio::test]
async fn a_page_alone_that_sends_while_busy_waits_too() {
    let device = Device::new("alone");
    let mut a = device.connect(1, "k1").await;
    let mut played = started(&device, &mut a, "alone", "s1").await;
    let p1 = a.request("session/prompt", says("one"));
    let p2 = a.request("session/prompt", says("two"));
    let first = played.next().await;
    assert!(played.quiet(200).await);
    let (queue, _) = a.notice("_webacp/queue").await;
    assert_eq!(queue["params"]["items"][0]["request"], p2);
    played.say(ends(&first["id"], "end_turn"));
    assert_eq!(a.answer(p1).await.0["result"]["stopReason"], "end_turn");
    assert_eq!(words(&played.next().await["params"]["prompt"]), "two");
}

#[tokio::test]
async fn a_waiting_prompt_can_be_taken_back_or_sent_now() {
    let device = Device::new("sendnow");
    let (mut a, mut b, mut played) = two(&device, "sendnow").await;
    let p1 = a.request("session/prompt", says("first"));
    let first = played.next().await;
    let p2 = b.request("session/prompt", says("second"));
    let p3 = b.request("session/prompt", says("third"));
    let id = a.request("_webacp/queue/remove", json!({ "id": "q1" }));
    assert_eq!(a.answer(id).await.0["result"], json!({ "removed": true }));
    let (taken, _) = b.answer(p2).await;
    assert_eq!(
        taken["result"],
        json!({ "stopReason": "cancelled", "_meta": { "webacp": { "removed": true } } })
    );
    let id = a.request("_webacp/queue/remove", json!({ "id": "q1" }));
    assert_eq!(
        a.answer(id).await.0["error"]["code"],
        INVALID_PARAMS,
        "gone already"
    );
    // A permission is open when B wants its prompt to go now.
    played.say(permission(0));
    next_from_agent(&mut a).await;
    next_from_agent(&mut b).await;
    let id = b.request("_webacp/queue/send_now", json!({ "id": "q2" }));
    assert_eq!(b.answer(id).await.0["result"], json!({ "next": true }));
    assert_eq!(
        played.next().await,
        json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } })
    );
    assert_eq!(
        played.next().await,
        json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "cancelled" } } })
    );
    let (closed, _) = a.notice("_webacp/answered").await;
    assert_eq!(
        (
            closed["params"]["id"].clone(),
            closed["params"]["from"].clone()
        ),
        (json!(0), Value::Null)
    );
    played.say(ends(&first["id"], "cancelled"));
    assert_eq!(a.answer(p1).await.0["result"]["stopReason"], "cancelled");
    assert_eq!(words(&played.next().await["params"]["prompt"]), "third");
    let _ = p3;
}

#[tokio::test]
async fn any_page_cancels_the_turn_and_the_queue_goes_on() {
    let device = Device::new("cancel");
    let (mut a, mut b, mut played) = two(&device, "cancel").await;
    a.request("session/prompt", says("first"));
    let first = played.next().await;
    b.request("session/prompt", says("second"));
    let (started, _) = b.notice("_webacp/turn_started").await;
    let turn1 = started["params"]["turn"].as_u64().unwrap();
    // Both press stop at once.
    b.send(
        json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } }),
    );
    a.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "webacp": { "turn": turn1 } } } }));
    let cancel =
        json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } });
    assert_eq!(played.next().await, cancel);
    assert_eq!(
        played.next().await,
        cancel,
        "the device's mark is taken off"
    );
    played.say(ends(&first["id"], "cancelled"));
    let second = played.next().await;
    assert_eq!(
        words(&second["params"]["prompt"]),
        "second",
        "cancelling does not empty the queue"
    );
    let turn2 = loop {
        let (started, _) = a.notice("_webacp/turn_started").await;
        if started["params"]["queued"] == "q1" {
            break started["params"]["turn"].as_u64().unwrap();
        }
    };
    assert_ne!(turn1, turn2);
    // A cancel of turn 1 that comes late does not cancel turn 2.
    a.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "webacp": { "turn": turn1 } } } }));
    assert!(played.quiet(200).await);
    a.send(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "webacp": { "turn": turn2 }, "x": 1 } } }));
    assert_eq!(
        played.next().await,
        json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1", "_meta": { "x": 1 } } })
    );
}

#[tokio::test]
async fn a_question_still_open_when_its_turn_ends_is_closed() {
    let device = Device::new("asked-ended");
    let (mut a, mut b, mut played) = two(&device, "asked-ended").await;
    a.request("session/prompt", says("first"));
    let prompt = played.next().await;
    played.say(permission(7));
    assert_eq!(next_from_agent(&mut a).await["id"], 7);
    // The agent gives up on it (the device cut its turn short) and ends the turn.
    played.say(ends(&prompt["id"], "cancelled"));
    assert_eq!(
        played.next().await,
        json!({ "jsonrpc": "2.0", "id": 7, "result": { "outcome": { "outcome": "cancelled" } } })
    );
    for page in [&mut a, &mut b] {
        let (closed, _) = page.notice("_webacp/answered").await;
        assert_eq!(closed["params"]["id"], 7);
        assert_eq!(closed["params"]["from"], Value::Null);
    }
}

#[tokio::test]
async fn the_first_answer_to_a_permission_counts() {
    let device = Device::new("permission");
    let (mut a, mut b, mut played) = two(&device, "permission").await;
    played.say(permission(0));
    assert_eq!(next_from_agent(&mut a).await["id"], 0);
    assert_eq!(next_from_agent(&mut b).await["id"], 0);
    b.send(json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
    a.send(
        json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "cancelled" } } }),
    );
    assert_eq!(
        played.next().await["result"]["outcome"]["optionId"],
        "allow"
    );
    assert!(played.quiet(200).await, "the later answer is dropped");
    let (closed, _) = a.notice("_webacp/answered").await;
    assert_eq!(
        closed["params"],
        json!({ "id": 0, "from": { "terminal": 2, "label": "phone" },
        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } })
    );
    assert!(
        a.quiet(100).await && b.quiet(50).await,
        "no error for the late answer, nothing to the one that answered"
    );
    // A page that attaches while a request is open gets it.
    played.say(permission(1));
    next_from_agent(&mut a).await;
    next_from_agent(&mut b).await;
    let mut c = device.connect(3, "k3").await;
    let r = attach(&mut c, "tablet").await;
    assert_eq!(r["following"], 1);
    assert_eq!(c.recv().await, permission(1));
    c.send(json!({ "jsonrpc": "2.0", "id": 1, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
    assert_eq!(played.next().await["id"], 1);
    assert_eq!(
        a.notice("_webacp/answered").await.0["params"]["from"]["terminal"],
        3
    );
    assert_eq!(
        b.notice("_webacp/answered").await.0["params"]["from"]["terminal"],
        3
    );
}

async fn register(page: &mut Page, tools: Value) {
    let id = page.request("_webacp/tools/register", json!({ "tools": tools }));
    page.answer(id).await;
}

fn tool(name: &str) -> Value {
    json!({ "name": name, "inputSchema": { "type": "object" } })
}

#[tokio::test]
async fn the_page_whose_prompt_is_worked_on_runs_the_tools() {
    let device = Device::new("tools");
    let mut a = device.connect(1, "k1").await;
    register(&mut a, json!([tool("ui_render"), tool("only_a")])).await;
    let mut played = started(&device, &mut a, "tools", "s1").await;
    let mut b = device.connect(2, "k2").await;
    register(&mut b, json!([tool("ui_render"), tool("only_b")])).await;
    attach(&mut b, "phone").await;
    let names: Vec<Value> = device
        .cfg
        .mcp
        .tools_of(1)
        .iter()
        .map(|t| t["name"].clone())
        .collect();
    assert_eq!(
        names,
        [json!("ui_render"), json!("only_a"), json!("only_b")],
        "the run's tools: every page's"
    );
    b.request("session/prompt", says("Draw it"));
    played.next().await;
    a.notice("_webacp/turn_started").await;
    b.notice("_webacp/turn_started").await;

    // B sent the prompt: B runs the tool; A sees what it did.
    let (answer, _cancel) =
        device
            .cfg
            .mcp
            .agent_calls(1, "ui_render", json!({ "html": "<b>hi</b>" }));
    let call = b.recv().await;
    assert_eq!(
        (call["method"].clone(), call["params"]["name"].clone()),
        (json!("_webacp/tools/call"), json!("ui_render"))
    );
    b.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [{ "type": "text", "text": "drawn" }] } }));
    let got = expect_reply(answer).await;
    assert_eq!(got.unwrap()["content"][0]["text"], "drawn");
    let mirror = a.recv().await;
    assert_eq!(
        mirror,
        json!({ "jsonrpc": "2.0", "method": "_webacp/tools/called", "params": {
        "name": "ui_render", "arguments": { "html": "<b>hi</b>" }, "from": { "terminal": 2, "label": "phone" },
        "result": { "content": [{ "type": "text", "text": "drawn" }] } } })
    );
    assert!(b.quiet(100).await, "not to the page that ran it");

    // A tool only A offers: A runs it.
    let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "only_a", json!({}));
    let call = a.recv().await;
    a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [] } }));
    assert!(expect_reply(answer).await.is_ok());
    assert_eq!(b.recv().await["params"]["from"]["terminal"], 1);
    // A tool no page offers.
    let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "nobody", json!({}));
    let got = expect_reply(answer).await;
    assert_eq!(got.unwrap_err(), "no page on this agent offers `nobody`");
    // B goes mid-turn: A runs the next call.
    b.close();
    a.notice("_webacp/terminals").await;
    let (answer, _cancel) = device.cfg.mcp.agent_calls(1, "ui_render", json!({}));
    let call = a.recv().await;
    assert_eq!(call["method"], "_webacp/tools/call");
    a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [] } }));
    assert!(expect_reply(answer).await.is_ok());
    // B's tool went with it.
    let names: Vec<Value> = device
        .cfg
        .mcp
        .tools_of(1)
        .iter()
        .map(|t| t["name"].clone())
        .collect();
    assert_eq!(names, [json!("ui_render"), json!("only_a")]);
}

#[tokio::test]
async fn a_tool_that_waits_for_the_person_is_answered_where_the_person_is() {
    let device = Device::new("person");
    let ask = json!([{ "name": "ask_user", "inputSchema": { "type": "object", "x-webacp-person": true } }]);
    let mut a = device.connect(1, "k1").await;
    register(&mut a, ask.clone()).await;
    let mut played = started(&device, &mut a, "person", "s1").await;
    let mut b = device.connect(2, "k2").await;
    register(&mut b, ask).await;
    attach(&mut b, "phone").await;
    a.notice("_webacp/terminals").await;
    a.request("session/prompt", says("Ask me"));
    played.next().await;
    a.notice("_webacp/turn_started").await;
    b.notice("_webacp/turn_started").await;

    let (answer, _cancel) = device
        .cfg
        .mcp
        .agent_calls(1, "ask_user", json!({ "q": "Which day?" }));
    let on_a = a.recv().await;
    let on_b = b.recv().await;
    assert_eq!(
        (
            on_a["params"]["name"].clone(),
            on_b["params"]["name"].clone()
        ),
        (json!("ask_user"), json!("ask_user"))
    );
    // The person answers on B, the page that did not send the prompt.
    b.send(json!({ "jsonrpc": "2.0", "id": on_b["id"], "result": { "content": [{ "type": "text", "text": "Monday" }] } }));
    let got = expect_reply(answer).await;
    assert_eq!(got.unwrap()["content"][0]["text"], "Monday");
    // A closes its form and shows the answer (the two come in either order).
    let mut told = [a.recv().await, a.recv().await];
    told.sort_by_key(|m| m["method"].as_str().unwrap_or_default().to_string());
    assert_eq!(
        told[0],
        json!({ "jsonrpc": "2.0", "method": "_webacp/tools/called", "params": {
        "name": "ask_user", "arguments": { "q": "Which day?" }, "from": { "terminal": 2, "label": "phone" },
        "result": { "content": [{ "type": "text", "text": "Monday" }] } } })
    );
    assert_eq!(
        told[1],
        json!({ "jsonrpc": "2.0", "method": "_webacp/tools/cancel", "params": { "id": on_a["id"] } })
    );
    // A's answer, late, goes nowhere.
    a.send(json!({ "jsonrpc": "2.0", "id": on_a["id"], "result": { "content": [] } }));
    assert!(played.quiet(200).await && b.quiet(50).await);

    // The agent cancels: every page is told.
    let (answer, cancel) = device.cfg.mcp.agent_calls(1, "ask_user", json!({}));
    let on_a = a.recv().await;
    let on_b = b.recv().await;
    cancel.send(()).unwrap();
    assert_eq!(a.recv().await["params"]["id"], on_a["id"]);
    assert_eq!(b.recv().await["params"]["id"], on_b["id"]);
    let got = expect_reply(answer).await;
    assert_eq!(got.unwrap_err(), "cancelled by the agent");
    assert!(a.quiet(100).await, "no result to show");
}

#[tokio::test]
async fn stop_leaves_the_agent_to_the_other_pages() {
    let device = Device::new("stop");
    let (mut a, mut b, mut played) = two(&device, "stop").await;
    let id = b.request("_webacp/stop", json!({}));
    assert_eq!(
        b.answer(id).await.0["result"],
        json!({ "stopped": true, "ended": false })
    );
    assert_eq!(
        a.notice("_webacp/terminals").await.0["params"]["terminals"],
        json!([{ "terminal": 1, "label": "" }])
    );
    a.request("session/prompt", says("still here?"));
    assert!(words(&played.next().await["params"]["prompt"]).ends_with("still here?"));
    let id = a.request("_webacp/stop", json!({}));
    assert_eq!(a.answer(id).await.0["result"], json!({ "stopped": true }));
    let closed = tokio::time::timeout(Duration::from_secs(5), played.heard.recv())
        .await
        .unwrap();
    assert!(closed.is_none(), "the last page stopped it");
    assert_eq!(device.cfg.lot.len(), 0);
}

#[tokio::test]
async fn stopping_answers_the_prompts_that_were_waiting() {
    let device = Device::new("stopqueue");
    let mut a = device.connect(1, "k1").await;
    let mut played = started(&device, &mut a, "stopqueue", "s1").await;
    a.request("session/prompt", says("one"));
    played.next().await;
    let p2 = a.request("session/prompt", says("two"));
    a.notice("_webacp/queue").await;
    let id = a.request("_webacp/stop", json!({}));
    let (stopped, _) = a.answer(id).await;
    assert_eq!(stopped["result"], json!({ "stopped": true }));
    let (failed, _) = a.answer(p2).await;
    assert_eq!(failed["error"]["code"], AGENT_UNAVAILABLE);
    let heard = tokio::time::timeout(Duration::from_secs(5), played.heard.recv())
        .await
        .unwrap();
    assert!(
        heard.is_none(),
        "it never reached the agent, whose input closed: {heard:?}"
    );
}

#[tokio::test]
async fn pages_that_watch_hear_when_the_conversations_change() {
    let device = Device::new("changes");
    let mut a = device.connect(1, "k1").await;
    let mut played = started(&device, &mut a, "changes", "s1").await;
    let mut c = device.connect(3, "k3").await;
    let id = c.request("_webacp/conversations", json!({ "watch": true }));
    c.answer(id).await;
    let mut other = device.connect(4, "other").await;
    let id = other.request("_webacp/conversations", json!({ "watch": true }));
    other.answer(id).await;
    let mut quiet = device.connect(5, "k4").await;

    let p = a.request("session/prompt", says("Plan my week"));
    let prompt = played.next().await;
    let changed = c.recv().await;
    assert_eq!(
        changed,
        json!({ "jsonrpc": "2.0", "method": "_webacp/conversations/changed",
        "params": { "sessions": [{ "sessionId": "s1", "what": ["prompt"] }] } })
    );
    played.say(ends(&prompt["id"], "end_turn"));
    a.answer(p).await;
    assert_eq!(
        c.recv().await["params"]["sessions"][0]["what"],
        json!(["turn"])
    );
    let id = a.request(
        "_webacp/conversations/rename",
        json!({ "sessionId": "s1", "title": "Week" }),
    );
    a.answer(id).await;
    assert_eq!(
        c.recv().await["params"]["sessions"][0]["what"],
        json!(["title"])
    );
    assert!(
        other.quiet(300).await && quiet.quiet(50).await && a.quiet(50).await,
        "only this app's pages that asked"
    );
}

/// A page cannot take another page's answers by sending, itself, the id
/// the device would give the other page's request.
#[tokio::test]
async fn a_page_cannot_take_the_id_the_device_gives_another_pages_request() {
    let device = Device::new("ids2");
    let (mut a, mut b, mut played) = two(&device, "ids2").await;
    let mode = |id: Value, m: &str| json!({ "jsonrpc": "2.0", "id": id, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": m } });
    a.send(mode(json!(900), "a"));
    a.send(mode(json!("webacp:t2:900"), "a2"));
    b.send(mode(json!(900), "b"));
    let ids: Vec<Value> = vec![
        played.next().await["id"].clone(),
        played.next().await["id"].clone(),
        played.next().await["id"].clone(),
    ];
    assert_eq!(
        ids,
        [json!(900), json!("webacp:t2:900"), json!("webacp:t2:900:1")]
    );
    for (id, m) in [
        (json!("webacp:t2:900:1"), "b"),
        (json!("webacp:t2:900"), "a2"),
        (json!(900), "a"),
    ] {
        played.say(json!({ "jsonrpc": "2.0", "id": id, "result": { "mode": m } }));
    }
    assert_eq!(b.answer(900).await.0["result"]["mode"], "b");
    let (answer, before) = a.answer(900).await;
    assert_eq!(answer["result"]["mode"], "a");
    assert_eq!(
        before,
        [json!({ "jsonrpc": "2.0", "id": "webacp:t2:900", "result": { "mode": "a2" } })]
    );
    assert!(b.quiet(100).await, "nothing of A's for B");
}

#[tokio::test]
async fn two_pages_may_use_the_same_request_ids() {
    let device = Device::new("ids");
    let (mut a, mut b, mut played) = two(&device, "ids").await;
    a.send(json!({ "jsonrpc": "2.0", "id": 900, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": "a" } }));
    b.send(json!({ "jsonrpc": "2.0", "id": 900, "method": "session/set_mode", "params": { "sessionId": "s1", "modeId": "b" } }));
    let first = played.next().await;
    let second = played.next().await;
    assert_eq!(
        (first["id"].clone(), second["id"].clone()),
        (json!(900), json!("webacp:t2:900"))
    );
    played.say(json!({ "jsonrpc": "2.0", "id": second["id"], "result": { "mode": "b" } }));
    played.say(json!({ "jsonrpc": "2.0", "id": 900, "result": { "mode": "a" } }));
    assert_eq!(
        b.answer(900).await.0,
        json!({ "jsonrpc": "2.0", "id": 900, "result": { "mode": "b" } })
    );
    assert_eq!(a.answer(900).await.0["result"]["mode"], "a");
    assert!(
        a.quiet(100).await && b.quiet(50).await,
        "each answer to its own page only"
    );
}

#[tokio::test]
async fn each_page_keeps_its_own_encryption() {
    use ed25519_dalek::{Signer as _, SigningKey};
    use webacp_proto::auth;
    let device = Device::new("e2e");
    let mut pages = Vec::new();
    for (channel, seed) in [(1u32, 5u8), (2, 6)] {
        let browser = SigningKey::from_bytes(&[seed; 32]);
        let key = auth::b64(&browser.verifying_key().to_bytes());
        device.pair(&key, ORIGIN);
        let mut page = device.connect_plain(channel, &key, ORIGIN, None);
        let x = crate::pages::e2e::tests::Page::new();
        let sig = auth::b64(
            &browser
                .sign(auth::e2e_offer_text(&device.cfg.device, &x.public).as_bytes())
                .to_bytes(),
        );
        page.send(json!({ "jsonrpc": "2.0", "method": "_webacp/e2e/offer", "params": { "pub": x.public, "sig": sig } }));
        let accept = page.recv().await;
        let session = x.finish(&accept["params"]);
        pages.push((page, session));
    }
    async fn ask(
        page: &mut Page,
        session: &mut crate::pages::e2e::Session,
        message: Value,
    ) -> Value {
        page.send(serde_json::from_str(&session.seal(&message.to_string())).unwrap());
        loop {
            let sealed = page.recv().await;
            let opened: Value =
                serde_json::from_str(&session.open(&sealed["params"]).unwrap()).unwrap();
            if opened["id"] == message["id"] {
                return opened;
            }
        }
    }
    let waiting = crate::agents::run::scripted::expect("e2e");
    let (a, sa) = &mut pages[0];
    let folder = ask(
        a,
        sa,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/workspace" }),
    )
    .await["result"]["path"]
        .clone();
    a.send(serde_json::from_str(&sa.seal(&json!({ "jsonrpc": "2.0", "id": 2, "method": "initialize", "params": { "protocolVersion": 1, "_meta": { "webacp": { "agent": "e2e" } } } }).to_string())).unwrap());
    let mut played = expect_reply(waiting).await;
    let init = played.next().await;
    played.say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1 } }));
    a.send(serde_json::from_str(&sa.seal(&json!({ "jsonrpc": "2.0", "id": 3, "method": "session/new", "params": { "cwd": folder, "mcpServers": [] } }).to_string())).unwrap());
    let new = played.next().await;
    played.say(json!({ "jsonrpc": "2.0", "id": new["id"], "result": { "sessionId": "s1" } }));
    for _ in 0..2 {
        let sealed = a.recv().await;
        sa.open(&sealed["params"]).unwrap();
    }
    let (b, sb) = &mut pages[1];
    let attached = ask(b, sb, json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/attach", "params": { "sessionId": "s1" } })).await;
    assert_eq!(attached["result"]["terminal"], 2);
    let line = chunk("agent_message_chunk", "secret words").to_string();
    played.says_line(line.clone());
    let mut frames = Vec::new();
    for (page, session) in pages.iter_mut() {
        let sealed = loop {
            let sealed = page.recv().await;
            let opened = session.open(&sealed["params"]).unwrap();
            if opened == line {
                break sealed;
            }
        };
        assert!(
            !sealed.to_string().contains("secret"),
            "the relay sees no plaintext"
        );
        frames.push(sealed["params"]["c"].clone());
    }
    assert_ne!(
        frames[0], frames[1],
        "sealed for each page with its own keys"
    );
}

#[tokio::test]
async fn a_revoked_page_is_let_go_at_once() {
    let device = Device::new("revoke");
    let (mut a, mut b, played) = two(&device, "revoke").await;
    device.revoke("k2");
    let frame = tokio::time::timeout(Duration::from_secs(5), b.out.recv())
        .await
        .unwrap()
        .unwrap();
    let (channel, payload) = proto::decode(&frame).unwrap();
    assert_eq!(channel, proto::CONTROL);
    assert!(
        payload.contains("\"channel\":2") && payload.contains("revoked"),
        "{payload}"
    );
    assert_eq!(
        a.notice("_webacp/terminals").await.0["params"]["terminals"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    played.say(chunk("agent_message_chunk", "after"));
    next_from_agent(&mut a).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(200), b.out.recv())
            .await
            .map_or(true, |f| f.is_none())
    );
}

#[tokio::test]
async fn when_the_agent_exits_every_page_hears_it() {
    let device = Device::new("exit");
    let (mut a, mut b, mut played) = two(&device, "exit").await;
    a.request("session/prompt", says("first"));
    played.next().await;
    let p2 = b.request("session/prompt", says("second"));
    b.notice("_webacp/queue").await;
    played.exit();
    let (failed, _) = b.answer(p2).await;
    assert_eq!(failed["error"]["code"], AGENT_UNAVAILABLE, "{failed}");
    assert_eq!(
        b.notice("_webacp/agent_exited").await.0["params"]["agent"],
        "exit"
    );
    assert_eq!(
        a.notice("_webacp/agent_exited").await.0["params"]["agent"],
        "exit"
    );
    let id = a.request("session/prompt", says("hello?"));
    assert_eq!(a.answer(id).await.0["error"]["code"], AGENT_UNAVAILABLE);
    assert_eq!(device.cfg.lot.len(), 0);
}

#[tokio::test]
async fn an_agent_takes_so_many_pages() {
    let device = Device::new("cap");
    let mut a = device.connect(1, "k1").await;
    let _played = started(&device, &mut a, "cap", "s1").await;
    let mut pages = Vec::new();
    for n in 2..=(crate::agents::run::MAX_TERMINALS as u32 + 1) {
        let key = format!("cap{n}");
        device.pair(&key, ORIGIN);
        let mut page = device.connect(n, &key).await;
        let id = page.request("_webacp/attach", json!({ "sessionId": "s1" }));
        let (answer, _) = page.answer(id).await;
        pages.push((page, answer));
    }
    let (_, last) = pages.pop().unwrap();
    assert!(
        pages
            .iter()
            .all(|(_, answer)| answer.get("result").is_some())
    );
    assert_eq!(last["error"]["code"], POLICY_DENIED, "{last}");
}

#[tokio::test]
async fn the_info_says_what_the_device_can_do() {
    let device = Device::new("info");
    let mut a = device.connect(1, "k1").await;
    let id = a.request("_webacp/info", json!({}));
    let (info, _) = a.answer(id).await;
    let features: Vec<&str> = info["result"]["features"]
        .as_array()
        .expect("a list")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(features.contains(&"terminals"), "{features:?}");
    assert!(
        features.contains(&"workspace-write-if-unchanged"),
        "{features:?}"
    );
    assert!(
        !features.contains(&"speak-words"),
        "0.3's `_webacp/speak` did not come back with 0.10's speech: {features:?}"
    );
    assert_eq!(
        info["result"]["limits"]["terminals"],
        crate::agents::run::MAX_TERMINALS
    );
    assert_eq!(
        info["result"]["limits"]["queued"],
        crate::agents::run::MAX_QUEUED
    );
    assert_eq!(
        (
            info["result"]["limits"]["parkSeconds"].clone(),
            info["result"]["limits"]["maxParked"].clone()
        ),
        (json!(7200), json!(8))
    );
    assert_eq!(
        (
            info["result"]["speech"].clone(),
            info["result"]["manage"].clone()
        ),
        // 0.10: speech on the computer; none installed here. Voice
        // calls (§3.8.1) take the microphone at 16 kHz.
        (
            json!({ "engine": "webacp-speech", "languages": [], "call": { "rate": 16000 } }),
            json!(false)
        )
    );
}

// --- With what 0.5–0.8 added ---

/// 0.7: the device no longer transcribes; an `audio` block for an agent
/// that takes none is saved and becomes a note. The other pages see the
/// prompt as the agent and the record got it, not the recording.
#[tokio::test]
async fn a_voice_message_reaches_the_other_pages_as_the_agent_got_it() {
    use base64::Engine as _;
    let device = Device::new("voice");
    let (mut a, mut b, mut played) = two(&device, "voice").await;
    let mut wav = b"RIFF\x24\0\0\0WAVEfmt ".to_vec();
    wav.extend([0u8; 40]);
    let data = base64::engine::general_purpose::STANDARD.encode(&wav);
    let p = a.request("session/prompt", json!({ "sessionId": "s1", "prompt": [{ "type": "audio", "mimeType": "audio/wav", "data": data }] }));
    let got = played.next().await;
    let note = got["params"]["prompt"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(note["type"], "text");
    assert!(
        note["text"]
            .as_str()
            .unwrap()
            .starts_with("[The person sent a voice message"),
        "{note}"
    );
    let (started, _) = b.notice("_webacp/turn_started").await;
    assert_eq!(
        started["params"]["prompt"],
        json!([note]),
        "what the agent got (its rules aside)"
    );
    assert!(
        !started.to_string().contains(&data),
        "no recording to the other pages"
    );
    played.say(ends(&got["id"], "end_turn"));
    a.answer(p).await;
    b.notice("_webacp/turn_ended").await;
    let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1" }));
    let (read, _) = b.answer(id).await;
    assert_eq!(
        read["result"]["entries"][0]["msg"]["params"]["prompt"],
        json!([note]),
        "and the record"
    );
    if let Some(path) = note["text"]
        .as_str()
        .and_then(|t| t.split("saved at ").nth(1))
        .and_then(|t| t.split(" (").next())
    {
        let _ = std::fs::remove_file(path);
    }
}

/// A page that does not encrypt does not get, in clear through the
/// relay, what an encrypting page's agent says.
#[tokio::test]
async fn a_page_that_does_not_encrypt_cannot_attach_to_an_encrypted_agent() {
    // On a device that takes pages in the clear at all (local development).
    let device = Device::allowing_plaintext("downgrade");
    let mut a = device.sealed(1, 21, ORIGIN, None).await;
    let played = started_sealed(&mut a, "downgrade", "s1").await;
    let mut plain = device.connect_plain(2, "k2", ORIGIN, None);
    let id = plain.request("_webacp/attach", json!({ "sessionId": "s1" }));
    assert_eq!(plain.answer(id).await.0["error"]["code"], E2E_REQUIRED);
    let mut b = device.sealed(3, 22, ORIGIN, None).await;
    let id = b.request("_webacp/attach", json!({ "sessionId": "s1" }));
    assert_eq!(b.answer(id).await.0["result"]["terminal"], 2);
    played.say(chunk("agent_message_chunk", "sealed"));
    for page in [&mut a, &mut b] {
        let heard = loop {
            let m = page.recv().await;
            if m["method"] == "session/update" {
                break m;
            }
        };
        assert_eq!(heard["params"]["update"]["content"]["text"], "sealed");
    }
    assert!(plain.quiet(200).await);

    // A run started in clear takes encrypting pages; after one, no more pages in clear.
    let device = Device::allowing_plaintext("upgrade");
    let mut c = device.connect_plain(1, "k1", ORIGIN, None);
    let _played = started(&device, &mut c, "upgrade", "s1").await;
    let mut d = device.sealed(2, 23, ORIGIN, None).await;
    let id = d.request("_webacp/attach", json!({ "sessionId": "s1" }));
    assert!(d.answer(id).await.0.get("result").is_some());
    let mut e = device.connect_plain(3, "k3", ORIGIN, None);
    let id = e.request("_webacp/attach", json!({ "sessionId": "s1" }));
    assert_eq!(e.answer(id).await.0["error"]["code"], E2E_REQUIRED);
}

/// Two origins can share an app folder's name (`http://x.example` and
/// `https://http-x.example`, 0.8.0's `dir_name`); a run is attached to
/// only from the origin that started it.
#[tokio::test]
async fn only_pages_of_the_same_origin_attach_not_of_the_same_folder_name() {
    let device = Device::new("scope");
    device.pair("h1", "http://x.example");
    device.pair("h2", "https://http-x.example");
    device.pair("h3", "http://x.example");
    let mut a = device.connect_as(1, "h1", "http://x.example", None).await;
    let played = started(&device, &mut a, "scope", "s1").await;
    let mut b = device
        .connect_as(2, "h2", "https://http-x.example", None)
        .await;
    let id = b.request("_webacp/workspace", json!({}));
    assert!(
        b.answer(id).await.0["result"]["path"]
            .as_str()
            .unwrap()
            .ends_with("/apps/http-x.example"),
        "one folder for both (as in 0.8.0)"
    );
    let id = b.request("_webacp/attach", json!({ "sessionId": "s1" }));
    assert_eq!(
        b.answer(id).await.0["error"]["code"],
        AGENT_UNAVAILABLE,
        "but not its agent"
    );
    let mut c = device.connect_as(3, "h3", "http://x.example", None).await;
    let id = c.request("_webacp/attach", json!({ "sessionId": "s1" }));
    assert!(c.answer(id).await.0.get("result").is_some());
    played.say(chunk("agent_message_chunk", "x"));
    assert!(b.quiet(200).await);
}

/// A page revoked while it is on a shared agent: its waiting prompts are
/// dropped, its turn is cancelled, the other pages go on.
#[tokio::test]
async fn a_revoked_page_takes_back_what_it_asked_and_the_others_go_on() {
    let device = Device::new("revokeq");
    let (mut a, mut b, mut played) = two(&device, "revokeq").await;
    b.request("session/prompt", says("from b"));
    let first = played.next().await;
    a.request("session/prompt", says("from a"));
    b.request("session/prompt", says("b again"));
    loop {
        let (queue, _) = a.notice("_webacp/queue").await;
        if queue["params"]["items"].as_array().unwrap().len() == 2 {
            break;
        }
    }
    device.revoke("k2");
    assert_eq!(
        played.next().await,
        json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } }),
        "its turn stops"
    );
    let (queue, _) = a.notice("_webacp/queue").await;
    let left: Vec<String> = queue["params"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| words(&i["prompt"]))
        .collect();
    assert_eq!(left, ["from a"], "its waiting prompt is gone");
    assert_eq!(
        a.notice("_webacp/terminals").await.0["params"]["terminals"],
        json!([{ "terminal": 1, "label": "" }])
    );
    played.say(ends(&first["id"], "cancelled"));
    assert_eq!(words(&played.next().await["params"]["prompt"]), "from a");
    assert!(
        played.quiet(200).await,
        "\"b again\" never reaches the agent"
    );
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(5), b.out.recv())
            .await
            .unwrap()
            .unwrap();
        if proto::decode(&frame).unwrap().0 == proto::CONTROL {
            assert!(frame.contains("revoked"), "B is closed: {frame}");
            break;
        }
    }
}

/// Since the agent waits two hours by default (`park_minutes`), a run
/// whose only page was revoked ends instead (0.8.0 parked it).
#[tokio::test]
async fn a_revoked_page_alone_on_its_agent_ends_it() {
    let device = Device::new("revokealone");
    let mut a = device.connect(1, "k1").await;
    let mut played = started(&device, &mut a, "revokealone", "s1").await;
    device.revoke("k1");
    let closed = tokio::time::timeout(Duration::from_secs(5), played.heard.recv())
        .await
        .unwrap();
    assert!(closed.is_none(), "the agent's input closed");
    assert_eq!(device.cfg.lot.len(), 0, "not parked");
}

/// A browser the owner let in (§14) attaches under the label of its
/// grant; revoking that grant lets it go at once and nothing more is
/// mirrored to it.
#[tokio::test]
async fn an_account_page_attaches_under_its_grant_and_is_let_go_when_revoked() {
    let device = Device::new("account");
    let (owner, key) = device.grant("Lin's phone");
    let mut a = device.connect(1, "k1").await;
    let played = started(&device, &mut a, "account", "s1").await;
    let mut b = device.sealed(2, 31, ORIGIN, Some(owner)).await;
    assert_eq!(b.key, key);
    let id = b.request("_webacp/attach", json!({ "sessionId": "s1" }));
    let (attached, _) = b.answer(id).await;
    assert_eq!(
        attached["result"]["terminals"][1],
        json!({ "terminal": 2, "label": "Lin's phone" }),
        "{attached}"
    );
    assert_eq!(
        a.notice("_webacp/terminals").await.0["params"]["terminals"][1]["label"],
        "Lin's phone"
    );
    crate::device::account::revoke_key(&device.cfg.home, &key).unwrap();
    let _ = device.cfg.revoked.send(());
    let frame = tokio::time::timeout(Duration::from_secs(5), b.out.recv())
        .await
        .unwrap()
        .unwrap();
    let (channel, payload) = proto::decode(&frame).unwrap();
    assert!(
        channel == proto::CONTROL && payload.contains("revoked"),
        "{payload}"
    );
    assert_eq!(
        a.notice("_webacp/terminals").await.0["params"]["terminals"],
        json!([{ "terminal": 1, "label": "" }])
    );
    played.say(chunk("agent_message_chunk", "after"));
    next_from_agent(&mut a).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(200), b.out.recv())
            .await
            .map_or(true, |f| f.is_none()),
        "nothing more for B"
    );
}

/// 0.5–0.6: managing the computer stays the console's (`may_manage`);
/// attaching gives a page nothing of it, and the console reaches no
/// app's agent.
#[tokio::test]
async fn attaching_makes_no_page_a_manager_and_the_console_reaches_no_app_agent() {
    let device = Device::new("manage");
    let (_a, mut b, _played) = two(&device, "manage").await;
    for method in [
        "_webacp/manage",
        "_webacp/manage/restart",
        "_webacp/manage/terminal/open",
    ] {
        let id = b.request(method, json!({}));
        assert_eq!(
            b.answer(id).await.0["error"]["code"],
            POLICY_DENIED,
            "{method}"
        );
    }
    let mut console = device
        .sealed(3, 41, crate::admin::manage::CONSOLE, None)
        .await;
    let id = console.request("_webacp/info", json!({}));
    assert_eq!(console.answer(id).await.0["result"]["manage"], true);
    let id = console.request("_webacp/attach", json!({ "sessionId": "s1" }));
    assert_eq!(
        console.answer(id).await.0["error"]["code"],
        AGENT_UNAVAILABLE
    );
    // Its terminals (`_webacp/manage/terminal/*`) are its own, apart from §3.13's.
    let id = console.request(
        "_webacp/manage/terminal/input",
        json!({ "term": "t1", "data": "ls\n" }),
    );
    assert_eq!(
        console.answer(id).await.0["error"]["code"],
        INVALID_PARAMS,
        "no such terminal"
    );
}

/// 0.9: reading a file is per request and per page: an attached page
/// reads relative to the conversation's folder, in parts, and never a
/// file that holds secrets, as the page that started the agent does.
#[tokio::test]
async fn an_attached_page_reads_files_as_the_page_that_started_the_agent() {
    let device = Device::new("fileread");
    let (mut a, mut b, _played) = two(&device, "fileread").await;
    let folder = device.base.join("apps/a.example");
    std::fs::write(folder.join("notes.md"), "0123456789").unwrap();
    std::fs::write(folder.join(".env"), "TOKEN=x").unwrap();
    for page in [&mut a, &mut b] {
        let id = page.request(
            "_webacp/file/read",
            json!({ "path": "notes.md", "offset": 2, "length": 3 }),
        );
        let (part, _) = page.answer(id).await;
        assert_eq!(
            (
                part["result"]["offset"].clone(),
                part["result"]["base64"].clone(),
                part["result"]["size"].clone()
            ),
            (json!(2), json!("MjM0"), json!(10)),
            "page {}: {part}",
            page.channel
        );
        let id = page.request("_webacp/file/read", json!({ "path": ".env" }));
        assert_eq!(
            page.answer(id).await.0["error"]["code"],
            POLICY_DENIED,
            "page {}",
            page.channel
        );
    }
    // 0.10.4: `~/` is the home folder, for either page alike (nothing
    // of it is shared here).
    let mut from_home = Vec::new();
    for page in [&mut a, &mut b] {
        let id = page.request(
            "_webacp/file/read",
            json!({ "path": format!("~/webacp-no-such-file-{}", std::process::id()) }),
        );
        from_home.push(page.answer(id).await.0["error"].clone());
    }
    assert!(from_home[0]["code"].is_i64(), "{from_home:?}");
    assert_eq!(from_home[0], from_home[1]);
    let mut other = device.connect(3, "other").await;
    let id = other.request(
        "_webacp/file/read",
        json!({ "path": folder.join("notes.md") }),
    );
    assert_eq!(
        other.answer(id).await.0["error"]["code"],
        INVALID_PARAMS,
        "another app's folder is not shared with it"
    );
}

#[tokio::test]
async fn uploaded_pdf_can_be_read_back_and_resource_blobs_are_saved_on_disk() {
    use base64::Engine as _;

    let device = Device::new("fileupload");
    let (mut a, mut b, mut played) = two(&device, "fileupload").await;
    let pdf = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n";
    let b64 = base64::engine::general_purpose::STANDARD.encode(pdf);

    // 1. Browser uploads PDF via `_webacp/file/upload` into workspace `files/uploads/`
    let id = a.request(
        "_webacp/file/upload",
        json!({
            "name": "AI 应用开发-谢钦-2026.6.pdf",
            "mime": "application/pdf",
            "base64": b64,
        }),
    );
    let (uploaded, _) = a.answer(id).await;
    let saved_path = uploaded["result"]["path"]
        .as_str()
        .expect("upload returns path");
    assert_eq!(uploaded["result"]["mime"], "application/pdf");
    assert_eq!(uploaded["result"]["size"], pdf.len());
    assert!(
        saved_path.contains("files/uploads/"),
        "expected upload in files/uploads/: {saved_path}"
    );
    assert_eq!(std::fs::read(saved_path).unwrap(), pdf);

    // 2. `_webacp/file/read` can read that uploaded PDF back for preview across reloads.
    let id = a.request("_webacp/file/read", json!({ "path": saved_path }));
    let (read_back, _) = a.answer(id).await;
    assert_eq!(read_back["result"]["mime"], "application/pdf");
    assert_eq!(read_back["result"]["base64"], b64);

    // 3. Direct ACP `resource.blob` inside `session/prompt` is also saved to disk and rewritten.
    let _p = a.request(
        "session/prompt",
        json!({
            "sessionId": "s1",
            "prompt": [
                { "type": "text", "text": "参考这个pdf" },
                {
                    "type": "resource",
                    "resource": {
                        "uri": "attachment:///resume%20final.pdf",
                        "mimeType": "application/pdf",
                        "blob": b64
                    }
                }
            ]
        }),
    );
    let got = played.next().await;
    let blocks = got["params"]["prompt"].as_array().unwrap();
    let user_block = &blocks[blocks.len() - 2];
    let file_block = &blocks[blocks.len() - 1];
    assert_eq!(user_block["text"], "参考这个pdf");
    let rewritten = file_block["text"].as_str().unwrap();
    assert!(
        rewritten.contains("resume final.pdf")
            && rewritten.contains("application/pdf")
            && rewritten.contains("saved on this computer at "),
        "unexpected rewritten block: {rewritten}"
    );
    let (started, _) = b.notice("_webacp/turn_started").await;
    assert!(
        !started.to_string().contains(&b64),
        "base64 blob must not remain in prompt broadcast"
    );
}

/// Two pages answering the same version of a proposal must see one
/// successful write and one conflict, even when both answers are sent at once.
#[tokio::test]
async fn only_one_page_can_replace_the_same_workspace_revision() {
    use sha2::{Digest, Sha256};

    let device = Device::new("workspace-conflict");
    let mut a = device.connect(1, "k1").await;
    let mut b = device.connect(2, "k2").await;
    let id = a.request("_webacp/workspace", json!({}));
    let (opened, _) = a.answer(id).await;
    let folder = std::path::Path::new(opened["result"]["path"].as_str().unwrap());
    let path = "proposals/plan.md";
    let original = "# 计划\r\nStatus: open\r\n";
    let id = a.request(
        "_webacp/workspace/write",
        json!({ "path": path, "content": original }),
    );
    let (created, _) = a.answer(id).await;
    assert_eq!(created["result"]["bytes"], original.len());
    assert!(created["result"].get("written").is_none());

    let digest = format!("{:x}", Sha256::digest(original.as_bytes()));
    let update = |answer: &str| json!({ "path": path, "content": answer, "ifSha256": digest });
    let a_id = a.request("_webacp/workspace/write", update("approved"));
    let b_id = b.request("_webacp/workspace/write", update("declined"));
    let ((a_reply, _), (b_reply, _)) = tokio::join!(a.answer(a_id), b.answer(b_id));
    let (winner, text, conflict) = if a_reply["result"]["written"] == true {
        (&a_reply, "approved", &b_reply)
    } else {
        (&b_reply, "declined", &a_reply)
    };
    assert_eq!(
        winner["result"],
        json!({ "path": path, "written": true, "bytes": text.len() })
    );
    assert_eq!(
        conflict["result"],
        json!({ "path": path, "written": false, "reason": "changed" })
    );
    assert_eq!(std::fs::read_to_string(folder.join(path)).unwrap(), text);
}

/// 0.8: any page of the app writes its files and sets up its folder;
/// neither reaches the agent nor its record, whoever is on it.
#[tokio::test]
async fn the_apps_files_and_setup_from_any_page_leave_the_agent_alone() {
    let device = Device::new("appfiles");
    let (mut a, mut b, mut played) = two(&device, "appfiles").await;
    let p = a.request("session/prompt", says("go"));
    let prompt = played.next().await;
    b.notice("_webacp/turn_started").await;
    let id = b.request(
        "_webacp/workspace/write",
        json!({ "path": "proposals/plan.md", "content": "{}" }),
    );
    let (written, _) = b.answer(id).await;
    assert_eq!(written["result"]["bytes"], 2, "{written}");
    let id = b.request(
        "_webacp/workspace/setup",
        json!({ "rules": "Plans go in proposals/." }),
    );
    assert!(b.answer(id).await.0.get("result").is_some());
    assert!(played.quiet(200).await, "nothing reaches the agent");
    played.say(chunk("agent_message_chunk", "still here"));
    assert_eq!(
        next_from_agent(&mut a).await["params"]["update"]["content"]["text"],
        "still here"
    );
    assert_eq!(
        next_from_agent(&mut b).await["params"]["update"]["content"]["text"],
        "still here"
    );
    played.say(ends(&prompt["id"], "end_turn"));
    a.answer(p).await;
    let folder = device.base.join("apps/a.example");
    assert_eq!(
        std::fs::read_to_string(folder.join("proposals/plan.md")).unwrap(),
        "{}"
    );
    let record = std::fs::read_to_string(folder.join(".webacp/conversations/s1.jsonl")).unwrap();
    assert_eq!(
        record.lines().count(),
        3,
        "the prompt, the words, the end: {record}"
    );
}

// --- With what 0.10 added: speech on the computer (§3.8) ---

/// The next thing webacp asks of the speech program a test plays.
async fn asked(program: &mut mpsc::UnboundedReceiver<String>) -> Value {
    let line = tokio::time::timeout(Duration::from_secs(5), program.recv())
        .await
        .expect("webacp asked the speech program in time")
        .expect("webacp still talks to the speech program");
    serde_json::from_str(&line).expect("JSON")
}

/// 0.10: a page has text read aloud (`_webacp/speech/say`); the sound
/// comes back to that page. With several pages on one agent it is still
/// that page's alone: the others get what the agent says, never what a
/// page had read aloud, and a stream's name is each page's own.
#[tokio::test]
async fn what_a_page_has_read_aloud_only_that_page_hears() {
    use webacp_speech::proto::Event;
    let device = Device::new("aloud");
    let speech = device.cfg.speech.clone();
    let mut program = speech.played("en").await;
    let (mut a, mut b, mut played) = two(&device, "aloud").await;
    let audio = |stream: &str, seq: u64, text: &str| Event::Audio {
        stream: stream.into(),
        seq,
        rate: 24_000,
        pcm: "AAAA".into(),
        text: Some(text.into()),
    };

    // A's turn; A has the reply read aloud as it comes.
    let p = a.request("session/prompt", says("read me the plan"));
    let prompt = played.next().await;
    played.say(chunk("agent_message_chunk", "Here is the plan."));
    let id = a.request(
        "_webacp/speech/say",
        json!({ "stream": "reply", "text": "Here is the plan.", "more": false }),
    );
    let (said, _) = a.answer(id).await;
    assert_eq!(said["result"]["stream"], "reply", "{said}");
    let say = asked(&mut program).await;
    assert_eq!(
        (say["op"].clone(), say["stream"].clone()),
        (json!("say"), json!("1\u{1f}reply")),
        "named after A's connection: {say}"
    );
    speech.program_says(audio("1\u{1f}reply", 0, "Here is the plan."));
    speech.program_says(Event::Done {
        stream: "1\u{1f}reply".into(),
        stopped: false,
    });
    let (heard, _) = a.notice("_webacp/speech/audio").await;
    assert_eq!(
        heard["params"],
        json!({ "stream": "reply", "seq": 0, "rate": 24_000, "data": "AAAA",
            "mimeType": "audio/pcm;encoding=s16le", "text": "Here is the plan." })
    );
    let (done, _) = a.notice("_webacp/speech/done").await;
    assert_eq!(
        done["params"],
        json!({ "stream": "reply", "stopped": false })
    );
    played.say(ends(&prompt["id"], "end_turn"));
    a.answer(p).await;
    // B saw the turn and the words, and nothing of the reading.
    let (_, seen) = b.notice("_webacp/turn_ended").await;
    let methods: Vec<&str> = seen.iter().filter_map(|m| m["method"].as_str()).collect();
    assert_eq!(methods, ["_webacp/turn_started", "session/update"]);
    assert!(b.quiet(200).await);

    // The same stream name on B is B's own.
    let id = b.request(
        "_webacp/speech/say",
        json!({ "stream": "reply", "text": "Mine.", "more": true }),
    );
    b.answer(id).await;
    assert_eq!(asked(&mut program).await["stream"], "2\u{1f}reply");
    speech.program_says(audio("2\u{1f}reply", 0, "Mine."));
    let (heard, _) = b.notice("_webacp/speech/audio").await;
    assert_eq!(heard["params"]["text"], "Mine.");
    // (A hears nothing of it: checked below, after its own `done`.)

    // A stops what it has read aloud: its own, not B's.
    let id = a.request("_webacp/speech/stop", json!({}));
    let (stopped, before) = a.answer(id).await;
    assert!(stopped.get("result").is_some(), "{stopped}");
    assert_eq!(
        before
            .iter()
            .filter_map(|m| m["method"].as_str())
            .collect::<Vec<_>>(),
        ["_webacp/turn_ended"],
        "A's own turn's end, and nothing B had read aloud: {before:?}"
    );
    let stop = asked(&mut program).await;
    assert_eq!(
        (stop["op"].clone(), stop["stream"].clone()),
        (json!("stop"), json!("1\u{1f}*"))
    );

    // A goes: what it was reading stops; B stays on the agent and goes
    // on hearing its own.
    a.close();
    b.notice("_webacp/terminals").await;
    assert_eq!(asked(&mut program).await["stream"], "1\u{1f}*");
    speech.program_says(audio("1\u{1f}reply", 1, "For a page that left."));
    speech.program_says(audio("2\u{1f}reply", 1, "Still mine."));
    let (heard, before) = b.notice("_webacp/speech/audio").await;
    assert_eq!(heard["params"]["text"], "Still mine.");
    assert!(before.is_empty(), "{before:?}");
    assert!(b.quiet(200).await);
    assert!(program.try_recv().is_err(), "nothing of B's was stopped");
}

/// A voice call (§3.8.1) on an agent several pages are on: its turns are
/// turns of the run. The other page sees them as any turn it did not
/// start (the words heard, not the device's own words to the agent);
/// the call's words wait behind another page's turn, whose reply is not
/// read to the caller and which the caller's cut-in does not stop; a
/// cut-in stops the call's own turn. The speech program is played by
/// the test, and the words are given as its hearing would give them.
#[tokio::test]
async fn a_call_takes_its_turn_among_the_pages_on_an_agent() {
    let device = Device::new("callturn");
    let speech = device.cfg.speech.clone();
    let mut program = speech.played("en").await;
    let (mut a, mut b, mut played) = two(&device, "callturn").await;
    let hears = |turn: u64, text: &str| {
        let words = json!({ "turn": turn, "text": text, "lang": "en" });
        device
            .cfg
            .pages
            .notify("a.example", crate::speech::call::WORDS, &words);
    };
    let text = |words: &str| json!({ "type": "text", "text": words });

    // A calls; B only watches the conversation go on.
    let id = a.request("_webacp/voice/call", json!({ "sessionId": "s1" }));
    let (called, _) = a.answer(id).await;
    assert_eq!(
        called["result"],
        json!({ "rate": 16000, "encoding": "s16le" }),
        "{called}"
    );
    assert_eq!(asked(&mut program).await["op"], "warm");
    let id = b.request("_webacp/voice/hangup", json!({}));
    b.answer(id).await;
    let id = b.request("_webacp/voice/tap", json!({}));
    let (none, _) = b.answer(id).await;
    assert_eq!(
        none["error"]["code"], INVALID_PARAMS,
        "the call is A's alone: {none}"
    );

    // The person says something: the call prompts the agent as A.
    hears(1, "Book a table");
    let (heard, _) = a.notice("_webacp/voice/heard").await;
    let turn = heard["params"]["turn"].as_str().unwrap().to_string();
    let prompt = played.next().await;
    let blocks = prompt["params"]["prompt"].as_array().unwrap();
    assert_eq!(
        blocks[blocks.len() - 2..],
        [text("Book a table"), text(crate::speech::call::PREAMBLE)],
        "the words, then the device's own, without marks"
    );
    // B sees a turn another page started: the words, nothing else.
    let (started, before) = b.notice("_webacp/turn_started").await;
    assert!(before.is_empty(), "{before:?}");
    assert_eq!(
        (
            started["params"]["prompt"].clone(),
            started["params"]["mine"].clone()
        ),
        (json!([text("Book a table")]), json!(false))
    );
    // The reply reaches both pages; it is read aloud to A only.
    played.say(chunk("agent_message_chunk", "For when?"));
    for page in [&mut a, &mut b] {
        let (update, _) = page.notice("session/update").await;
        assert_eq!(update["params"]["update"]["content"]["text"], "For when?");
    }
    let say = asked(&mut program).await;
    assert_eq!(
        (say["op"].clone(), say["text"].clone()),
        (json!("say"), json!("For when?"))
    );
    played.say(ends(&prompt["id"], "end_turn"));
    let (ended, before) = a.notice("_webacp/voice/turn_ended").await;
    assert_eq!(
        (
            ended["params"]["turn"].as_str(),
            ended["params"]["stopReason"].as_str()
        ),
        (Some(turn.as_str()), Some("end_turn"))
    );
    assert!(
        before
            .iter()
            .all(|m| m.get("id").is_none() || m.get("method").is_some()),
        "the answer to the device's own prompt is not the page's: {before:?}"
    );
    let (ended, _) = b.notice("_webacp/turn_ended").await;
    assert_eq!(
        (
            ended["params"]["mine"].clone(),
            ended["params"]["stopReason"].clone()
        ),
        (json!(false), json!("end_turn"))
    );
    assert_eq!(
        asked(&mut program).await["op"],
        "say",
        "the reading is closed"
    );
    assert!(
        b.quiet(100).await,
        "nothing of the call itself reaches the other page"
    );

    // B's turn is under way when the person speaks again: the words
    // wait in the device's queue, as any page's prompt would.
    let pb = b.request("session/prompt", says("from the other page"));
    let theirs = played.next().await;
    a.notice("_webacp/turn_started").await;
    hears(2, "And a taxi");
    a.notice("_webacp/voice/heard").await;
    let (queue, _) = b.notice("_webacp/queue").await;
    assert_eq!(
        queue["params"]["items"][0]["prompt"],
        json!([text("And a taxi")])
    );
    assert!(played.quiet(100).await, "one turn at a time");
    // The other page's reply is not the call's to read aloud, and the
    // person talking on does not stop the other page's turn.
    played.say(chunk("agent_message_chunk", "Their answer."));
    a.notice("session/update").await;
    let id = a.request("_webacp/voice/tap", json!({}));
    a.answer(id).await;
    assert!(played.quiet(150).await, "no cancel of another page's turn");
    assert!(
        tokio::time::timeout(Duration::from_millis(150), program.recv())
            .await
            .is_err(),
        "nor is its reply read to the caller"
    );
    // B's turn ends: the call's words go in, and B sees that turn too.
    played.say(ends(&theirs["id"], "end_turn"));
    b.answer(pb).await;
    let waited = played.next().await;
    let blocks = waited["params"]["prompt"].as_array().unwrap();
    assert_eq!(blocks[0], text("And a taxi"));
    let (started, _) = b.notice("_webacp/turn_started").await;
    assert_eq!(
        (
            started["params"]["prompt"].clone(),
            started["params"]["mine"].clone(),
            started["params"]["queued"].is_string()
        ),
        (json!([text("And a taxi")]), json!(false), true)
    );
    // Now the turn is the call's own: the person cutting in stops it.
    played.say(chunk("agent_message_chunk", "A taxi at"));
    a.notice("session/update").await;
    assert_eq!(asked(&mut program).await["op"], "say");
    let id = a.request("_webacp/voice/tap", json!({}));
    a.answer(id).await;
    let cancel = played.next().await;
    assert_eq!(cancel["method"], "session/cancel", "{cancel}");
    played.say(ends(&waited["id"], "cancelled"));
    let (ended, _) = a.notice("_webacp/voice/turn_ended").await;
    assert_eq!(ended["params"]["stopReason"], "cancelled");

    // The record holds the person's words, not the device's own.
    let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1" }));
    let (read, _) = b.answer(id).await;
    let record = read["result"]["entries"].to_string();
    assert!(record.contains("Book a table") && record.contains("And a taxi"));
    assert!(!record.contains("Voice conversation"), "{record}");

    // A leaves the agent: its call ends; B stays on the agent.
    let id = a.request("_webacp/stop", json!({}));
    let (left, before) = a.answer(id).await;
    assert_eq!(left["result"], json!({ "stopped": true, "ended": false }));
    assert!(
        before.iter().any(|m| m["method"] == "_webacp/voice/ended"),
        "{before:?}"
    );
}

/// 0.10: with speech recognition on the computer, a voice message for
/// an agent that takes no audio becomes its words, and the device tells
/// the page that sent it (`_webacp/voice/transcript`). That page only:
/// the other pages see the prompt as the agent and the record got it,
/// the words in it, not the recording.
#[tokio::test]
async fn a_voice_message_heard_here_is_told_to_the_page_that_sent_it() {
    use base64::Engine as _;
    use webacp_speech::proto::Event;
    let device = Device::new("heard");
    let speech = device.cfg.speech.clone();
    let mut program = speech.played("en").await;
    let (mut a, mut b, mut played) = two(&device, "heard").await;
    let mut wav = b"RIFF\x24\0\0\0WAVEfmt ".to_vec();
    wav.extend([0u8; 40]);
    let data = base64::engine::general_purpose::STANDARD.encode(&wav);
    let p = a.request("session/prompt", json!({ "sessionId": "s1", "prompt": [{ "type": "audio", "mimeType": "audio/wav", "data": data }] }));
    let hear = asked(&mut program).await;
    assert_eq!(hear["op"], "transcribe", "{hear}");
    assert!(played.quiet(100).await, "the agent waits for the words");
    speech.program_says(Event::Transcript {
        id: hear["id"].as_u64().unwrap(),
        text: "Book a table".into(),
        lang: Some("en".into()),
        sound: None,
    });
    let (told, _) = a.notice("_webacp/voice/transcript").await;
    assert_eq!(
        told["params"],
        json!({ "text": "Book a table", "language": "en" })
    );
    let note = json!({ "type": "text", "text": "[Voice message, transcribed on this computer] Book a table" });
    let got = played.next().await;
    assert_eq!(
        got["params"]["prompt"].as_array().unwrap().last(),
        Some(&note)
    );
    let (started, before) = b.notice("_webacp/turn_started").await;
    assert!(before.is_empty(), "{before:?}");
    assert_eq!(
        started["params"]["prompt"],
        json!([note]),
        "what the agent got (its rules aside)"
    );
    played.say(ends(&got["id"], "end_turn"));
    a.answer(p).await;
    let (_, before) = b.notice("_webacp/turn_ended").await;
    assert!(before.is_empty(), "{before:?}");
    assert!(
        b.quiet(200).await,
        "no transcript for a page that sent none"
    );
    // The record and the conversation's name hold the words.
    let id = b.request("_webacp/conversations/read", json!({ "sessionId": "s1" }));
    let (read, _) = b.answer(id).await;
    assert_eq!(
        read["result"]["entries"][0]["msg"]["params"]["prompt"],
        json!([note])
    );
    let id = b.request("_webacp/conversations", json!({}));
    let (list, _) = b.answer(id).await;
    assert_eq!(
        list["result"]["conversations"][0]["title"], "Book a table",
        "{list}"
    );
}
