// Program keys (docs/PROTOCOL.md §2.10, DESIGN.md §14.8): a page signed in as
// the owner makes a key for a program with a fresh wallet signature; the
// program connects with it, no Origin and no token, as the page's app; it
// never manages the computer; revoking it (from the page, `webacp revoke`,
// `webacp logout`) cuts it off. A stand-in sub3 and the fake agent: no quota
// spent. Wallet signatures by Foundry's `cast`.
//
// A relay that trusts the stand-in sub3 (as for account.mjs). The relay and
// the stand-in sub3 are on 8787 and 8799 unless WEBACP_E2E_RELAY
// (ws://127.0.0.1:<port>) and WEBACP_E2E_SUB3_PORT say otherwise:
//   (cd crates/webacp-relay && npm run dev -- --var SUB3:http://127.0.0.1:8799)
// node --experimental-strip-types tests/e2e/program-key.mjs <webacp> <root> <web/src/lib/e2e.ts>
import { spawn, spawnSync, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, root, e2ePath] = process.argv.slice(2);
const E2E = await import(e2ePath);
const RELAY = process.env.WEBACP_E2E_RELAY ?? "ws://127.0.0.1:8787";
const HTTP = RELAY.replace(/^ws/, "http");
const SUB3_PORT = Number(process.env.WEBACP_E2E_SUB3_PORT ?? 8799);
const SUB3 = `http://127.0.0.1:${SUB3_PORT}`;
const ORIGIN = "https://books.example";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);
const str = JSON.stringify;

// --- the stand-in sub3: its token keys; everyone is a member ---
const tokenKey = crypto.generateKeyPairSync("ed25519");
const sub3 = http.createServer((req, res) => {
  const url = new URL(req.url, SUB3);
  res.setHeader("content-type", "application/json");
  if (url.pathname === "/.well-known/jwks.json") {
    const x = tokenKey.publicKey.export({ format: "jwk" }).x;
    return res.end(str({ keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: "test", x }] }));
  }
  if (url.pathname === "/v1/access") {
    return res.end(str({ membership: { active: true, end: Math.floor(Date.now() / 1000) + 86400 }, lifetime: [] }));
  }
  res.statusCode = 404; res.end("{}");
}).listen(SUB3_PORT, "127.0.0.1");

function token(owner, audience, issued = Math.floor(Date.now() / 1000)) {
  const enc = (o) => b64(Buffer.from(str(o)));
  const input = `${enc({ alg: "EdDSA", typ: "JWT", kid: "test" })}.${enc({ iss: SUB3, sub: owner, aud: audience, iat: issued, exp: issued + 7 * 86400 })}`;
  return `${input}.${b64(crypto.sign(null, Buffer.from(input), tokenKey.privateKey))}`;
}

// --- wallets and sub3's messages ---
const wallet = () => {
  const key = `0x${crypto.randomBytes(32).toString("hex")}`;
  return { key, address: execFileSync("cast", ["wallet", "address", "--private-key", key], { encoding: "utf8" }).trim() };
};
const signWith = (w, message) => execFileSync("cast", ["wallet", "sign", "--private-key", w.key, message], { encoding: "utf8" }).trim();
const iso = (s) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
// kind: "plain", "browser", or a use label ("program-<device id>", "ci", …): sub3's general form (contract §2).
function signIn(w, audience, key, { kind = "browser", issued = Math.floor(Date.now() / 1000), days = 30 } = {}) {
  const until = issued + days * 86400;
  const statement = kind === "plain" ? `Sign in to ${audience} with sub3.`
    : kind === "browser" ? `Sign in to ${audience} with sub3, and let the key it keeps in this browser act for you there until ${iso(until)}.`
    : `Sign in to ${audience} with sub3, and let its "${kind}" key, which may be used outside this browser, act for you there until ${iso(until)}.`;
  const lines = [
    `127.0.0.1:${SUB3_PORT} wants you to sign in with your Ethereum account:`, w.address, "", statement, "",
    `URI: ${SUB3}/login`, "Version: 1", "Chain ID: 5042", `Nonce: ${crypto.randomBytes(32).toString("hex")}`, `Issued At: ${iso(issued)}`,
    ...(kind === "plain" ? [] : [`Expiration Time: ${iso(until)}`]),
    "Resources:", `- ${audience}`, ...(kind === "plain" ? [] : [`- urn:sub3:key:ed25519:${key}`]),
    ...(kind === "plain" || kind === "browser" ? [] : [`- urn:sub3:key-use:${kind}`]),
  ];
  const message = lines.join("\n");
  return { message, signature: signWith(w, message) };
}

