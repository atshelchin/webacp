import type { RequestHandler } from './$types';

export const prerender = true;

const BODY = `# webacp

> Open, end-to-end encrypted protocol for driving the coding agents already on a user's computer (Claude Code, Codex, Antigravity, OpenCode, goose, and custom ACP agents) from any static web page, phone browser, or AI workflow. Zero open ports, zero VPNs, zero token billing on your server.

## Architecture

\`\`\`
Browser / Web App  ⇄  Blind Relay (wss://relay.webacp.dev)  ⇄  webacp CLI (user's machine)  ⇄  Local ACP v1 Agent
\`\`\`

- **No SDK on purpose**: Implement plain JSON-RPC 2.0 over WebSocket using WebCrypto (\`Ed25519\`, \`X25519\`, \`HKDF-SHA256\`, \`AES-256-GCM\`).
- **Two ways a browser connects**:
  1. **One-time pairing code / QR code (no account required)**: \`POST /v1/pair\` with commit-then-reveal 6-digit check code (\`webacp pair\` or \`webacp link\`).
  2. **Same wallet account (optional auto-connect)**: Computer runs \`webacp login\`; browser signs in via sub3 (\`https://sub3.dev\`) and receives a 30-day grant for every computer owned by that wallet.

## Critical Implementation Rules for AI Agents

Do NOT improvise cryptography or skip verification steps when generating a webacp integration:

1. **Browser Identity Key**: Generate a **non-extractable** WebCrypto \`Ed25519\` key pair (\`extractable: false\`) and persist the \`CryptoKeyPair\` directly in IndexedDB. Export \`publicKey\` as raw 32 bytes encoded in **unpadded \`base64url\`** (43 characters, no \`=\`).
2. **Pairing Commit-Then-Reveal (\`webacp/pair-commit/v2\`)**:
   - Draw 32 random bytes \`Np\`; send \`commit = base64url(SHA-256("webacp/pair-commit/v2\\n" + pagePub + "\\n" + base64url(Np)))\` in \`POST https://<relay>/v1/pair\`.
   - Poll \`GET /v1/pair/status?code=…&key=…\`. When \`status === "check"\`, pin \`device\`, \`devicePub\`, and \`Nd\`, verify \`device\` equals lowercase unpadded base32 of the first 15 bytes of \`SHA-256(raw(devicePub))\`, then \`POST /v1/pair/reveal\` with \`Np\`.
   - Display the 6-digit check code derived from \`SHA-256("webacp/pair-check/v2\\n" + origin + "\\n" + pagePub + "\\n" + devicePub + "\\n" + Np + "\\n" + Nd)\` (first 4 bytes big-endian uint32 \`% 1_000_000\`, zero-padded). **Never accept an \`approved\` pairing unless \`check\` ran first.**
3. **Signed WebSocket + Mandatory E2E Encryption**:
   - Connect to \`wss://<relay>/v1/connect?device=<id>&key=<pagePub>&ts=<ms>&sig=<sig>\` where \`sig\` signs \`"webacp/connect/v1\\n" + device + "\\n" + ts\` (plus \`&token=…\` for wallet-granted devices).
   - Immediately open \`_webacp/e2e\` with an ephemeral \`X25519\` key pair. Verify the device's \`Ed25519\` signature over \`"webacp/e2e/v1\\n" + device + "\\n" + devicePub + "\\n" + browserEphemeralPub + "\\n" + deviceEphemeralPub\`.
   - Derive directional keys via \`HKDF-SHA256\` (salt = \`""\`, info = \`"webacp/e2e/v1\\n" + devicePub + "\\n" + browserEphemeralPub\`) and encrypt all subsequent JSON-RPC frames with \`AES-256-GCM\` using 12-byte big-endian sequence counters (\`{ "method": "_webacp/e2e", "params": { "n", "c" } }\`). Drop any unencrypted traffic once E2E is established.
4. **Standard ACP v1 Session Flow**:
   - Call \`_webacp/info\` to discover \`agents\`, \`roots\`, \`workspace\`, and \`parked\` sessions.
   - Optionally register browser-side tools with \`_webacp/tools/register\` (the device exposes them to the local agent via MCP and forwards invocations to the page as \`_webacp/tools/call\`).
   - Send ACP \`initialize\` (passing \`_meta.webacp: { agent, cwd }\`), then \`session/new\`, then \`session/prompt\`. Handle streaming \`session/update\` notifications and \`session/request_permission\` requests from the agent.
5. **Security Boundary**:
   - Never inject untrusted agent HTML/SVG/widgets directly into your app origin. Render active agent output inside a sandboxed opaque origin (as \`webacp.dev\` does with \`preview.webacp.dev\`).
   - \`_webacp/manage*\` endpoints only accept requests from origins listed in the user's \`config.toml\` \`manage_origins\` (\`["https://webacp.dev"]\` by default). Third-party apps get standard ACP + \`_webacp/workspace/*\` + \`_webacp/file/*\` (\`read\`, \`list\`, \`extract\`, \`upload\`) + \`_webacp/speech/*\` + \`_webacp/voice/*\` only.

## Integration Tracks

- **Full Single-File Blueprint for LLMs**: [llms-full.txt](https://webacp.dev/llms-full.txt) — Complete wire specification (\`PROTOCOL.en.md\`), zero-dependency working HTML reference (\`examples/minimal/index.html\`), CLI usage, and relay self-hosting guide in one file.
- **Minimal Browser Client**: [examples/minimal/index.html](https://github.com/atshelchin/webacp/blob/main/examples/minimal/index.html) — Complete pairing, E2E encryption, streaming chat, and permission handling in ~595 lines with zero build tools.
- **Reference TypeScript Modules**: [clients/ts/](https://github.com/atshelchin/webacp/tree/main/clients/ts) — Shared browser modules (\`pairing.ts\`, \`e2e.ts\`, \`connection.ts\`, \`accounts.ts\`) used by \`webacp.dev\` and \`genui/\`.
- **GenUI Static App Builder**: [genui/](https://github.com/atshelchin/webacp/tree/main/genui) — Build a folder of config, instructions, and reference docs into a static web app powered by visitors' own agents.

## Documentation

- [Protocol Specification (English)](https://github.com/atshelchin/webacp/blob/main/docs/PROTOCOL.en.md): Complete JSON-RPC methods, relay HTTP/WS endpoints, error codes, and cryptographic test vectors.
- [协议规范（中文）](https://github.com/atshelchin/webacp/blob/main/docs/PROTOCOL.md): Authoritative Chinese specification.
- [CLI & Device Configuration](https://github.com/atshelchin/webacp/blob/main/docs/USAGE.md): Installing \`webacp\`, \`config.toml\` options, custom ACP agents, and workspace folders.
- [Self-Hosting the Relay](https://github.com/atshelchin/webacp/blob/main/docs/SELF-HOSTING.md): Deploy your own \`crates/webacp-relay\` Cloudflare Worker.
- [Security Model](https://github.com/atshelchin/webacp/blob/main/SECURITY.md): Threat model, secret-file filtering, and origin isolation.
`;

export const GET: RequestHandler = () =>
	new Response(BODY, {
		headers: {
			'content-type': 'text/plain; charset=utf-8'
		}
	});
