//! `webacp`: serves this machine's ACP agents to web apps through a relay.
//!
//! - `cli`: the command line; `commands/`: what each command does.
//! - `config`: what a running `webacp up` works with.
//! - `device/`: this computer, its owner and its pairings.
//! - `pages/`: the relay, a channel per page, end-to-end encryption, Web Push.
//! - `agents/`: the agents, their processes and their page tools.
//! - `workspace/`: each app's folder, its memory and its scheduled tasks.
//! - `context/`: what an agent gave the model, from the agent's own record.
//! - `speech/`: speech, voice messages and voice calls.
//! - `admin/`: managing the computer from a page, updates, the service.
//! - `paths`: whether a path is inside a folder, for every place that asks.
//! - `rpc`: JSON-RPC messages, made one way.
//! - `ui`: terminal output.

mod admin;
mod agents;
mod cli;
mod commands;
// `pub`, as `Config` was when it sat here: what is reachable through its fields
// counts as used, the same as before.
pub mod config;
mod context;
mod device;
mod docs;
mod pages;
mod paths;
mod pipe;
mod rpc;
mod speech;
mod ui;
mod workspace;

use clap::Parser;

use crate::admin::service;
use crate::agents::mcp;
use crate::cli::{Cli, Cmd, ServiceAction};
use crate::commands::relay_or_config;
use crate::device::home::Home;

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
            commands::login::login(&home, &relay).await
        }
        Cmd::Logout { relay } => {
            let relay = relay_or_config(relay, &home)?;
            commands::login::logout(&home, &relay).await
        }
        Cmd::Pair { code, relay, yes } => commands::pair::pair(home, code, relay, yes).await,
        Cmd::Link { relay, app, yes } => commands::pair::link(home, relay, app, yes).await,
        Cmd::Speech { action } => commands::speech::speech_command(&home, action).await,
        Cmd::Up {
            relay,
            roots,
            log_file,
        } => commands::up::up_command(home, relay, roots, log_file).await,
        Cmd::Service {
            action: ServiceAction::Install { roots },
        } => commands::service::install(home, roots),
        Cmd::Service {
            action: ServiceAction::Uninstall,
        } => commands::service::uninstall(),
        Cmd::Logs { follow, lines } => service::logs(&home, lines, follow).await,
        Cmd::Update => commands::update::update(home).await,
        Cmd::Status => commands::status::status(home).await,
        Cmd::Agents => commands::agents::agents(home).await,
        Cmd::Apps => commands::apps::apps(home),
        Cmd::Export { app, output } => workspace::export(&home, &app, output),
        Cmd::Import { file, replace } => workspace::import(&home, &file, replace),
        Cmd::Revoke { app, relay } => commands::apps::revoke(home, app, relay).await,
        Cmd::Doc {
            file,
            pages,
            sheet,
            rows,
            max_chars,
            json,
        } => commands::doc::doc(file, pages, sheet, rows, max_chars, json),
        Cmd::Context {
            session,
            request,
            json,
            app,
            item,
            sources,
            review,
            subagent,
        } => match app {
            Some(app) => commands::context::for_app(
                &home, app, session, request, item, sources, review, subagent,
            ),
            None => commands::context::context(session, request, json),
        },
        Cmd::McpStdio { .. } => unreachable!(),
    }
}