// --- the computer ---
const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-program-key-"));
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");
fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(path.join(home, "apps"))}
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(path.join(home, "agent.jsonl"))} }
[account]
sub3 = ${str(SUB3)}
chain_id = 5042
rpc = "http://127.0.0.1:9"
`);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info", WEBACP_NO_BROWSER: "1" };
const owner = wallet(), stranger = wallet();
const ownerLower = owner.address.toLowerCase();
const cli = (...args) => spawnSync(bin, args, { env, encoding: "utf8" });

async function login(w) {
  const p = spawn(bin, ["login", "--relay", RELAY], { env, stdio: ["ignore", "ignore", "pipe"] });
  let log = ""; p.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 100 && !log.includes("/login?"); i++) await sleep(100);
  const loopback = new URL(decodeURIComponent(/return=([^\s]+)/.exec(log)?.[1] ?? "")).origin;
  const siwe = signIn(w, loopback, null, { kind: "plain" });
  const result = { address: w.address, token: token(w.address.toLowerCase(), loopback), expiresAt: 0, siwe };
  await fetch(`${loopback}/result`, { method: "POST", body: b64(Buffer.from(str(result))) });
  const code = await new Promise((r) => p.on("exit", r));
  return { code, log };
}

async function newKey(extractable = false) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, extractable, ["sign", "verify"]);
  return { pair, pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}

// A page, or a program: `origin: null` and no token is how a program connects.
class Conn {
  constructor(privateKey, pub, device, devicePub, { origin = ORIGIN, token: t } = {}) {
    Object.assign(this, { privateKey, pub, device, devicePub, origin, token: t, nextId: 1, pending: new Map(), session: null, chain: Promise.resolve() });
  }
  async open() {
    const ts = Date.now();
    const sig = b64(await crypto.subtle.sign("Ed25519", this.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${this.device}\n${ts}`)));
    const q = this.token ? `&token=${this.token}` : "";
    const opts = this.origin ? { headers: { Origin: this.origin } } : undefined;
    this.ws = new WebSocket(`${RELAY}/v1/connect?device=${this.device}&key=${this.pub}&ts=${ts}&sig=${sig}${q}`, opts);
    this.closed = new Promise((r) => {
      this.ws.addEventListener("close", (e) => r({ code: e.code, reason: e.reason }));
      this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.method === "_webacp/closed") r(m.params); });
    });
    let online; const isOnline = new Promise((r) => (online = r));
    this.accepted = new Promise((r) => (this.accept = r));
    this.ws.addEventListener("message", async (e) => {
      const m = JSON.parse(e.data);
      if (m.method === "_webacp/status") { if (m.params.device === "online") online(true); return; }
      if (m.method === "_webacp/e2e/accept") return this.accept(m.params);
      if (m.method === "_webacp/e2e/refused") return this.accept({ refused: m.params.reason });
      const inner = m.method === "_webacp/e2e" ? JSON.parse(await this.session.open(m.params)) : m;
      if (inner.id !== undefined && !inner.method) { this.pending.get(inner.id)?.(inner); this.pending.delete(inner.id); }
    });
    const first = await within(Promise.race([isOnline, this.closed]), 8000);
    return first === true ? this : first;
  }
  async offer(grant, label = "test browser") {
    const offer = await E2E.makeOffer(this.privateKey, this.device);
    this.ws.send(str({ jsonrpc: "2.0", method: "_webacp/e2e/offer", params: { ...offer.params, ...(grant ? { grant, label } : {}) } }));
    const acc = await within(Promise.race([this.accepted, this.closed.then((c) => ({ refused: c.reason }))]), 10000);
    if (acc === "timeout" || acc.refused !== undefined) return acc;
    this.session = await E2E.finish(offer, acc, this.device, this.devicePub); // checks the device's signature
    return "ok";
  }
  request(method, params = {}) {
    const id = this.nextId++;
    const answer = new Promise((r) => this.pending.set(id, r));
    const text = str({ jsonrpc: "2.0", id, method, params });
    this.chain = this.chain.then(async () => this.ws.send(this.session ? await this.session.seal(text) : text));
    return within(answer, 20000);
  }
}

// What the page shows once (contract §6), and how a program reads it.
const secretOf = (o) => `wacp_sk_1_${b64(Buffer.from(str(o)))}`;
async function programFrom(secret) {
  const o = JSON.parse(Buffer.from(secret.slice("wacp_sk_1_".length), "base64url").toString("utf8"));
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(o.seed, "base64url")]);
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  return { o, privateKey, idOk: (await E2E.deviceIdOf(o.devicePub)) === o.device };
}

