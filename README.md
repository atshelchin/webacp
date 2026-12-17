# webacp

**Use the coding agents on your computer (Claude Code, Codex, goose, OpenCode and more) from any browser, your
phone included.** End-to-end encrypted. No open ports, no VPN, no cloud VM: the agent keeps running on your machine,
with your files, your logins and your subscription.

[![release](https://img.shields.io/github/v/release/atshelchin/webacp)](https://github.com/atshelchin/webacp/releases)
[![ci](https://github.com/atshelchin/webacp/actions/workflows/ci.yml/badge.svg)](https://github.com/atshelchin/webacp/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Try it at webacp.dev](https://webacp.dev/app) · [中文](README_zh.md) · [Protocol](docs/PROTOCOL.en.md) · [Security](SECURITY.md)

```
browser (any app) ⇄ relay (Cloudflare, forwards ciphertext) ⇄ webacp (your computer) ⇄ agent
```

## Try it

1. Open [webacp.dev/app](https://webacp.dev/app) and click **Connect your computer**.
2. Paste the line it shows into a terminal on the computer with your agents:
   ```sh
   curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh     # macOS / Linux
   irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex          # Windows
   ```
3. No account or wallet sign-in required: compare the six-digit code in the terminal with the page, and press Enter (`y`). Pick an agent and talk to it. (Run `webacp login` later only if you want wallet sync across browsers.)

On your phone: run `webacp link` on the computer and scan the QR code. No second install.

## Why

Coding agents live in a terminal on one machine. Leaving that desk usually means SSH from a phone keyboard, exposing a
port through a tunnel, or moving your work to someone's cloud. webacp is a small program on your computer that
connects out to a relay, so a browser can reach the agent from anywhere, and nothing listens on your network.

| | SSH + tmux | Tunnel + web UI | Hosted cloud agent | **webacp** |
|---|---|---|---|---|
| Usable from a phone browser | awkward | yes | yes | **yes** |
| Nothing exposed on your network | needs a port or VPN | public URL | yes | **yes** |
| Runs on your machine, your files | yes | yes | no | **yes** |
| Your own agent and subscription | yes | yes | usually not | **yes** |
| Answer agent permission requests in the page | no | depends | depends | **yes** |
| Other web apps can build on it | no | no | no | **yes, open protocol** |

## What you get

- **Any [ACP](https://agentclientprotocol.com) agent.** Claude Code, Codex, Antigravity, OpenCode, goose, Grok Build,
  DeepSeek Harness and WorkBuddy Code are found automatically; add any other in `config.toml`.
- **Permission prompts in the browser.** A paired page can switch agent modes. Some modes and existing allow rules let actions run without asking. Pair only pages you trust.
- **Several computers, several agents at once**, and conversations that survive a page reload or a dropped
  connection (the agent waits for you, two hours by default).
- **Files and sandboxed previews.** Open what the agent made (pictures, PDFs, Office documents — Word, Excel, PowerPoint — audio, video, web pages, 3D models) straight from the conversation or reference workspace files with `@`, with side-by-side split-pane reading. The file API filters sensitive paths such as `.env` and SSH keys; active previews (HTML, SVG, widgets, 3D models) run on the separate `preview.webacp.dev` origin. Agents have their own permissions.
- **Real-time voice, on your computer.** Full-duplex voice calls (Natural barge-in with smart pause/resume backchannel recovery, Wake-word interruption, and Tap-to-stop) plus on-device speech recognition and streaming synthesis in ten languages run locally, with no online service.
- **Background service and self-update.** `webacp service install` and forget it.
- **Your relay or ours.** The public relay is `wss://relay.webacp.dev`; [run your own](docs/SELF-HOSTING.md) on your
  Cloudflare account.

## Build on it

webacp is also a way for **your web app to use your users' own agents**: they bring the agent and the subscription,
you pay for no tokens and run no servers for it. A page pairs with the user's computer once (the user approves it
there), then speaks plain [ACP](https://agentclientprotocol.com) JSON-RPC over a signed WebSocket, plus a few
`_webacp/` methods for folders, files and page-provided tools.

There is no SDK on purpose: the protocol is small and fully documented.

- [`examples/minimal/index.html`](examples/minimal/index.html): one HTML file, no dependencies. Pairing, encryption,
  starting an agent, streaming its reply and approving tool calls, top to bottom.
- [`docs/PROTOCOL.en.md`](docs/PROTOCOL.en.md): the full protocol, with test vectors.
- [`clients/ts/`](clients/ts/index.ts): the browser side as webacp.dev and GenUI run it (keys, pairing, encryption,
  the connection), in small files to read next to the protocol. Shared source, not a package.
- [`web/`](web/): the webacp.dev site, a complete reference app.
- [`genui/`](genui/README.md): a runtime that turns a folder (config, instructions, reference files) into a static
  site whose chat runs on the visitor's own agents.

## Security

A page that can drive an agent can run commands on your computer. Compare the check codes, confirm the origin and
review the shared folders before approving. The file API checks paths and denies secret files, and only configured
management origins (`webacp.dev` by default) can expand shared folders, manage computers or trigger updates. The agent
runs with its own permissions and may have broader access. Traffic between the device and page is encrypted end to end.
Read [SECURITY.md](SECURITY.md) for the full model and its known limits, and report vulnerabilities privately there.

## Documentation

| | |
|---|---|
| [docs/USAGE.md](docs/USAGE.md) | commands, settings, agents, files, voice |
| [docs/PROTOCOL.en.md](docs/PROTOCOL.en.md) | how a web app talks to an agent ([中文原文](docs/PROTOCOL.md)) |
| [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) | run your own relay |
| [docs/DESIGN.md](docs/DESIGN.md) | design and decisions (Chinese) |
| [CHANGELOG.md](CHANGELOG.md) | what changed in each release |
| [CONTRIBUTING.md](CONTRIBUTING.md) | the repository's layout; build from source, test, release, and send changes |

## Layout

What each folder holds (the program, the relay, the shared browser client `clients/ts/`, the site, GenUI, the
examples) is in [CONTRIBUTING.md](CONTRIBUTING.md#layout).

## License

MIT. Speech models are third-party and keep their own licenses (see [docs/USAGE.md](docs/USAGE.md#voice)).
