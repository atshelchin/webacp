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

use serde::{Deserialize, Serialize};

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
    /// How to tell the agent is installed when `command` alone cannot (an
    /// adapter started through `npx` runs anywhere Node is): any of these
    /// commands on `PATH`, folders in the home folder, or variables set.
    #[serde(skip)]
    pub detect: Detect,
    /// Added in `config.toml`, not built in.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub custom: bool,
    /// Published as an npm package: webacp installs it and keeps it current
    /// (`crate::managed`); `command`/`args` (`npx`) serve until it is.
    #[serde(skip)]
    pub npm: Option<crate::managed::NpmAgent>,
}

#[derive(Debug, Clone, Default)]
pub struct Detect {
    pub commands: Vec<String>,
    pub home_dirs: Vec<String>,
    pub env: Vec<String>,
}

/// Whether an agent can run here, and why not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Availability {
    Ready,
    /// The launch command (e.g. `npx`, `goose`) is missing.
    MissingCommand(String),
    /// The launcher is there but the agent itself is not (e.g. no Claude Code).
    NotInstalled,
}

impl AgentSpec {
    pub fn availability(&self, path: &OsStr) -> Availability {
        if find_command(&self.command, path).is_none() {
            return Availability::MissingCommand(self.command.clone());
        }
        let d = &self.detect;
        if d.commands.is_empty() && d.home_dirs.is_empty() && d.env.is_empty() {
            return Availability::Ready;
        }
        let home = crate::home::home_dir();
        let found = d.commands.iter().any(|c| find_command(c, path).is_some())
            || d.home_dirs
                .iter()
                .any(|dir| home.as_ref().is_some_and(|h| h.join(dir).is_dir()))
            || d.env
                .iter()
                .any(|v| std::env::var_os(v).is_some_and(|v| !v.is_empty()));
        if found {
            Availability::Ready
        } else {
            Availability::NotInstalled
        }
    }

    pub fn available(&self, path: &OsStr) -> bool {
        self.availability(path) == Availability::Ready
    }
}

/// An agent added in `config.toml`:
///
/// ```toml
/// [[agents]]
/// id = "my-agent"
/// name = "My Agent"
/// command = "my-agent"
/// args = ["--acp"]
/// env = { MY_AGENT_LOG = "debug" }
/// ```
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomAgent {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
    /// How a management page may install it: a shell command (§16).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<String>,
    /// Its login command, run in a terminal for a management page.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub login: Vec<String>,
    /// A command that exits 0 when it is signed in.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub status: Vec<String>,
    /// Environment variables a management page may set (API keys).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keys: Vec<String>,
}

/// The `configId` of the permission mode option (Claude Code, Codex).
pub const MODE_CONFIG_ID: &str = "mode";

/// OpenCode's permission rules that ask before shell commands, edits and
/// anything outside the folder (from Kajimi's registry, checked there).
const OPENCODE_ASK_PERMISSION: &str =
    r#"{"bash":{"*":"ask"},"edit":{"*":"ask"},"external_directory":{"*":"ask"}}"#;
const OPENCODE_ASK_CONFIG: &str =
    r#"{"permission":{"bash":{"*":"ask"},"edit":{"*":"ask"},"external_directory":{"*":"ask"}}}"#;

fn npm(package: &str, bin: &str, args: &[&str]) -> crate::managed::NpmAgent {
    crate::managed::NpmAgent {
        package: package.into(),
        bin: bin.into(),
        args: args.iter().map(|a| (*a).into()).collect(),
    }
}

/// A spec for tests.
#[cfg(test)]
pub fn test_spec(id: &str, command: &str, args: &[&str]) -> AgentSpec {
    AgentSpec {
        id: id.into(),
        name: id.into(),
        command: command.into(),
        args: args.iter().map(|a| (*a).into()).collect(),
        env: Vec::new(),
        ask_mode: None,
        denied_modes: Vec::new(),
        detect: Detect::default(),
        custom: false,
        npm: None,
    }
}

