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

use crate::config::Config;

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

pub fn repo() -> String {
    std::env::var("WEBACP_REPO").unwrap_or_else(|_| REPO.to_string())
}

/// The proxy settings of the person's login shell (a background service
/// does not inherit them, and GitHub may only be reachable through one).
static SHELL_PROXY: std::sync::OnceLock<Vec<(String, String)>> = std::sync::OnceLock::new();

const PROXY_VARS: &[&str] = &["https_proxy", "http_proxy", "all_proxy", "no_proxy"];

/// Remember the shell's proxy variables (`up` calls this with the login
/// shell's environment).
pub fn use_shell_proxy(extra: &[(std::ffi::OsString, std::ffi::OsString)]) {
    let found: Vec<(String, String)> = extra
        .iter()
        .filter_map(|(name, value)| {
            let name = name.to_str()?.to_ascii_lowercase();
            PROXY_VARS
                .contains(&name.as_str())
                .then(|| (name, value.to_string_lossy().into_owned()))
        })
        .collect();
    if !found.is_empty() {
        tracing::info!(
            vars = found.len(),
            "using the login shell's proxy for updates"
        );
    }
    let _ = SHELL_PROXY.set(found);
}

fn client() -> reqwest::Client {
    with_shell_proxy(
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(180))
            .user_agent(concat!("webacp/", env!("CARGO_PKG_VERSION"))),
    )
    .build()
    .expect("an HTTP client")
}

/// `builder` with the login shell's proxy, for what a background service
/// must reach on the internet (GitHub for updates, push services).
pub fn with_shell_proxy(mut builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    // reqwest reads proxies from this process's environment; add the shell's
    // when this process has none (a service started by launchd or systemd).
    let own = PROXY_VARS
        .iter()
        .any(|v| std::env::var_os(v).is_some() || std::env::var_os(v.to_uppercase()).is_some());
    if !own && let Some(vars) = SHELL_PROXY.get() {
        let get = |name: &str| vars.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone());
        let no_proxy = get("no_proxy").and_then(|v| reqwest::NoProxy::from_string(&v));
        if let Some(url) = get("https_proxy").or_else(|| get("all_proxy"))
            && let Ok(proxy) = reqwest::Proxy::https(&url)
        {
            builder = builder.proxy(proxy.no_proxy(no_proxy.clone()));
        }
        if let Some(url) = get("http_proxy").or_else(|| get("all_proxy"))
            && let Ok(proxy) = reqwest::Proxy::http(&url)
        {
            builder = builder.proxy(proxy.no_proxy(no_proxy));
        }
    }
    builder
}

/// Whether version `a` is newer than `b` (`x.y.z`, a leading `v` ignored).
pub fn newer(a: &str, b: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> {
        v.trim_start_matches('v')
            .split(['.', '-'])
            .take(3)
            .map(|p| p.parse().unwrap_or(0))
            .collect()
    };
    parts(a) > parts(b)
}

/// The latest release's version.
pub async fn latest() -> anyhow::Result<String> {
    let url = format!("https://api.github.com/repos/{}/releases/latest", repo());
    let release: serde_json::Value = client()
        .get(&url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let tag = release["tag_name"]
        .as_str()
        .context("the release has no tag")?;
    Ok(tag.trim_start_matches('v').to_string())
}

/// The binary to replace, unless this is a development build (`cargo run`).
fn installed_exe() -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe()?.canonicalize()?;
    let dev = exe.components().any(|c| c.as_os_str() == "target")
        && exe
            .parent()
            .is_some_and(|p| p.ends_with("debug") || p.ends_with("release"));
    if dev {
        bail!(
            "this is a development build ({}): it does not update itself",
            exe.display()
        );
    }
    Ok(exe)
}

/// Download `version` and put it in place of this binary.
pub async fn install(version: &str) -> anyhow::Result<()> {
    let target = TARGET.context("there is no prebuilt webacp for this computer")?;
    let exe = installed_exe()?;
    let archive = if cfg!(windows) {
        format!("webacp-{target}.zip")
    } else {
        format!("webacp-{target}.tar.gz")
    };
    let base = format!("https://github.com/{}/releases/download/v{version}", repo());
    let bytes = download(&format!("{base}/{archive}")).await?;
    let sums =
        String::from_utf8_lossy(&download(&format!("{base}/{archive}.sha256")).await?).into_owned();
    let expected = sums.split_whitespace().next().unwrap_or("").to_lowercase();
    let actual = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if expected != actual {
        bail!("the download does not match its checksum");
    }

    let work = std::env::temp_dir().join(format!("webacp-update-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work)?;
    let file = work.join(&archive);
    std::fs::write(&file, &bytes)?;
    // `tar` reads both formats (bsdtar on macOS and Windows 10+).
    let status = std::process::Command::new("tar")
        .arg("-xf")
        .arg(&file)
        .arg("-C")
        .arg(&work)
        .status()
        .context("running tar")?;
    if !status.success() {
        bail!("cannot unpack {archive}");
    }
    let fresh = work.join(if cfg!(windows) {
        "webacp.exe"
    } else {
        "webacp"
    });
    replace(&fresh, &exe)?;
    let _ = std::fs::remove_dir_all(&work);
    Ok(())
}

/// A release file: with the system's curl when it has one (it goes through
/// proxies the way the installer does, which also works where an HTTP
/// library stalls), else with reqwest.
async fn download(url: &str) -> anyhow::Result<Vec<u8>> {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut command = tokio::process::Command::new(curl);
    command.args([
        "-fsSL",
        "--retry",
        "2",
        "--connect-timeout",
        "20",
        "--max-time",
        "300",
        url,
    ]);
    // The shell's proxy, for a service that does not have it.
    if let Some(vars) = SHELL_PROXY.get() {
        for (name, value) in vars {
            if std::env::var_os(name).is_none() && std::env::var_os(name.to_uppercase()).is_none() {
                command.env(name, value);
            }
        }
    }
    command
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    match command.output().await {
        Ok(output) if output.status.success() => return Ok(output.stdout),
        Ok(output) => bail!(
            "downloading {url}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ),
        Err(_) => {} // no curl: reqwest below
    }
    Ok(client()
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?
        .to_vec())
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
                // Never stuck: a whole update gets ten minutes at most.
                match tokio::time::timeout(Duration::from_secs(600), update_now(&cfg)).await {
                    Ok(Ok(Some(_))) => return,
                    Ok(Ok(None)) => {}
                    Ok(Err(error)) => tracing::warn!("update check failed: {error:#}"),
                    Err(_) => tracing::warn!("update check gave up after ten minutes"),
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
