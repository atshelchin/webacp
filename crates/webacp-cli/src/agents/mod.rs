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

// Running them: one process each and its life (`run`), npm agents kept
// installed (`managed`), the endpoint for page tools they call (`mcp`), and
// the login-shell environment they start in (`shell_env`).
pub mod guard;
pub mod managed;
pub mod mcp;
pub mod run;
pub mod shell_env;

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, Default, Serialize)]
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
    /// (`crate::agents::managed`); `command`/`args` (`npx`) serve until it is.
    #[serde(skip)]
    pub npm: Option<crate::agents::managed::NpmAgent>,
    /// What a run nobody watches (a scheduled task, `docs/DESIGN.md` §19.8)
    /// adds to the `_meta` of its `session/new`, to start the agent
    /// contained: without the person's own allow rules, and without the
    /// tools that act unasked. The device can only refuse what an agent
    /// asks for; this is for what it would not ask. None: the agent's own
    /// rules apply to such a run. Never sent for a page's session.
    #[serde(skip)]
    pub unattended_meta: Option<Value>,
    /// What a session started bare (`_meta.webacp.bare`, `docs/DESIGN.md`
    /// §20.6) adds to the `_meta` of its `session/new`: the agent starts
    /// without what is installed for it on this computer (instruction
    /// files, skills, plugins, hooks, MCP servers), for a person who found
    /// something in a conversation's context they do not want there. None:
    /// the agent has no such way, and a page that asks is told so. A page
    /// sees only that there is one (`bare: true`).
    #[serde(
        rename = "bare",
        skip_serializing_if = "Option::is_none",
        serialize_with = "as_true"
    )]
    pub bare_meta: Option<Value>,
}

fn as_true<S: serde::Serializer>(_: &Option<Value>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_bool(true)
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
        let home = crate::device::home::home_dir();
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
/// # For a scheduled task (nobody watches): added to `session/new`'s `_meta`.
/// unattended_meta = { myAgent = { tools = ["read", "write"] } }
/// ```
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
    /// What a run nobody watches adds to the `_meta` of its `session/new`
    /// ([`AgentSpec::unattended_meta`]): a table, as the agent's own ACP
    /// adapter takes it, e.g.
    /// `unattended_meta = { myAgent = { tools = ["read", "write"] } }`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unattended_meta: Option<Value>,
    /// What a session started bare adds to the `_meta` of its `session/new`
    /// ([`AgentSpec::bare_meta`]): a table, as the agent's own ACP adapter
    /// takes it, that makes it start without what is installed for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bare_meta: Option<Value>,
}

/// The `configId` of the permission mode option (Claude Code, Codex).
pub const MODE_CONFIG_ID: &str = "mode";

/// OpenCode's permission rules that ask before shell commands, edits and
/// anything outside the folder (from Kajimi's registry, checked there).
const OPENCODE_ASK_PERMISSION: &str =
    r#"{"bash":{"*":"ask"},"edit":{"*":"ask"},"external_directory":{"*":"ask"}}"#;
const OPENCODE_ASK_CONFIG: &str =
    r#"{"permission":{"bash":{"*":"ask"},"edit":{"*":"ask"},"external_directory":{"*":"ask"}}}"#;

pub(crate) fn argv(words: &[&str]) -> Vec<String> {
    words.iter().map(|word| (*word).into()).collect()
}

fn spec(id: &str, name: &str, command: &str, args: &[&str]) -> AgentSpec {
    AgentSpec {
        id: id.into(),
        name: name.into(),
        command: command.into(),
        args: argv(args),
        ..AgentSpec::default()
    }
}

/// The fallback npx invocation and the installed binary take the same arguments.
fn npm(id: &str, name: &str, package: &str, bin: &str, args: &[&str]) -> AgentSpec {
    let mut spec = spec(id, name, "npx", &["-y", package]);
    let args = argv(args);
    spec.args.extend_from_slice(&args);
    spec.npm = Some(managed::NpmAgent {
        package: package.into(),
        bin: bin.into(),
        args,
    });
    spec
}

/// A spec for tests.
#[cfg(test)]
pub fn test_spec(id: &str, command: &str, args: &[&str]) -> AgentSpec {
    spec(id, id, command, args)
}