pub fn builtin() -> Vec<AgentSpec> {
    let spec = |id: &str, name: &str, command: &str, args: &[&str]| AgentSpec {
        id: id.into(),
        name: name.into(),
        command: command.into(),
        args: args.iter().map(|a| (*a).into()).collect(),
        env: Vec::new(),
        ask_mode: None,
        denied_modes: Vec::new(),
        detect: Detect::default(),
        custom: false,
        npm: None,
    };
    let strings = |list: &[&str]| list.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    vec![
        // claude-agent-acp starts a new session in `auto` (a classifier
        // approves for the person) unless the setup request sets `mode`;
        // `default` asks before commands and file changes. It drives the
        // person's own Claude Code login.
        AgentSpec {
            ask_mode: Some("default".into()),
            detect: Detect {
                commands: strings(&["claude"]),
                home_dirs: strings(&[".claude"]),
                env: strings(&["ANTHROPIC_API_KEY"]),
            },
            npm: Some(npm(
                "@agentclientprotocol/claude-agent-acp",
                "claude-agent-acp",
                &[],
            )),
            ..spec(
                "claude",
                "Claude Code",
                "npx",
                &["-y", "@agentclientprotocol/claude-agent-acp"],
            )
        },
        // codex-acp's own default `agent` lets a model approve for the
        // person; `read-only` asks before writes and network access. The
        // adapter reads INITIAL_AGENT_MODE for every session it opens.
        AgentSpec {
            env: vec![("INITIAL_AGENT_MODE".into(), "read-only".into())],
            ask_mode: Some("read-only".into()),
            detect: Detect {
                commands: strings(&["codex"]),
                home_dirs: strings(&[".codex"]),
                env: strings(&["OPENAI_API_KEY"]),
            },
            npm: Some(npm("@agentclientprotocol/codex-acp", "codex-acp", &[])),
            ..spec(
                "codex",
                "Codex",
                "npx",
                &["-y", "@agentclientprotocol/codex-acp"],
            )
        },
        AgentSpec {
            env: vec![("GOOSE_MODE".into(), "approve".into())],
            ..spec("goose", "goose", "goose", &["acp"])
        },
        AgentSpec {
            env: vec![
                ("OPENCODE_PERMISSION".into(), OPENCODE_ASK_PERMISSION.into()),
                ("OPENCODE_CONFIG_CONTENT".into(), OPENCODE_ASK_CONFIG.into()),
            ],
            ..spec("opencode", "OpenCode", "opencode", &["acp"])
        },
        spec("grok", "Grok Build", "grok", &["agent", "stdio"]),
        spec("antigravity", "Antigravity", "agy", &["acp"]),
        cursor(),
        // Tencent's CodeBuddy Code, the standalone CLI (WorkBuddy's bundled
        // copy only runs inside WorkBuddy: it gets its login from the app).
        // It needs one login in a terminal (`npx -y @tencent-ai/codebuddy-code`,
        // then /login); until then `session/new` answers "Authentication
        // required".
        // Its modes are Claude Code's and more (`auto`, `dontAsk`,
        // `fullAccess`); `default` ("Always Ask") asks on each tool's first
        // use, set here in case the person changed their own default.
        AgentSpec {
            ask_mode: Some("default".into()),
            detect: Detect {
                commands: strings(&["codebuddy", "cbc"]),
                home_dirs: strings(&[".codebuddy"]),
                env: Vec::new(),
            },
            npm: Some(npm("@tencent-ai/codebuddy-code", "codebuddy", &["--acp"])),
            ..spec(
                "codebuddy",
                "CodeBuddy Code",
                "npx",
                &["-y", "@tencent-ai/codebuddy-code", "--acp"],
            )
        },
        deepseek_harness(),
    ]
}

/// Cursor's ACP server (`cursor-agent acp`, registry id `cursor`). The
/// installer also links that binary as `agent`, which is some other program
/// on many machines (Grok Build's `agent` is already how `grok` is found),
/// so the legacy name wins and a bare `agent` is used only when it is
/// actually this CLI.
///
/// Checked against Cursor CLI 2026.11.17. It does not advertise
/// `sessionCapabilities.options`. Its ACP modes (`agent`, `plan`, `ask`,
/// switched with `session/set_mode`) choose what it may do, not whether it
/// asks. Asking is the CLI's approval mode, whose own default is
/// `allowlist`: a command or file change is a `session/request_permission`
/// unless the person already allowlisted it. `--force`, `--yolo` and
/// `--auto-review` replace that with Run Everything or a classifier, so
/// none of them is passed, and the person's `cli-config.json` is left
/// alone. `session/new` needs a login (`cursor-agent login`, or
/// `authenticate` with method `cursor_login`, which opens a browser on
/// this computer). `cursor/ask_question` falls back to
/// `session/request_permission` when the page answers that it has no such
/// method.
fn cursor() -> AgentSpec {
    AgentSpec {
        id: "cursor".into(),
        name: "Cursor".into(),
        command: cursor_command(),
        args: vec!["acp".into()],
        env: Vec::new(),
        ask_mode: None,
        denied_modes: Vec::new(),
        detect: Detect::default(),
        custom: false,
        npm: None,
    }
}

