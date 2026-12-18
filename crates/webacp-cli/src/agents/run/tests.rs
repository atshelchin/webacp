use super::*;

#[test]
fn running_is_capped() {
    let running = Arc::new(Running::new());
    let a = running.claim(2).unwrap();
    let _b = running.claim(2).unwrap();
    assert!(running.claim(2).is_none());
    drop(a);
    assert_eq!(running.count(), 1);
    assert!(running.claim(2).is_some());
}

#[test]
fn a_limit_of_zero_is_no_limit() {
    let running = Arc::new(Running::new());
    let guards: Vec<_> = (0..20).map(|_| running.claim(0).unwrap()).collect();
    assert_eq!(running.count(), 20);
    drop(guards);
}

#[test]
fn park_settings_default_and_stay_in_bounds() {
    let lot = Lot::new(None, None);
    assert_eq!(
        (lot.grace(), lot.max()),
        (Duration::from_secs(2 * 60 * 60), 8)
    );
    let lot = Lot::new(Some(30), Some(3));
    assert_eq!((lot.grace(), lot.max()), (Duration::from_secs(30 * 60), 3));
    let lot = Lot::new(Some(0), Some(0));
    assert_eq!((lot.grace(), lot.max()), (Duration::from_secs(60), 1));
    let lot = Lot::new(Some(100_000), Some(1_000));
    assert_eq!(
        (lot.grace(), lot.max()),
        (Duration::from_secs(24 * 60 * 60), 64)
    );
}

fn lot(grace: Duration, max: usize, buffer: usize) -> Arc<Lot> {
    Arc::new(Lot::with(grace, max, buffer, TERMINAL_BACKLOG))
}

fn joining() -> Joining {
    Joining {
        label: "test".into(),
        tools: None,
        instructions: None,
        sealed: false,
        channel: None,
    }
}

/// A run whose agent is `cat` (it says back every line it is sent),
/// owned by page `owner`, with a session open: it parks.
#[cfg(unix)]
fn echo_run(running: &Arc<Running>, owner: &str) -> AgentRun {
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};
    let mut child = Command::new("cat")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .process_group(0)
        .spawn()
        .expect("cat");
    let mut guard = running.claim(0).unwrap();
    let pid = child.id().unwrap();
    running.1.lock().unwrap().insert(pid);
    guard.1 = Some(pid);
    let mut stdin = child.stdin.take().unwrap();
    let (stdin_tx, mut stdin_rx) = crate::pipe::channel();
    tokio::spawn(async move {
        while let Some(mut line) = stdin_rx.recv().await {
            line.push('\n');
            if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                break;
            }
        }
    });
    let stdout = child.stdout.take().unwrap();
    let (lines_tx, lines) = crate::pipe::channel();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            if !lines_tx.send(line).await {
                break;
            }
        }
    });
    let (guard_slot, calls) = crate::agents::mcp::Hub::detached().register(1);
    let ends = Ends {
        stdin: stdin_tx,
        stop_reader: Default::default(),
        lines,
        child,
        stderr: Arc::new(Mutex::new(VecDeque::new())),
    };
    let page_tools = PageTools {
        slot: 1,
        guard: guard_slot,
        calls,
    };
    let mut run = AgentRun::assemble(
        NEXT_RUN.fetch_add(1, Ordering::SeqCst),
        crate::agents::builtin().remove(0),
        Some(owner.to_string()),
        ends,
        page_tools,
        guard,
        crate::workspace::Recorder::new("echo", None),
    );
    run.sessions = vec!["s1".into()];
    run
}

