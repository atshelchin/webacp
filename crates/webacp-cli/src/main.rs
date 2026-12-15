//! `webacp`: serves this machine's ACP agents to web apps through a relay.

mod account;
mod agents;
mod call;
mod channel;
mod e2e;
mod folders;
mod home;
mod manage;
mod managed;
mod mcp;
mod pairing;
mod push;
mod relay;
mod run;
mod service;
mod shell_env;
mod speech;
mod status;
mod terminal;
mod ui;
mod update;
mod voice;
mod workspace;

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context as _;
use clap::{Parser, Subcommand};

use crate::home::Home;

#[derive(Parser)]
#[command(
    name = "webacp",
    version,
    about = "Use the agents on this computer from web apps"
)]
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
    /// Sign in with your wallet (sub3): web apps you sign in to with the same
    /// wallet can then use this computer, no pairing code needed
    Login {
        #[arg(long, env = "WEBACP_RELAY")]
        relay: Option<String>,
    },
    /// Stop this computer belonging to the wallet it signed in with
    Logout {
        #[arg(long, env = "WEBACP_RELAY")]
        relay: Option<String>,
    },
    /// Show a QR code that connects another device (phone, tablet, …) to
    /// this computer's agents through the web app
    Link {
        /// The relay's address (default: the one in the config file, else
        /// wss://relay.webacp.dev)
        #[arg(long, env = "WEBACP_RELAY")]
        relay: Option<String>,
        /// Make the QR code a link to this web app (`<app>#join=…`), for
        /// a phone's camera; by default it is a `webacp:join?…` invitation
        /// that the app itself scans
        #[arg(long)]
        app: Option<String>,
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
    /// Update webacp to the latest release (it also does this by itself)
    Update,
    /// List the agents this computer can serve
    Agents,
    /// List the web apps paired with this device, and the browsers and
    /// program keys its owner let in
    Apps,
    /// Unpair a web app (by its origin, or the start of its key), or revoke
    /// a browser or a program key (also by the program key's name)
    Revoke {
        app: String,
        #[arg(long, env = "WEBACP_RELAY")]
        relay: Option<String>,
    },
    /// Pack a web app's folder (its data and conversations) into one file,
    /// to move it to another computer
    Export {
        /// The app's origin (https://notes.example.com) or folder name
        app: String,
        /// The file to write (default: <folder>-<date>.tar.gz here)
        #[arg(short, long, value_name = "FILE")]
        output: Option<PathBuf>,
    },
    /// Unpack a web app's folder made by `webacp export`
    Import {
        file: PathBuf,
        /// Put it in place of the folder this computer has for the app (that
        /// one is kept beside it)
        #[arg(long)]
        replace: bool,
    },
    /// Speech on this computer: the languages installed, and adding or
    /// removing one (it is all local; models come from models.webacp.dev)
    Speech {
        #[command(subcommand)]
        action: Option<SpeechAction>,
    },
    /// MCP stdio bridge to the local endpoint (started by agents, not people)
    #[command(hide = true)]
    McpStdio { url: String },
}

#[derive(Subcommand)]
enum SpeechAction {
    /// Install speech for a language (en, zh, yue, ja, ko, fr, de, es, pt, ru)
    Add { lang: String },
    /// Remove a language's speech models
    Remove { lang: String },
    /// List every language and its voices
    Voices,
    /// Turn on installing this computer's language in the background
    /// (the installer runs this; `[speech] auto = false` stays off)
    #[command(hide = true)]
    Auto,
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
    /// Resolved (absolute, symlink-free) folders; never empty. Pages may
    /// add folders (`_webacp/roots/add`) unless `lock_roots`.
    pub roots: std::sync::RwLock<Vec<PathBuf>>,
    pub lock_roots: bool,
    pub env: shell_env::ShellEnv,
    pub agents: Vec<agents::AgentSpec>,
    pub mcp: Arc<mcp::Hub>,
    pub max_agents: usize,
    pub running: Arc<run::Running>,
    pub lot: Arc<run::Lot>,
    pub status: status::Status,
    /// Refuse pages that do not encrypt end to end.
    pub require_e2e: bool,
    /// Look for new releases and update by itself.
    pub auto_update: bool,
    /// Rung when a new binary is in place: `up` restarts into it.
    pub restart: tokio::sync::Notify,
    /// Where each app's own folder goes (§11).
    pub apps_dir: PathBuf,
    /// Keeping each app's memory after its conversations (§11).
    pub memory: Option<Arc<workspace::memory::Memory>>,
    /// Which sub3 a page's sign-in must come from (§14).
    pub sub3: account::Sub3,
    /// Rung when a browser key or an owner is revoked: every channel checks
    /// whether it may stay.
    pub revoked: tokio::sync::broadcast::Sender<()>,
    /// Installs and logins a management page started (§16).
    pub jobs: manage::Jobs,
    /// Speech on this computer (§18).
    pub speech: Arc<speech::Speech>,
    /// Apps' scheduled tasks (§19).
    pub tasks: workspace::tasks::Tasks,
    /// Web Push to browsers that are not connected (§19).
    pub push: push::Push,
    /// The pages connected now, to tell them what the device did by itself.
    pub pages: channel::Pages,
}

