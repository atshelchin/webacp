# webacp demo (SvelteKit)

A web app that uses the agents on your computers through webacp, written against `../docs/PROTOCOL.md`:

- pairing (one page key for any number of devices), with the six-digit check code;
- signed connections, end-to-end encrypted when the device's key is known;
- a chat with the agent, its permission requests answered in the page;
- two page tools the agent can call (`get_page_note`, `show_toast`);
- picking up the agent left running after a reload (`_webacp/resume`);
- device online status (`/v1/presence`).

The protocol code is in `src/lib/`: `pairing.ts` (keys, pairing, signing), `e2e.ts` (encryption, WebCrypto only), `webacp.ts` (connection and JSON-RPC). The page is `src/routes/+page.svelte`.

```sh
npm install
npm run dev     # http://localhost:5280
npm run check
```

Run the relay first (see the repository README), then click "Connect your agent".
