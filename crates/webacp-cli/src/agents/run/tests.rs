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
    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        while let Some(mut line) = stdin_rx.recv().await {
            line.push('\n');
            if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                break;
            }
        }
    });
    let stdout = child.stdout.take().unwrap();
    let (lines_tx, lines) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            if lines_tx.send(line).is_err() {
                break;
            }
        }
    });
    let (slot_guard, calls) = crate::agents::mcp::Hub::detached().register(1);
    AgentRun {
        id: NEXT_RUN.fetch_add(1, Ordering::SeqCst),
        spec: crate::agents::builtin().remove(0),
        owner: Some(owner.to_string()),
        stdin: stdin_tx,
        lines,
        child,
        stderr: Arc::new(Mutex::new(VecDeque::new())),
        slot: 1,
        calls,
        _slot: slot_guard,
        running: guard,
        takes_options: false,
        mcp_http: false,
        init_id: None,
        init_result: None,
        setups: HashMap::new(),
        setup_context: HashMap::new(),
        context: HashMap::new(),
        sessions: vec!["s1".into()],
        pending_permissions: HashMap::new(),
        started: Instant::now(),
        recorder: crate::workspace::Recorder::new("echo", None),
        _using: None,
    }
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