impl Config {
    /// The shared folders now.
    pub fn roots(&self) -> Vec<PathBuf> {
        self.roots.read().unwrap().clone()
    }

    /// A device for tests: its own home and app folders, `agents` and
    /// nothing else on it, no relay.
    #[cfg(test)]
    pub async fn for_tests(
        home: Home,
        apps_dir: PathBuf,
        agents: Vec<agents::AgentSpec>,
        tasks: workspace::tasks::Tasks,
        push: push::Push,
    ) -> Arc<Config> {
        let identity = home.identity().unwrap();
        let speech = speech::Speech::new(&home.dir().join("data"), Default::default());
        Arc::new(Config {
            relay: "ws://127.0.0.1:1".into(),
            device: identity.device.clone(),
            name: "test-computer".into(),
            identity,
            roots: std::sync::RwLock::new(vec![apps_dir.clone()]),
            lock_roots: false,
            env: shell_env::ShellEnv {
                path: std::env::var_os("PATH").unwrap_or_default(),
                extra: Vec::new(),
            },
            agents,
            mcp: mcp::Hub::start().await.unwrap(),
            max_agents: DEFAULT_MAX_AGENTS,
            running: Arc::new(run::Running::new()),
            lot: Arc::new(run::Lot::new(None, None)),
            status: status::Status::default(),
            require_e2e: false,
            auto_update: false,
            restart: tokio::sync::Notify::new(),
            apps_dir,
            memory: None,
            sub3: account::Sub3::production(),
            revoked: tokio::sync::broadcast::channel(16).0,
            jobs: manage::Jobs::default(),
            speech,
            tasks,
            push,
            pages: channel::Pages::default(),
            home,
        })
    }
}

/// Agent processes a device runs at once, by default.
const DEFAULT_MAX_AGENTS: usize = 4;

#[tokio::main]
async fn main() -> std::process::ExitCode {
    match run().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{} {error:#}", ui::Paint::err().red("webacp:"));
            std::process::ExitCode::FAILURE
        }
    }
}