/// `cursor-agent` on `PATH` or in `~/.local/bin`, else Cursor's `agent`
/// when that file is the Cursor CLI, else the name `cursor-agent` so a
/// missing install shows as not installed.
fn cursor_command() -> String {
    let path = std::env::var_os("PATH").unwrap_or_default();
    if find_command("cursor-agent", &path).is_some() {
        return "cursor-agent".into();
    }
    if let Some(home) = crate::home::home_dir() {
        for name in ["cursor-agent", "cursor-agent.cmd", "cursor-agent.exe"] {
            let file = home.join(".local/bin").join(name);
            if file.is_file() {
                return file.display().to_string();
            }
        }
        let agent = home.join(".local/bin/agent");
        if is_cursor_cli(&agent) {
            return agent.display().to_string();
        }
    }
    if find_command("agent", &path).is_some_and(|file| is_cursor_cli(&file)) {
        return "agent".into();
    }
    "cursor-agent".into()
}

/// The Cursor CLI wrapper (`CURSOR_INVOKED_AS`) or a link into its install
/// directory. Anything else named `agent` is not it.
fn is_cursor_cli(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let linked = std::fs::read_link(path).unwrap_or_else(|_| path.to_path_buf());
    if linked.components().any(|c| c.as_os_str() == "cursor-agent") {
        return true;
    }
    let mut buf = [0_u8; 512];
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let Ok(n) = std::io::Read::read(&mut file, &mut buf) else {
        return false;
    };
    std::str::from_utf8(&buf[..n]).is_ok_and(|text| text.contains("CURSOR_INVOKED_AS"))
}

/// Where the DeepSeek Harness app keeps its `dsh` launcher on macOS (used
/// when `dsh` is not on `PATH`).
const DSH_IN_APP: &str =
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";

/// The ACP profile's own route needs `DEEPSEEK_API_KEY`; without one, this
/// patch points new sessions at the DeepSeek account signed in to the app.
const DSH_ACCOUNT_PATCH: &str = "# Written by webacp: new ACP sessions use the DeepSeek account signed in to DeepSeek Harness.\n\
- id: acp\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n";

/// DeepSeek Harness's ACP server (`dsh --profile acp`). Its sandbox starts
/// `read-only` here (`DSH_PERMISSION_MODE`; its own default lets writes in
/// the folder through unasked), so with its `ask` approval policy a change
/// is a `session/request_permission` the page answers, as with Codex. It
/// has no ACP modes, and no `session/load` (a page reopens a conversation
/// through the device's handover instead).
fn deepseek_harness() -> AgentSpec {
    let on_path = std::env::var_os("PATH").is_some_and(|path| find_command("dsh", &path).is_some());
    let command = if !on_path && Path::new(DSH_IN_APP).is_file() {
        DSH_IN_APP
    } else {
        "dsh"
    };
    let mut args = vec!["--profile".to_string(), "acp".to_string()];
    if std::env::var_os("DEEPSEEK_API_KEY").is_none_or(|key| key.is_empty())
        && let Some(patch) = dsh_account_patch()
    {
        args.push("--patch".into());
        args.push(patch.display().to_string());
    }
    AgentSpec {
        id: "deepseek".into(),
        name: "DeepSeek Harness".into(),
        command: command.into(),
        args,
        env: vec![("DSH_PERMISSION_MODE".into(), "read-only".into())],
        ask_mode: None,
        denied_modes: Vec::new(),
        detect: Detect::default(),
        custom: false,
        npm: None,
    }
}

/// The account patch, written next to webacp's settings.
fn dsh_account_patch() -> Option<PathBuf> {
    let dir = crate::home::Home::locate().ok()?.dir().to_path_buf();
    let file = dir.join("deepseek-harness-account.yml");
    if std::fs::read_to_string(&file).ok().as_deref() != Some(DSH_ACCOUNT_PATCH) {
        std::fs::create_dir_all(&dir).ok()?;
        std::fs::write(&file, DSH_ACCOUNT_PATCH).ok()?;
    }
    Some(file)
}

