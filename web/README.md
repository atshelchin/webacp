# webacp demo (SvelteKit)

A web app that uses the agents on your computers through webacp, written against `../docs/PROTOCOL.md`:

- pairing (one page key for any number of devices), with the six-digit check code;
- signed connections, end-to-end encrypted when the device's key is known;
- a chat with the agent, its permission requests answered in the page;
- two page tools the agent can call (`get_page_note`, `show_toast`);
- picking up the agent left running after a reload (`_webacp/resume`);
- device online status (`/v1/presence`).

The protocol code is in `src/lib/`: `pairing.ts` (keys, pairing, signing), `e2e.ts` (encryption, WebCrypto only), `webacp.ts` (connection and JSON-RPC). That is all an app needs; the rest is the demo's interface:

- `src/lib/demo/chat.svelte.ts`: the state (connection, session, transcript, history, page tools) and every protocol call the demo makes;
- `src/lib/demo/*.svelte`: the chat UI (streamed Markdown with code highlighting, collapsible thoughts, tool rows, permission cards answered with 1–9, plan checklist, composer, sidebar with history reopened through `session/load`);
- `src/routes/demo/+page.svelte`: the layout; `src/routes/+page.svelte`: the home page.

```sh
npm install
npm run dev     # http://localhost:5280
npm run check
```

Run the relay first (see the repository README), then click "Connect your agent".