fn init_logging(file: Option<&std::path::Path>) -> anyhow::Result<()> {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "webacp=info".into());
    match file {
        Some(path) => {
            let file = service::open_log(path)?;
            tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_ansi(false)
                .with_writer(std::sync::Mutex::new(file))
                .init();
        }
        None => tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::io::stderr)
            .init(),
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
        Cmd::Login { relay } => {
            let relay = relay_or_config(relay, &home)?;
            login(&home, &relay).await
        }
        Cmd::Logout { relay } => {
            let relay = relay_or_config(relay, &home)?;
            logout(&home, &relay).await
        }
        Cmd::Pair { code, relay, yes } => {
            let relay = relay_or_config(relay, &home)?;
            first_login(&home, &relay).await?;
            if !pairing::pair(&home, &relay, &code, yes, false).await?
                || already_sharing(&home, &relay)
                || yes
            {
                return Ok(());
            }
            after_pairing(home, relay).await
        }
        Cmd::Link { relay, app, yes } => {
            let relay = relay_or_config(relay, &home)?;
            if !pairing::link(&home, &relay, app.as_deref(), yes).await? || yes {
                return Ok(());
            }
            if already_sharing(&home, &relay) {
                return Ok(());
            }
            after_pairing(home, relay).await
        }
        Cmd::Speech { action } => speech_command(&home, action).await,
        Cmd::Up {
            relay,
            roots,
            log_file,
        } => {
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
        Cmd::Service {
            action: ServiceAction::Install { roots },
        } => {
            relay_or_config(None, &home)?;
            let mut config = home.config()?;
            if !roots.is_empty() || config.roots.is_empty() {
                let roots = if roots.is_empty() {
                    vec![std::env::current_dir()?]
                } else {
                    roots
                };
                config.roots = roots
                    .iter()
                    .map(|r| {
                        r.canonicalize()
                            .with_context(|| format!("folder {}", r.display()))
                    })
                    .collect::<anyhow::Result<_>>()?;
                home.save_config(&config)?;
            }
            println!("Installed {}.", service::install(&home)?);
            println!(
                "Sharing {}.",
                config
                    .roots
                    .iter()
                    .map(|r| r.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            Ok(())
        }
        Cmd::Service {
            action: ServiceAction::Uninstall,
        } => {
            println!("{}.", service::uninstall()?);
            Ok(())
        }
        Cmd::Logs { follow, lines } => service::logs(&home, lines, follow).await,
        Cmd::Update => {
            update::use_shell_proxy(&shell_env::capture().await.extra);
            let p = ui::Paint::err();
            let latest = update::latest().await?;
            if !update::newer(&latest, env!("CARGO_PKG_VERSION")) {
                eprintln!(
                    "  {} webacp {} is the latest.",
                    p.green("✓"),
                    env!("CARGO_PKG_VERSION")
                );
                return Ok(());
            }
            update::install(&latest).await?;
            eprintln!(
                "  {} Updated webacp {} → {latest}.",
                p.green("✓"),
                env!("CARGO_PKG_VERSION")
            );
            if service::runs_this() {
                service::install(&home)?;
                eprintln!("    {}", p.dim("Restarted the background service."));
            }
            Ok(())
        }
        Cmd::Status => {
            let p = ui::Paint::out();
            let identity = home.identity()?;
            let config = home.config()?;
            let env = shell_env::capture().await;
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
                    println!("    {}", p.dim("Start with `webacp up`, or `webacp service install` to share from every login."));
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
            let grants = home.grants().unwrap_or_default();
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
                .filter(|a| a.available(&env.path))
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
        Cmd::Agents => {
            let p = ui::Paint::out();
            let env = shell_env::capture().await;
            println!();
            println!("  {}", p.bold("Agents on this computer"));
            println!();
            for spec in agents::all(&home.config()?.agents) {
                let (dot, state) = match spec.availability(&env.path) {
                    agents::Availability::Ready => (ui::Dot::On, p.green("ready")),
                    agents::Availability::NotInstalled => (ui::Dot::Off, p.dim("not set up here")),
                    agents::Availability::MissingCommand(c) => {
                        (ui::Dot::Off, p.dim(&format!("`{c}` not found")))
                    }
                };
                let custom = if spec.custom {
                    p.dim("  from config.toml")
                } else {
                    String::new()
                };
                let custom = match spec
                    .npm
                    .as_ref()
                    .and_then(|npm| managed::installed(&home, npm))
                {
                    Some(found) => format!(
                        "{custom}{}",
                        p.dim(&format!("  {} (kept up to date by webacp)", found.version))
                    ),
                    None => custom,
                };
                println!(
                    "  {} {:<17} {:<12} {state}{custom}",
                    p.dot(dot),
                    spec.name,
                    p.dim(&spec.id)
                );
            }
            println!();
            println!(
                "  {}",
                p.dim(&format!(
                    "Add any other ACP agent in {} with [[agents]].",
                    ui::tilde(&home.dir().join("config.toml"))
                ))
            );
            println!();
            Ok(())
        }
        Cmd::Apps => {
            pairing::list(&home)?;
            list_grants(&home)
        }
        Cmd::Export { app, output } => workspace::export(&home, &app, output),
        Cmd::Import { file, replace } => workspace::import(&home, &file, replace),
        Cmd::Revoke { app, relay } => {
            let relay = relay
                .or(home.config()?.relay)
                .or_else(|| Some(DEFAULT_RELAY.to_string()));
            // A browser the owner signed in from (by origin or key), or a
            // program key (also by its name), else a pairing.
            let grants: Vec<account::Grant> = home
                .grants()?
                .into_iter()
                .filter(|g| {
                    g.origin == app
                        || (app.len() >= 6 && g.key.starts_with(&app))
                        || (g.kind == account::Kind::Program && g.name == app)
                })
                .collect();
            if grants.is_empty() {
                return pairing::revoke(&home, relay.as_deref(), &app).await;
            }
            let mut programs = Vec::new();
            for g in &grants {
                account::revoke_key(&home, &g.key)?;
                if g.kind == account::Kind::Program {
                    eprintln!(
                        "Revoked the program key {:?} of {} (key {}…, made {}).",
                        account::clean_label(&g.name),
                        g.origin,
                        &g.key[..8],
                        ui::date(g.issued)
                    );
                    programs.push(g.key.clone());
                } else {
                    eprintln!(
                        "Revoked {} (key {}…, signed in {}).",
                        g.origin,
                        &g.key[..8],
                        ui::date(g.issued)
                    );
                }
            }
            if programs.len() < grants.len() {
                eprintln!(
                    "A running `webacp up` disconnects it now. Revoke it at the relay too from the web app (Devices), so a computer that is off refuses it as well."
                );
            }
            if let Some(relay) = relay.as_deref() {
                unregister_programs(&home, relay, &programs).await;
            }
            // A pairing of the same origin goes too, as before; and a program
            // paired by code with the name a program key was revoked by.
            let by_name = grants
                .iter()
                .any(|g| g.kind == account::Kind::Program && g.name == app);
            if !home.pairings()?.iter().any(|p| {
                p.origin.as_deref() == Some(app.as_str())
                    || (by_name && p.origin.is_none() && p.name == app)
            }) {
                return Ok(());
            }
            pairing::revoke(&home, relay.as_deref(), &app).await
        }
        Cmd::McpStdio { .. } => unreachable!(),
    }
}

/// After a pairing, when this computer is already sharing (the service, or
/// `up` elsewhere): the new app can use it at once, nothing to set up. If
/// the app is on another relay, the running copy moves there.
fn already_sharing(home: &Home, relay: &str) -> bool {
    let Some(state) = status::read(home) else {
        return false;
    };
    let p = ui::Paint::err();
    let current = state["relay"].as_str().unwrap_or_default();
    if current == relay {
        eprintln!(
            "  {}",
            p.dim("This computer is already sharing: the app can use it now.")
        );
        return true;
    }
    eprintln!();
    eprintln!(
        "  {} This computer was sharing through {current}; it now uses {relay}.",
        p.yellow("!")
    );
    eprintln!(
        "    {}",
        p.dim(&format!(
            "Apps paired through {current} need to pair again (a computer uses one relay)."
        ))
    );
    if service::runs_this() {
        match service::install(home) {
            Ok(_) => eprintln!(
                "  {} Restarted the background service on the new relay.",
                p.green("✓")
            ),
            Err(error) => eprintln!(
                "  Could not restart the service ({error:#}): run `webacp service install`."
            ),
        }
    } else {
        eprintln!("    Restart `webacp up` to use the new relay.");
    }
    true
}

/// After a pairing: offer to share now and from every login on (a
/// background service), else here in the foreground.
async fn after_pairing(home: Home, relay: String) -> anyhow::Result<()> {
    let mut config = home.config()?;
    let roots = if config.roots.is_empty() {
        vec![std::env::current_dir()?]
    } else {
        config.roots.clone()
    };
    let shown = roots
        .iter()
        .map(|r| r.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    if !pairing::confirm(
        &format!("Share your agents in {shown}, now and whenever you log in?"),
        true,
    ) {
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
            eprintln!(
                "`webacp status` shows what it is doing; `webacp service uninstall` stops it."
            );
            Ok(())
        }
        Err(error) => {
            eprintln!(
                "Could not start a background service ({error:#}); sharing here until you press Ctrl-C."
            );
            // In place of the service: it gets speech as the service would.
            up(home, relay, roots, true).await
        }
    }
}

/// The public relay, used when neither `--relay` nor the config names one.
pub const DEFAULT_RELAY: &str = "wss://relay.webacp.dev";

/// `webacp login`: sign in with the wallet, tell the relay.
async fn login(home: &Home, relay: &str) -> anyhow::Result<()> {
    let p = ui::Paint::err();
    let sub3 = account::Sub3::from_config(&home.config()?.account);
    let before = home.owner()?.map(|o| o.owner);
    let programs: Vec<String> = home
        .grants()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.kind == account::Kind::Program)
        .map(|g| g.key)
        .collect();
    let (mut owner, token) = account::login(home, &sub3).await?;
    // A new owner: what the old one allowed went (`account::login`), and
    // the old owner's program keys go from the relay too.
    if before.is_some_and(|b| b != owner.owner) {
        unregister_programs(home, relay, &programs).await;
    }
    let shown = account::checksum(&owner.owner).unwrap_or_else(|| owner.owner.clone());
    eprintln!(
        "  {} This computer now belongs to {}",
        p.green("✓"),
        p.bold(&shown)
    );
    eprintln!(
        "    {}",
        p.dim("Check that it is your wallet's address; if not, run `webacp logout`.")
    );
    let identity = home.identity()?;
    match account::tell_relay(relay, &identity, &hostname(), Some((&owner.owner, &token))).await {
        Ok(answer) => {
            owner.token = None;
            home.save_owner(Some(&owner))?;
            if let Some(ends) = answer["account"]["trialEnds"].as_u64()
                && answer["account"]["member"] != true
            {
                eprintln!(
                    "    {}",
                    p.dim(&format!(
                        "Free until {}; then a membership keeps it working.",
                        ui::date(ends)
                    ))
                );
            }
        }
        Err(e) => eprintln!(
            "  {} The relay was not told yet ({e:#}); `webacp up` tries again.",
            p.yellow("!")
        ),
    }
    eprintln!(
        "    {}",
        p.dim("Sign in with the same wallet in a web app to use this computer from there.")
    );
    restart_if_sharing(home);
    Ok(())
}

/// `webacp logout`: belong to nobody; browsers signed in with the wallet are
/// refused from now on (pairings stay).
async fn logout(home: &Home, relay: &str) -> anyhow::Result<()> {
    let p = ui::Paint::err();
    let Some(owner) = home.owner()? else {
        eprintln!("  This computer is not signed in.");
        return Ok(());
    };
    // The program keys the owner made go with the owner: here first, then
    // their registrations at the relay.
    let programs: Vec<String> = home
        .grants()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.kind == account::Kind::Program)
        .map(|g| g.key)
        .collect();
    home.save_owner(None)?;
    home.save_grants(&[])?;
    if let Err(e) = account::tell_relay(relay, &home.identity()?, &hostname(), None).await {
        eprintln!(
            "  {} The relay was not told ({e:#}); this computer refuses those browsers anyway.",
            p.yellow("!")
        );
    }
    unregister_programs(home, relay, &programs).await;
    eprintln!("  {} Signed out of {}.", p.green("✓"), owner.owner);
    restart_if_sharing(home);
    Ok(())
}