/// The built-in agents, then the ones in `config.toml` (a custom agent with
/// a built-in id replaces it).
pub fn all(custom: &[CustomAgent]) -> Vec<AgentSpec> {
    let mut agents = builtin();
    for c in custom {
        let spec = AgentSpec {
            id: c.id.clone(),
            name: if c.name.is_empty() {
                c.id.clone()
            } else {
                c.name.clone()
            },
            command: c.command.clone(),
            args: c.args.clone(),
            env: c.env.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            ask_mode: None,
            denied_modes: Vec::new(),
            detect: Detect::default(),
            custom: true,
            npm: None,
        };
        match agents.iter_mut().find(|a| a.id == c.id) {
            Some(existing) => *existing = spec,
            None => agents.push(spec),
        }
    }
    agents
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
            .chain(
                exts.split(';')
                    .filter(|e| !e.is_empty())
                    .map(|e| format!("{command}{e}")),
            )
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
    fn custom_agents_join_or_replace() {
        let custom = vec![
            CustomAgent {
                id: "mine".into(),
                name: String::new(),
                command: "my-agent".into(),
                args: vec![],
                env: Default::default(),
                install: None,
                login: vec![],
                status: vec![],
                keys: vec![],
            },
            CustomAgent {
                id: "goose".into(),
                name: "My goose".into(),
                command: "/opt/goose".into(),
                args: vec!["acp".into()],
                env: Default::default(),
                install: None,
                login: vec![],
                status: vec![],
                keys: vec![],
            },
        ];
        let all = all(&custom);
        assert_eq!(all.iter().filter(|a| a.id == "goose").count(), 1);
        assert_eq!(
            all.iter().find(|a| a.id == "goose").unwrap().name,
            "My goose"
        );
        assert_eq!(all.last().unwrap().name, "mine");
        let parsed: CustomAgent =
            toml::from_str("id = \"x\"\ncommand = \"x\"\nargs = [\"--acp\"]\nenv = { A = \"1\" }")
                .unwrap();
        assert_eq!(parsed.env["A"], "1");
    }

    #[cfg(unix)]
    #[test]
    fn an_npx_adapter_needs_its_agent() {
        let path = std::env::join_paths(["/bin"]).unwrap();
        let mut claude = builtin().into_iter().find(|a| a.id == "claude").unwrap();
        claude.command = "sh".into(); // stands in for npx
        claude.detect = Detect {
            commands: vec!["no-such-claude-webacp".into()],
            home_dirs: vec![".no-such-dir-webacp".into()],
            env: vec!["NO_SUCH_VAR_WEBACP".into()],
        };
        assert_eq!(claude.availability(&path), Availability::NotInstalled);
        claude.detect.commands.push("sh".into());
        assert_eq!(claude.availability(&path), Availability::Ready);
        claude.command = "no-such-npx-webacp".into();
        assert_eq!(
            claude.availability(&path),
            Availability::MissingCommand("no-such-npx-webacp".into())
        );
    }

    #[test]
    fn builtins_start_asking_and_deny_nothing() {
        for spec in builtin() {
            assert!(spec.denied_modes.is_empty(), "{}", spec.id);
        }
        let claude = builtin().into_iter().find(|s| s.id == "claude").unwrap();
        assert_eq!(claude.ask_mode.as_deref(), Some("default"));
        let cursor = builtin().into_iter().find(|s| s.id == "cursor").unwrap();
        assert_eq!(cursor.args, ["acp"]);
        assert!(cursor.env.is_empty());
        assert!(cursor.ask_mode.is_none());
        for flag in ["--force", "--yolo", "--auto-review", "--trust"] {
            assert!(!cursor.args.iter().any(|arg| arg == flag), "{flag}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn cursor_is_not_some_other_agent_binary() {
        let dir = std::env::temp_dir().join(format!("webacp-cursor-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, body: &str| {
            let path = dir.join(name);
            std::fs::write(&path, body).unwrap();
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        write("agent", "#!/bin/sh\necho grok\n");
        assert!(!is_cursor_cli(&dir.join("agent")));
        write("agent", "#!/bin/sh\nexport CURSOR_INVOKED_AS=agent\n");
        assert!(is_cursor_cli(&dir.join("agent")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn finds_commands_on_path() {
        let path = std::env::join_paths(["/nonexistent", "/bin"]).unwrap();
        assert_eq!(find_command("sh", &path), Some(PathBuf::from("/bin/sh")));
        assert_eq!(find_command("no-such-command-webacp", &path), None);
        assert_eq!(
            find_command("/bin/sh", OsStr::new("")),
            Some(PathBuf::from("/bin/sh"))
        );
    }
}
