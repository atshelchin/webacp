# Security

webacp lets a web page drive coding agents on your computer, and those agents can run shell commands. This page says
who can do what, what the relay sees, and where the limits are. The full reasoning is in `docs/DESIGN.md` §3, §10,
§14.7, §16 and §17 and in `docs/PROTOCOL.md` §6 and §8.

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on
[atshelchin/webacp](https://github.com/atshelchin/webacp/security/advisories/new). Do not open a public issue.
Include the version (`webacp --version`), what an attacker needs, and what they get. Fixes for security issues are released on their own, outside the usual release batch.

Supported: the latest release. webacp updates itself by default (`auto_update`), so fixes reach devices without
anyone reinstalling.

## Who decides what

| Party | Can | Cannot |
|---|---|---|
| **You, at the computer** | approve each web app once (its origin is shown, with a six-digit check code), revoke it at once (`webacp revoke <origin>`), choose the shared folders, forbid permission modes, require encryption | — |
| **A paired web app** | start the agents webacp lists, in the shared folders or the app's own folder; ask you to approve tool calls in the page; switch an agent to a mode that does not ask | run a command of its own choosing on your computer (stdio MCP servers in `session/new` are dropped, `fs/*` and `terminal/*` are not offered); work outside the shared folders (paths are resolved through `..` and symlinks first); read `.env` files, SSH/GPG keys, cloud credentials, private keys, password stores, `.git/` or webacp's own settings; manage the computer (install agents, store keys, open a terminal): only `https://webacp.dev` can, see `manage_origins` |
| **The relay** (`relay.webacp.dev`, or yours) | refuse or drop connections; know which keys are paired with which devices and when they are online; read messages of pages that do **not** encrypt | read or change messages of pages that encrypt end to end; connect to a device without a key the device approved (every connection is signed with the page's key and checked again on the device) |
| **Another website** | — | use a pairing made by a different origin (the relay reads `Origin` from the browser, the device checks it again); copy a page's key to another browser (WebCrypto keys are non-extractable) |

## End-to-end encryption

Pages can encrypt every message end to end (X25519 + HKDF-SHA256 + AES-256-GCM, with the device's key checked
against the one approved at pairing: `docs/PROTOCOL.md` §2.5). The demo at webacp.dev always does. It is optional in
the protocol: a device owner who wants it enforced sets `require_e2e = true` in `~/.config/webacp/config.toml`, and
plain connections are refused.

At pairing time you trust that the relay did not swap keys. The six-digit check code shown in the terminal and in the
page is how you notice if it did: they must match.

## Known limits

- **A script injected into a paired page is as powerful as the page.** It can use the page's key from inside the
  page and drive your agents, including switching them to a mode that does not ask. Non-extractable keys stop theft
  of the key, not use of it. Apps built on webacp must treat XSS as remote code execution on their users' machines.
  webacp.dev serves agent output and files from a separate origin (`preview.webacp.dev`) with a strict
  Content-Security-Policy for this reason (`docs/DESIGN.md` §17).
- **Agents that do not ask.** Every session starts in the agent's asking mode, but a page can switch modes, and your
  own "always allow" rules in an agent still apply.
- **Prompt injection.** Content an agent reads (web pages, documents, issues) can carry instructions. webacp does
  not filter prompts.
- **Unencrypted pages and the relay operator.** Without end-to-end encryption, whoever runs the relay can read the
  conversation. Run your own relay (`docs/SELF-HOSTING.md`) or set `require_e2e`.
- **Accounts.** When you sign in with a wallet instead of pairing, the list of your computers comes from the relay. A
  malicious relay could add a computer that is not yours; connecting to it leaks what you send to it, not what is on
  your computers. The page shows each computer's name and sign-in time (`docs/DESIGN.md` §14.7).
- **Scheduled tasks** (unreleased) run with nobody watching: the device answers their permission requests and allows
  only reading the app's folder and changing files in it (`docs/PROTOCOL.md` §6).

## Installing

The installer (`curl … | sh`, `irm … | iex`) downloads the binary from this repository's GitHub releases and checks
its SHA-256 before installing. Release archives are built by GitHub Actions from the tagged commit; from the release after 0.10.4 on, with build
provenance attestations: `gh attestation verify <archive> --repo atshelchin/webacp` shows which workflow run and
commit produced it. To avoid piping a script to a shell, download the archive from the
[releases page](https://github.com/atshelchin/webacp/releases), verify it, and run `webacp pair <code>`.
