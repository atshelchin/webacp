//! `webacp up`: connect to the relay and serve this computer's agents until
//! stopped (or restarted into a new version).

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context as _;

use crate::admin::{manage, update};
use crate::agents::{self, managed, mcp, run, shell_env};
use crate::config::{Config, DEFAULT_MAX_AGENTS};
use crate::device::home::{Home, Identity};
use crate::device::{account, hostname, pairing, status};
use crate::pages::{channel, push, relay};
use crate::{speech, ui, workspace};

use super::login::first_login;
use super::relay_or_config;

/// `webacp up`: the folders to share are the ones given, else the config's,
/// else the current folder.
pub async fn up_command(
    home: Home,
    relay: Option<String>,
    roots: Vec<PathBuf>,
    log_file: Option<PathBuf>,
) -> anyhow::Result<()> {
    let relay = relay_or_config(relay, &home)?;
    first_login(&home, &relay).await?;
    let config = home.config()?;
    let roots = if !roots.is_empty() {
        roots
    } else if !config.roots.is_empty() {
        config.roots
    } else {
        vec![std::env::current_dir()?]
    };
    // Run as the background service (it logs to a file): speech is installed unless turned off.
    up(home, relay, roots, log_file.is_some()).await
}

/// `up`: tell the relay about an owner it has not heard of yet, and ring
/// `revoked` when pairings or account permissions change (a
/// `webacp revoke` or `logout` in another process).
fn account_watch(cfg: Arc<Config>) {
    tokio::spawn(async move {
        if let Ok(Some(owner)) = cfg.home.owner()
            && let Some(token) = owner.token.as_deref()
        {
            match account::tell_relay(
                &cfg.relay,
                &cfg.identity,
                &cfg.name,
                Some((&owner.owner, token)),
            )
            .await
            {
                Ok(_) => {
                    let _ = cfg.home.owner_reported(owner);
                }
                Err(e) => tracing::warn!("could not tell the relay whose this computer is: {e:#}"),
            }
        }
        let stamp = |home: &Home| {
            [
                "pairings.json",
                "account.json",
                "grants.json",
                "revoked.json",
            ]
            .map(|f| {
                std::fs::metadata(home.dir().join(f))
                    .and_then(|m| m.modified())
                    .ok()
            })
        };
        let mut last = stamp(&cfg.home);
        let mut ticks: u32 = 0;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let now = stamp(&cfg.home);
            if now != last {
                last = now;
                let _ = cfg.revoked.send(());
            }
            // Hourly: program keys that ended by themselves (expired, or an
            // old owner's) leave the relay, then this list (§2.10).
            ticks = ticks.wrapping_add(1);
            if ticks % 1800 == 1 {
                sweep_program_keys(&cfg).await;
            }
        }
    });
}

/// Remove program keys that ended by themselves from the relay, and then
/// from grants.json; one the relay could not be told about stays listed
/// (not usable) for the next try.
async fn sweep_program_keys(cfg: &Config) {
    use account::Registry as _;
    let registry = pairing::Registry {
        relay: &cfg.relay,
        identity: &cfg.identity,
        device_name: &cfg.name,
    };
    for g in account::ended_program_keys(&cfg.home) {
        match registry.unregister(&g.key).await {
            Ok(()) => {
                let _ = account::forget(&cfg.home, &g.key, g.issued);
            }
            Err(e) => {
                tracing::debug!("could not remove an ended program key from the relay: {e:#}")
            }
        }
    }
}

/// What `up` says about end-to-end encryption, which every page must use
/// unless the owner turned that off for local development.
pub fn encryption_warnings(config: &crate::device::home::Config) -> Vec<String> {
    let mut lines = Vec::new();
    if config.allow_unencrypted_pages {
        lines.push(
            "  ! allow_unencrypted_pages is on: pages that do not encrypt are taken, and the relay can read them and write as them. For local development only.".into(),
        );
    }
    if config.require_e2e == Some(false) && !config.allow_unencrypted_pages {
        lines.push(
            "  ! require_e2e = false no longer turns encryption off: every page must encrypt (allow_unencrypted_pages, for local development only).".into(),
        );
    }
    lines
}

/// Ctrl-C, or the SIGTERM launchd and systemd stop a service with.
async fn stop_signal() -> &'static str {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).expect("a SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "interrupted",
            _ = term.recv() => "terminated",
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        "interrupted"
    }
}

