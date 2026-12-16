# Minimal client

`index.html` is a complete web app that uses the agents on a person's computer through webacp, in one file, with no build step and no dependencies. There is no SDK on purpose: the protocol is small enough to implement, and this file is the proof. Read it next to [`docs/PROTOCOL.en.md`](../../docs/PROTOCOL.en.md) ([中文](../../docs/PROTOCOL.md)): every step names the section it implements.

## Open it

Any static server works, as long as the page is on `http://localhost` / `127.0.0.1` or on HTTPS (WebCrypto needs a secure context):

```sh
cd examples/minimal && python3 -m http.server 5291    # then open http://localhost:5291
```

The browser needs WebCrypto Ed25519 and X25519: Chrome / Edge 137+, Firefox 129+, Safari 17+.

Click **Pair a computer** and run the command it shows on the computer with your agents. First interactive setup on an unpaired computer with no owner requires wallet sign-in. If the ten-minute code expires, request a new one. Pair only a page you trust. It can change agent permission modes, and some actions may run without confirmation. When the computer answers, the page shows a six-digit check code; the terminal shows one too and asks you to approve: approve only if they are the same. Then **Connect**, pick an agent and a folder, **Start**, and talk.

With a relay of your own (`crates/webacp-relay`, `npm run dev` gives `ws://127.0.0.1:8787`), put its address in the Relay field first; the page shows `webacp pair <code> --relay <it>`.

## What maps to what

| In the page | Protocol | What happens |
|---|---|---|
| `pageKey()` | §2.1 | A non-extractable Ed25519 key pair, kept in IndexedDB per relay |
| **Pair a computer** | §2.2 | `POST /v1/pair` with the commitment to a secret nonce, the install / pair commands, polling `/v1/pair/status`, checking the device id against `devicePub` (no key, no pairing), revealing the nonce once the computer answered (`/v1/pair/reveal`), the check code |
| **Connect** | §2.3 | A WebSocket to `/v1/connect`, its URL signed fresh each time |
| `dispatch()` | §2.3–2.4 | `_webacp/status` (online / offline) and `_webacp/closed` (treated as the end of the connection) |
| `handshake()`, `send()`, `receive()` | §2.5 | X25519 + HKDF + AES-256-GCM; after the handshake every message travels as `_webacp/e2e`; in plaintext only the relay's notices and the handshake are taken (anything else could be the relay's own) |
| `showInfo()` | §3.1 | `_webacp/info`: the agents and the shared folders |
| **Start** | §3.3–3.4 | ACP `initialize` with `_meta.webacp.agent`, then `session/new` |
| **Send** | §3.4 | `session/prompt`; the reply streams in as `session/update` |
| The yellow box | §3.5 | `session/request_permission`, answered with the option the person picks |
| **Cancel** | §3.4–3.5 | `session/cancel`, and every open permission request answered `cancelled` |

## What it leaves out

Kept short on purpose. A real app also wants: reconnecting with back-off and `_webacp/resume` (§3.4, §3.7), page tools (§3.2, §3.6), its own folder and conversation records (§3.11), files (§3.12), and showing thoughts, plans and tool progress from `session/update`. The demo in `web/` does all of these.

The protocol log shows truncated plaintext messages and keeps only recent entries. It can contain private text. **Forget** closes this page's connection and removes its local key. Run `webacp revoke <origin>` on the computer to invalidate access from other tabs as well.
