//! The user's login-shell environment, so agents installed through nvm,
//! Homebrew or `~/.local/bin` resolve even when webacp runs as a service
//! with a bare `PATH`, and API keys exported in `~/.zshrc` reach them.

use std::ffi::OsString;

/// Variables of the shell session itself, never copied to an agent.
#[cfg(unix)]
const SHELL_SESSION_VARS: &[&str] = &[
    "_", "PWD", "OLDPWD", "SHLVL", "PS1", "PS2", "PROMPT", "RPROMPT", "TERM_SESSION_ID",
    "ITERM_SESSION_ID", "TMUX", "TMUX_PANE", "STY", "WINDOWID",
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

#[cfg(unix)]
const MARKER: &str = "__WEBACP_ENV__";

/// Ask the login shell for its environment (5 s at most); fall back to
/// webacp's own environment.
pub async fn capture() -> ShellEnv {
    let own_path = std::env::var_os("PATH").unwrap_or_default();
    #[cfg(unix)]
    if let Some(vars) = login_shell_vars().await {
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
    ShellEnv { path: own_path, extra: Vec::new() }
}

#[cfg(unix)]
async fn login_shell_vars() -> Option<Vec<(OsString, OsString)>> {
    use std::os::unix::ffi::OsStringExt as _;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let script = format!("printf '\\0{MARKER}\\0'; env -0");
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        tokio::process::Command::new(&shell)
            .args(["-l", "-i", "-c", &script])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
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