/// Remove program keys from the relay (§2.10), best effort: this computer
/// refuses them already. One that stays registered there only gets as far
/// as the relay; the relay tells it whether this computer is online.
async fn unregister_programs(home: &Home, relay: &str, keys: &[String]) {
    use account::Registry as _;
    if keys.is_empty() {
        return;
    }
    let Ok(identity) = home.identity() else {
        return;
    };
    let name = hostname();
    let registry = pairing::Registry {
        relay,
        identity: &identity,
        device_name: &name,
    };
    let mut failed = 0;
    for key in keys {
        if let Err(e) = registry.unregister(key).await {
            failed += 1;
            tracing::debug!("removing a program key from the relay: {e:#}");
        }
    }
    let p = ui::Paint::err();
    if failed == 0 {
        eprintln!(
            "  {} {} program key(s) removed here and at the relay.",
            p.green("✓"),
            keys.len()
        );
    } else {
        eprintln!(
            "  {} {failed} of {} program key(s) could not be removed at the relay (offline?); this computer refuses them anyway.",
            p.yellow("!"),
            keys.len()
        );
    }
}

/// The first time webacp is used on a computer (no owner, no pairing), and
/// someone is at the terminal: sign in first.
async fn first_login(home: &Home, relay: &str) -> anyhow::Result<()> {
    use std::io::IsTerminal as _;
    if home.owner()?.is_some() || !home.pairings()?.is_empty() || !std::io::stdin().is_terminal() {
        return Ok(());
    }
    let p = ui::Paint::err();
    eprintln!();
    eprintln!("  {}", p.bold("First, sign in with your wallet."));
    eprintln!("    {}", p.dim("Web apps you sign in to with the same wallet can then use this computer; nothing else can."));
    eprintln!();
    login(home, relay).await
}

