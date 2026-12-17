//! Agents that come as npm packages (Claude Code's and Codex's ACP
//! adapters, CodeBuddy Code), installed and kept up to date by webacp, so
//! that starting one never waits on the network.
//!
//! Through `npx -y <package>` every start first asked the registry for the
//! latest version and, when there was a new one, downloaded it before the
//! agent could answer: measured, CodeBuddy Code (292 MB, a release almost
//! every day) took 159 s to open a session on the morning after a release;
//! the cached adapter itself starts in 0.2 s. Now:
//!
//! - each package is installed in its own folder per version,
//!   `<webacp home>/agents/<package>/<version>/`, and a session runs the
//!   installed one directly;
//! - a background task looks for new versions (soon after `up` starts, then
//!   every 6 hours) and installs them beside the old one; the next session
//!   uses the new version, sessions already running keep theirs (CodeBuddy
//!   Code loads code lazily: a folder replaced under it would break it);
//! - versions no session uses are removed, all but the newest two;
//! - until a package is installed, a run installs it first (`ready`, once
//!   however many runs ask) and starts through `npx` only when that fails:
//!   two `npx` runs of a package npm has not unpacked yet unpack it into the
//!   same folder (`~/.npm/_npx/<hash>`) and break each other (`ENOTEMPTY`,
//!   `TAR_ENTRY_ERROR`; seen on a first run, a page's session beside the
//!   memory upkeep).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::Duration;

use anyhow::{Context as _, bail};
use tokio::process::Command;

use crate::agents::{AgentSpec, find_command};
use crate::config::Config;
use crate::device::home::Home;

/// An agent published as an npm package.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NpmAgent {
    pub package: String,
    /// The command the package installs.
    pub bin: String,
    /// Arguments for that command.
    pub args: Vec<String>,
}

/// The first look for new versions after `up` starts, then how often.
const FIRST_CHECK: Duration = Duration::from_secs(10);
const EVERY: Duration = Duration::from_secs(6 * 3600);
/// One install may take this long (CodeBuddy Code is large).
const INSTALL_LIMIT: Duration = Duration::from_secs(20 * 60);
const VIEW_LIMIT: Duration = Duration::from_secs(60);

/// Rung when a session had to start through `npx`: install now.
static NUDGE: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Concurrent callers share the lookup and install, even on failure.
/// A later request can retry immediately, without retaining npm's output.
type Attempt = tokio::sync::OnceCell<Result<String, String>>;

fn attempt(dir: PathBuf) -> Arc<Attempt> {
    static INSTALLING: LazyLock<Mutex<HashMap<PathBuf, Weak<Attempt>>>> =
        LazyLock::new(Default::default);
    let mut installing = INSTALLING.lock().unwrap();
    let slot = installing.entry(dir).or_default();
    if let Some(running) = slot.upgrade().filter(|a| !a.initialized()) {
        return running;
    }
    let fresh = Arc::new(Attempt::new());
    *slot = Arc::downgrade(&fresh);
    fresh
}

/// Version folders in use by running agents (all runs are in this process).
static IN_USE: LazyLock<Mutex<HashMap<PathBuf, usize>>> = LazyLock::new(Default::default);

/// Holds a version folder while an agent runs from it.
pub struct InUse(PathBuf);

impl InUse {
    fn new(dir: PathBuf) -> InUse {
        *IN_USE.lock().unwrap().entry(dir.clone()).or_default() += 1;
        InUse(dir)
    }
}

impl Drop for InUse {
    fn drop(&mut self) {
        let mut map = IN_USE.lock().unwrap();
        if let Some(count) = map.get_mut(&self.0) {
            *count -= 1;
            if *count == 0 {
                map.remove(&self.0);
            }
        }
    }
}

fn in_use(dir: &Path) -> bool {
    IN_USE.lock().unwrap().contains_key(dir)
}