/// Whether `what` comes true within 5 s.
async fn until(what: impl Fn() -> bool) -> bool {
    for _ in 0..100 {
        if what() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

#[cfg(unix)]
#[tokio::test]
async fn a_parked_run_waits_its_grace_then_ends() {
    let running = Arc::new(Running::new());
    let lot = lot(Duration::from_millis(400), 8, PARK_BUFFER_BYTES);
    let run = echo_run(&running, "k");
    let id = run.id;
    lot.park(run);
    assert_eq!(running.count(), 0, "a parked run does not count as running");
    let listed = lot.list("k");
    assert_eq!((listed.len(), listed[0]["run"].as_u64()), (1, Some(id)));
    assert!(listed[0]["parkedSeconds"].is_u64());
    assert!(lot.list("another page").is_empty());
    assert!(until(|| lot.len() == 0).await, "it ends after its grace");
    assert!(
        until(|| running.1.lock().unwrap().is_empty()).await,
        "and its process with it"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_resumed_run_brings_what_it_said_while_parked() {
    let running = Arc::new(Running::new());
    let lot = lot(Duration::from_secs(60), 8, PARK_BUFFER_BYTES);
    let run = echo_run(&running, "k");
    let id = run.id;
    run.send(
        &json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1" } }),
    );
    lot.park(run);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        lot.resume(id, "another page", joining()).is_none(),
        "only its own page"
    );
    let (run, _, buffer) = lot.resume(id, "k", joining()).expect("resumed");
    assert_eq!(buffer.len(), 1);
    assert!(buffer[0].contains("session/update"));
    assert_eq!((running.count(), lot.len()), (1, 0), "it counts again");
    run.leave(true);
}

#[cfg(unix)]
#[tokio::test]
async fn the_oldest_parked_run_goes_over_the_cap() {
    let running = Arc::new(Running::new());
    let lot = lot(Duration::from_secs(60), 2, PARK_BUFFER_BYTES);
    let runs: Vec<AgentRun> = (0..3).map(|_| echo_run(&running, "k")).collect();
    let first = runs[0].id;
    for run in runs {
        lot.park(run);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(lot.len(), 2);
    assert!(
        lot.list("k")
            .iter()
            .all(|r| r["run"].as_u64() != Some(first))
    );
    assert!(
        until(|| running.1.lock().unwrap().len() == 2).await,
        "the oldest one ended"
    );
    assert_eq!(lot.end_owned("k"), 2);
    assert!(until(|| running.1.lock().unwrap().is_empty()).await);
}

/// A page that does not keep up is let go; the agent and the other
/// page go on as if it were not there.
#[cfg(unix)]
#[tokio::test]
async fn a_page_that_falls_behind_holds_up_no_one() {
    let running = Arc::new(Running::new());
    let lot = Arc::new(Lot::with(
        Duration::from_secs(60),
        8,
        PARK_BUFFER_BYTES,
        2_000,
    ));
    let (_, a) = lot.start(
        echo_run(&running, "k"),
        Some(("app".into(), "https://app.example".into())),
        None,
        Some(joining()),
    );
    let a = a.unwrap();
    let (mut slow, ..) = lot.attach("https://app.example", "s1", joining()).unwrap();
    let live = a.live.clone();
    let reader = tokio::spawn(async move {
        let mut a = a;
        let mut heard = 0;
        while heard < 100 {
            match a.recv().await {
                Some(ToTerminal::Line(line)) if line.contains("\"plan\"") => heard += 1,
                Some(_) => {}
                None => panic!("the page that keeps up stays"),
            }
        }
        a
    });
    let line = json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
        "update": { "sessionUpdate": "plan", "entries": [], "pad": "x".repeat(100) } } });
    for _ in 0..100 {
        live.with_run(|run| run.send(&line));
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    let a = tokio::time::timeout(Duration::from_secs(5), reader)
        .await
        .expect("everything, in time")
        .unwrap();
    let mut last = None;
    while let Some(item) = tokio::time::timeout(Duration::from_secs(5), slow.recv())
        .await
        .unwrap()
    {
        if let ToTerminal::Line(line) = item {
            last = Some(line);
        }
    }
    assert!(
        last.unwrap().contains("_webacp/detached"),
        "it is told why, last"
    );
    assert_eq!(live.locked(|st| st.terminals.len()), 1);
    assert_eq!(running.count(), 1);
    a.leave(true);
}

/// What waits in the connection to the relay counts toward a page's backlog
/// until the socket has written it, and pages take turns on the socket. The
/// connection stalls: the page that was also sent a large file goes over
/// its limit and is let go (`_webacp/detached`); the other, under its
/// limit, gets every line, and is not kept waiting behind the first page's
/// queue once the connection moves again.
#[cfg(unix)]
#[tokio::test]
async fn a_page_the_connection_cannot_keep_up_with_is_let_go() {
    use crate::pages::uplink::Uplink;
    use tokio_tungstenite::tungstenite::{Error, Message};
    use webacp_proto as proto;

    const LINES: usize = 8;
    let line = json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
        "update": { "sessionUpdate": "plan", "entries": [], "pad": "x".repeat(150) } } });
    let frame_bytes = proto::encode(1, &line.to_string()).len();
    // Room for every line, not for the lines and the file as well.
    let limit = frame_bytes * LINES + frame_bytes / 2;
    let running = Arc::new(Running::new());
    let lot = Arc::new(Lot::with(
        Duration::from_secs(60),
        8,
        PARK_BUFFER_BYTES,
        limit,
    ));
    let uplink = Uplink::new(lot.clone());
    let on = |channel| Joining {
        channel: Some(channel),
        ..joining()
    };
    let (_, first) = lot.start(
        echo_run(&running, "k"),
        Some(("app".into(), "https://app.example".into())),
        None,
        Some(on(1)),
    );
    let first = first.unwrap();
    let (second, ..) = lot.attach("https://app.example", "s1", on(2)).unwrap();
    let live = first.live.clone();
    let second_terminal = second.terminal;
    // Page 1 is being sent a large file, in three parts, before the agent
    // says anything.
    for _ in 0..3 {
        uplink.push(proto::encode(1, &"f".repeat(limit / 4)));
    }
    // Each page's channel hands what its run sends to the connection, as
    // `pages::channel` does; how many messages, and how many of the
    // agent's lines, each handed over.
    let handed = Arc::new([AtomicUsize::new(0), AtomicUsize::new(0)]);
    let plans = Arc::new([AtomicUsize::new(0), AtomicUsize::new(0)]);
    for (page, number) in [(first, 1u32), (second, 2u32)] {
        let (uplink, handed, plans) = (uplink.clone(), handed.clone(), plans.clone());
        tokio::spawn(async move {
            let mut page = page;
            while let Some(item) = page.recv().await {
                if let ToTerminal::Line(line) = item {
                    let at = number as usize - 1;
                    handed[at].fetch_add(1, Ordering::SeqCst);
                    if line.contains("\"plan\"") {
                        plans[at].fetch_add(1, Ordering::SeqCst);
                    }
                    uplink.push(proto::encode(number, &line));
                }
            }
        });
    }
    // The agent speaks while the connection writes nothing.
    for _ in 0..LINES {
        live.with_run(|run| run.send(&line));
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert!(
        until(|| plans[1].load(Ordering::SeqCst) == LINES).await,
        "page 2 took every line"
    );
    assert!(
        until(|| live.locked(|st| st.terminals.len()) == 1).await,
        "page 1 was let go"
    );
    assert!(plans[0].load(Ordering::SeqCst) < LINES);

    // The connection moves again, slowly: a frame a millisecond.
    let written = Arc::new(Mutex::new(Vec::<(u32, String)>::new()));
    let sink =
        futures_util::sink::unfold(written.clone(), |written, message: Message| async move {
            tokio::time::sleep(Duration::from_millis(1)).await;
            if let Message::Text(text) = message {
                let (channel, payload) = proto::decode(text.as_str()).expect("a frame");
                written.lock().unwrap().push((channel, payload.to_string()));
            }
            Ok::<_, Error>(written)
        });
    let writer = {
        let uplink = uplink.clone();
        tokio::spawn(async move { crate::pages::relay::write(Box::pin(sink), &uplink).await })
    };
    let total = 3 + handed[0].load(Ordering::SeqCst) + handed[1].load(Ordering::SeqCst);
    assert!(
        until(|| written.lock().unwrap().len() == total).await,
        "everything was written"
    );
    let written = written.lock().unwrap().clone();
    let of = |page: u32| -> Vec<&String> {
        written
            .iter()
            .filter(|(channel, _)| *channel == page)
            .map(|(_, payload)| payload)
            .collect()
    };
    let (one, two) = (of(1), of(2));
    assert!(
        one.last().unwrap().contains("_webacp/detached"),
        "page 1 is told why, last"
    );
    let plans_of = |lines: &[&String]| lines.iter().filter(|l| l.contains("\"plan\"")).count();
    assert!(plans_of(&one) < LINES, "page 1 did not get every line");
    assert_eq!(plans_of(&two), LINES, "page 2 got every line");
    assert!(!two.iter().any(|line| line.contains("_webacp/detached")));
    let order: Vec<u32> = written.iter().map(|(channel, _)| *channel).collect();
    assert_eq!(
        order[..4],
        [1, 2, 1, 2],
        "page 2 takes turns with page 1 from its first line on"
    );
    assert_eq!(
        lot.sending(1).load(Ordering::SeqCst),
        0,
        "written: not waiting"
    );
    assert_eq!(lot.sending(2).load(Ordering::SeqCst), 0);
    writer.abort();
    live.leave(second_terminal, true);
}

