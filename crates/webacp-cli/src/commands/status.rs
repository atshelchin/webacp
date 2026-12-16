//! `webacp status`.

use crate::agents::{self, shell_env};
use crate::config::DEFAULT_RELAY;
use crate::device::home::{self, Home};
use crate::device::{account, hostname, status};
use crate::ui;

/// `webacp status`: this device, its settings, and what it is doing now.
pub async fn status(home: Home) -> anyhow::Result<()> {
    let p = ui::Paint::out();
    let identity = home.identity()?;
    let config = home.config()?;
    let path = shell_env::agents_path(&home).await;
    let agents = agents::all(&config.agents);
    const W: usize = 9;
    println!();
    println!(
        "  {} {}  {}",
        p.bold("webacp"),
        p.dim(env!("CARGO_PKG_VERSION")),
        p.dim(&format!("· {}", hostname()))
    );
    println!();
    match status::read(&home) {
        None => {
            println!("  {} {}", p.dot(ui::Dot::Off), p.bold("Not sharing"));
            println!(
                "    {}",
                p.dim(
                    "Start with `webacp up`, or `webacp service install` to share from every login."
                )
            );
        }
        Some(state) => {
            let connected = state["connected"].as_bool() == Some(true);
            let relay = state["relay"].as_str().unwrap_or_default();
            let (dot, what) = if connected {
                (ui::Dot::On, "Sharing")
            } else {
                (ui::Dot::Waiting, "Reconnecting")
            };
            println!(
                "  {} {}  {}",
                p.dot(dot),
                p.bold(what),
                p.dim(&format!("{relay} · pid {}", state["pid"]))
            );
            for root in state["roots"].as_array().into_iter().flatten() {
                println!(
                    "    {}",
                    ui::tilde(std::path::Path::new(root.as_str().unwrap_or_default()))
                );
            }
            let running = state["running"].as_u64().unwrap_or(0);
            let parked = state["parked"].as_u64().unwrap_or(0);
            let mut busy = format!("{running} of {} agents busy", state["maxAgents"]);
            if parked > 0 {
                busy.push_str(&format!(", {parked} kept for pages that may come back"));
            }
            println!("    {}", p.dim(&busy));
            if let Some(dir) = state["memory"]["updating"].as_str() {
                println!(
                    "    {}",
                    p.dim(&format!(
                        "going over a conversation for the memory of {}",
                        ui::tilde(std::path::Path::new(dir))
                    ))
                );
            }
            if let Some(dir) = state["tasks"]["running"].as_str() {
                println!(
                    "    {}",
                    p.dim(&format!(
                        "running a scheduled task of {}",
                        ui::tilde(std::path::Path::new(dir))
                    ))
                );
            }
            let channels = state["channels"].as_array().cloned().unwrap_or_default();
            if !channels.is_empty() {
                println!();
            }
            for ch in channels {
                let page = match (ch["origin"].as_str(), ch["program"].as_str()) {
                    (Some(origin), Some(name)) => {
                        format!("{origin} (program {:?})", account::clean_label(name))
                    }
                    (Some(origin), None) => origin.to_string(),
                    (None, _) => "a program".to_string(),
                };
                let agent = ch["agent"]
                    .as_str()
                    .and_then(|id| agents.iter().find(|a| a.id == id))
                    .map(|a| a.name.clone());
                println!(
                    "    {} {}  {}",
                    p.cyan("→"),
                    page,
                    p.dim(&agent.unwrap_or_else(|| "connected, no agent yet".into()))
                );
            }
        }
    }
    println!();
    println!("{}", p.row("Device", &identity.device, W));
    println!(
        "{}",
        p.row("Relay", config.relay.as_deref().unwrap_or(DEFAULT_RELAY), W)
    );
    let folders = if config.roots.is_empty() {
        p.dim("the folder `webacp up` runs in")
    } else {
        config
            .roots
            .iter()
            .map(|r| ui::tilde(r))
            .collect::<Vec<_>>()
            .join(", ")
    };
    println!("{}", p.row("Folders", &folders, W));
    let apps = home.pairings()?.len();
    let now = home::now_ms();
    let revoked = home.revoked().unwrap_or_default();
    let grants: Vec<_> = home
        .grants()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.expires > now && !revoked.refuses(g, now))
        .collect();
    let programs = grants
        .iter()
        .filter(|g| g.kind == account::Kind::Program)
        .count();
    let signed_in = grants.len() - programs;
    let mut apps = format!("{apps} paired");
    if signed_in > 0 {
        apps.push_str(&format!(", {signed_in} signed in"));
    }
    if programs > 0 {
        apps.push_str(&format!(", {programs} program key(s)"));
    }
    println!(
        "{}",
        p.row("Apps", &format!("{apps}  {}", p.dim("webacp apps")), W)
    );
    println!("{}", p.row("Account", &account_line(&home, &p).await, W));
    let ready: Vec<String> = agents
        .into_iter()
        .filter(|a| a.available(&path))
        .map(|a| a.name)
        .collect();
    let found = if ready.is_empty() {
        p.yellow("none found")
    } else {
        ready.join(", ")
    };
    println!(
        "{}",
        p.row("Agents", &format!("{found}  {}", p.dim("webacp agents")), W)
    );
    println!("{}", p.row("Settings", &ui::tilde(home.dir()), W));
    println!();
    Ok(())
}

/// The `Account` row of `webacp status`.
async fn account_line(home: &Home, p: &ui::Paint) -> String {
    let Ok(Some(owner)) = home.owner() else {
        return p.dim("not signed in  webacp login");
    };
    let shown = account::checksum(&owner.owner).unwrap_or(owner.owner);
    let relay = home
        .config()
        .ok()
        .and_then(|c| c.relay)
        .unwrap_or_else(|| DEFAULT_RELAY.to_string());
    let Ok(identity) = home.identity() else {
        return shown;
    };
    let state = match account::relay_status(&relay, &identity).await {
        Ok(answer) => {
            let a = &answer["account"];
            if a["member"] == true {
                "member".to_string()
            } else if let Some(ends) = a["trialEnds"].as_u64() {
                if ends > home::now_ms() {
                    format!("free until {}", ui::date(ends))
                } else {
                    "free week over: membership needed".to_string()
                }
            } else {
                String::new()
            }
        }
        Err(_) => String::new(),
    };
    format!("{shown}  {}", p.dim(&state))
}
