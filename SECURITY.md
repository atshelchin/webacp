# Security

webacp lets a web page drive coding agents on your computer, and those agents can run shell commands. This page says
who can do what, what the relay sees, and where the limits are. The full reasoning is in `docs/DESIGN.md` §3, §10,
§14.7, §16 and §17 and in `docs/PROTOCOL.md` §2.2, §2.5, §6 and §8.

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on
[atshelchin/webacp](https://github.com/atshelchin/webacp/security/advisories/new). Do not open a public issue.
Include the version (`webacp --version`), what an attacker needs, and what they get. Fixes for security issues are
released on their own, outside the usual release batch.

Supported: the latest release. webacp updates itself by default (`auto_update`), so fixes reach devices without
anyone reinstalling.

## Who decides what

| Party | Can | Cannot |
|---|---|---|
| **You, at the computer** | approve each web app once, after comparing a six-digit check code with the page (the origin is shown as the page claims it; an origin that may manage the computer is flagged); revoke it at once (`webacp revoke <origin>`); choose the shared folders; forbid permission modes | — |
| **A paired web app** | start the agents webacp lists, in the shared folders or the app's own folder; hold a conversation with them (prompts, cancel, modes, models, options); ask you to approve tool calls in the page; switch an agent to a mode that does not ask | run a command of its own choosing: stdio MCP servers and every `_meta` but webacp's are dropped, `fs/*` and `terminal/*` are not offered, prompts that start setup commands (`/plugin`, `/mcp`, `/hooks`, `/permissions`, `/config`, `/login`…, including with leading BOM/format characters or over voice call endpoints) are refused; send anything but a conversation's methods (no `session/options`, `providers/*`, `logout`, listing or reading other sessions, or non-object `params` on session setup/mode methods); bypass `denied_modes` with duplicate `configOptions`; access another app's local MCP slot (each slot gets its own 256-bit OS-CSPRNG token, checked with `Host`/`Origin` validation); select working directories outside the shared folders or use the file API to read known sensitive paths (`.env`, `.envrc`, SSH/GPG and private keys, cloud and tool tokens such as `gh`, `gcloud`, Claude Code, Gemini, cargo, npm, yarn, pip, Maven, Terraform, Docker, Kubernetes; keychains, browser cookies and saved logins, wallet keystores, shell histories, `.git/`, webacp's own settings); browse or add/remove shared folders (`_webacp/browse`, `_webacp/roots/*`), trigger `_webacp/update`, or manage the computer (install agents, store keys, open a terminal): only origins in `manage_origins` can (`https://webacp.dev` by default), and `lock_roots = true` locks shared folders for every page. Program keys cannot manage the computer, change shared folders, or install speech models |
| **The relay** (`relay.webacp.dev`, or yours) | refuse or drop connections; know which keys are paired with which devices and when they are online | read or change any page's messages (every page encrypts end to end); act as a page (the device refuses plaintext, and ends a channel whose encrypted frames do not open); swap keys at pairing unnoticed, except by guessing the check code once (1 in 10⁶) |
| **Another website** | — | use a pairing made by a different origin (the relay reads `Origin` from the browser, the device checks it again); copy a page's key to another browser (WebCrypto keys are non-extractable); run script in a GenUI app's origin through its widget frame; take ownership of a computer during `webacp login` |
| **Another user of the same computer** | — | swap a self-update or read voice messages (both live in your private data folder, 0700) |

## End-to-end encryption

Every page encrypts every message end to end: X25519 + HKDF-SHA256 + AES-256-GCM, with the device's key checked
against the one approved at pairing (`docs/PROTOCOL.md` §2.5). It is required, because the device can only take the
relay's word for which key opened a connection: encryption is what proves it. A device refuses plaintext pages
(`-32004`). The only exception is `allow_unencrypted_pages = true` in `~/.config/webacp/config.toml`, meant for local
development; `webacp up` warns at every start while it is on.

**Pairing.** The six-digit check code shown in the terminal and in the page is how you notice a relay swapping keys.
It is commit-then-reveal (`docs/PROTOCOL.md` §2.2): the page commits to a secret nonce before it sees the device's,
so a relay in the middle has to fix its own values before it can see what the code will be, and gets one guess. Compare
the digits: `webacp pair --yes` approves without comparing and is meant for scripts.

## Known limits

- **A script injected into a paired page is as powerful as the page.** It can use the page's key from inside the
  page and drive your agents, including switching them to a mode that does not ask. Non-extractable keys stop theft
  of the key, not use of it. Apps built on webacp must treat XSS as remote code execution on their users' machines.
  webacp.dev serves agent output, HTML/SVG file previews (stripped of XSLT processing instructions and double-sandboxed),
  widgets (HTTP CSP `sandbox allow-scripts allow-forms`, user-activation gated `reply`/`copy`), and the `forma-3d` 3D
  WASM engine from a separate origin (`preview.webacp.dev`) with a strict Content-Security-Policy so zero third-party
  CDN scripts run in `webacp.dev`'s paired origin (`docs/DESIGN.md` §17).
- **Voice conversations.** During an unmuted voice call (`webacp.dev/app` and GenUI), only explicit read-only actions (`read`, plus `search` and `think` in GenUI) are allowed once automatically; shell commands, file edits, deletes, moves, and network fetches still wait for your explicit approval.
- **Agents that do not ask.** A paired page can switch modes and existing allow rules still apply.
  Use `denied_modes` in the agent configuration to block unwanted modes. The working directory checks and
  file API filters do not sandbox the agent process. Limit its access using the agent's own settings and OS permissions.
- **Prompt injection.** Content an agent reads (web pages, documents, issues) can carry instructions. Apart from the
  setup commands above, webacp does not filter prompts.
- **The setup-command check is a list.** It covers the commands agents have today; a new command an agent adds may
  need adding.
- **The origin of a pairing is as claimed.** Browsers cannot lie about it, but any program can. The terminal says so,
  and says when the origin would also manage the computer: approve only codes you asked for.
- **The secret-file list is a list.** It blocks known places; a secret kept under an unusual name in a shared folder
  is readable like any other file there. Share project folders, not your home.
- **Accounts.** When you sign in with a wallet instead of pairing, the list of your computers comes from the relay. A
  malicious relay could add a computer that is not yours; connecting to it leaks what you send to it, not what is on
  your computers. The page shows each computer's name and sign-in time (`docs/DESIGN.md` §14.7).
- **Scheduled tasks** (since 0.11) run with nobody watching: the device answers their permission requests and allows
  only reading the app's folder and changing files in it (`docs/PROTOCOL.md` §6).
- **Someone who can write to your own files** (the webacp folder, your data folder, the binary) can change what
  webacp runs. webacp does not defend against your own account.

## Installing

The installer (`curl … | sh`, `irm … | iex`) downloads the binary over HTTPS (TLS 1.2+) from this repository's GitHub
releases and checks its 64-character SHA-256 before installing. Release archives are built by GitHub Actions from the
tagged commit (verifying the tag matches `Cargo.toml`, with write/OIDC/attestation permissions scoped strictly to the
publishing job); from 0.11.0 on, release archives include signed build provenance attestations:
`gh attestation verify <archive> --repo atshelchin/webacp` shows which workflow run and commit produced it. To avoid
piping a script to a shell, download the archive from the
[releases page](https://github.com/atshelchin/webacp/releases), verify it, and run `webacp pair <code>`.