#[cfg(unix)]
#[tokio::test]
async fn a_parked_run_that_says_too_much_ends() {
    let running = Arc::new(Running::new());
    let lot = lot(Duration::from_secs(60), 8, 100);
    let run = echo_run(&running, "k");
    run.send(&json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "x": "x".repeat(200) } }));
    lot.park(run);
    assert!(until(|| lot.len() == 0).await, "given up");
    assert!(
        until(|| running.1.lock().unwrap().is_empty()).await,
        "process ended"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn marked_blocks_reach_the_agent_unmarked_and_in_order() {
    let running = Arc::new(Running::new());
    let mut run = echo_run(&running, "k");
    run.send_from_page(&json!({ "jsonrpc": "2.0", "id": 5, "method": "session/prompt", "params": { "sessionId": "s1", "prompt": [
        { "type": "text", "text": "<guide>Draw.</guide>", "_meta": { "webacp": { "context": true }, "x": 1 } },
        { "type": "text", "text": "Plan my week" },
        { "type": "text", "text": "Notes", "_meta": { "webacp": { "context": true } } }] } }));
    let line = tokio::time::timeout(Duration::from_secs(5), run.lines.recv())
        .await
        .unwrap()
        .unwrap();
    let got: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(
        got["params"]["prompt"],
        json!([{ "type": "text", "text": "<guide>Draw.</guide>", "_meta": { "x": 1 } },
               { "type": "text", "text": "Plan my week" }, { "type": "text", "text": "Notes" }])
    );
    run.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_permission_request_expires_while_parked_and_the_page_hears_of_it() {
    let running = Arc::new(Running::new());
    let lot = lot(Duration::from_secs(60), 8, PARK_BUFFER_BYTES);
    let mut run = echo_run(&running, "k");
    let id = run.id;
    let asked = Instant::now()
        .checked_sub(PERMISSION_TIMEOUT)
        .expect("this computer has been up for 5 minutes");
    run.pending_permissions
        .insert(id_key(&json!(7)), (json!(7), asked));
    lot.park(run);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (run, _, buffer) = lot.resume(id, "k", joining()).expect("resumed");
    assert!(
        run.live
            .with_run(|run| run.pending_permissions.is_empty())
            .unwrap(),
        "answered `cancelled`"
    );
    assert!(
        buffer
            .iter()
            .any(|l| l.contains("_webacp/permission_expired") && l.contains(r#""id":7"#)),
        "{buffer:?}"
    );
    run.leave(true);
}

/// A call's cut-in cancels the turn while the agent's question is already on
/// its way: it arrives after the cancel, and is answered `cancelled` at
/// once (nobody is left to answer it; the turn would hang on it).
#[cfg(unix)]
#[tokio::test]
async fn a_question_that_comes_after_a_cut_in_is_answered_cancelled() {
    let running = Arc::new(Running::new());
    let lot = lot(Duration::from_secs(60), 8, PARK_BUFFER_BYTES);
    let (_, a) = lot.start(
        echo_run(&running, "k"),
        Some(("app".into(), "https://app.example".into())),
        None,
        Some(joining()),
    );
    let mut a = a.unwrap();
    let live = a.live.clone();
    let terminal = a.terminal;
    live.locked(|st| {
        st.turn = Some(Turn {
            number: 1,
            key: "p1".into(),
            session: Some("s1".into()),
            terminal,
            from: Value::Null,
            queued: None,
            cut: false,
        })
    });
    let cancel =
        json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s1" } });
    assert!(live.cancel_own(terminal, &cancel));
    // `cat` says it back: the agent asks, after the cancel.
    let ask = json!({ "jsonrpc": "2.0", "id": 7, "method": "session/request_permission",
        "params": { "sessionId": "s1", "options": [], "toolCall": { "toolCallId": "t7" } } });
    live.with_run(|run| run.send(&ask));
    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match a.recv().await {
                Some(ToTerminal::Line(line)) if line.contains("_webacp/answered") => break line,
                Some(_) => {}
                None => panic!("the page stays"),
            }
        }
    })
    .await
    .expect("the page hears it was closed");
    let closed: Value = serde_json::from_str(&closed).unwrap();
    assert_eq!(closed["params"]["id"], 7);
    assert_eq!(closed["params"]["from"], Value::Null);
    assert!(live.locked(|st| st.open.is_empty()), "nothing left open");
    assert!(
        live.with_run(|run| run.pending_permissions.is_empty())
            .unwrap()
    );
    // Not every question: one for a turn that was not cut waits for the person.
    live.locked(|st| st.turn.as_mut().unwrap().cut = false);
    live.with_run(|run| {
        run.send(
            &json!({ "jsonrpc": "2.0", "id": 8, "method": "session/request_permission",
        "params": { "sessionId": "s1", "options": [], "toolCall": { "toolCallId": "t8" } } }),
        )
    });
    assert!(
        until(|| live.locked(|st| st.open.len() == 1)).await,
        "it waits for the person"
    );
    a.leave(true);
}