pub async fn up(
    home: Home,
    relay: String,
    roots: Vec<PathBuf>,
    service: bool,
) -> anyhow::Result<()> {
    let roots = roots
        .iter()
        .map(|r| {
            let real = r
                .canonicalize()
                .with_context(|| format!("folder {}", r.display()))?;
            if !real.is_dir() {
                anyhow::bail!("{} is not a folder", r.display());
            }
            Ok(real)
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let identity = home.identity()?;
    // Reading the login shell's environment takes a second or more: the
    // relay is connected to meanwhile, and what it sends waits until the
    // device is ready to serve it.
    let env = tokio::spawn(shell_env::capture());
    let (device, ready) = tokio::sync::watch::channel(None);
    let link = relay::Link {
        relay: relay.clone(),
        device: identity.device.clone(),
        identity: home.identity()?,
    };
    let connection = relay::run(link, ready);
    tokio::pin!(connection);
    let cfg = tokio::select! {
        cfg = start(home, relay, roots, identity, env, service) => cfg?,
        result = &mut connection => return result,
    };
    let _ = device.send(Some(cfg.clone()));
    let mut restarting = false;
    let result = tokio::select! {
        result = &mut connection => result,
        signal = stop_signal() => {
            tracing::info!("stopping ({signal})");
            eprintln!("stopping");
            Ok(())
        }
        _ = cfg.restart.notified() => {
            restarting = true;
            Ok(())
        }
    };
    if restarting {
        tracing::info!("restarting into the new version");
        // Keep polling the relay connection briefly so final replies (such as
        // `_webacp/update`'s `{ "updated": true }`) flush over the WebSocket.
        let _ = tokio::time::timeout(std::time::Duration::from_millis(300), &mut connection).await;
    }
    cfg.apis.stop_all().await;
    cfg.running.end_all();
    status::remove(&cfg.home);
    if restarting {
        update::restart()?;
        return Ok(()); // Windows: the new process runs on its own
    }
    result
}

/// Everything but the connection: the device, ready to serve pages, its
/// banner shown and its background work started.
async fn start(
    home: Home,
    relay: String,
    roots: Vec<PathBuf>,
    identity: Identity,
    env: tokio::task::JoinHandle<shell_env::ShellEnv>,
    service: bool,
) -> anyhow::Result<Arc<Config>> {
    let config = home.config()?;
    let env = env.await?;
    update::use_shell_proxy(&env.extra);
    let agents = agents::all(&config.agents);
    let mcp = mcp::Hub::start().await?;
    let pairings = home.pairings()?;
    let max_agents = config.max_agents.unwrap_or(DEFAULT_MAX_AGENTS);
    let apps_dir = workspace::apps_dir(&home)?;

    let p = ui::Paint::err();
    const W: usize = 7;
    eprintln!();
    eprintln!(
        "  {} {}  {}",
        p.bold("webacp"),
        p.dim(env!("CARGO_PKG_VERSION")),
        p.dim(&format!("· {} · {}", hostname(), identity.device))
    );
    eprintln!();
    eprintln!("{}", p.row("Relay", &relay, W));
    eprintln!(
        "{}",
        p.row(
            "Folders",
            &roots
                .iter()
                .map(|r| ui::tilde(r))
                .collect::<Vec<_>>()
                .join(", "),
            W
        )
    );
    let shown: Vec<String> = agents
        .iter()
        .map(|spec| {
            if spec.available(&env.path) {
                format!("{} {}", p.green("●"), spec.name)
            } else {
                p.dim(&format!("○ {}", spec.name))
            }
        })
        .collect();
    eprintln!("{}", p.row("Agents", &shown.join("  "), W));
    let apps = match pairings.len() {
        0 => p.yellow("none paired yet: `webacp pair <code>` or `webacp link`"),
        n => format!("{n} paired"),
    };
    eprintln!("{}", p.row("Apps", &apps, W));
    let speech = speech::Speech::new(&home.data_dir(), config.speech.clone());
    let langs = speech.languages();
    eprintln!(
        "{}",
        p.row(
            "Speech",
            &if langs.is_empty() {
                p.dim("none installed (`webacp speech add <language>`)")
            } else {
                langs.join(", ")
            },
            W
        )
    );
    for line in encryption_warnings(&config) {
        eprintln!("{}", p.yellow(&line));
        tracing::warn!("{line}");
    }
    eprintln!();
    let cfg = Arc::new(Config {
        relay,
        device: identity.device.clone(),
        name: hostname(),
        identity,
        home,
        roots: std::sync::RwLock::new(roots),
        lock_roots: config.lock_roots,
        env,
        agents,
        mcp,
        max_agents,
        running: Arc::new(run::Running::new()),
        lot: Arc::new(run::Lot::new(config.park_minutes, config.max_parked)),
        status: status::Status::default(),
        require_e2e: !config.allow_unencrypted_pages,
        auto_update: config.auto_update.unwrap_or(true),
        restart: tokio::sync::Notify::new(),
        apps_dir,
        memory: workspace::memory::Memory::new(config.memory.clone()),
        sub3: account::Sub3::from_config(&config.account),
        revoked: tokio::sync::broadcast::channel(16).0,
        jobs: manage::Jobs::default(),
        speech: speech.clone(),
        tasks: workspace::tasks::Tasks::new(&config.tasks),
        apis: workspace::api::ApiRuntime::new(),
        push: push::Push::new(&config.push),
        pages: channel::Pages::default(),
    });
    // The installer turns it on; so does running as the service (an update from before speech, too), unless
    // `[speech] auto = false`. A `webacp up` by hand (a terminal, tests) installs nothing by itself.
    speech::spawn_auto_install(speech, config.speech.auto.unwrap_or(service));
    account_watch(cfg.clone());
    status::spawn_writer(cfg.clone());
    update::spawn(cfg.clone());
    managed::spawn(cfg.clone());
    workspace::memory::spawn(cfg.clone());
    workspace::tasks::spawn(cfg.clone());
    push::forget_revoked(&cfg);
    Ok(cfg)
}
