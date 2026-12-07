//! `webacp`: serves this machine's ACP agents to web apps through a relay.

mod agents;
mod channel;
mod e2e;
mod home;
mod mcp;
mod pairing;
mod relay;
mod run;
mod service;
mod shell_env;
mod status;

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context as _;
use clap::{Parser, Subcommand};

use crate::home::Home;

#[derive(Parser)]
#[command(name = "webacp", version, about = "Use the agents on this computer from web apps")]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Pair with a web app, using the code it shows you
    Pair {
        /// The pairing code, like K7QM-2XPD
        code: String,
        /// The relay's address (default: the one in the config file, else
        /// wss://relay.webacp.dev)
        #[arg(long, env = "WEBACP_RELAY")]
        relay: Option<String>,
        /// Do not ask (pair, and do not start sharing)
        #[arg(long)]
        yes: bool,
    },
    /// Connect to the relay and serve this computer's agents
    Up {
        /// The relay's address (default: the one in the config file)
        #[arg(long, env = "WEBACP_RELAY")]
        relay: Option<String>,
        /// A folder web apps may open sessions in (repeatable; default: the
        /// folders in the config file, else the current folder)
        #[arg(long = "root", value_name = "DIR")]
        roots: Vec<PathBuf>,
        /// Write the log to this file instead of the terminal
        #[arg(long, value_name = "FILE")]
        log_file: Option<PathBuf>,
    },
    /// Run `webacp up` in the background from login on
    Service {
        #[command(subcommand)]
        action: ServiceAction,
    },
    /// Show the background service's log
    Logs {
        /// Keep showing new lines
        #[arg(short, long)]
        follow: bool,
        /// How many lines to show first
        #[arg(short = 'n', long, default_value_t = 50)]
        lines: usize,
    },
    /// Show this device, its settings, and what it is doing now
    Status,
    /// List the agents this computer can serve
    Agents,
    /// List the web apps paired with this device
    Apps,
    /// Unpair a web app (by its origin, or the start of its key)
    Revoke {
        app: String,
        #[arg(long, env = "WEBACP_RELAY")]
        relay: Option<String>,
    },
    /// MCP stdio bridge to the local endpoint (started by agents, not people)
    #[command(hide = true)]
    McpStdio { url: String },
}

#[derive(Subcommand)]
enum ServiceAction {
    /// Install and start it
    Install {
        /// Folders to share (saved in the config file; default: the ones
        /// there, else the current folder)
        #[arg(long = "root", value_name = "DIR")]
        roots: Vec<PathBuf>,
    },
    /// Stop and remove it
    Uninstall,
}

/// What a running `webacp up` works with.
pub struct Config {
    pub relay: String,
    pub device: String,
    /// This computer's name, shown to pages.
    pub name: String,
    pub identity: home::Identity,
    pub home: Home,
    /// Resolved (absolute, symlink-free) folders; never empty.
    pub roots: Vec<PathBuf>,
    pub env: shell_env::ShellEnv,
    pub agents: Vec<agents::AgentSpec>,
    pub mcp: Arc<mcp::Hub>,
    pub max_agents: usize,
    pub running: Arc<run::Running>,
    pub lot: Arc<run::Lot>,
    pub status: status::Status,
    /// Refuse pages that do not encrypt end to end.
    pub require_e2e: bool,
}

/// Agent processes a device runs at once, by default.
const DEFAULT_MAX_AGENTS: usize = 4;

#[tokio::main]
async fn main() -> std::process::ExitCode {
    match run().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("webacp: {error:#}");
            std::process::ExitCode::FAILURE
        }
    }
}

fn init_logging(file: Option<&std::path::Path>) -> anyhow::Result<()> {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "webacp=info".into());
    match file {
        Some(path) => {
            let file = service::open_log(path)?;
            tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_ansi(false)
                .with_writer(std::sync::Mutex::new(file))
                .init();
        }
        None => tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr).init(),
    }
    Ok(())
}

