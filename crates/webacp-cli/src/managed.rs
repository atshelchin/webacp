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
//! - until a package is installed, a session starts through `npx` as before
//!   and the background task installs it at once.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context as _, bail};
use tokio::process::Command;

use crate::Config;
use crate::agents::{AgentSpec, find_command};
use crate::home::Home;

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

/// Version folders in use by running agents (all runs are in this process).
static IN_USE: Mutex<Option<HashMap<PathBuf, usize>>> = Mutex::new(None);

/// Holds a version folder while an agent runs from it.
pub struct InUse(PathBuf);

impl InUse {
    fn new(dir: PathBuf) -> InUse {
        *IN_USE
            .lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .entry(dir.clone())
            .or_insert(0) += 1;
        InUse(dir)
    }
}

impl Drop for InUse {
    fn drop(&mut self) {
        if let Some(map) = IN_USE.lock().unwrap().as_mut()
            && let Some(count) = map.get_mut(&self.0)
        {
            *count -= 1;
            if *count == 0 {
                map.remove(&self.0);
            }
        }
    }
}

fn in_use(dir: &Path) -> bool {
    IN_USE
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|map| map.contains_key(dir))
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

/// The version sessions use now, if one is installed.
pub fn installed(home: &Home, npm: &NpmAgent) -> Option<Installed> {
    let base = package_dir(home, &npm.package);
    let version = std::fs::read_to_string(base.join("current"))
        .ok()?
        .trim()
        .to_string();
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

/// An `npm` command with the environment agents get (the login shell's
/// `PATH` and proxy settings).
fn npm(cfg: &Config) -> anyhow::Result<Command> {
    let program = find_command("npm", &cfg.env.path).context("npm is not on PATH")?;
    let mut cmd = Command::new(program);
    for (name, value) in &cfg.env.extra {
        cmd.env(name, value);
    }
    cmd.env("PATH", &cfg.env.path)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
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
    if version.is_empty() || version.contains(char::is_whitespace) {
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
    if target.exists() && !in_use(&target) {
        let _ = std::fs::remove_dir_all(&target);
    }
    if !target.exists() {
        std::fs::rename(&temp, &target)?;
    } else {
        let _ = std::fs::remove_dir_all(&temp);
    }
    let pointer = base.join(".current.tmp");
    std::fs::write(&pointer, version)?;
    std::fs::rename(&pointer, base.join("current"))?;
    Ok(())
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

/// Bring every npm agent this computer has up to date (install the ones
/// missing). With `auto_update = false`, only missing ones are installed.
async fn sweep(cfg: &Arc<Config>) {
    for spec in &cfg.agents {
        let Some(npm_agent) = &spec.npm else { continue };
        if !spec.available(&cfg.env.path) {
            continue;
        }
        let have = installed(&cfg.home, npm_agent);
        if have.is_some() && !cfg.auto_update {
            continue;
        }
        let version = match latest(cfg, &npm_agent.package).await {
            Ok(version) => version,
            Err(error) => {
                tracing::info!(
                    agent = spec.id,
                    "could not look for a new version: {error:#}"
                );
                continue;
            }
        };
        if have.as_ref().is_some_and(|h| h.version == version) {
            clean(&cfg.home, npm_agent);
            continue;
        }
        tracing::info!(
            agent = spec.id,
            from = have.as_ref().map(|h| h.version.as_str()).unwrap_or("-"),
            to = version,
            "installing in the background"
        );
        let began = std::time::Instant::now();
        match install(cfg, npm_agent, &version).await {
            Ok(()) => {
                tracing::info!(
                    agent = spec.id,
                    version,
                    seconds = began.elapsed().as_secs(),
                    "installed: new sessions use it"
                );
                clean(&cfg.home, npm_agent);
            }
            Err(error) => tracing::warn!(agent = spec.id, "background install failed: {error:#}"),
        }
    }
}

/// Install `npm_agent`'s latest version now (a page asked, `crate::manage`);
/// the installed version when it is already the latest. Returns it.
pub async fn install_now(cfg: &Config, npm_agent: &NpmAgent) -> anyhow::Result<String> {
    let version = latest(cfg, &npm_agent.package).await?;
    if installed(&cfg.home, npm_agent).is_some_and(|h| h.version == version) {
        return Ok(version);
    }
    install(cfg, npm_agent, &version).await?;
    clean(&cfg.home, npm_agent);
    Ok(version)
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

    #[test]
    fn a_session_runs_the_installed_version_and_holds_its_folder() {
        let root = std::env::temp_dir().join(format!("webacp-managed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = Home::at(root.clone());
        let npm_agent = NpmAgent {
            package: "@acme/agent".into(),
            bin: "acme".into(),
            args: vec!["--acp".into()],
        };
        let spec = AgentSpec {
            npm: Some(npm_agent.clone()),
            ..crate::agents::test_spec("acme", "npx", &["-y", "@acme/agent"])
        };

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

        // A session still on 1.0.0 keeps it through a clean-up.
        let old = InUse::new(base.join("1.0.0"));
        clean(&home, &npm_agent);
        assert!(base.join("1.0.0").exists(), "in use");
        assert!(
            base.join("1.1.0").exists() && base.join("1.2.0").exists(),
            "the newest two stay"
        );
        drop(old);
        clean(&home, &npm_agent);
        assert!(!base.join("1.0.0").exists(), "removed once unused");
        drop(guard);
        assert!(!in_use(&base.join("1.2.0")));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
