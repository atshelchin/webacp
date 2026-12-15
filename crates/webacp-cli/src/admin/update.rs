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
    let found = proxy_vars(extra);
    if !found.is_empty() {
        tracing::info!(
            vars = found.len(),
            "using the login shell's proxy for updates"
        );
    }
    let _ = SHELL_PROXY.set(found);
}

fn proxy_vars(extra: &[(std::ffi::OsString, std::ffi::OsString)]) -> Vec<(String, String)> {
    extra
        .iter()
        .filter_map(|(name, value)| {
            let name = name.to_str()?.to_ascii_lowercase();
            PROXY_VARS
                .contains(&name.as_str())
                .then(|| (name, value.to_string_lossy().into_owned()))
        })
        .collect()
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
    let actual = hex_sha256(&bytes);
    if expected != actual {
        bail!("the download does not match its checksum");
    }

    let work = work_dir(&update_root()?)?;
    let unpacked = unpack(&work, &archive, &bytes, &actual);
    let _ = std::fs::remove_dir_all(&work);
    replace(&unpacked?, &exe)
}

/// Unpack the checked `archive` in `work` (a folder only this user can
/// reach): the file `tar` reads is checked again after it was written.
/// Returns the new binary.
fn unpack(work: &Path, archive: &str, bytes: &[u8], sha256: &str) -> anyhow::Result<Vec<u8>> {
    let file = work.join(archive);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    std::io::Write::write_all(&mut options.open(&file)?, bytes)?;
    if hex_sha256(&std::fs::read(&file)?) != sha256 {
        bail!("the download changed after it was checked");
    }
    // `tar` reads both formats (bsdtar on macOS and Windows 10+).
    let status = std::process::Command::new("tar")
        .arg("-xf")
        .arg(&file)
        .arg("-C")
        .arg(work)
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
    std::fs::read(&fresh).with_context(|| format!("{archive} has no webacp in it"))
}

fn hex_sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Where updates are unpacked: the user's own data folder, never the
/// temporary folder every user of the computer shares.
fn update_root() -> anyhow::Result<PathBuf> {
    Ok(crate::device::home::Home::locate()?
        .data_dir()
        .join("updates"))
}

/// A new folder in `root` with a random name, private from the moment it
/// exists (Unix 0700); never one that was there already.
fn work_dir(root: &Path) -> anyhow::Result<PathBuf> {
    crate::device::home::private_dir(root)?;
    let mut name = [0u8; 16];
    getrandom::fill(&mut name).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
    let work = root.join(format!("update-{}", webacp_proto::auth::b64(&name)));
    crate::device::home::private_dir_builder()
        .create(&work)
        .with_context(|| format!("creating {}", work.display()))?;
    Ok(work)
}

fn curl_command(
    url: &str,
    proxies: &[(String, String)],
    has_env: impl Fn(&str) -> bool,
) -> tokio::process::Command {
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
    for (name, value) in proxies {
        if !has_env(name) && !has_env(&name.to_uppercase()) {
            command.env(name, value);
        }
    }
    command
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    command
}