/// `<home>/agents/<package>`, the package's name made a folder name.
fn package_dir(home: &Home, package: &str) -> PathBuf {
    let name: String = package
        .trim_start_matches('@')
        .chars()
        .map(|c| if c == '/' { '+' } else { c })
        .collect();
    home.dir().join("agents").join(name)
}

/// The command a version folder holds for `bin`.
fn bin_path(version_dir: &Path, bin: &str) -> PathBuf {
    let bin_dir = version_dir.join("node_modules").join(".bin");
    if cfg!(windows) {
        bin_dir.join(format!("{bin}.cmd"))
    } else {
        bin_dir.join(bin)
    }
}

/// An installed version.
pub struct Installed {
    pub version: String,
    pub command: PathBuf,
    pub dir: PathBuf,
}

fn safe_version(version: &str) -> bool {
    !version.is_empty()
        && version != "."
        && version != ".."
        && !version.contains(['/', '\\', '\0'])
        && !version.contains(char::is_whitespace)
}

/// The version sessions use now, if one is installed.
pub fn installed(home: &Home, npm: &NpmAgent) -> Option<Installed> {
    let base = package_dir(home, &npm.package);
    let version = std::fs::read_to_string(base.join("current"))
        .ok()?
        .trim()
        .to_string();
    if !safe_version(&version) {
        return None;
    }
    let dir = base.join(&version);
    let command = bin_path(&dir, &npm.bin);
    command.is_file().then_some(Installed {
        version,
        command,
        dir,
    })
}

/// What a run of `spec` starts: the installed package (and the guard that
/// keeps its folder while it runs), else the spec's own command (`npx`),
/// asking the background task to install the package.
pub fn launch(home: &Home, spec: &AgentSpec) -> (String, Vec<String>, Option<InUse>) {
    if let Some(npm) = &spec.npm {
        if let Some(found) = installed(home, npm) {
            return (
                found.command.display().to_string(),
                npm.args.clone(),
                Some(InUse::new(found.dir)),
            );
        }
        NUDGE.notify_one();
    }
    (spec.command.clone(), spec.args.clone(), None)
}

/// A session and a management probe start the same agent with the same
/// environment. The caller chooses the working directory and holds the
/// installed version for the life of the child.
pub(crate) fn command(cfg: &Config, spec: &AgentSpec) -> Result<(Command, Option<InUse>), String> {
    let (name, args, using) = launch(&cfg.home, spec);
    let program =
        find_command(&name, &cfg.env.path).ok_or_else(|| format!("`{name}` is not installed"))?;
    let mut cmd = cfg.env.command(program);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in super::shell_env::SCRUBBED_ENV {
        cmd.env_remove(name);
    }
    for (name, value) in &spec.env {
        cmd.env(name, value);
    }
    // API keys set from a management page (§16) take precedence.
    cmd.envs(crate::admin::manage::secret_env(&cfg.home, &spec.id));
    // Own process group, so teardown reaches the real agent behind
    // launchers like npx (npx → node → tool subprocesses).
    #[cfg(unix)]
    cmd.process_group(0);
    Ok((cmd, using))
}

/// npm gets the login shell's PATH and proxies without agent-specific overrides.
fn npm(cfg: &Config) -> anyhow::Result<Command> {
    let program = find_command("npm", &cfg.env.path).context("npm is not on PATH")?;
    let mut cmd = cfg.env.command(program);
    cmd.stdin(Stdio::null());
    Ok(cmd)
}

