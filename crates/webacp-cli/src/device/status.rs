//! What a running `webacp up` is doing, for `webacp status`: it writes
//! `state.json` in its home folder every [`WRITE_EVERY`]; a file older than
//! [`STALE_AFTER`] means nothing is running.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};

use crate::config::Config;
use crate::device::home::{Home, now_ms};

const WRITE_EVERY: Duration = Duration::from_secs(2);
const STALE_AFTER_MS: u64 = 10_000;

#[derive(Debug, Clone, Serialize)]
pub struct ChannelStatus {
    pub origin: Option<String>,
    /// A program key's name (§2.10); its `origin` is the app it works as.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
    pub agent: Option<String>,
    pub since: u64,
}

#[derive(Default)]
pub struct Status {
    connected: AtomicBool,
    channels: Mutex<BTreeMap<u32, ChannelStatus>>,
}

impl Status {
    pub fn set_connected(&self, connected: bool) {
        self.connected.store(connected, Ordering::SeqCst);
    }

    pub fn open(&self, channel: u32, origin: Option<String>, program: Option<String>) {
        self.channels.lock().unwrap().insert(
            channel,
            ChannelStatus {
                origin,
                program,
                agent: None,
                since: now_ms(),
            },
        );
    }

    pub fn set_agent(&self, channel: u32, agent: Option<String>) {
        if let Some(entry) = self.channels.lock().unwrap().get_mut(&channel) {
            entry.agent = agent;
        }
    }

    pub fn close(&self, channel: u32) {
        self.channels.lock().unwrap().remove(&channel);
    }

    fn snapshot(&self, cfg: &Config) -> Value {
        json!({
            "pid": std::process::id(),
            "updated": now_ms(),
            "device": cfg.device,
            "relay": cfg.relay,
            "connected": self.connected.load(Ordering::SeqCst),
            "roots": cfg.roots(),
            "channels": self.channels.lock().unwrap().values().cloned().collect::<Vec<_>>(),
            "running": cfg.running.count(),
            "parked": cfg.lot.len(),
            "maxAgents": cfg.max_agents,
            "memory": cfg.memory.as_ref().map(|m| json!({ "updating": m.updating() })),
            "tasks": { "running": cfg.tasks.running() },
            // Where agents are looked for: `webacp status` and `agents` show
            // what this device sees without reading the login shell again.
            "path": cfg.env.path.to_str(),
        })
    }
}

/// Keep `state.json` current while `up` runs; removed on a clean stop.
pub fn spawn_writer(cfg: Arc<Config>) {
    tokio::spawn(async move {
        let path = cfg.home.dir().join("state.json");
        let mut tick = tokio::time::interval(WRITE_EVERY);
        loop {
            tick.tick().await;
            let text = cfg.status.snapshot(&cfg).to_string();
            let path = path.clone();
            let _ =
                tokio::task::spawn_blocking(move || crate::paths::replace(&path, text.as_bytes()))
                    .await;
        }
    });
}

pub fn remove(home: &Home) {
    let _ = std::fs::remove_file(home.dir().join("state.json"));
}

/// The state of a running `up`, if one is running.
pub fn read(home: &Home) -> Option<Value> {
    let text = std::fs::read_to_string(home.dir().join("state.json")).ok()?;
    let state: Value = serde_json::from_str(&text).ok()?;
    let updated = state["updated"].as_u64()?;
    (now_ms().saturating_sub(updated) < STALE_AFTER_MS).then_some(state)
}

#[cfg(all(test, unix))]
#[tokio::test]
async fn state_replacement_leaves_existing_temporary_links_alone() {
    let device = crate::pages::channel::harness::Device::new("state-temp");
    let home = &device.cfg.home;
    let old = home.dir().join("state.json.tmp");
    let other = device.base.join("other");
    std::fs::write(&other, "kept").unwrap();
    std::os::unix::fs::symlink(&other, &old).unwrap();
    spawn_writer(device.cfg.clone());
    let state = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(state) = read(home) {
                break state;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(state["device"], device.cfg.device);
    assert!(std::fs::read_to_string(other).unwrap() == "kept");
    assert!(old.is_symlink());
    assert!(!home.dir().join("state.json").is_symlink());
}

/// A notification on this computer's desktop, best effort (macOS, Linux
/// with `notify-send`); it never waits and never fails the caller.
pub fn notify_desktop(title: &str, body: &str) {
    let quoted = |t: &str| t.replace('\\', "\\\\").replace('"', "\\\"");
    let command = if cfg!(target_os = "macos") {
        Some((
            "osascript",
            vec![
                "-e".to_string(),
                format!(
                    "display notification \"{}\" with title \"{}\"",
                    quoted(body),
                    quoted(title)
                ),
            ],
        ))
    } else if cfg!(target_os = "linux") {
        Some((
            "notify-send",
            vec!["--".to_string(), title.to_string(), body.to_string()],
        ))
    } else {
        None
    };
    if let Some((program, args)) = command
        && let Ok(mut child) = std::process::Command::new(program)
            .args(args)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
    {
        // Reap the child in the background so long-running `webacp up` never leaks zombies.
        let _ = std::thread::Builder::new()
            .name("notify-reap".into())
            .spawn(move || {
                let _ = child.wait();
            });
    }
}