async fn run() -> anyhow::Result<()> {
    let cli = Cli::parse();
    match &cli.command {
        // stdout is the MCP stream here: no logging on it.
        Cmd::McpStdio { url } => return mcp::stdio_bridge(url.clone()).await,
        Cmd::Up { log_file, .. } => init_logging(log_file.as_deref())?,
        _ => init_logging(None)?,
    }
    let home = Home::locate()?;

    match cli.command {
        Cmd::Pair { code, relay, yes } => {
            let relay = relay_or_config(relay, &home)?;
            if !pairing::pair(&home, &relay, &code, yes).await? || yes {
                return Ok(());
            }
            let mut config = home.config()?;
            let roots = if config.roots.is_empty() { vec![std::env::current_dir()?] } else { config.roots.clone() };
            let shown = roots.iter().map(|r| r.display().to_string()).collect::<Vec<_>>().join(", ");
            if !pairing::confirm(&format!("Share your agents in {shown}, now and whenever you log in?"), true) {
                eprintln!("Run `webacp up` in the folder you want to share when you are ready.");
                return Ok(());
            }
            if config.roots.is_empty() {
                config.roots = roots.clone();
                home.save_config(&config)?;
            }
            match service::install(&home) {
                Ok(done) => {
                    eprintln!("Sharing in the background: {done}.");
                    eprintln!("`webacp status` shows what it is doing; `webacp service uninstall` stops it.");
                    Ok(())
                }
                Err(error) => {
                    eprintln!("Could not start a background service ({error:#}); sharing here until you press Ctrl-C.");
                    up(home, relay, roots).await
                }
            }
        }
        Cmd::Up { relay, roots, .. } => {
            let relay = relay_or_config(relay, &home)?;
            let config = home.config()?;
            let roots = if !roots.is_empty() {
                roots
            } else if !config.roots.is_empty() {
                config.roots
            } else {
                vec![std::env::current_dir()?]
            };
            up(home, relay, roots).await
        }
        Cmd::Service { action: ServiceAction::Install { roots } } => {
            relay_or_config(None, &home)?;
            let mut config = home.config()?;
            if !roots.is_empty() || config.roots.is_empty() {
                let roots = if roots.is_empty() { vec![std::env::current_dir()?] } else { roots };
                config.roots = roots
                    .iter()
                    .map(|r| r.canonicalize().with_context(|| format!("folder {}", r.display())))
                    .collect::<anyhow::Result<_>>()?;
                home.save_config(&config)?;
            }
            println!("Installed {}.", service::install(&home)?);
            println!("Sharing {}.", config.roots.iter().map(|r| r.display().to_string()).collect::<Vec<_>>().join(", "));
            Ok(())
        }
        Cmd::Service { action: ServiceAction::Uninstall } => {
            println!("{}.", service::uninstall()?);
            Ok(())
        }
        Cmd::Logs { follow, lines } => service::logs(&home, lines, follow).await,
        Cmd::Status => {
            let identity = home.identity()?;
            let config = home.config()?;
            println!("device    {}  ({})", identity.device, hostname());
            println!("settings  {}", home.dir().display());
            println!("relay     {}", config.relay.as_deref().unwrap_or(DEFAULT_RELAY));
            if config.roots.is_empty() {
                println!("folders   (the folder `webacp up` runs in)");
            }
            for root in &config.roots {
                println!("folder    {}", root.display());
            }
            println!("apps      {} paired (`webacp apps`)", home.pairings()?.len());
            match status::read(&home) {
                None => println!("running   no (`webacp up`, or `webacp service install`)"),
                Some(state) => {
                    let connected = if state["connected"].as_bool() == Some(true) { "connected" } else { "reconnecting" };
                    println!(
                        "running   yes, pid {}, {connected}; {} agent(s) running ({} waiting for their page), limit {}",
                        state["pid"], state["running"], state["parked"], state["maxAgents"]
                    );
                    for ch in state["channels"].as_array().into_iter().flatten() {
                        println!(
                            "page      {}  {}",
                            ch["origin"].as_str().unwrap_or("(a program)"),
                            ch["agent"].as_str().map_or("no agent yet".to_string(), |a| format!("running {a}"))
                        );
                    }
                }
            }
            Ok(())
        }
        Cmd::Agents => {
            let env = shell_env::capture().await;
            for spec in agents::builtin() {
                let found = agents::find_command(&spec.command, &env.path);
                let state = found.map_or("not found".to_string(), |p| p.display().to_string());
                println!("{:<8} {:<12} {}", spec.id, spec.name, state);
            }
            Ok(())
        }
        Cmd::Apps => pairing::list(&home),
        Cmd::Revoke { app, relay } => {
            let relay = relay.or(home.config()?.relay).or_else(|| Some(DEFAULT_RELAY.to_string()));
            pairing::revoke(&home, relay.as_deref(), &app).await
        }
        Cmd::McpStdio { .. } => unreachable!(),
    }
}