/// How Claude Code starts for a run nobody watches (`_meta.claudeCode.options`
/// are options of the Claude Agent SDK, which claude-agent-acp passes on
/// over its own defaults):
/// - `settingSources: []`: the person's, the project's and the local settings
///   files are not read, so none of their allow rules, hooks or plugins is in
///   force and every tool that needs permission asks the device. (The login
///   is not in those files; an `apiKeyHelper` or `env` there is.)
/// - `tools`: the built-in tools there are: the file tools only. No shell
///   (Claude Code runs commands it takes for read-only unasked), no network,
///   no subagents, skills or anything a later version adds.
/// - `disallowedTools`: the same for the three that matter most, should
///   `tools` not be taken.
/// - `strictMcpConfig`: no MCP servers but the ones the device passes (none).
/// - `settings.permissions.block…OutsideWorkingDirectories`: the file tools
///   are refused outside the session's folder in every mode.
fn claude_unattended() -> Value {
    json!({ "claudeCode": { "options": {
        "settingSources": [],
        "tools": ["Read", "Write", "Edit", "Glob", "Grep"],
        "disallowedTools": ["Bash", "WebFetch", "WebSearch"],
        "strictMcpConfig": true,
        "settings": { "permissions": {
            "blockReadsOutsideWorkingDirectories": true,
            "blockWritesOutsideWorkingDirectories": true,
        } },
    } } })
}

/// How Claude Code starts bare (options of the Claude Agent SDK, as above):
/// - `settingSources: []`: the person's, the project's and the local settings
///   are not read, and with them go the instruction files (CLAUDE.md), the
///   skills of those folders, plugins and hooks. (An `apiKeyHelper` or `env`
///   in those files goes too: a login made that way does not work bare.)
/// - `strictMcpConfig`: no MCP servers but the ones the device passes (its
///   own, with the page's tools).
///
/// All of its own tools stay: a bare conversation is a conversation.
fn claude_bare() -> Value {
    json!({ "claudeCode": { "options": {
        "settingSources": [],
        "strictMcpConfig": true,
    } } })
}

pub(crate) fn claude() -> AgentSpec {
    // claude-agent-acp starts a new session in `auto` (a classifier
    // approves for the person) unless the setup request sets `mode`;
    // `default` asks before commands and file changes. It drives the
    // person's own Claude Code login.
    AgentSpec {
        ask_mode: Some("default".into()),
        unattended_meta: Some(claude_unattended()),
        bare_meta: Some(claude_bare()),
        detect: Detect {
            commands: argv(&["claude"]),
            home_dirs: argv(&[".claude"]),
            env: argv(&["ANTHROPIC_API_KEY"]),
        },
        ..npm(
            "claude",
            "Claude Code",
            "@agentclientprotocol/claude-agent-acp",
            "claude-agent-acp",
            &[],
        )
    }
}

pub fn builtin() -> Vec<AgentSpec> {
    vec![
        claude(),
        // codex-acp's own default `agent` lets a model approve for the
        // person; `read-only` asks before writes and network access. The
        // adapter reads INITIAL_AGENT_MODE for every session it opens.
        // (It takes nothing from a session's `_meta` that would contain an
        // unattended run: in `read-only` it still reads any file unasked.)
        AgentSpec {
            env: vec![("INITIAL_AGENT_MODE".into(), "read-only".into())],
            ask_mode: Some("read-only".into()),
            detect: Detect {
                commands: argv(&["codex"]),
                home_dirs: argv(&[".codex"]),
                env: argv(&["OPENAI_API_KEY"]),
            },
            ..npm(
                "codex",
                "Codex",
                "@agentclientprotocol/codex-acp",
                "codex-acp",
                &[],
            )
        },
        spec("antigravity", "Antigravity", "agy", &["acp"]),
        AgentSpec {
            env: vec![
                ("OPENCODE_PERMISSION".into(), OPENCODE_ASK_PERMISSION.into()),
                ("OPENCODE_CONFIG_CONTENT".into(), OPENCODE_ASK_CONFIG.into()),
            ],
            ..spec("opencode", "OpenCode", "opencode", &["acp"])
        },
        AgentSpec {
            env: vec![("GOOSE_MODE".into(), "approve".into())],
            ..spec("goose", "goose", "goose", &["acp"])
        },
        spec("grok", "Grok Build", "grok", &["agent", "stdio"]),
        deepseek_harness(),
        // Tencent's WorkBuddy Code (formerly CodeBuddy Code), the standalone CLI
        // (`@tencent-ai/codebuddy-code`; WorkBuddy's bundled desktop copy only
        // runs inside WorkBuddy: it gets its login from the app).
        // It needs one login in a terminal (`npx -y @tencent-ai/codebuddy-code`,
        // then /login); until then `session/new` answers "Authentication
        // required".
        // Its modes are Claude Code's and more (`auto`, `dontAsk`,
        // `fullAccess`); `default` ("Always Ask") asks on each tool's first
        // use, set here in case the person changed their own default.
        AgentSpec {
            ask_mode: Some("default".into()),
            detect: Detect {
                commands: argv(&["codebuddy", "cbc"]),
                home_dirs: argv(&[".codebuddy"]),
                env: Vec::new(),
            },
            ..npm(
                "codebuddy",
                "WorkBuddy Code",
                "@tencent-ai/codebuddy-code",
                "codebuddy",
                &["--acp"],
            )
        },
    ]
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
        ..AgentSpec::default()
    }
}

