//! Keeping webacp up to date by itself, so nobody has to log in to the
//! computer again after the first install.
//!
//! `up` looks for a newer release a minute after it starts and then every
//! six hours; a page can ask at once (`_webacp/update`). A newer release is
//! downloaded from GitHub, checked against its SHA-256, and put in place of
//! this binary; then `up` ends its agents and starts the new binary in its
//! place (same arguments; on Unix the same process). Automatic updates wait
//! until no agent is running. `auto_update = false` in `config.toml` turns
//! the automatic ones off.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context as _, bail};
use sha2::{Digest as _, Sha256};

use crate::Config;

/// Where releases come from (`WEBACP_REPO` overrides it).
const REPO: &str = "atshelchin/webacp";
const FIRST_CHECK: Duration = Duration::from_secs(60);
const EVERY: Duration = Duration::from_secs(6 * 3600);

/// This build's release target, as the release archives name it.
pub const TARGET: Option<&str> = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    Some("aarch64-apple-darwin")
} else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
    Some("x86_64-apple-darwin")
} else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
    Some("x86_64-unknown-linux-musl")
} else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
    Some("aarch64-unknown-linux-musl")
} else if cfg!(all(windows, target_arch = "x86_64")) {
    Some("x86_64-pc-windows-msvc")
} else {
    None
};

fn repo() -> String {
    std::env::var("WEBACP_REPO").unwrap_or_else(|_| REPO.to_string())
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .user_agent(concat!("webacp/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("an HTTP client")
}

/// Whether version `a` is newer than `b` (`x.y.z`, a leading `v` ignored).
pub fn newer(a: &str, b: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> { v.trim_start_matches('v').split(['.', '-']).take(3).map(|p| p.parse().unwrap_or(0)).collect() };
    parts(a) > parts(b)
}

/// The latest release's version.
pub async fn latest() -> anyhow::Result<String> {
    let url = format!("https://api.github.com/repos/{}/releases/latest", repo());
    let release: serde_json::Value = client().get(&url).send().await?.error_for_status()?.json().await?;
    let tag = release["tag_name"].as_str().context("the release has no tag")?;
    Ok(tag.trim_start_matches('v').to_string())
}

/// The binary to replace, unless this is a development build (`cargo run`).
fn installed_exe() -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe()?.canonicalize()?;
    let dev = exe.components().any(|c| c.as_os_str() == "target") && exe.parent().is_some_and(|p| p.ends_with("debug") || p.ends_with("release"));
    if dev {
        bail!("this is a development build ({}): it does not update itself", exe.display());
    }
    Ok(exe)
}

/// Download `version` and put it in place of this binary.
pub async fn install(version: &str) -> anyhow::Result<()> {
    let target = TARGET.context("there is no prebuilt webacp for this computer")?;
    let exe = installed_exe()?;
    let archive = if cfg!(windows) { format!("webacp-{target}.zip") } else { format!("webacp-{target}.tar.gz") };
    let base = format!("https://github.com/{}/releases/download/v{version}", repo());
    let http = client();
    let bytes = http.get(format!("{base}/{archive}")).send().await?.error_for_status()?.bytes().await?;
    let sums = http.get(format!("{base}/{archive}.sha256")).send().await?.error_for_status()?.text().await?;
    let expected = sums.split_whitespace().next().unwrap_or("").to_lowercase();
    let actual = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>();
    if expected != actual {
        bail!("the download does not match its checksum");
    }

    let work = std::env::temp_dir().join(format!("webacp-update-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work)?;
    let file = work.join(&archive);
    std::fs::write(&file, &bytes)?;
    // `tar` reads both formats (bsdtar on macOS and Windows 10+).
    let status = std::process::Command::new("tar").arg("-xf").arg(&file).arg("-C").arg(&work).status().context("running tar")?;
    if !status.success() {
        bail!("cannot unpack {archive}");
    }
    let fresh = work.join(if cfg!(windows) { "webacp.exe" } else { "webacp" });
    replace(&fresh, &exe)?;
    let _ = std::fs::remove_dir_all(&work);
    Ok(())
}

/// Put `fresh` where `exe` is, safely for a running binary.
fn replace(fresh: &Path, exe: &Path) -> anyhow::Result<()> {
    let staged = exe.with_extension("new");
    std::fs::copy(fresh, &staged).with_context(|| format!("writing {}", staged.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(windows)]
    {
        // A running .exe cannot be overwritten, but it can be renamed.
        let old = exe.with_extension("old.exe");
        let _ = std::fs::remove_file(&old);
        std::fs::rename(exe, &old)?;
    }
    std::fs::rename(&staged, exe).with_context(|| format!("replacing {}", exe.display()))?;
    Ok(())
}

/// Check now; if a newer release exists, install it and have `up` restart
/// into it. `Ok(Some(version))` when it did.
pub async fn update_now(cfg: &Config) -> anyhow::Result<Option<String>> {
    let latest = latest().await?;
    if !newer(&latest, env!("CARGO_PKG_VERSION")) {
        return Ok(None);
    }
    tracing::info!(from = env!("CARGO_PKG_VERSION"), to = %latest, "updating webacp");
    install(&latest).await?;
    cfg.restart.notify_one();
    Ok(Some(latest))
}

/// The automatic checks, while `up` runs (when no agent is running).
pub fn spawn(cfg: Arc<Config>) {
    if !cfg.auto_update || installed_exe().is_err() {
        return;
    }
    tokio::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            if cfg.running.count() == 0 {
                match update_now(&cfg).await {
                    Ok(Some(_)) => return,
                    Ok(None) => {}
                    Err(error) => tracing::warn!("update check failed: {error:#}"),
                }
                tokio::time::sleep(EVERY).await;
            } else {
                tokio::time::sleep(Duration::from_secs(300)).await; // busy: soon again
            }
        }
    });
}

/// Start the (new) binary in place of this process, with the same arguments.
pub fn restart() -> anyhow::Result<()> {
    let exe = std::env::current_exe()?;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        let error = std::process::Command::new(&exe).args(&args).exec();
        Err(error.into())
    }
    #[cfg(not(unix))]
    {
        std::process::Command::new(&exe).args(&args).spawn()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert!(newer("0.1.2", "0.1.1"));
        assert!(newer("v0.2.0", "0.1.9"));
        assert!(newer("1.0.0", "0.9.9"));
        assert!(!newer("0.1.1", "0.1.1"));
        assert!(!newer("0.1.0", "0.1.1"));
        assert!(newer("0.1.10", "0.1.9"));
    }
}
