# webacp

Use the ACP agents on your own machine (Claude Code, Codex, goose …) from web apps, over a WebSocket relay on Cloudflare.

```
browser (your app) ⇄ relay (Cloudflare Worker + Durable Object) ⇄ webacp (your machine) ⇄ agent
```

Site and demo: https://webacp.dev · public relay: `wss://relay.webacp.dev`

Status: **0.1**. Pairing (by code or by QR), signed connections, revocation, end-to-end encryption, resume after a page reload, several devices per page, app backends, and a background service all work end to end against real agents. The relay and the demo are live.

- `docs/DESIGN.md` — design and decisions
- `docs/PROTOCOL.md` — how a web app talks to an agent (no SDK: implement this)
- `docs/SPIKE-M0.md` — what M0 verified with real agents

## Layout

| Path | What |
|---|---|
| `crates/webacp-cli` | the `webacp` command: device client, thin ACP proxy, local MCP endpoint for page tools |
| `crates/webacp-relay` | the relay (Rust, workers-rs): pairing, signed connections, routing |
| `crates/webacp-proto` | frame format, signed texts and pairing codes shared by both |
| `web/` | SvelteKit demo, a reference implementation of the protocol |
| `scripts/` | the installers the relay serves (`install.sh`, `install.ps1`) |

## Use it

On the computer with your agents, paste the line the web app shows, e.g.

```sh
curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh     # macOS / Linux
irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex          # Windows
```

It installs `webacp`, asks you to confirm the website (and shows a six-digit check code the page shows too), and offers to keep sharing the current folder in the background from login on. Later:

```sh
webacp status             # device, relay, folders, paired apps, what is running now
webacp agents             # which agents this computer has
webacp link               # QR code for an app to scan: use this computer from your phone or another browser, no new install
webacp update             # update now (it also updates itself)
webacp apps               # paired web apps and programs
webacp revoke <origin>    # unpair; open pages are cut off at once
webacp export <origin>    # pack an app's folder (its data and conversations) to move it to another computer
webacp import <file>      # … and unpack it there, then pair the app again
webacp service install    # share in the background from login on (launchd / systemd / Task Scheduler)
webacp service uninstall
webacp logs -f            # the background service's log
webacp up --root ~/code   # or share in this terminal, until Ctrl-C
```

After the first install everything else can happen in the web app: other apps just pair (no reinstall), folders are browsed, made and shared from the page, and webacp keeps itself up to date.