/// The public relay, used when neither `--relay` nor the config names one.
pub const DEFAULT_RELAY: &str = "wss://relay.webacp.dev";

fn relay_or_config(flag: Option<String>, home: &Home) -> anyhow::Result<String> {
    let relay = flag.or(home.config()?.relay).unwrap_or_else(|| DEFAULT_RELAY.to_string());
    anyhow::ensure!(
        relay.starts_with("wss://") || relay.starts_with("ws://"),
        "the relay address must start with wss:// (or ws:// for a local relay): {relay}"
    );
    Ok(relay.trim_end_matches('/').to_string())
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

/// This computer's name.
pub fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname writes at most `len` bytes into `buf`.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
            let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
            let name = String::from_utf8_lossy(&buf[..end]).into_owned();
            return name.strip_suffix(".local").unwrap_or(&name).to_string();
        }
    }
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "computer".into())
}

async fn up(home: Home, relay: String, roots: Vec<PathBuf>) -> anyhow::Result<()> {
    let roots = roots
        .iter()
        .map(|r| r.canonicalize().with_context(|| format!("folder {}", r.display())))
        .collect::<anyhow::Result<Vec<_>>>()?;
    let identity = home.identity()?;
    let config = home.config()?;
    let env = shell_env::capture().await;
    let agents = agents::builtin();
    let mcp = mcp::Hub::start().await?;
    let pairings = home.pairings()?;
    let max_agents = config.max_agents.unwrap_or(DEFAULT_MAX_AGENTS).max(1);

    eprintln!("webacp {} — device {} ({})", env!("CARGO_PKG_VERSION"), identity.device, hostname());
    eprintln!("  relay   {relay}");
    for root in &roots {
        eprintln!("  folder  {}", root.display());
    }
    for spec in &agents {
        let found = agents::find_command(&spec.command, &env.path).is_some();
        eprintln!("  agent   {:<8} {}", spec.id, if found { "ready" } else { "not installed" });
    }
    match pairings.len() {
        0 => eprintln!("  apps    none paired yet: `webacp pair <code>`"),
        n => eprintln!("  apps    {n} paired"),
    }
    let cfg = Arc::new(Config {
        relay,
        device: identity.device.clone(),
        name: hostname(),
        identity,
        home,
        roots,
        env,
        agents,
        mcp,
        max_agents,
        running: Arc::new(run::Running::new()),
        lot: Arc::new(run::Lot::default()),
        status: status::Status::default(),
        require_e2e: config.require_e2e,
    });
    status::spawn_writer(cfg.clone());
    let result = tokio::select! {
        result = relay::run(cfg.clone()) => result,
        signal = stop_signal() => {
            tracing::info!("stopping ({signal})");
            eprintln!("stopping");
            Ok(())
        }
    };
    cfg.running.end_all();
    status::remove(&cfg.home);
    result
}
