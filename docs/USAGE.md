# Using webacp

The reference for people running webacp: commands, settings, agents, files and voice.
For what webacp is, start with the [README](../README.md); for building a web app on it, [PROTOCOL.en.md](PROTOCOL.en.md).

## Install and commands

On the computer with your agents, paste the line the web app shows, e.g.

```sh
curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh     # macOS / Linux
irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex          # Windows
```

It installs `webacp`, shows the website and a six-digit check code the page shows too, asks you to confirm only if the two are the same, and offers to keep sharing the current folder in the background from login on. Later:

```sh
webacp status             # device, relay, folders, paired apps, what is running now
webacp agents             # which agents this computer has
webacp link               # QR code for an app to scan: use this computer from your phone or another browser, no new install
webacp login              # optional: register this computer with your wallet account for multi-browser sync
webacp logout             # detach this computer from the wallet account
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

Settings live in `~/.config/webacp/config.toml`: `relay`, `roots`, `max_agents` (default 4; `0` = no limit), `park_minutes` (how long an agent is kept after its page went away, for the page to come back: default 120, 1 to 1440), `max_parked` (agents kept that way at most, the oldest ends first: default 8, 1 to 64), `allow_unencrypted_pages` (take pages that do not encrypt end to end: for developing a page on this computer only, the relay can read and fake them; off by default, and `webacp up` warns while it is on), `lock_roots` (even management pages may not browse or share more folders), `manage_origins` (trusted origins allowed to manage computers, expand shared folders and trigger updates; `["https://webacp.dev"]` by default), `auto_update` (default true), `apps_dir` (where each app's own folder goes, default `~/webacp-apps`), `[memory]` (`enabled`, default true; `agent` and `model` for the upkeep, default Claude Code with Haiku).

### App folders

An app that wants to keep data asks for its own folder (`_webacp/workspace`) and opens sessions there. There is no database API: the agents create what the app needs (SQLite, files) and describe it in the folder's `AGENTS.md`, so the next agent, maybe another one, knows how to use it. webacp tells every agent working there the folder's rules, records every conversation of the app (wherever its agent works) in a form that does not depend on the agent, hands the whole conversation to the next agent when the person switches (nothing to reread), keeps the app's `memory/` (what conversations taught, about the work and about the person, written to help them go further, not to hold them in place), and packs the whole folder up for another computer (`webacp export` / `import`). An app can bring its own rules, starting files and upkeep (`_webacp/workspace/setup`), list what is in its folder and write its own files there; the demo brings its goal loop that way (goals, business documents changed only by proposals the person approves). See `docs/PROTOCOL.en.md` §3.11.

### Files

A page can read a file inside the shared folders (or its own folder), whole or in parts of up to 1 MiB (`_webacp/file/read`, `docs/PROTOCOL.en.md` §3.12), extract structured text/tables/slides from PDF and Office documents (`_webacp/file/extract`), and search workspace files for `@` mentions (`_webacp/file/list`). Files that hold passwords or keys are never sent, even from a shared folder: `.env` files, SSH and GPG keys, cloud credentials, certificates' private keys, password stores, `.git/`, webacp's own settings. The demo opens PDF and Office documents in a side-by-side preview pane (`AttachmentPreview`) and other files in `webacp.dev/f/`: pictures, audio and video (seekable), PDFs and text, read through the encrypted connection and never cached. A viewer link names a computer and a path, so it can be shared with your other browsers; each one opens it only if it is paired with that computer or signed in with the same wallet. Nothing in a file runs on webacp.dev: web pages and SVG are drawn on another origin, `preview.webacp.dev`, with their pictures and styles from their own folder but no scripts, no forms and nothing from other sites, and their source is one click away (`docs/DESIGN.md` §17). The demo's widgets and 3D model renderer (`forma-3d`) run on `preview.webacp.dev` too, sandboxed, so every page of webacp.dev runs only its own scripts.

### Agents

webacp finds these by itself (their command on `PATH`, their settings folder, or their API key) and lists them to the page; an agent it cannot find shows as not installed:

| Agent | Runs | Starts in the mode that asks |
|---|---|---|
| Claude Code | `npx @agentclientprotocol/claude-agent-acp` | `default` |
| Codex | `npx @agentclientprotocol/codex-acp` | `read-only` |
| Antigravity | `agy acp` | the agent's own |
| OpenCode | `opencode acp` | ask for shell and edits |
| goose | `goose acp` | `approve` |
| Grok Build | `grok agent stdio` | the agent's own |
| DeepSeek Harness | `dsh --profile acp` (on macOS, from the app when `dsh` is not on `PATH`); without `DEEPSEEK_API_KEY`, sessions use the DeepSeek account signed in to the app | sandbox `read-only`: it asks before changes |
| WorkBuddy Code (formerly CodeBuddy Code) | `npx -y @tencent-ai/codebuddy-code --acp` (log in once in a terminal: run it without `--acp`, then `/login`; WorkBuddy's bundled copy only runs inside WorkBuddy) | `default` (Always Ask) |

Agents published as npm packages (Claude Code's and Codex's adapters, WorkBuddy Code) are installed by webacp in `~/.config/webacp/agents/` and kept up to date in the background, so a session starts in about a second instead of waiting for `npx` to check for, and download, a new version (measured: 159 s for WorkBuddy Code the morning after a release). Until one is installed, it starts through `npx`. `webacp agents` shows the installed versions.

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

Speech runs on this computer, in a separate program (`webacp-speech`, ONNX Runtime on the CPU), with no online service (`docs/DESIGN.md` §18). The installer turns it on: on its first start webacp downloads the speech program and the models for the computer's language in the background. A page can then hold full-duplex voice calls (`_webacp/voice/call`, with Natural smart barge-in, Wake-word interruption, or Tap-to-stop), have replies read aloud as a continuous spoken stream as the agent writes them, and transcribe voice messages locally.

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

## Building from source

Running the relay, the site and the program locally, the checks CI runs, and how releases and deploys work are in
[CONTRIBUTING.md](../CONTRIBUTING.md): [Set up](../CONTRIBUTING.md#set-up), [Checks](../CONTRIBUTING.md#checks),
[Releases](../CONTRIBUTING.md#releases). `RUST_LOG=webacp=debug` shows each agent's stderr; `WEBACP_HOME=<dir>` keeps a
separate identity (handy for testing several devices).