Settings live in `~/.config/webacp/config.toml`: `relay`, `roots`, `max_agents` (default 4; `0` = no limit), `park_minutes` (how long an agent is kept after its page went away, for the page to come back: default 120, 1 to 1440), `max_parked` (agents kept that way at most, the oldest ends first: default 8, 1 to 64), `require_e2e` (refuse pages that do not encrypt end to end), `lock_roots` (pages may not share more folders), `auto_update` (default true), `apps_dir` (where each app's own folder goes, default `~/webacp-apps`), `[memory]` (`enabled`, default true; `agent` and `model` for the upkeep, default Claude Code with Haiku).

### App folders

An app that wants to keep data asks for its own folder (`_webacp/workspace`) and opens sessions there. There is no database API: the agents create what the app needs (SQLite, files) and describe it in the folder's `AGENTS.md`, so the next agent, maybe another one, knows how to use it. webacp tells every agent working there the folder's rules, records every conversation of the app (wherever its agent works) in a form that does not depend on the agent, hands the whole conversation to the next agent when the person switches (nothing to reread), keeps the person's goals with this app (`goals/`: plans split between agent and person, evidence before belief) and its business documents (`business/`, changed only by proposals the person approves), keeps the app's `memory/` (what conversations taught, about the work and about the person, written to help them go further, not to hold them in place), and packs the whole folder up for another computer (`webacp export` / `import`). An app can bring its own rules, starting files and upkeep instead of the built-in goals and business documents (`_webacp/workspace/setup`), and list what is in its folder. See `docs/PROTOCOL.md` §3.11.

### Agents

webacp finds these by itself (their command on `PATH`, their settings folder, or their API key) and lists them to the page; an agent it cannot find shows as not installed:

| Agent | Runs | Starts in the mode that asks |
|---|---|---|
| Claude Code | `npx @agentclientprotocol/claude-agent-acp` | `default` |
| Codex | `npx @agentclientprotocol/codex-acp` | `read-only` |
| goose | `goose acp` | `approve` |
| OpenCode | `opencode acp` | ask for shell and edits |
| Grok Build | `grok agent stdio` | the agent's own |
| Antigravity | `agy acp` | the agent's own |
| Cursor | `cursor-agent acp` (the installer also links this binary as `agent`; webacp runs `cursor-agent`, so another program named `agent` is left alone). Log in once: `cursor-agent login` | its own allowlist: it asks, except what the CLI already allows. Run Everything does not ask |
| CodeBuddy Code | `npx -y @tencent-ai/codebuddy-code --acp` (log in once in a terminal: run it without `--acp`, then `/login`; WorkBuddy's bundled copy only runs inside WorkBuddy) | `default` (Always Ask) |
| DeepSeek Harness | `dsh --profile acp` (on macOS, from the app when `dsh` is not on `PATH`); without `DEEPSEEK_API_KEY`, sessions use the DeepSeek account signed in to the app | sandbox `read-only`: it asks before changes |

Agents published as npm packages (Claude Code's and Codex's adapters, CodeBuddy Code) are installed by webacp in `~/.config/webacp/agents/` and kept up to date in the background, so a session starts in about a second instead of waiting for `npx` to check for, and download, a new version (measured: 159 s for CodeBuddy Code the morning after a release). Until one is installed, it starts through `npx`. `webacp agents` shows the installed versions.

Add any other ACP agent in `config.toml`:

```toml
[[agents]]
id = "my-agent"
name = "My Agent"
command = "my-agent"
args = ["--acp"]
env = { MY_AGENT_LOG = "debug" }
```

### Voice

Pages can send voice messages and have replies read aloud, all on your computer:

- A voice message is transcribed on this computer by a resident local model (mlx-whisper on Apple Silicon, else whisper.cpp or faster-whisper; about half a second once loaded) and reaches the agent as text; without one, the agent gets the file with a note to transcribe it locally, installing a whisper if needed. `[speech] stt = "off"` turns it off, or names a model. With the local speech Python ready (see below), webacp uses **SenseVoice** instead (Chinese, English, Japanese, Korean, Cantonese; the model downloads on first use to `~/.local/share/webacp/models/`); `stt = "sherpa"` forces it. Set `[speech] diarization = true` to separate speakers and keep only the main one — the person who speaks most, or the one closest to `main_speaker = "/path/to/your-voice.wav"` (a short recording of you); other voices are left out of what the agent gets.
- Replies are read with this computer's voice (a resident synthesizer on macOS and Windows, about 0.1 s a sentence): macOS voices, Windows SAPI, Piper (with a model in `~/.local/share/piper`), or espeak-ng. Or run speech on **sherpa-onnx** (fully local, no cloud bill): webacp prepares its own Python with sherpa-onnx on first use — a system Python that already has it is used as is, otherwise a private venv under `~/.local/share/webacp/voice-venv` — so there is no `pip install` to run (`[speech] engine = "sherpa"` forces it, `"system"` keeps the voices above). The voice model downloads on first use to `~/.local/share/webacp/models/` — about 110 MB for the default Chinese voice `vits-zh-hf-fanchen-C`; `tts_model` picks another. To use another engine, e.g. Kokoro:

```toml
[speech]
command = "kokoro-tts"
args = ["{text}", "{out}"]   # {text}: a file with the text; {out}: the WAV to write
# voice = "Tingting"         # a system voice instead of one picked by language
# engine = "sherpa"          # sherpa-onnx instead; tts_model = "vits-zh-hf-fanchen-C"
# enabled = false            # no speech
```

## Run locally

Needs Rust, Node 22, and `worker-build` 0.9 (`cargo install worker-build --version 0.9.0`).

```sh
# 1. relay on ws://127.0.0.1:8787
cd crates/webacp-relay && npm install && npm run dev

# 2. demo page on http://localhost:5280: click "Connect your agent"
cd web && npm install && npm run dev

# 3. pair with the code the page shows, then share a folder
cargo run -p webacp-cli -- pair <code> --relay ws://127.0.0.1:8787
```

`RUST_LOG=webacp=debug` shows each agent's stderr. `WEBACP_HOME=<dir>` keeps a separate identity (handy for testing several devices).

## Release and deploy

- Binaries: push a tag `v*`; `.github/workflows/release.yml` builds the five targets and publishes them as a GitHub release. The relay's installers download from the latest release of `GITHUB_REPO` (`crates/webacp-relay/wrangler.toml`).
- Relay (`relay.webacp.dev`): `cd crates/webacp-relay && npx wrangler deploy`.
- Site (`webacp.dev`, a SvelteKit Worker that also serves `/install.sh` and `/install.ps1`): `cd web && npm run deploy`.

## Checks

```sh
cargo test && cargo clippy --all-targets      # CLI + protocol
cargo clippy -p webacp-relay --target wasm32-unknown-unknown
cd crates/webacp-relay && worker-build --release
cd web && npm run check
shellcheck -s sh scripts/install.sh
```

End-to-end tests against a local relay and real agents: `tests/e2e/README.md`.
