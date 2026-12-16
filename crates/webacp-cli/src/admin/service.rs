//! `webacp service install | uninstall`: run `webacp up` in the background,
//! from login on, restarted if it fails.
//!
//! - macOS: a launchd agent, `~/Library/LaunchAgents/dev.webacp.up.plist`.
//! - Linux: a systemd user unit, `~/.config/systemd/user/webacp.service`
//!   (on a server, `loginctl enable-linger` keeps it running after logout).
//! - Windows: a scheduled task `webacp` at logon, without a console window
//!   (`conhost --headless`).
//!
//! The service logs to `webacp.log` in webacp's home folder (`webacp logs`).
//! It gets the user's `SHELL` and `HOME`, so `webacp up` finds the agents
//! the same way it does in a terminal.

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context as _, bail};

use crate::device::home::Home;

#[cfg(target_os = "macos")]
const LABEL: &str = "dev.webacp.up";

pub fn log_path(home: &Home) -> PathBuf {
    home.dir().join("webacp.log")
}

fn exe() -> anyhow::Result<PathBuf> {
    std::env::current_exe().context("cannot tell where the webacp binary is")
}

fn run(cmd: &mut Command) -> anyhow::Result<()> {
    let output = cmd.output().with_context(|| format!("running {cmd:?}"))?;
    if !output.status.success() {
        bail!(
            "{:?} failed: {}",
            cmd.get_program(),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

/// Environment the service needs to see what a terminal sees (Windows
/// tasks run with the user's own environment).
#[cfg(unix)]
fn passed_env() -> Vec<(String, String)> {
    [
        "HOME",
        "SHELL",
        "USER",
        "LANG",
        "WEBACP_HOME",
        "WEBACP_RELAY",
        // A network that needs a proxy for GitHub (updates).
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "https_proxy",
        "http_proxy",
        "all_proxy",
        "no_proxy",
    ]
    .iter()
    .filter_map(|name| std::env::var(name).ok().map(|v| (name.to_string(), v)))
    .collect()
}

/// Install the service, or replace and restart the one installed (so it
/// picks up a new binary or a new relay).
pub fn install(home: &Home) -> anyhow::Result<String> {
    let exe = exe()?;
    let log = log_path(home);
    install_for(&exe, &log)
}

#[cfg(target_os = "macos")]
fn install_for(exe: &Path, log: &Path) -> anyhow::Result<String> {
    fn xml(text: &str) -> String {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    }
    let home = std::env::var("HOME").context("HOME is not set")?;
    let dir = PathBuf::from(&home).join("Library/LaunchAgents");
    std::fs::create_dir_all(&dir)?;
    let plist = dir.join(format!("{LABEL}.plist"));
    let args = [
        exe.display().to_string(),
        "up".into(),
        "--log-file".into(),
        log.display().to_string(),
    ];
    let env = passed_env()
        .iter()
        .map(|(k, v)| format!("\t\t<key>{}</key><string>{}</string>\n", xml(k), xml(v)))
        .collect::<String>();
    let text = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>{LABEL}</string>
	<key>ProgramArguments</key>
	<array>
{}	</array>
	<key>EnvironmentVariables</key>
	<dict>
{env}	</dict>
	<key>WorkingDirectory</key><string>{}</string>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>StandardErrorPath</key><string>{}</string>
	<key>StandardOutPath</key><string>{}</string>
</dict>
</plist>
"#,
        args.iter()
            .map(|a| format!("\t\t<string>{}</string>\n", xml(a)))
            .collect::<String>(),
        xml(&home),
        xml(&log.display().to_string()),
        xml(&log.display().to_string()),
    );
    std::fs::write(&plist, text)?;
    let domain = format!("gui/{}", unsafe { libc::getuid() });
    restart_launchd(&domain, &plist, run, std::thread::sleep)?;
    Ok(format!("launchd agent {LABEL} ({})", plist.display()))
}

#[cfg(target_os = "macos")]
fn restart_launchd(
    domain: &str,
    plist: &Path,
    mut execute: impl FnMut(&mut Command) -> anyhow::Result<()>,
    mut wait: impl FnMut(std::time::Duration),
) -> anyhow::Result<()> {
    use std::time::Duration;
    // Replace a loaded copy; an error here only means none was loaded.
    let target = format!("{domain}/{LABEL}");
    let _ = execute(Command::new("launchctl").args(["bootout", &target]));
    // `bootout` returns before the old job is gone, and a `bootstrap` too
    // soon fails ("5: Input/output error"): wait for it, then retry a bit.
    for _ in 0..50 {
        if execute(Command::new("launchctl").args(["print", &target])).is_err() {
            break;
        }
        wait(Duration::from_millis(100));
    }
    let mut bootstrap = || {
        execute(
            Command::new("launchctl")
                .args(["bootstrap", domain])
                .arg(plist),
        )
    };
    for _ in 0..10 {
        if bootstrap().is_ok() {
            return Ok(());
        }
        wait(Duration::from_millis(300));
    }
    bootstrap()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn install_for(exe: &Path, log: &Path) -> anyhow::Result<String> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .context("HOME is not set")?;
    let dir = base.join("systemd/user");
    std::fs::create_dir_all(&dir)?;
    let unit = dir.join("webacp.service");
    let quote = |s: &str| {
        let clean: String = s
            .chars()
            .filter(|&c| !matches!(c, '\r' | '\n' | '\0'))
            .collect();
        format!(
            "\"{}\"",
            clean
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('%', "%%")
        )
    };
    let env = passed_env()
        .iter()
        .map(|(k, v)| format!("Environment={}\n", quote(&format!("{k}={v}"))))
        .collect::<String>();
    let text = format!(
        "[Unit]\nDescription=webacp: share this computer's agents with web apps\nWants=network-online.target\nAfter=network-online.target\n\n\
         [Service]\nExecStart={} up --log-file {}\n{env}Restart=on-failure\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n",
        quote(&exe.display().to_string()),
        quote(&log.display().to_string()),
    );
    std::fs::write(&unit, text)?;
    run(Command::new("systemctl").args(["--user", "daemon-reload"]))?;
    run(Command::new("systemctl").args(["--user", "enable", "webacp.service"]))?;
    run(Command::new("systemctl").args(["--user", "restart", "webacp.service"]))?;
    let lingering = std::env::var("USER")
        .ok()
        .and_then(|user| {
            Command::new("loginctl")
                .args(["show-user", &user, "-p", "Linger"])
                .output()
                .ok()
        })
        .is_some_and(|o| String::from_utf8_lossy(&o.stdout).contains("Linger=yes"));
    let mut done = format!("systemd user unit webacp.service ({})", unit.display());
    if !lingering {
        done.push_str("\n  It stops when you log out. On a server, keep it running with: loginctl enable-linger $USER");
    }
    Ok(done)
}

#[cfg(windows)]
fn install_for(exe: &Path, log: &Path) -> anyhow::Result<String> {
    let clean = |p: &Path| -> anyhow::Result<String> {
        let s = p.display().to_string();
        if s.contains(['"', '\r', '\n', '\0']) {
            anyhow::bail!("path contains unsupported characters: {s}");
        }
        Ok(s)
    };
    let action = format!(
        "conhost.exe --headless \"{}\" up --log-file \"{}\"",
        clean(exe)?,
        clean(log)?,
    );
    run(Command::new("schtasks").args([
        "/Create", "/F", "/SC", "ONLOGON", "/RL", "LIMITED", "/TN", "webacp", "/TR", &action,
    ]))?;
    let _ = Command::new("schtasks")
        .args(["/End", "/TN", "webacp"])
        .output();
    run(Command::new("schtasks").args(["/Run", "/TN", "webacp"]))?;
    Ok("scheduled task webacp (at logon)".into())
}

/// Whether the installed background service is this webacp: this binary,
/// and the same settings folder (`WEBACP_HOME`). Only that one may be
/// restarted on its behalf, never another installation's.
pub fn runs_this() -> bool {
    let Some(text) = definition() else {
        return false;
    };
    let Ok(exe) = exe() else { return false };
    let same_exe = text.contains(&*exe.to_string_lossy());
    let same_home = match std::env::var("WEBACP_HOME") {
        Ok(home) => text.contains(&home),
        Err(_) => !text.contains("WEBACP_HOME"),
    };
    same_exe && same_home
}

/// The service's definition (plist, unit, task XML), if one is installed.
fn definition() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")?;
        std::fs::read_to_string(
            PathBuf::from(home).join(format!("Library/LaunchAgents/{LABEL}.plist")),
        )
        .ok()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
        std::fs::read_to_string(base.join("systemd/user/webacp.service")).ok()
    }
    #[cfg(windows)]
    {
        let output = Command::new("schtasks")
            .args(["/Query", "/TN", "webacp", "/XML"])
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

pub fn uninstall() -> anyhow::Result<String> {
    uninstall_impl()
}

#[cfg(target_os = "macos")]
fn uninstall_impl() -> anyhow::Result<String> {
    let home = std::env::var("HOME").context("HOME is not set")?;
    let plist = PathBuf::from(home).join(format!("Library/LaunchAgents/{LABEL}.plist"));
    let domain = format!("gui/{}", unsafe { libc::getuid() });
    let _ = Command::new("launchctl")
        .args(["bootout", &format!("{domain}/{LABEL}")])
        .output();
    match std::fs::remove_file(&plist) {
        Ok(()) => Ok(format!("removed launchd agent {LABEL}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("no service was installed".into()),
        Err(e) => Err(e.into()),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn uninstall_impl() -> anyhow::Result<String> {
    let _ = Command::new("systemctl")
        .args(["--user", "disable", "--now", "webacp.service"])
        .output();
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .context("HOME is not set")?;
    let unit = base.join("systemd/user/webacp.service");
    let removed = std::fs::remove_file(&unit).is_ok();
    let _ = Command::new("systemctl")
        .args(["--user", "daemon-reload"])
        .output();
    Ok(if removed {
        "removed systemd user unit webacp.service".into()
    } else {
        "no service was installed".into()
    })
}

#[cfg(windows)]
fn uninstall_impl() -> anyhow::Result<String> {
    let _ = Command::new("schtasks")
        .args(["/End", "/TN", "webacp"])
        .output();
    match run(Command::new("schtasks").args(["/Delete", "/F", "/TN", "webacp"])) {
        Ok(()) => Ok("removed scheduled task webacp".into()),
        Err(_) => Ok("no service was installed".into()),
    }
}

/// `webacp logs [-f]`: the service's log, the last `lines` lines, then (with
/// `follow`) what is appended.
pub async fn logs(home: &Home, lines: usize, follow: bool) -> anyhow::Result<()> {
    use std::io::Seek as _;
    let path = log_path(home);
    let mut file = std::fs::File::open(&path).with_context(|| {
        format!(
            "no log at {} (logs are written by `webacp service install`)",
            path.display()
        )
    })?;
    for line in log_tail(std::io::BufReader::new(&mut file), lines)? {
        println!("{line}");
    }
    if !follow {
        return Ok(());
    }
    let mut position = file.stream_position()?;
    drop(file);
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let length = std::fs::metadata(&path)?.len();
        if length != position {
            let more = log_update(std::fs::File::open(&path)?, &mut position, length)?;
            print!("{more}");
        }
    }
}

/// Keep only the requested lines, still checking the whole file for
/// invalid UTF-8 as before.
fn log_tail(
    mut file: impl std::io::BufRead,
    lines: usize,
) -> std::io::Result<std::collections::VecDeque<String>> {
    let mut tail = std::collections::VecDeque::new();
    let mut line = String::new();
    loop {
        line.clear();
        if file.read_line(&mut line)? == 0 {
            return Ok(tail);
        }
        if line.ends_with('\n') {
            line.pop();
            if line.ends_with('\r') {
                line.pop();
            }
        }
        tail.push_back(line);
        // Reuse the oldest buffer instead of allocating for every row.
        line = if tail.len() > lines {
            tail.pop_front().unwrap()
        } else {
            String::new()
        };
    }
}

fn log_update(
    mut file: impl std::io::Read + std::io::Seek,
    position: &mut u64,
    length: u64,
) -> std::io::Result<String> {
    if length < *position {
        *position = 0; // rotated
    }
    file.seek(std::io::SeekFrom::Start(*position))?;
    let mut more = String::new();
    // The service may append again after the size check.
    *position += file.read_to_string(&mut more)? as u64;
    Ok(more)
}

#[test]
fn log_tail_keeps_the_requested_lines_and_checks_the_whole_file() {
    let data = &b"old\r\nkept\r\n\nend\r"[..];
    assert_eq!(log_tail(data, 3).unwrap(), ["kept", "", "end\r"]);
    assert!(log_tail(data, 0).unwrap().is_empty());
    assert!(log_tail(&b"\xff\nok"[..], 1).is_err());
}

#[test]
fn following_log_appends_never_replays_bytes_written_after_the_size_check() {
    use std::io::Cursor;
    let mut position = 2;
    let log = "a\nb\n追加\n";
    let first = log_update(Cursor::new(log), &mut position, 4).unwrap();
    let second = log_update(Cursor::new(log), &mut position, log.len() as u64).unwrap();
    let rotated = log_update(Cursor::new("new\n"), &mut position, 4).unwrap();
    assert_eq!(first, "b\n追加\n");
    assert!(second.is_empty(), "duplicate output {second:?}");
    assert_eq!(rotated, "new\n");
}

/// Open the log for appending, starting afresh past 10 MB.
pub fn open_log(path: &Path) -> anyhow::Result<std::fs::File> {
    if std::fs::metadata(path).is_ok_and(|m| m.len() > 10 * 1024 * 1024) {
        let _ = std::fs::rename(path, path.with_extension("log.old"));
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .with_context(|| format!("opening {}", path.display()))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn launchd_waits_for_bootout_and_retries_bootstrap() {
        let mut script = [
            ("bootout", "gui/42/dev.webacp.up", true),
            ("print", "gui/42/dev.webacp.up", true),
            ("print", "gui/42/dev.webacp.up", false),
            ("bootstrap", "gui/42", false),
            ("bootstrap", "gui/42", true),
        ]
        .into_iter();
        let mut waits = Vec::new();
        restart_launchd(
            "gui/42",
            Path::new("/test agent.plist"),
            |cmd| {
                let (action, target, succeeds) = script.next().unwrap();
                assert_eq!(cmd.get_program(), "launchctl");
                let mut expected = vec![action, target];
                if action == "bootstrap" {
                    expected.push("/test agent.plist");
                }
                assert_eq!(cmd.get_args().collect::<Vec<_>>(), expected);
                anyhow::ensure!(succeeds, "job changing state");
                Ok(())
            },
            |d| waits.push(d.as_millis()),
        )
        .unwrap();
        assert_eq!(script.len(), 0);
        assert_eq!(waits, [100, 300]);
    }

    #[test]
    fn launchd_bounds_waits_and_reports_the_last_error() {
        let (mut probes, mut attempts, mut waits) = (0, 0, 0);
        let error = restart_launchd(
            "gui/42",
            Path::new("agent.plist"),
            |cmd| match cmd.get_args().next().unwrap().to_str().unwrap() {
                "bootout" => bail!("not loaded"),
                "print" => {
                    probes += 1;
                    Ok(())
                }
                "bootstrap" => {
                    attempts += 1;
                    bail!("attempt {attempts}")
                }
                _ => unreachable!(),
            },
            |_| {
                waits += 1;
                assert!(waits <= 60);
            },
        )
        .unwrap_err();
        assert_eq!((probes, attempts, waits), (50, 11, 60));
        assert_eq!(error.to_string(), "attempt 11");
    }
}