/// The account patch, written next to webacp's settings.
fn dsh_account_patch() -> Option<PathBuf> {
    let dir = crate::device::home::Home::locate()
        .ok()?
        .dir()
        .to_path_buf();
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
        let spec = custom_spec(c);
        match agents.iter_mut().find(|a| a.id == c.id) {
            Some(existing) => *existing = spec,
            None => agents.push(spec),
        }
    }
    agents
}

/// An agent of `config.toml` as the device runs it.
fn custom_spec(c: &CustomAgent) -> AgentSpec {
    AgentSpec {
        id: c.id.clone(),
        name: if c.name.is_empty() {
            c.id.clone()
        } else {
            c.name.clone()
        },
        command: c.command.clone(),
        args: c.args.clone(),
        env: c.env.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        custom: true,
        // `_meta` is an object: anything else is not sent.
        unattended_meta: c.unattended_meta.clone().filter(Value::is_object),
        bare_meta: c.bare_meta.clone().filter(Value::is_object),
        ..AgentSpec::default()
    }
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
                command: "my-agent".into(),
                ..CustomAgent::default()
            },
            CustomAgent {
                id: "goose".into(),
                name: "My goose".into(),
                command: "/opt/goose".into(),
                args: vec!["acp".into()],
                ..CustomAgent::default()
            },
        ];
        let all = all(&custom);
        assert_eq!(all.iter().filter(|a| a.id == "goose").count(), 1);
        assert_eq!(
            all.iter().find(|a| a.id == "goose").unwrap().name,
            "My goose"
        );
        assert_eq!(all.last().unwrap().name, "mine");
        // Only Claude Code is started contained for a run nobody watches;
        // for the others the device knows no way.
        let contained: Vec<&str> = all
            .iter()
            .filter(|a| a.unattended_meta.is_some())
            .map(|a| a.id.as_str())
            .collect();
        assert_eq!(contained, ["claude"]);
        let options = &all[0].unattended_meta.as_ref().unwrap()["claudeCode"]["options"];
        assert_eq!(options["settingSources"], json!([]));
        assert_eq!(
            options["tools"],
            json!(["Read", "Write", "Edit", "Glob", "Grep"])
        );
        assert_eq!(
            options["disallowedTools"],
            json!(["Bash", "WebFetch", "WebSearch"])
        );
        assert_eq!(options["strictMcpConfig"], true);
        assert_eq!(
            options["settings"]["permissions"],
            json!({ "blockReadsOutsideWorkingDirectories": true, "blockWritesOutsideWorkingDirectories": true })
        );
        let parsed: CustomAgent =
            toml::from_str("id = \"x\"\ncommand = \"x\"\nargs = [\"--acp\"]\nenv = { A = \"1\" }")
                .unwrap();
        assert_eq!(parsed.env["A"], "1");
        assert_eq!(custom_spec(&parsed).unattended_meta, None);
    }

    #[test]
    fn an_owners_agent_says_how_it_starts_when_nobody_watches() {
        let config: crate::device::home::Config = toml::from_str(
            "[[agents]]\nid = \"mine\"\ncommand = \"my-agent\"\n\
             unattended_meta = { myAgent = { tools = [\"read\", \"write\"], settings = { network = false }, sources = [] } }\n\
             [[agents]]\nid = \"odd\"\ncommand = \"odd\"\nunattended_meta = \"contained\"\n",
        )
        .unwrap();
        let wanted = json!({ "myAgent": { "tools": ["read", "write"], "settings": { "network": false }, "sources": [] } });
        let spec = custom_spec(&config.agents[0]);
        assert_eq!(spec.unattended_meta, Some(wanted.clone()));
        assert!(spec.custom);
        assert_eq!(
            custom_spec(&config.agents[1]).unattended_meta,
            None,
            "what is not a table is not sent"
        );
        // It survives the config file being written again.
        let written = toml::to_string(&config).unwrap();
        let again: crate::device::home::Config = toml::from_str(&written).unwrap();
        assert_eq!(again.agents[0].unattended_meta, Some(wanted));
    }

    #[cfg(unix)]
    #[test]
    fn how_an_agent_starts_bare_is_the_devices_to_say() {
        // Claude Code: no settings files (so no instruction files, skills,
        // plugins or hooks) and no MCP servers but the device's; its own
        // tools stay, unlike a run nobody watches.
        let all = builtin();
        let bare: Vec<&AgentSpec> = all.iter().filter(|a| a.bare_meta.is_some()).collect();
        assert_eq!(
            bare.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            ["claude"]
        );
        let options = &bare[0].bare_meta.as_ref().unwrap()["claudeCode"]["options"];
        assert_eq!(options["settingSources"], json!([]));
        assert_eq!(options["strictMcpConfig"], true);
        assert!(options.get("tools").is_none() && options.get("disallowedTools").is_none());
        // A page reads that it can, never how.
        let told = serde_json::to_value(bare[0]).unwrap();
        assert_eq!(told["bare"], true);
        assert!(told.get("bare_meta").is_none());
        let other = all.iter().find(|a| a.id == "codex").unwrap();
        assert!(serde_json::to_value(other).unwrap().get("bare").is_none());
        // An agent of the owner's own says it in `config.toml`: a table.
        let config: crate::device::home::Config = toml::from_str(
            "[[agents]]\nid = \"mine\"\ncommand = \"mine\"\nbare_meta = { myAgent = { plain = true } }\n\
             [[agents]]\nid = \"odd\"\ncommand = \"odd\"\nbare_meta = \"yes\"\n",
        )
        .unwrap();
        assert_eq!(
            custom_spec(&config.agents[0]).bare_meta,
            Some(json!({ "myAgent": { "plain": true } }))
        );
        assert_eq!(custom_spec(&config.agents[1]).bare_meta, None);
    }

    #[test]
    fn an_npx_adapter_needs_its_agent() {
        // A command as npm puts one on the PATH: a script, on Windows `.cmd`.
        let bin = std::env::temp_dir().join(format!("webacp-npx-{}", std::process::id()));
        std::fs::create_dir_all(&bin).unwrap();
        let script = bin.join(if cfg!(windows) { "there.cmd" } else { "there" });
        std::fs::write(&script, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = std::env::join_paths([&bin]).unwrap();
        let mut claude = builtin().into_iter().find(|a| a.id == "claude").unwrap();
        claude.command = "there".into(); // stands in for npx
        claude.detect = Detect {
            commands: vec!["no-such-claude-webacp".into()],
            home_dirs: vec![".no-such-dir-webacp".into()],
            env: vec!["NO_SUCH_VAR_WEBACP".into()],
        };
        assert_eq!(claude.availability(&path), Availability::NotInstalled);
        claude.detect.commands.push("there".into());
        assert_eq!(claude.availability(&path), Availability::Ready);
        claude.command = "no-such-npx-webacp".into();
        assert_eq!(
            claude.availability(&path),
            Availability::MissingCommand("no-such-npx-webacp".into())
        );
        std::fs::remove_dir_all(&bin).unwrap();
    }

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
        assert_eq!(
            find_command("/bin/sh", OsStr::new("")),
            Some(PathBuf::from("/bin/sh"))
        );
    }
}
