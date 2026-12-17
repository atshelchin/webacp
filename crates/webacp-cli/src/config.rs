//! What a running `webacp up` works with, and the defaults it starts from.

use std::path::PathBuf;
use std::sync::Arc;

use crate::admin::manage;
use crate::agents::{self, mcp, run, shell_env};
use crate::device::home::{self, Home};
use crate::device::{account, status};
use crate::pages::{channel, push};
use crate::{speech, workspace};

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
    /// Zero-NPM Bun TypeScript app APIs (`workspace::api`).
    pub apis: Arc<workspace::api::ApiRuntime>,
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
            require_e2e: true,
            auto_update: false,
            restart: tokio::sync::Notify::new(),
            apps_dir,
            memory: None,
            sub3: account::Sub3::production(),
            revoked: tokio::sync::broadcast::channel(16).0,
            jobs: manage::Jobs::default(),
            speech,
            tasks,
            apis: workspace::api::ApiRuntime::new(),
            push,
            pages: channel::Pages::default(),
            home,
        })
    }
}

/// Agent processes a device runs at once, by default.
pub const DEFAULT_MAX_AGENTS: usize = 4;

/// The public relay, used when neither `--relay` nor the config names one.
pub const DEFAULT_RELAY: &str = "wss://relay.webacp.dev";