/// A running `up` picks up a new owner by restarting (the service), or is told to.
fn restart_if_sharing(home: &Home) {
    if status::read(home).is_none() {
        return;
    }
    let p = ui::Paint::err();
    if service::runs_this() {
        match service::install(home) {
            Ok(_) => eprintln!("    {}", p.dim("Restarted the background service.")),
            Err(e) => {
                eprintln!("  Could not restart the service ({e:#}): run `webacp service install`.")
            }
        }
    } else {
        eprintln!(
            "    {}",
            p.dim("Restart `webacp up` for it to take effect.")
        );
    }
}

/// `up`: tell the relay about an owner it has not heard of yet, and ring
/// `revoked` when account.json, grants.json or revoked.json change (a
/// `webacp revoke` or `logout` in another process).
fn account_watch(cfg: Arc<Config>) {
    tokio::spawn(async move {
        if let Ok(Some(mut owner)) = cfg.home.owner()
            && let Some(token) = owner.token.clone()
        {
            match account::tell_relay(
                &cfg.relay,
                &cfg.identity,
                &cfg.name,
                Some((&owner.owner, &token)),
            )
            .await
            {
                Ok(_) => {
                    owner.token = None;
                    let _ = cfg.home.save_owner(Some(&owner));
                }
                Err(e) => tracing::warn!("could not tell the relay whose this computer is: {e:#}"),
            }
        }
        let stamp = |home: &Home| {
            ["account.json", "grants.json", "revoked.json"].map(|f| {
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

/// The browsers the owner signed in from, and the keys the owner made for
/// programs, for `webacp apps`.
fn list_grants(home: &Home) -> anyhow::Result<()> {
    let p = ui::Paint::out();
    let Some(owner) = home.owner()? else {
        return Ok(());
    };
    let now = home::now_ms();
    let (programs, grants): (Vec<_>, Vec<_>) = home
        .grants()?
        .into_iter()
        .filter(|g| g.expires > now)
        .partition(|g| g.kind == account::Kind::Program);
    println!(
        "  {}",
        p.bold(&format!(
            "Signed in as {}",
            account::checksum(&owner.owner).unwrap_or(owner.owner)
        ))
    );
    println!();
    if grants.is_empty() {
        println!(
            "  {}",
            p.dim("No browser has used this computer through the account yet.")
        );
    }
    for g in &grants {
        // What a page says it is: shown, never obeyed (no terminal escapes).
        let label = account::clean_label(&g.label);
        let label = if label.is_empty() {
            String::new()
        } else {
            format!("{label} · ")
        };
        println!(
            "  {} {:<34} {}",
            p.green("●"),
            g.origin,
            p.dim(&format!(
                "{label}key {}… · last used {} · until {}",
                &g.key[..8],
                ui::date(g.last_used),
                ui::date(g.expires)
            ))
        );
    }
    if !programs.is_empty() {
        println!();
        println!("  {}", p.bold("Keys for programs"));
        println!();
    }
    for g in &programs {
        let used = if g.last_used == 0 {
            "not used yet".to_string()
        } else {
            format!("last used {}", ui::date(g.last_used))
        };
        println!(
            "  {} {:<34} {}",
            p.cyan("◆"),
            g.origin,
            p.dim(&format!(
                "program {:?} · key {}… · {used} · until {}",
                account::clean_label(&g.name),
                &g.key[..8],
                ui::date(g.expires)
            ))
        );
    }
    println!();
    println!(
        "  {}",
        p.dim("Revoke one with `webacp revoke <origin, key or program key name>`; sign out with `webacp logout`.")
    );
    println!();
    Ok(())
}

fn relay_or_config(flag: Option<String>, home: &Home) -> anyhow::Result<String> {
    let relay = flag
        .or(home.config()?.relay)
        .unwrap_or_else(|| DEFAULT_RELAY.to_string());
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

/// `webacp speech [add|remove|voices]`.
async fn speech_command(home: &Home, action: Option<SpeechAction>) -> anyhow::Result<()> {
    let config = home.config()?;
    let speech = speech::Speech::new(&home.data_dir(), config.speech.clone());
    let p = ui::Paint::err();
    let mb = |bytes: u64| format!("{:.0} MB", bytes as f64 / 1e6);
    match action {
        None | Some(SpeechAction::Voices) => {
            let info = speech.info();
            let detailed = matches!(action, Some(SpeechAction::Voices));
            for (key, l) in info["languages"].as_object().into_iter().flatten() {
                let state = if l["installed"].as_bool() == Some(true) {
                    p.green("● installed")
                } else {
                    p.dim(&format!(
                        "○ {} to download",
                        mb(l["download"].as_u64().unwrap_or(0))
                    ))
                };
                // Pad by how wide the name shows: CJK characters take two columns.
                let name = l["name"].as_str().unwrap_or("");
                let wide = |c: char| matches!(c as u32, 0x1100..=0x115F | 0x2E80..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF | 0xFF00..=0xFF60);
                let shown: usize = name.chars().map(|c| if wide(c) { 2 } else { 1 }).sum();
                eprintln!(
                    "{:<5} {}{} {}  voice {}",
                    key,
                    name,
                    " ".repeat(13usize.saturating_sub(shown)),
                    state,
                    l["voice"].as_str().unwrap_or("")
                );
                if detailed {
                    for v in l["voices"].as_array().into_iter().flatten() {
                        eprintln!(
                            "        {:<22} {} ({})",
                            v["id"].as_str().unwrap_or(""),
                            v["name"].as_str().unwrap_or(""),
                            v["model"].as_str().unwrap_or("")
                        );
                    }
                }
            }
            eprintln!();
            eprintln!("{}", p.dim("Models: models.webacp.dev (each with its license). Choose a voice: [speech.voices] in config.toml, e.g. ja = \"supertonic3:M1\"."));
            Ok(())
        }
        Some(SpeechAction::Add { lang }) => {
            let last = std::sync::Mutex::new(0u64);
            speech
                .install(std::slice::from_ref(&lang), &|v| {
                    let (done, total) = (
                        v["done"].as_u64().unwrap_or(0),
                        v["total"].as_u64().unwrap_or(0),
                    );
                    let mut last = last.lock().unwrap();
                    if done == total || done >= *last + 20_000_000 {
                        *last = done;
                        eprint!("\r  {} / {}   ", mb(done), mb(total));
                    }
                })
                .await
                .map_err(|e| anyhow::anyhow!(e))?;
            eprintln!("\r{} speech for {lang} is installed", p.green("✓"));
            Ok(())
        }
        Some(SpeechAction::Auto) => {
            let mut config = config;
            if config.speech.auto.is_none() {
                config.speech.auto = Some(true);
                home.save_config(&config)?;
            }
            Ok(())
        }
        Some(SpeechAction::Remove { lang }) => {
            let removed = speech.remove(&lang).map_err(|e| anyhow::anyhow!(e))?;
            if removed.is_empty() {
                eprintln!("nothing to remove for {lang}");
            } else {
                eprintln!("removed {}", removed.join(", "));
            }
            Ok(())
        }
    }
}

async fn up(home: Home, relay: String, roots: Vec<PathBuf>, service: bool) -> anyhow::Result<()> {
    let roots = roots
        .iter()
        .map(|r| {
            r.canonicalize()
                .with_context(|| format!("folder {}", r.display()))
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let identity = home.identity()?;
    let config = home.config()?;
    let env = shell_env::capture().await;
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
        require_e2e: config.require_e2e,
        auto_update: config.auto_update.unwrap_or(true),
        restart: tokio::sync::Notify::new(),
        apps_dir,
        memory: workspace::memory::Memory::new(config.memory.clone()),
        sub3: account::Sub3::from_config(&config.account),
        revoked: tokio::sync::broadcast::channel(16).0,
        jobs: manage::Jobs::default(),
        speech: speech.clone(),
        tasks: workspace::tasks::Tasks::new(&config.tasks),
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
    let mut restarting = false;
    let result = tokio::select! {
        result = relay::run(cfg.clone()) => result,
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
    cfg.running.end_all();
    status::remove(&cfg.home);
    if restarting {
        tracing::info!("restarting into the new version");
        tokio::time::sleep(std::time::Duration::from_millis(300)).await; // let the last replies out
        update::restart()?;
        return Ok(()); // Windows: the new process runs on its own
    }
    result
}
