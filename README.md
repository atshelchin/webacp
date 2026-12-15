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
| `crates/webacp-speech` | the speech program (recognition and streaming voices on ONNX Runtime), its model catalog and the models' licenses |
| `web/` | SvelteKit demo, a reference implementation of the protocol |
| `genui/` | GenUI: a page runtime on top of the protocol (TypeScript, built with Bun, its own toolchain and tests). One app folder (a config, instructions for the agent, a package of reference files) becomes a static site whose chat page works with the person's own agents. See `genui/README.md` |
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

An app that wants to keep data asks for its own folder (`_webacp/workspace`) and opens sessions there. There is no database API: the agents create what the app needs (SQLite, files) and describe it in the folder's `AGENTS.md`, so the next agent, maybe another one, knows how to use it. webacp tells every agent working there the folder's rules, records every conversation of the app (wherever its agent works) in a form that does not depend on the agent, hands the whole conversation to the next agent when the person switches (nothing to reread), keeps the app's `memory/` (what conversations taught, about the work and about the person, written to help them go further, not to hold them in place), and packs the whole folder up for another computer (`webacp export` / `import`). An app can bring its own rules, starting files and upkeep (`_webacp/workspace/setup`), list what is in its folder and write its own files there; the demo brings its goal loop that way (goals, business documents changed only by proposals the person approves). See `docs/PROTOCOL.md` §3.11.

### Files

A page can read a file inside the shared folders (or its own folder), whole or in parts of up to 1 MiB (`_webacp/file/read`, `docs/PROTOCOL.md` §3.12). Files that hold passwords or keys are never sent, even from a shared folder: `.env` files, SSH and GPG keys, cloud credentials, certificates' private keys, password stores, `.git/`, webacp's own settings. The demo opens the files an agent names in the file viewer, `webacp.dev/f/`: pictures, audio and video (seekable), PDFs and text, read through the encrypted connection and never cached. A viewer link names a computer and a path, so it can be shared with your other browsers; each one opens it only if it is paired with that computer or signed in with the same wallet. Nothing in a file runs on webacp.dev: web pages and SVG are drawn on another origin, `preview.webacp.dev`, with their pictures and styles from their own folder but no scripts, no forms and nothing from other sites, and their source is one click away (`docs/DESIGN.md` §17). The demo's widgets run there too, sandboxed, so every page of webacp.dev runs only its own scripts.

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

Speech runs on this computer, in a separate program (`webacp-speech`, ONNX Runtime on the CPU), with no online
service (docs/DESIGN.md §18). The installer turns it on: on its first start webacp downloads the speech program and
the models for the computer's language in the background. A page can then have replies read aloud sentence by
sentence as the agent writes them (the next sentence is made while one plays), and voice messages are heard here.

```sh
webacp speech              # languages, installed or not, and the voice each uses
webacp speech add fr       # install another language
webacp speech voices       # every voice; pick one per language in config.toml: [speech.voices] ja = "supertonic3:M1"
webacp speech remove fr
```

| Language | Recognition | Voice |
|---|---|---|
| English, German, Spanish, Portuguese | Parakeet TDT 0.6B v3 (NVIDIA) | Pocket TTS (Kyutai) |
| French | Parakeet TDT 0.6B v3 | Supertonic 3 for now (Pocket TTS's available French export is unreliable) |
| Russian | Parakeet TDT 0.6B v3 | Supertonic 3 (Supertone) |
| Mandarin | SenseVoice Small (Alibaba) | MOSS-TTS-Nano (OpenMOSS) |
| Cantonese | SenseVoice Small | canto-tts-nano |
| Japanese, Korean | SenseVoice Small | Supertonic 3 |

No speech program for Intel Macs (ONNX Runtime has no build for them); on Linux it needs glibc 2.38 (Ubuntu 24.04,
Debian 13, Fedora 39 or newer). Nothing is downloaded into the browser: until the
computer has speech, the demo reads replies with the browser's own voice and sends voice messages to the agent as
recordings, and it asks the computer to get speech in its own language (the voice settings show the progress).

**Third-party models.** The models belong to their authors and are distributed under their own licenses: FunASR Model
License (SenseVoice), CC-BY-4.0 (Parakeet, Pocket TTS), BigScience OpenRAIL-M (Supertonic 3, with its use
restrictions), Apache-2.0 (MOSS-TTS-Nano, canto-tts-nano; canto-tts-nano's Jyutping dictionaries also CC-BY-4.0 and Unicode License
v3). webacp downloads unmodified copies from its own host,
[models.webacp.dev](https://models.webacp.dev/index.html) (source, license and checksum of every file:
`crates/webacp-speech/catalog.json`), and installs each model with its `LICENSE` and `NOTICE.md`
(`crates/webacp-speech/licenses/`). Earlier versions kept speech models under `~/.local/share/webacp/models/` and
`~/.local/share/webacp/voice-venv`; nothing uses them now, and they can be deleted.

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
cd genui && bun install --frozen-lockfile && bun run typecheck && bun test
shellcheck -s sh scripts/install.sh
```

End-to-end tests against a local relay and real agents: `tests/e2e/README.md`.
