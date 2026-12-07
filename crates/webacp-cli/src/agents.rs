//! The agents this machine can serve, and the mode each one starts in
//! (`docs/DESIGN.md` §3.7).
//!
//! The launch lines and modes come from Kajimi's registry
//! (`kajimi-acp/src/registry.rs`), where each was checked against the real
//! agent. Every session starts in a mode that sends
//! `session/request_permission` before commands and file changes, so the
//! person sees them in the page. The page may switch to any other mode,
//! `bypassPermissions` included (owner, 2026-12-07: "完全放开"); a device
//! can still name modes it refuses (`denied_modes`).

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct AgentSpec {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(skip)]
    pub args: Vec<String>,
    #[serde(skip)]
    pub env: Vec<(String, String)>,
    /// The value of the agent's `mode` config option that asks the person,
    /// set on every session the browser opens (when the agent takes config
    /// options at setup, `sessionCapabilities.options`).
    #[serde(skip)]
    pub ask_mode: Option<String>,
    /// Modes the browser may not switch to (`session/set_mode`,
    /// `session/set_config_option`, or a `mode` in a setup request's
    /// `configOptions`). Empty for every built-in agent.
    #[serde(rename = "deniedModes")]
    pub denied_modes: Vec<String>,
}

/// The `configId` of the permission mode option (Claude Code, Codex).
pub const MODE_CONFIG_ID: &str = "mode";

pub fn builtin() -> Vec<AgentSpec> {
    let spec = |id: &str, name: &str, command: &str, args: &[&str]| AgentSpec {
        id: id.into(),
        name: name.into(),
        command: command.into(),
        args: args.iter().map(|a| (*a).into()).collect(),
        env: Vec::new(),
        ask_mode: None,
        denied_modes: Vec::new(),
    };
    vec![
        // claude-agent-acp starts a new session in `auto` (a classifier
        // approves for the person) unless the setup request sets `mode`;
        // `default` asks before commands and file changes.
        AgentSpec {
            ask_mode: Some("default".into()),
            ..spec("claude", "Claude Code", "npx", &["-y", "@agentclientprotocol/claude-agent-acp"])
        },
        // codex-acp's own default `agent` lets a model approve for the
        // person; `read-only` asks before writes and network access. The
        // adapter reads INITIAL_AGENT_MODE for every session it opens.
        AgentSpec {
            env: vec![("INITIAL_AGENT_MODE".into(), "read-only".into())],
            ask_mode: Some("read-only".into()),
            ..spec("codex", "Codex", "npx", &["-y", "@agentclientprotocol/codex-acp"])
        },
        AgentSpec {
            env: vec![("GOOSE_MODE".into(), "approve".into())],
            ..spec("goose", "goose", "goose", &["acp"])
        },
    ]
}

/// Find `command` on `path` (a `PATH`-style list). A command with a path
/// separator is taken as a path.
pub fn find_command(command: &str, path: &OsStr) -> Option<PathBuf> {
    let candidate = Path::new(command);
    if candidate.components().count() > 1 {
        return candidate.is_file().then(|| candidate.to_path_buf());
    }
    #[cfg(windows)]
    let names: Vec<String> = {
        let exts = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT".into());
        std::iter::once(command.to_string())
            .chain(exts.split(';').filter(|e| !e.is_empty()).map(|e| format!("{command}{e}")))
            .collect()
    };
    #[cfg(not(windows))]
    let names = [command.to_string()];
    std::env::split_paths(path)
        .flat_map(|dir| names.iter().map(move |name| dir.join(name)))
        .find(|file| is_executable(file))
}

fn is_executable(file: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        file.metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        file.is_file()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtins_start_asking_and_deny_nothing() {
        for spec in builtin() {
            assert!(spec.denied_modes.is_empty(), "{}", spec.id);
        }
        let claude = builtin().into_iter().find(|s| s.id == "claude").unwrap();
        assert_eq!(claude.ask_mode.as_deref(), Some("default"));
    }

    #[cfg(unix)]
    #[test]
    fn finds_commands_on_path() {
        let path = std::env::join_paths(["/nonexistent", "/bin"]).unwrap();
        assert_eq!(find_command("sh", &path), Some(PathBuf::from("/bin/sh")));
        assert_eq!(find_command("no-such-command-webacp", &path), None);
        assert_eq!(find_command("/bin/sh", OsStr::new("")), Some(PathBuf::from("/bin/sh")));
    }
}