/// The latest published version of `package`.
async fn latest(cfg: &Config, package: &str) -> anyhow::Result<String> {
    let mut cmd = npm(cfg)?;
    cmd.args(["view", package, "version"]);
    let out = tokio::time::timeout(VIEW_LIMIT, cmd.output())
        .await
        .context("npm view took too long")??;
    if !out.status.success() {
        bail!(
            "npm view {package}: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !safe_version(&version) {
        bail!("npm view {package} gave {version:?}");
    }
    Ok(version)
}

/// Install `package@version` beside the versions there, then make it the
/// one new sessions use.
async fn install(cfg: &Config, npm_agent: &NpmAgent, version: &str) -> anyhow::Result<()> {
    let base = package_dir(&cfg.home, &npm_agent.package);
    let target = base.join(version);
    let temp = base.join(format!(".{version}.installing-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&temp);
    std::fs::create_dir_all(&temp)?;
    let mut cmd = npm(cfg)?;
    cmd.args(["install", "--prefix"])
        .arg(&temp)
        .args([
            "--no-save",
            "--no-package-lock",
            "--no-audit",
            "--no-fund",
            "--loglevel=error",
        ])
        .arg(format!("{}@{version}", npm_agent.package));
    let out = match tokio::time::timeout(INSTALL_LIMIT, cmd.output()).await {
        Ok(out) => out?,
        Err(_) => {
            let _ = std::fs::remove_dir_all(&temp);
            bail!(
                "npm install took longer than {} minutes",
                INSTALL_LIMIT.as_secs() / 60
            );
        }
    };
    if !out.status.success() || !bin_path(&temp, &npm_agent.bin).is_file() {
        let _ = std::fs::remove_dir_all(&temp);
        bail!(
            "npm install {}@{version}: {}",
            npm_agent.package,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    // npm has reported success for a tree missing dependencies (its command
    // there, `@anthropic-ai/claude-agent-sdk` not): every session of that
    // version then exited at once. Only a complete tree becomes current.
    if let Err(e) = complete(cfg, &temp).await {
        let _ = std::fs::remove_dir_all(&temp);
        bail!("npm install {}@{version}: {e:#}", npm_agent.package);
    }
    if target.exists() && !in_use(&target) {
        let _ = std::fs::remove_dir_all(&target);
    }
    if !target.exists() {
        std::fs::rename(&temp, &target)?;
    } else {
        let _ = std::fs::remove_dir_all(&temp);
    }
    crate::paths::replace(&base.join("current"), version.as_bytes())?;
    Ok(())
}

/// Whether every dependency in the tree at `prefix` is there (`npm ls`
/// fails on a missing one; optional packages of other platforms are fine).
async fn complete(cfg: &Config, prefix: &Path) -> anyhow::Result<()> {
    let mut cmd = npm(cfg)?;
    cmd.args(["ls", "--all", "--loglevel=error", "--prefix"])
        .arg(prefix);
    let out = tokio::time::timeout(VIEW_LIMIT, cmd.output())
        .await
        .context("npm ls took too long")??;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let missing: Vec<&str> = stderr
        .lines()
        .filter(|l| l.contains("missing"))
        .take(3)
        .collect();
    let detail = if missing.is_empty() {
        stderr.trim().to_string()
    } else {
        missing.join("; ")
    };
    bail!("the installed packages are incomplete: {detail}")
}

/// Remove the versions no running agent uses, but the newest two (the
/// current one among them).
fn clean(home: &Home, npm_agent: &NpmAgent) {
    let base = package_dir(home, &npm_agent.package);
    let Some(current) = installed(home, npm_agent) else {
        return;
    };
    let mut versions: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(&base)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| {
            (
                e.metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::UNIX_EPOCH),
                e.path(),
            )
        })
        .collect();
    versions.sort_by_key(|(time, _)| std::cmp::Reverse(*time));
    for (_, dir) in versions.into_iter().skip(2) {
        if dir != current.dir && !in_use(&dir) {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
    // Installs cut off midway.
    for entry in std::fs::read_dir(&base)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
    {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.contains(".installing-") && !name.ends_with(&format!("-{}", std::process::id())) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

async fn ensure(cfg: &Config, agent: &NpmAgent, background: bool) -> anyhow::Result<String> {
    let pending = attempt(package_dir(&cfg.home, &agent.package));
    pending
        .get_or_init(|| async {
            update(cfg, agent, background)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
        .clone()
        .map_err(anyhow::Error::msg)
}

async fn update(cfg: &Config, agent: &NpmAgent, background: bool) -> anyhow::Result<String> {
    let version = latest(cfg, &agent.package).await?;
    let have = installed(&cfg.home, agent);
    // The current version again when its tree is incomplete (installed
    // before that was checked, or files removed since): its runs cannot start.
    let broken = match &have {
        Some(h) if h.version == version => match complete(cfg, &h.dir).await {
            Ok(()) => false,
            Err(e) => {
                tracing::warn!(package = agent.package, version, "reinstalling: {e:#}");
                true
            }
        },
        _ => false,
    };
    if broken || have.as_ref().is_none_or(|h| h.version != version) {
        tracing::info!(
            package = agent.package,
            from = have.as_ref().map(|h| h.version.as_str()).unwrap_or("-"),
            to = version,
            "installing npm agent"
        );
        let began = std::time::Instant::now();
        install(cfg, agent, &version).await?;
        tracing::info!(
            package = agent.package,
            version,
            seconds = began.elapsed().as_secs(),
            "installed: new sessions use it"
        );
    } else if !background {
        return Ok(version);
    }
    clean(&cfg.home, agent);
    Ok(version)
}

/// Bring every npm agent this computer has up to date (install the ones
/// missing). With `auto_update = false`, only missing ones are installed.
async fn sweep(cfg: &Config) {
    for spec in &cfg.agents {
        let Some(agent) = &spec.npm else { continue };
        if spec.available(&cfg.env.path)
            && (cfg.auto_update || installed(&cfg.home, agent).is_none())
            && let Err(error) = ensure(cfg, agent, true).await
        {
            tracing::warn!(agent = spec.id, "background update failed: {error:#}");
        }
    }
}

/// A manual update checks for a new version even when auto-update is off.
pub async fn install_now(cfg: &Config, npm_agent: &NpmAgent) -> anyhow::Result<String> {
    ensure(cfg, npm_agent, false).await
}

/// Before a run of `spec`: when it is an npm agent with no version
/// installed, install the latest now, so the run does not go through `npx`
/// (see the top of this file). Runs asking at the same time wait for the
/// same install. When npm is missing or the install fails, the run starts
/// through `npx` as before.
pub async fn ready(cfg: &Config, spec: &AgentSpec) {
    let Some(npm_agent) = &spec.npm else { return };
    if installed(&cfg.home, npm_agent).is_some() {
        return;
    }
    tracing::info!(agent = spec.id, "installing before its first run");
    if let Err(error) = install_now(cfg, npm_agent).await {
        tracing::warn!(
            agent = spec.id,
            "could not install before the run, starting it through npx: {error:#}"
        );
    }
}

/// Keep the npm agents installed and current, in the background.
pub fn spawn(cfg: Arc<Config>) {
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            sweep(&cfg).await;
            tokio::select! {
                _ = tokio::time::sleep(EVERY) => {}
                _ = NUDGE.notified() => {}
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_folders_and_commands() {
        let home = Home::at(std::env::temp_dir().join("webacp-managed-names"));
        assert!(
            package_dir(&home, "@tencent-ai/codebuddy-code")
                .ends_with(Path::new("agents").join("tencent-ai+codebuddy-code"))
        );
        let bin = bin_path(Path::new("/x/1.0.0"), "codebuddy");
        let name = if cfg!(windows) {
            "codebuddy.cmd"
        } else {
            "codebuddy"
        };
        assert!(bin.ends_with(Path::new("node_modules").join(".bin").join(name)));
    }

    fn npm_spec() -> AgentSpec {
        AgentSpec {
            npm: Some(NpmAgent {
                package: "@acme/agent".into(),
                bin: "acme".into(),
                args: vec!["--acp".into()],
            }),
            ..crate::agents::test_spec("acme", "npx", &["-y", "@acme/agent"])
        }
    }

    #[test]
    fn a_session_runs_the_installed_version_and_holds_its_folder() {
        let root = std::env::temp_dir().join(format!("webacp-managed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = Home::at(root.clone());
        let spec = npm_spec();
        let npm_agent = spec.npm.as_ref().unwrap();

        // Not installed: npx, as before.
        let (command, args, guard) = launch(&home, &spec);
        assert_eq!(
            (command.as_str(), args.as_slice(), guard.is_none()),
            (
                "npx",
                &["-y".to_string(), "@acme/agent".to_string()][..],
                true
            )
        );

        // Installed: the package's own command, directly.
        let base = package_dir(&home, "@acme/agent");
        for version in ["1.0.0", "1.1.0", "1.2.0"] {
            let bin = bin_path(&base.join(version), "acme");
            std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
            std::fs::write(&bin, "#!/bin/sh\n").unwrap();
            std::thread::sleep(Duration::from_millis(20)); // distinct times
        }
        std::fs::write(base.join("current"), "1.2.0").unwrap();
        let (command, args, guard) = launch(&home, &spec);
        // Compared by path components: Windows separates them with `\`.
        let expected = Path::new("1.2.0")
            .join("node_modules")
            .join(".bin")
            .join(if cfg!(windows) { "acme.cmd" } else { "acme" });
        assert!(Path::new(&command).ends_with(&expected), "{command}");
        assert_eq!(args, ["--acp"]);
        assert!(guard.is_some() && in_use(&base.join("1.2.0")));

        // Even after one session leaves, the other still needs 1.0.0.
        let old = InUse::new(base.join("1.0.0"));
        let other = InUse::new(base.join("1.0.0"));
        drop(other);
        clean(&home, npm_agent);
        assert!(base.join("1.0.0").exists(), "in use");
        assert!(
            base.join("1.1.0").exists() && base.join("1.2.0").exists(),
            "the newest two stay"
        );
        drop(old);
        clean(&home, npm_agent);
        assert!(!base.join("1.0.0").exists(), "removed once unused");
        drop(guard);
        assert!(!in_use(&base.join("1.2.0")));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    async fn fake_npm() -> (PathBuf, Arc<Config>) {
        use std::os::unix::fs::PermissionsExt as _;
        let root = std::env::temp_dir().join(format!("webacp-ready-{}", getrandom::u64().unwrap()));
        crate::device::home::private_dir_builder()
            .create(&root)
            .unwrap();
        let bin = root.join("bin");
        std::fs::create_dir(&bin).unwrap();
        // PATH holds only fake npm and npx commands. Log the version
        // lookup too: two concurrent lookups can return different releases.
        let calls = root.join("calls");
        let npm = bin.join("npm");
        std::fs::write(
            &npm,
            r#"#!/bin/sh
echo "$1" >> "$CALLS"
if [ -f "$CALLS.fail-$1" ]; then echo offline >&2; exit 1; fi
case "$1" in
  view) echo 1.0.0 ;;
  install)
    /bin/mkdir -p "$3/node_modules/.bin"
    echo '#!/bin/sh' > "$3/node_modules/.bin/acme"
    /bin/chmod +x "$3/node_modules/.bin/acme" ;;
  ls) if [ -f "$5/broken" ]; then echo "npm error missing: dep@1, required by @acme/agent@1.0.0" >&2; exit 1; fi ;;
  *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::copy(&npm, bin.join("npx")).unwrap();

        let home = Home::at(root.join("home"));
        let (push, _outbox) = crate::pages::push::Push::fake(&[]);
        let tasks = crate::workspace::tasks::Tasks::new(&Default::default());
        let mut cfg =
            Config::for_tests(home, root.join("apps"), vec![npm_spec()], tasks, push).await;
        let env = &mut Arc::get_mut(&mut cfg).unwrap().env;
        env.path = std::env::join_paths([&bin]).unwrap();
        env.extra.push(("CALLS".into(), calls.into()));
        (root, cfg)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_runs_share_a_failed_install_but_a_new_run_retries() {
        let (root, cfg) = fake_npm().await;
        let spec = &cfg.agents[0];
        let agent = spec.npm.as_ref().unwrap();
        let calls = root.join("calls");
        for (step, expected) in [
            ("view", "view\n"),
            ("install", "view\ninstall\n"),
            // npm said it installed, but the tree is incomplete.
            ("ls", "view\ninstall\nls\n"),
        ] {
            let fail = root.join(format!("calls.fail-{step}"));
            std::fs::write(&fail, "").unwrap();
            let (_, _, _, manual) = tokio::join!(
                ready(&cfg, spec),
                ready(&cfg, spec),
                sweep(&cfg),
                install_now(&cfg, agent)
            );
            assert!(manual.unwrap_err().to_string().contains("offline"));
            assert_eq!(std::fs::read_to_string(&calls).unwrap(), expected);
            assert!(installed(&cfg.home, agent).is_none());
            std::fs::remove_file(&fail).unwrap();
            std::fs::remove_file(&calls).unwrap();
        }
        ready(&cfg, spec).await;
        assert!(installed(&cfg.home, agent).is_some());
        assert_eq!(
            std::fs::read_to_string(calls).unwrap(),
            "view\ninstall\nls\n"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Two runs of an agent not installed yet, asked for at once (a page's
    /// session and the memory upkeep on a first run): one install, and both
    /// run the installed version, not `npx`.
    #[cfg(unix)]
    #[tokio::test]
    async fn runs_wait_for_one_install_instead_of_npx() {
        let (root, cfg) = fake_npm().await;
        let spec = &cfg.agents[0];
        let calls = root.join("calls");
        let start = || async {
            ready(&cfg, spec).await;
            // Check at each caller's return, not only after both finish.
            let (command, args, guard) = launch(&cfg.home, spec);
            assert!(command.ends_with("acme") && guard.is_some(), "{command}");
            assert_eq!(args, ["--acp"]);
        };
        // A background sweep with auto-update off also installs missing
        // packages, and shares the same first installation.
        assert!(spec.available(&cfg.env.path));
        tokio::join!(start(), start(), sweep(&cfg));
        start().await;
        assert_eq!(
            std::fs::read_to_string(&calls).unwrap(),
            "view\ninstall\nls\n"
        );
        let agent = spec.npm.as_ref().unwrap();
        let base = package_dir(&cfg.home, &agent.package);
        let leftover = base.join(".2.0.installing-other");
        std::fs::create_dir(&leftover).unwrap();
        assert_eq!(install_now(&cfg, agent).await.unwrap(), "1.0.0");
        assert!(
            leftover.is_dir(),
            "an unchanged manual update skips cleanup"
        );
        assert_eq!(
            std::fs::read_to_string(&calls).unwrap(),
            "view\ninstall\nls\nview\nls\n"
        );

        // A current version whose tree is incomplete is installed again.
        let current = base.join("1.0.0");
        std::fs::write(current.join("broken"), "").unwrap();
        assert_eq!(install_now(&cfg, agent).await.unwrap(), "1.0.0");
        assert!(
            !current.join("broken").exists(),
            "replaced by a complete tree"
        );
        assert!(installed(&cfg.home, agent).is_some());
        assert_eq!(
            std::fs::read_to_string(&calls).unwrap(),
            "view\ninstall\nls\nview\nls\nview\nls\ninstall\nls\n"
        );

        // No npm available: the original launch command remains usable.
        std::fs::remove_file(root.join("bin/npm")).unwrap();
        std::fs::remove_file(base.join("current")).unwrap();
        ready(&cfg, spec).await;
        let (command, args, guard) = launch(&cfg.home, spec);
        assert_eq!(command, spec.command);
        assert_eq!(args, spec.args);
        assert!(guard.is_none());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
