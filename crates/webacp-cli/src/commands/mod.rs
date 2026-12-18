//! What each `webacp` command does, one file per group of commands;
//! `main.rs` only picks one.

pub mod agents;
pub mod apps;
pub mod context;
pub mod doc;
pub mod login;
pub mod pair;
pub mod service;
pub mod speech;
pub mod status;
pub mod up;
pub mod update;

use crate::config::DEFAULT_RELAY;
use crate::device::home::Home;

pub fn relay_or_config(flag: Option<String>, home: &Home) -> anyhow::Result<String> {
    let relay = flag
        .or(home.config()?.relay)
        .unwrap_or_else(|| DEFAULT_RELAY.to_string());
    anyhow::ensure!(
        relay.starts_with("wss://") || relay.starts_with("ws://"),
        "the relay address must start with wss:// (or ws:// for a local relay): {relay}"
    );
    Ok(relay.trim_end_matches('/').to_string())
}
