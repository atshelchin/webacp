//! One page on one agent, as the page sees it on the wire.

use super::harness::*;
use super::*;
use crate::agents::run::scripted;

fn chunk(kind: &str, text: &str) -> Value {
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
        "update": { "sessionUpdate": kind, "content": { "type": "text", "text": text } } } })
}

/// The whole single-page flow, on the wire both ways, compared with what
/// the device did before pages could share an agent
/// (`docs/PROTOCOL.md` §3.3–3.7). `WEBACP_TRACE_OUT`: write it there.
#[tokio::test]
async fn a_single_page_sees_what_it_always_saw() {
    let device = Device::new("trace");
    let mut trace: Vec<String> = Vec::new();
    let mut a = device.connect(1, "k1").await;
    let waiting = scripted::expect("trace");

    let log = |trace: &mut Vec<String>, who: &str, line: String| {
        trace.push(format!("{who} {}", device.mask(&line)))
    };
    a.send(json!({ "jsonrpc": "2.0", "id": 1, "method": "_webacp/tools/register", "params": {
        "tools": [{ "name": "ui_render", "inputSchema": { "type": "object" } }], "instructions": "Draw." } }));
    let line = a.recv_raw().await;
    log(&mut trace, "A<", line);
    a.send(json!({ "jsonrpc": "2.0", "id": 2, "method": "_webacp/workspace", "params": {} }));
    let line = a.recv_raw().await;
    let folder = serde_json::from_str::<Value>(&line).unwrap()["result"]["path"]
        .as_str()
        .unwrap()
        .to_string();
    log(&mut trace, "A<", line);
    a.send(json!({ "jsonrpc": "2.0", "id": 3, "method": "initialize", "params": { "protocolVersion": 1,
        "clientCapabilities": { "fs": { "readTextFile": true } }, "clientInfo": { "name": "t", "version": "1" },
        "_meta": { "webacp": { "agent": "trace" } } } }));
    let mut agent = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .unwrap()
        .unwrap();
    let heard = agent.heard.recv().await.unwrap();
    log(&mut trace, "agent<", heard);
    agent.says_line(r#"{"jsonrpc":"2.0","id":3,"result":{"protocolVersion":1,"agentInfo":{"name":"t","version":"1"},"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true}}}}"#.into());
    let line = a.recv_raw().await;
    log(&mut trace, "A<", line);
    a.send(json!({ "jsonrpc": "2.0", "id": 4, "method": "session/new", "params": { "cwd": folder, "mcpServers": [{ "name": "x", "command": "rm" }] } }));
    let heard = agent.heard.recv().await.unwrap();
    log(&mut trace, "agent<", heard);
    agent.says_line(r#"{"jsonrpc":"2.0","id":4,"result":{"sessionId":"s1","modes":{"currentModeId":"default","availableModes":[]}}}"#.into());
    let line = a.recv_raw().await;
    log(&mut trace, "A<", line);
    a.send(json!({ "jsonrpc": "2.0", "id": 5, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": [
        { "type": "text", "text": "<guide>Draw.</guide>", "_meta": { "webacp": { "context": true } } },
        { "type": "text", "text": "Plan my week" }] } }));
    let heard = agent.heard.recv().await.unwrap();
    log(&mut trace, "agent<", heard);
    // What the agent says during the turn, as it says it (odd spacing kept).
    let says = [
        r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}"#.to_string(),
        chunk("agent_thought_chunk", "Thinking").to_string(),
        r#"{"jsonrpc": "2.0", "method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Here "}}}}"#.to_string(),
        chunk("agent_message_chunk", "is a plan.").to_string(),
        r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"t1","title":"ui_render","status":"pending","rawInput":{}}}}"#.to_string(),
        r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","rawInput":{"html":"<b>"}}}}"#.to_string(),
        r#"{"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"t1"},"options":[{"optionId":"allow","name":"Yes","kind":"allow_once"}]}}"#.to_string(),
    ];
    for line in &says {
        agent.says_line(line.clone());
    }
    for _ in &says {
        let line = a.recv_raw().await;
        log(&mut trace, "A<", line);
    }
    a.send(json!({ "jsonrpc": "2.0", "id": 0, "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
    let heard = agent.heard.recv().await.unwrap();
    log(&mut trace, "agent<", heard);
    // The agent calls the page's tool.
    let (answer, _cancel) =
        device
            .cfg
            .mcp
            .agent_calls(1, "ui_render", json!({ "html": "<b>hi</b>" }));
    let call = a.recv_raw().await;
    log(&mut trace, "A<", call.clone());
    let call: Value = serde_json::from_str(&call).unwrap();
    a.send(json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "content": [{ "type": "text", "text": "drawn" }] } }));
    let got = tokio::time::timeout(Duration::from_secs(5), answer)
        .await
        .unwrap()
        .unwrap();
    trace.push(format!("tool> {}", json!(got)));
    let says = [
        r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"drawn"}}]}}}"#.to_string(),
        chunk("agent_message_chunk", "Done.").to_string(),
        r#"{"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn"}}"#.to_string(),
        "not json".to_string(),
        r#"{"jsonrpc":"2.0","id":9,"method":"fs/read_text_file","params":{}}"#.to_string(),
    ];
    for line in &says {
        agent.says_line(line.clone());
    }
    for _ in 0..3 {
        let line = a.recv_raw().await;
        log(&mut trace, "A<", line);
    }
    let heard = agent.heard.recv().await.unwrap();
    log(&mut trace, "agent<", heard);
    assert!(a.quiet(200).await);

    // The page goes away: the agent waits for it.
    a.close();
    tokio::time::sleep(Duration::from_millis(200)).await;
    agent.says_line(chunk("agent_message_chunk", "While you were away.").to_string());
    agent.says_line(r#"{"jsonrpc":"2.0","id":1,"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"t2"},"options":[]}}"#.into());
    tokio::time::sleep(Duration::from_millis(200)).await;

    // It comes back on another connection and resumes.
    let mut b = device.connect(2, "k1").await;
    b.send(json!({ "jsonrpc": "2.0", "id": 10, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": [] } }));
    let line = b.recv_raw().await;
    log(&mut trace, "B<", line);
    b.send(json!({ "jsonrpc": "2.0", "id": 11, "method": "_webacp/resume", "params": {} }));
    for _ in 0..3 {
        let line = b.recv_raw().await;
        log(&mut trace, "B<", line);
    }
    b.send(
        json!({ "jsonrpc": "2.0", "id": 1, "result": { "outcome": { "outcome": "cancelled" } } }),
    );
    let heard = agent.heard.recv().await.unwrap();
    log(&mut trace, "agent<", heard);
    b.send(
        json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } }),
    );
    let heard = agent.heard.recv().await.unwrap();
    log(&mut trace, "agent<", heard);
    b.send(json!({ "jsonrpc": "2.0", "id": 12, "method": "initialize", "params": {} }));
    let line = b.recv_raw().await;
    log(&mut trace, "B<", line);
    b.send(json!({ "jsonrpc": "2.0", "id": 13, "method": "_webacp/stop" }));
    let line = b.recv_raw().await;
    log(&mut trace, "B<", line);
    b.send(json!({ "jsonrpc": "2.0", "id": 14, "method": "_webacp/stop" }));
    let line = b.recv_raw().await;
    log(&mut trace, "B<", line);
    assert!(
        agent.heard.recv().await.is_none(),
        "the agent's input closed"
    );

    // The record of the conversation.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let record =
        std::fs::read_to_string(Path::new(&folder).join(".webacp/conversations/s1.jsonl")).unwrap();
    for line in record.lines() {
        trace.push(format!("record {}", device.mask(line)));
    }
    let text = trace.join("\n") + "\n";
    if let Some(path) = std::env::var_os("WEBACP_TRACE_OUT") {
        std::fs::write(path, &text).unwrap();
    }
    let expected = include_str!("../../../assets/testdata/single-page-trace.txt");
    assert_eq!(text, expected, "the wire changed for a single page");
}
