//! The `webacp` command line: its commands and their flags.

use std::path::PathBuf;

use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(
    name = "webacp",
    version,
    about = "Use the agents on this computer from web apps"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Cmd,
}

#[derive(Subcommand)]
pub enum Cmd {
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
    /// Extract Markdown or JSON from a PDF, Word, Excel, or PowerPoint file
    Doc {
        /// Document path (.pdf, .docx, .doc, .xlsx, .xls, .xlsb, .ods, .pptx, .ppt)
        file: PathBuf,
        /// 1-based page or slide range, e.g. "1-5" or "1,3,5-8"
        #[arg(long)]
        pages: Option<String>,
        /// Sheet name or 1-based index (spreadsheets)
        #[arg(long)]
        sheet: Option<String>,
        /// 1-based row range for spreadsheets, e.g. "1-100"
        #[arg(long)]
        rows: Option<String>,
        /// Maximum characters to output
        #[arg(long, default_value_t = 48_000)]
        max_chars: usize,
        /// Output structured JSON instead of Markdown
        #[arg(long)]
        json: bool,
    },
    /// Show what an agent recorded having given the model in a conversation
    /// (Claude Code, Codex): each request, checked against the agent's own
    /// digest where it keeps one. Not settled yet, so not listed.
    #[command(hide = true)]
    Context {
        /// The session's id, or the path of the agent's session file
        session: String,
        /// List the parts of this request (1 is the first)
        #[arg(long)]
        request: Option<usize>,
        /// Output JSON (with --request: the whole rebuilt request)
        #[arg(long)]
        json: bool,
        /// A web app's folder: answer as `_webacp/context` answers a page
        /// that may read everything, for this conversation of the app
        #[arg(long)]
        app: Option<PathBuf>,
        /// With --app: one item with its text (`_webacp/context/item`)
        #[arg(long)]
        item: Option<u64>,
        /// With --app: the standing sources (skills, instruction files, MCP
        /// servers, the app's own) and which you have looked at
        #[arg(long)]
        sources: bool,
        /// With --app: mark a source (its key), or `all`, as looked at as
        /// it is now
        #[arg(long)]
        review: Option<String>,
        /// With --app: answer for a subagent the conversation started (its
        /// id, as the conversation's answer lists it) instead
        #[arg(long)]
        subagent: Option<String>,
    },
    /// MCP stdio bridge to the local endpoint (started by agents, not people)
    #[command(hide = true)]
    McpStdio { url: String },
}

#[derive(Subcommand)]
pub enum SpeechAction {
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
pub enum ServiceAction {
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
