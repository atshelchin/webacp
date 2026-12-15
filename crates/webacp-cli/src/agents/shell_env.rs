//! The user's login-shell environment, so agents installed through nvm,
//! Homebrew or `~/.local/bin` resolve even when webacp runs as a service
//! with a bare `PATH`, and API keys exported in `~/.zshrc` reach them.

use std::ffi::OsString;

/// Variables of the shell session itself, never copied to an agent.
#[cfg(unix)]
const SHELL_SESSION_VARS: &[&str] = &[
    "_",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "PS1",
    "PS2",
    "PROMPT",
    "RPROMPT",
    "TERM_SESSION_ID",
    "ITERM_SESSION_ID",
    "TMUX",
    "TMUX_PANE",
    "STY",
    "WINDOWID",
];

/// Variables a Claude Code session exports to its children: they identify
/// that session and must not leak into an agent webacp starts (the spawned
/// `claude` would take itself for a child of a foreign session). Same list
/// as Kajimi's `DEFAULT_SCRUBBED_ENV`.
pub const SCRUBBED_ENV: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_EMIT_STARTUP_TIMING",
    "CLAUDE_CODE_STARTUP_FAILURE_RESULTS",
    "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
    "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
    "CLAUDE_CODE_ENABLE_TASKS",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
];

#[derive(Debug, Clone)]
pub struct ShellEnv {
    pub path: OsString,
    /// Login-shell variables missing from webacp's own environment.
    pub extra: Vec<(OsString, OsString)>,
}

impl ShellEnv {
    /// Agent processes and maintenance commands share the captured shell environment.
    pub fn command(&self, program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(program);
        for (name, value) in &self.extra {
            cmd.env(name, value);
        }
        cmd.env("PATH", &self.path).kill_on_drop(true);
        cmd
    }
}

#[cfg(unix)]
const MARKER: &str = "__WEBACP_ENV__";

/// Ask the login shell for its environment, allowing 15 seconds per attempt.
pub async fn capture() -> ShellEnv {
    let own_path = std::env::var_os("PATH").unwrap_or_default();
    #[cfg(unix)]
    {
        capture_with(
            own_path,
            &crate::device::home::home_dir().unwrap_or_default(),
            std::time::Duration::from_secs(15),
            login_shell_vars,
        )
        .await
    }
    #[cfg(not(unix))]
    ShellEnv {
        path: own_path,
        extra: Vec::new(),
    }
}

#[cfg(unix)]
async fn capture_with(
    own_path: OsString,
    home: &std::path::Path,
    limit: std::time::Duration,
    mut read: impl AsyncFnMut() -> Option<Vec<(OsString, OsString)>>,
) -> ShellEnv {
    // A service starting at login can find the shell busy. Try once more.
    for _ in 0..2 {
        let Ok(Some(vars)) = tokio::time::timeout(limit, read()).await else {
            continue;
        };
        let path = vars
            .iter()
            .find(|(name, _)| name == "PATH")
            .map(|(_, value)| value.clone())
            .unwrap_or(own_path);
        let extra = vars
            .into_iter()
            .filter(|(name, _)| {
                std::env::var_os(name).is_none()
                    && name != "PATH"
                    && !SHELL_SESSION_VARS.iter().any(|v| name == v)
            })
            .collect();
        return ShellEnv { path, extra };
    }
    tracing::warn!(
        "could not read the login shell's environment; looking for agents in the usual places"
    );
    ShellEnv {
        path: with_usual_dirs(own_path, home),
        extra: Vec::new(),
    }
}

/// The `PATH` agents are looked for in, for `webacp status` and `webacp
/// agents`: the running `webacp up`'s (what it serves with, and no wait),
/// else the login shell's, read now.
pub async fn agents_path(home: &crate::device::home::Home) -> OsString {
    let running = crate::device::status::read(home);
    match running.as_ref().and_then(|state| state["path"].as_str()) {
        Some(path) => path.into(),
        None => capture().await.path,
    }
}