/// A release file: with the system's curl when it has one (it goes through
/// proxies the way the installer does, which also works where an HTTP
/// library stalls), else with reqwest.
async fn download(url: &str) -> anyhow::Result<Vec<u8>> {
    let proxies = SHELL_PROXY.get().map(Vec::as_slice).unwrap_or_default();
    let mut command = curl_command(url, proxies, |name| std::env::var_os(name).is_some());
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

/// Put the binary `fresh` where `exe` is, safely for a running binary.
fn replace(fresh: &[u8], exe: &Path) -> anyhow::Result<()> {
    let staged = exe.with_extension("new");
    // A new file, never one already there written through (a link put
    // there points elsewhere; an update that stopped half way left one).
    match std::fs::remove_file(&staged) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            return Err(e).with_context(|| format!("removing {}", staged.display()));
        }
        _ => {}
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o700);
    }
    let written = options.open(&staged).and_then(|mut file| {
        std::io::Write::write_all(&mut file, fresh)?;
        file.sync_all()
    });
    written.with_context(|| format!("writing {}", staged.display()))?;
    // What goes in place is what was checked, read back after the write.
    if hex_sha256(&std::fs::read(&staged)?) != hex_sha256(fresh) {
        let _ = std::fs::remove_file(&staged);
        bail!("{} changed while it was written", staged.display());
    }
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
    fn update_curl_inherits_only_missing_shell_proxies() {
        let proxies = proxy_vars(&[
            ("HTTPS_PROXY".into(), "http://proxy.test".into()),
            ("http_proxy".into(), "http://other.test".into()),
            ("ALL_PROXY".into(), "socks5://proxy.test".into()),
            ("no_proxy".into(), "localhost".into()),
            ("SHELL_SECRET".into(), "private".into()),
        ]);
        let command = curl_command("https://release.test", &proxies, |name| {
            matches!(name, "HTTP_PROXY" | "all_proxy")
        });
        let overrides = command
            .as_std()
            .get_envs()
            .collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(overrides.len(), 2);
        for (name, value) in [
            ("https_proxy", "http://proxy.test"),
            ("no_proxy", "localhost"),
        ] {
            assert_eq!(
                overrides[std::ffi::OsStr::new(name)],
                Some(std::ffi::OsStr::new(value))
            );
        }
    }

    #[test]
    fn versions() {
        assert!(newer("0.1.2", "0.1.1"));
        assert!(newer("v0.2.0", "0.1.9"));
        assert!(newer("1.0.0", "0.9.9"));
        assert!(!newer("0.1.1", "0.1.1"));
        assert!(!newer("0.1.0", "0.1.1"));
        assert!(newer("0.1.10", "0.1.9"));
    }

    #[cfg(unix)]
    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("webacp-update-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Another user of the computer must not be able to guess, reach or
    /// swap what an update unpacks.
    #[cfg(unix)]
    #[test]
    fn the_unpacking_folder_is_private_and_unpredictable() {
        use std::os::unix::fs::PermissionsExt as _;
        let root = scratch("work");
        let a = work_dir(&root).unwrap();
        let b = work_dir(&root).unwrap();
        assert_ne!(a, b, "a name another user can predict");
        for dir in [&a, &b] {
            assert!(
                dir.starts_with(&root),
                "{} is not in {}",
                dir.display(),
                root.display()
            );
            let mode = std::fs::symlink_metadata(dir).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700, "{}", dir.display());
        }
        // In the user's own data folder, not the shared temporary folder
        // (another test may point WEBACP_HOME into the temporary folder, so
        // that is not what is compared).
        let data = crate::device::home::Home::locate().unwrap().data_dir();
        assert_eq!(update_root().unwrap(), data.join("updates"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_release_archive_is_unpacked_in_the_private_folder() {
        let dir = scratch("unpack");
        std::fs::write(dir.join("webacp"), "the binary").unwrap();
        let made = std::process::Command::new("tar")
            .args(["-czf", "a.tar.gz", "webacp"])
            .current_dir(&dir)
            .status()
            .unwrap();
        assert!(made.success());
        let bytes = std::fs::read(dir.join("a.tar.gz")).unwrap();
        let work = work_dir(&dir.join("updates")).unwrap();
        let sum = hex_sha256(&bytes);
        assert_eq!(
            unpack(&work, "a.tar.gz", &bytes, &sum).unwrap(),
            b"the binary"
        );
        // A checksum that is not the bytes': nothing is unpacked.
        let other = work_dir(&dir.join("updates")).unwrap();
        assert!(unpack(&other, "a.tar.gz", &bytes, &"0".repeat(64)).is_err());
        assert!(!other.join("webacp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Whatever sits where the new binary is staged (a link to another
    /// file) is neither written through nor moved into place.
    #[cfg(unix)]
    #[test]
    fn a_link_planted_at_the_staging_name_is_not_followed() {
        let dir = scratch("replace");
        let exe = dir.join("webacp");
        std::fs::write(&exe, "old").unwrap();
        let victim = dir.join("victim");
        std::fs::write(&victim, "victim").unwrap();
        std::os::unix::fs::symlink(&victim, exe.with_extension("new")).unwrap();
        replace(b"new", &exe).unwrap();
        assert!(
            !std::fs::symlink_metadata(&exe)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "victim");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
