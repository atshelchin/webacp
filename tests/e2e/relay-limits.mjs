// The relay's own limits (docs/PROTOCOL.md §7): the size of request bodies, a
// malformed key, sub3's signing keys downloaded at most once a minute whatever
// tokens arrive, and pairing codes per address. No device, no agent.
// node tests/e2e/relay-limits.mjs
// It runs a stand-in sub3 on WEBACP_E2E_SUB3_PORT (default 8799); the relay must trust it (--var SUB3:…).
// Run it last against a relay: the address that ran it cannot make pairing codes for 10 minutes after.
import http from "node:http";
import { HTTP, b64, check, newKey, finish, commitment } from "./lib.mjs";

const SUB3_PORT = Number(process.env.WEBACP_E2E_SUB3_PORT ?? 8799);
const ORIGIN = "https://app.example";
let jwksAsked = 0;
const sub3 = http.createServer((req, res) => {
  if (req.url === "/.well-known/jwks.json") {
    jwksAsked++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [] }));
    return;
  }
  res.statusCode = 404;
  res.end();
});
await new Promise((r) => sub3.listen(SUB3_PORT, "127.0.0.1", r));

const post = (path, body, headers = {}) =>
  fetch(`${HTTP}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const key = await newKey();
const device = "a".repeat(24);

// 1. Bodies: an ordinary request is answered as before; one far past what any request needs is not read.
const nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
const ordinary = await post("/v1/pair", { key: key.pub, name: "Test App", commit: await commitment(key.pub, nonce) }, { Origin: ORIGIN });
check(ordinary.status === 200, "an ordinary pairing request is answered", ordinary.status);
const padding = "x".repeat(64 * 1024);
for (const [path, body, headers] of [
  ["/v1/pair", { key: key.pub, name: padding }, { Origin: ORIGIN }],
  ["/v1/pair/approve", { code: "K7QM-2XPD", device, pub: key.pub, name: padding, ts: Date.now(), sig: "x" }],
  ["/v1/pair/nonce", { code: "K7QM-2XPD", device, pub: key.pub, name: padding, nonce, ts: Date.now(), sig: "x" }],
  ["/v1/pair/reveal", { code: "K7QM-2XPD", key: key.pub, nonce: padding }],
  ["/v1/invite", { device, pub: key.pub, ts: Date.now(), sig: padding }],
  ["/v1/revoke", { device, pub: key.pub, key: key.pub, ts: Date.now(), sig: padding }],
  ["/v1/owner", { device, pub: key.pub, token: padding, ts: Date.now(), sig: "x" }],
]) {
  const r = await post(path, body, headers);
  check(r.status === 413, `a 64 KiB body to ${path} is refused (413)`, r.status);
}

// 2. Presence with a key that is not one.
const presence = await fetch(`${HTTP}/v1/presence?device=${device}&key=not-a-key&ts=${Date.now()}&sig=x`);
check(presence.status === 400, "presence with a malformed key is refused as malformed (400)", presence.status);

// 3. Tokens signed by no key sub3 has: refused, without downloading sub3's keys for each.
const token = [b64(JSON.stringify({ alg: "EdDSA", kid: "nobody" })), b64(JSON.stringify({ sub: `0x${"0".repeat(40)}`, aud: ORIGIN })), b64(Buffer.alloc(64))].join(".");
const asked = jwksAsked;
let refused = 0;
for (let i = 0; i < 10; i++) {
  const r = await fetch(`${HTTP}/v1/devices`, { headers: { Authorization: `Bearer ${token}`, Origin: ORIGIN } });
  if (r.status === 401) refused++;
}
check(refused === 10, "bad sub3 tokens are refused", refused);
check(jwksAsked - asked <= 1, "ten bad tokens download sub3's keys at most once", jwksAsked - asked);

// 4. Pairing codes from one address: at most 60 in 10 minutes (this script made one above).
let made = 0, tooMany = null;
for (let i = 0; i < 70 && !tooMany; i++) {
  const r = await post("/v1/pair", { key: key.pub, name: "Test App" }, { Origin: ORIGIN });
  if (r.status === 200) made++;
  else if (r.status === 429) tooMany = await r.json();
}
check(tooMany !== null && made <= 59, "past 60 codes in 10 minutes, one address is told to wait (429)", { made, tooMany });

sub3.close();
finish();