/// `path` plus the folders agents and Node usually live in, for when the
/// login shell could not be read.
#[cfg(unix)]
fn with_usual_dirs(path: OsString, home: &std::path::Path) -> OsString {
    let mut dirs: Vec<std::path::PathBuf> = std::env::split_paths(&path).collect();
    let mut add = |dir: std::path::PathBuf| {
        if dir.is_dir() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        add(dir.into());
    }
    for dir in [
        ".local/bin",
        ".npm-global/bin",
        ".volta/bin",
        ".bun/bin",
        ".cargo/bin",
        ".deno/bin",
    ] {
        add(home.join(dir));
    }
    // nvm: compare version components numerically (v20.10 > v20.9)
    // and ignore an incomplete install without a bin directory.
    if let Ok(entries) = std::fs::read_dir(home.join(".nvm/versions/node"))
        && let Some((_, bin)) = entries
            .flatten()
            .filter_map(|entry| {
                let bin = entry.path().join("bin");
                let version = entry
                    .file_name()
                    .to_string_lossy()
                    .trim_start_matches('v')
                    .split('.')
                    .map_while(|n| n.parse::<u32>().ok())
                    .collect::<Vec<_>>();
                bin.is_dir().then_some((version, bin))
            })
            .max()
    {
        add(bin);
    }
    std::env::join_paths(dirs).unwrap_or(path)
}

#[cfg(unix)]
async fn login_shell_vars() -> Option<Vec<(OsString, OsString)>> {
    use std::os::unix::ffi::OsStringExt as _;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let script = format!("printf '\\0{MARKER}\\0'; env -0");
    let output = tokio::process::Command::new(&shell)
        .args(["-l", "-i", "-c", &script])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    let marker = format!("\0{MARKER}\0");
    let start = output
        .stdout
        .windows(marker.len())
        .position(|w| w == marker.as_bytes())?
        + marker.len();
    let vars = output.stdout[start..]
        .split(|b| *b == 0)
        .filter_map(|entry| {
            let eq = entry.iter().position(|b| *b == b'=')?;
            (eq > 0).then(|| {
                (
                    OsString::from_vec(entry[..eq].to_vec()),
                    OsString::from_vec(entry[eq + 1..].to_vec()),
                )
            })
        })
        .collect::<Vec<_>>();
    (!vars.is_empty()).then_some(vars)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn a_timed_out_login_shell_gets_one_retry() {
        let mut attempts = 0;
        let home = std::env::temp_dir();
        let capture = capture_with(
            "/minimal".into(),
            &home,
            Duration::from_millis(1),
            async || {
                attempts += 1;
                if attempts == 1 {
                    std::future::pending::<()>().await;
                }
                Some(vec![
                    ("PATH".into(), "/found".into()),
                    ("PS1".into(), "prompt".into()),
                ])
            },
        );
        let env = tokio::time::timeout(Duration::from_secs(1), capture)
            .await
            .unwrap();
        assert_eq!(attempts, 2);
        assert_eq!(env.path, "/found");
        assert!(env.extra.is_empty());
    }

    #[tokio::test]
    async fn failed_shell_attempts_restore_agent_paths_and_the_newest_installed_node() {
        let home = std::env::temp_dir().join(format!("webacp-shell-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let node = home.join(".nvm/versions/node");
        for version in ["v9.9.0", "v20.9.0", "v20.10.0"] {
            std::fs::create_dir_all(node.join(version).join("bin")).unwrap();
        }
        std::fs::create_dir_all(node.join("v21.0.0")).unwrap(); // incomplete
        let local = home.join(".local/bin");
        std::fs::create_dir_all(&local).unwrap();
        let mut attempts = 0;
        let env = capture_with(
            "/minimal:/usr/bin".into(),
            &home,
            Duration::from_millis(1),
            async || {
                attempts += 1;
                None
            },
        )
        .await;
        assert_eq!(attempts, 2);
        let dirs: Vec<_> = std::env::split_paths(&env.path).collect();
        assert_eq!(dirs[0], std::path::Path::new("/minimal"));
        assert_eq!(
            dirs.iter()
                .filter(|p| *p == std::path::Path::new("/usr/bin"))
                .count(),
            1
        );
        assert!(dirs.contains(&local));
        assert_eq!(
            dirs.iter()
                .filter(|p| p.starts_with(&node))
                .collect::<Vec<_>>(),
            [&node.join("v20.10.0/bin")]
        );
        std::fs::remove_dir_all(home).unwrap();
    }
}