let up;
try {
  check((await login(owner)).code === 0, "the computer signs in");
  up = spawn(bin, ["up", "--relay", RELAY, "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
  let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
  for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
  check(upLog.includes("connected to the relay"), "the computer shares", upLog.slice(-1500));

  const pageToken = token(ownerLower, ORIGIN);
  const deviceId = cli("status").stdout.match(/Device\s+(\S+)/)?.[1];
  const listed = await (await fetch(`${HTTP}/v1/devices`, { headers: { Authorization: `Bearer ${pageToken}`, Origin: ORIGIN } })).json();
  const device = listed.devices?.find((d) => d.id === deviceId);
  check(device?.online === true, "the page finds the computer", str(listed));

  // 1. The page, signed in as the owner.
  const browser = await newKey();
  const page = await new Conn(browser.pair.privateKey, browser.pub, device.id, device.pub, { token: pageToken }).open();
  check((await page.offer(signIn(owner, ORIGIN, browser.pub))) === "ok", "the owner's page is let in");
  let r = await page.request("_webacp/info");
  check(r?.result?.programKeys === true && r.result.program === undefined, "`_webacp/info` says program keys can be made", str(r?.result));
  const pageFolder = (await page.request("_webacp/workspace"))?.result?.path;

  // 2. Making a key: every refusal, then a good one.
  const progKey = await newKey(true);
  const kind = `program-${device.id}`; // a program key is for one computer
  const add = (grant, name = "nightly build") => page.request("_webacp/account/keys/add", { name, grant });
  const refusals = [
    ["plain \"program\" (no computer)", signIn(owner, ORIGIN, progKey.pub, { kind: "program" })],
    ["another computer's key", signIn(owner, ORIGIN, progKey.pub, { kind: "program-aaaaaaaaaaaaaaaaaaaaaaaa" })],
    ["a browser key's permission (a sub3 that knows no `use`)", signIn(owner, ORIGIN, progKey.pub)],
    ["a key for another use (\"ci\")", signIn(owner, ORIGIN, progKey.pub, { kind: "ci" })],
    ["a permission for another site", signIn(owner, "https://other.example", progKey.pub, { kind })],
    ["a stranger's wallet", signIn(stranger, ORIGIN, progKey.pub, { kind })],
    ["a signature older than ten minutes", signIn(owner, ORIGIN, progKey.pub, { kind, issued: Math.floor(Date.now() / 1000) - 11 * 60 })],
    ["more than 366 days", signIn(owner, ORIGIN, progKey.pub, { kind, days: 367 })],
  ];
  for (const [what, grant] of refusals) {
    r = await add(grant);
    check(r?.error?.code === -32001, `refused: ${what}`, str(r));
  }
  // Only control characters (an escape's printable part, "[2J", would be kept as the name).
  r = await add(signIn(owner, ORIGIN, progKey.pub, { kind }), " \u001b\u0007\n ");
  check(r?.error?.code === -32602, "refused: a name that is only control characters", str(r));
  const grant = signIn(owner, ORIGIN, progKey.pub, { kind, days: 90 });
  r = await add(grant);
  const made = r?.result;
  check(made?.key === progKey.pub && made.origin === ORIGIN && made.name === "nightly build" && made.expires - made.issued === 90 * 86400 * 1000, "the owner's fresh signature makes a key for programs", str(r));
  check((await add(grant))?.error?.code === -32001, "the same signature again is refused (the key is known)");
  const apps = cli("apps").stdout;
  check(apps.includes("Keys for programs") && apps.includes('program "nightly build"'), "`webacp apps` lists it as a program key", apps);

  // 3. The secret string, and the program connecting with it.
  const seed = Buffer.from((await crypto.subtle.exportKey("jwk", progKey.pair.privateKey)).d, "base64url");
  const secret = secretOf({ relay: RELAY, device: device.id, devicePub: device.pub, seed: b64(seed), key: progKey.pub, origin: ORIGIN, name: made.name, expires: made.expires });
  const { o, privateKey, idOk } = await programFrom(secret);
  check(idOk, "the program checks the device's key against its id");
  const program = await new Conn(privateKey, o.key, o.device, o.devicePub, { origin: null }).open();
  check(program instanceof Conn, "the program connects with no Origin and no token", str(program));
  r = await program.request("_webacp/info");
  check(r?.error?.code === -32004, "in plaintext it gets nothing", str(r));
  check((await program.offer(null)) === "ok", "it encrypts end to end with its key, no grant needed");
  r = await program.request("_webacp/info");
  check(r?.result?.program?.origin === ORIGIN && r.result.program.name === "nightly build" && r.result.manage === false, "`_webacp/info` names the key; no managing", str(r?.result));
  r = await program.request("_webacp/workspace");
  check(r?.result?.path === pageFolder && pageFolder?.endsWith("books.example"), "it is the page's app: the same folder", str(r));
  // With the other unreleased features: a program is its app for tasks and for attaching to its agents, and has no
  // browser to push to.
  r = await program.request("_webacp/tasks");
  check(Array.isArray(r?.result?.tasks), "it sees its app's scheduled tasks", str(r));
  r = await program.request("_webacp/push/subscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/x" });
  check(r?.error?.code === -32001, "it cannot subscribe to pushes: it has no browser", str(r));
  r = await program.request("_webacp/push/test");
  check(r?.error?.code === -32001, "nor test one", str(r));
  r = await program.request("_webacp/attach", { sessionId: "no-such-session" });
  check(r?.error?.code === -32002, "it may attach as a page of its app may (here: no such agent)", str(r));
  r = await program.request("_webacp/voice/call", { sessionId: "none" });
  check(r?.error?.code === -32002, "it may make a voice call as a page may (here: it has no agent yet)", str(r));
  r = await program.request("_webacp/manage");
  check(r?.error?.code === -32001, "manage methods are refused", str(r));
  r = await program.request("_webacp/account/keys/add", { name: "x", grant });
  check(r?.error?.code === -32001, "it cannot make keys", str(r));
  r = await program.request("_webacp/account/revoke", { key: browser.pub });
  check(r?.error?.code === -32001, "it cannot revoke another key", str(r));
  r = await program.request("_webacp/account");
  const mine = r?.result?.grants?.find((g) => g.this);
  check(mine?.kind === "program" && mine.name === "nightly build" && mine.firstUsed > 0 && mine.lastUsed >= mine.firstUsed, "it lists the grants, itself as a program key, used", str(r?.result));
  r = await program.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake" } } });
  check(r?.result !== undefined, "it starts an agent as a page does", str(r));
  const withOrigin = await new Conn(privateKey, o.key, o.device, o.devicePub, { origin: ORIGIN }).open();
  check(!(withOrigin instanceof Conn) || (await within(withOrigin.closed, 5000)) !== "timeout", "the key is refused with an Origin");

  // 4. The page revokes it: cut off at once, refused after.
  r = await page.request("_webacp/account/revoke", { key: progKey.pub });
  check(r?.result !== undefined && !r.result.grants.some((g) => g.key === progKey.pub), "the page revokes the program key", str(r));
  check((await within(program.closed, 8000)) !== "timeout", "the program is disconnected at once");
  await sleep(1000);
  const again = await new Conn(privateKey, o.key, o.device, o.devicePub, { origin: null }).open();
  check(!(again instanceof Conn) || (await again.offer(null)) !== "ok", "and refused afterwards (by the relay, whose registration went, or by the device)", str(again));

  // 5. `webacp revoke <name>`.
  const second = await newKey(true);
  r = await add(signIn(owner, ORIGIN, second.pub, { kind }), "backup job");
  check(r?.result?.key === second.pub, "a second program key");
  const p2 = await new Conn(second.pair.privateKey, second.pub, device.id, device.pub, { origin: null }).open();
  check(p2 instanceof Conn && (await p2.offer(null)) === "ok", "it connects");
  const revoked = cli("revoke", "backup job", "--relay", RELAY);
  check(revoked.status === 0 && /program key/.test(revoked.stderr), "`webacp revoke <name>` revokes it", revoked.stderr);
  check((await within(p2.closed, 8000)) !== "timeout", "and cuts it off");

  // 6. `webacp logout`: every program key goes, here and at the relay.
  const third = await newKey(true);
  r = await add(signIn(owner, ORIGIN, third.pub, { kind }), "third");
  const p3 = await new Conn(third.pair.privateKey, third.pub, device.id, device.pub, { origin: null }).open();
  check(p3 instanceof Conn && (await p3.offer(null)) === "ok", "a third program key connects");
  const out = cli("logout", "--relay", RELAY);
  check(out.status === 0 && /program key\(s\) removed here and at the relay/.test(out.stderr), "`webacp logout` removes the program keys at the relay too", out.stderr);
  check((await within(p3.closed, 8000)) !== "timeout", "and cuts them off");
  const p3again = await new Conn(third.pair.privateKey, third.pub, device.id, device.pub, { origin: null }).open();
  check(!(p3again instanceof Conn), "the relay no longer lets it through", str(p3again));
} finally {
  up?.kill("SIGINT");
  sub3.close();
  await sleep(500);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
