// What every end-to-end script needs: base64url, waiting, a page's signing
// key, pairing with the check (§2.2), an end-to-end encrypted socket (§2.5),
// and PASS/FAIL lines with a count. Plain JavaScript, written
// from docs/PROTOCOL.md: a second implementation beside clients/ts.
import { spawn } from "node:child_process";

/** The local relay: WEBACP_E2E_RELAY, default ws://127.0.0.1:8787. */
export const RELAY = process.env.WEBACP_E2E_RELAY ?? "ws://127.0.0.1:8787";
export const HTTP = RELAY.replace(/^ws/, "http");

export const b64 = (buf) => Buffer.from(buf).toString("base64url");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** `p`, or "timeout" after `ms`. */
export function within(p, ms) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, ms, "timeout"); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Capture device diagnostics. Resolve readiness on the actual log event;
 * the previous polling interval survived both timeout and process exit. */
export function startDevice(bin, root, env, ...args) {
  // Keep the readiness event even when the caller sets RUST_LOG=warn.
  env = { ...env, RUST_LOG: [env.RUST_LOG, "webacp::pages::relay=info"].filter(Boolean).join(",") };
  const child = spawn(bin, ["up", "--root", root, ...args], { env, stdio: ["ignore", "ignore", "pipe"] });
  child.log = "";
  child.ready = within(new Promise(resolve => {
    let waiting = true;
    child.stderr.setEncoding("utf8").on("data", chunk => {
      child.log += chunk;
      if (waiting && child.log.includes("connected to the relay")) {
        waiting = false;
        resolve(true);
      }
    });
    child.once("exit", () => resolve(false));
  }), 20000);
  return child;
}

/** A page's Ed25519 key (PROTOCOL §2.1): `{ pair, pub }`. */
export async function newKey(extractable = false) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, extractable, ["sign", "verify"]);
  return { pair, pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}
/** `text` signed with a key from `newKey`, base64url. */
export const sign = async (key, text) => b64(await crypto.subtle.sign("Ed25519", key.pair.privateKey, new TextEncoder().encode(text)));

const enc = new TextEncoder();
const dec = new TextDecoder();
const unb64 = (text) => new Uint8Array(Buffer.from(text, "base64url"));
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

/** The device id of a device public key (§2.2): SHA-256, first 15 bytes, lowercase base32. */
export async function deviceIdOf(devicePub) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let out = "", buffer = 0, bits = 0;
  for (const byte of (await sha256(unb64(devicePub))).slice(0, 15)) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) out += alphabet[(buffer >> (bits -= 5)) & 31];
  }
  return out;
}

/** The page's commitment to its nonce (§2.2). */
export const commitment = async (key, nonce) => b64(await sha256(enc.encode(`webacp/pair-commit/v2\n${key}\n${nonce}`)));
/** The six digits both sides show (§2.2): origin ("" for a program), both keys, both nonces. */
export async function checkCode(origin, key, devicePub, pageNonce, deviceNonce) {
  const digest = await sha256(enc.encode(`webacp/pair-check/v2\n${origin}\n${key}\n${devicePub}\n${pageNonce}\n${deviceNonce}`));
  const n = new DataView(digest.buffer).getUint32(0) % 1_000_000;
  const six = String(n).padStart(6, "0");
  return `${six.slice(0, 3)} ${six.slice(3)}`;
}

/** Ask for a pairing code for the page key `pub` of `origin` (null: a program), committing to a fresh nonce. */
export async function requestCode(pub, origin, name = "Test App", extra = {}) {
  const nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
  const headers = { "content-type": "application/json", ...(origin ? { Origin: origin } : {}) };
  const r = await fetch(`${HTTP}/v1/pair`, { method: "POST", headers, body: JSON.stringify({ key: pub, name, commit: await commitment(pub, nonce), ...extra }) });
  return { ...(await r.json()), httpStatus: r.status, nonce, origin, pub };
}

/** The page's side of the check while a device answers `created` (from requestCode): poll; once the device
 * answered, fix its key and nonce, reveal ours, work out the code; until approved, rejected or `done()`. */
export async function pageSide(created, done = () => false) {
  let status = {};
  let check = null;
  for (let i = 0; i < 600; i++) {
    status = await (await fetch(`${HTTP}/v1/pair/status?code=${encodeURIComponent(created.code)}&key=${created.pub}`)).json().catch(() => ({}));
    if (status.status === "check" && !check) {
      check = { device: status.device, devicePub: status.devicePub, nonce: status.nonce, code: await checkCode(created.origin ?? "", created.pub, status.devicePub, created.nonce, status.nonce) };
      const r = await fetch(`${HTTP}/v1/pair/reveal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: created.code, key: created.pub, nonce: created.nonce }) });
      check.revealed = r.status;
    }
    if (status.status === "approved" || status.status === "rejected" || (done() && status.status !== "check")) break;
    await sleep(100);
  }
  return { status, check };
}

/** Pair the page key `key` (newKey's, or its public half) of `origin` (null: a program) with the device whose
 * home is in `env`: `webacp pair <code> --yes` runs as the person would, while the page does its side of the
 * check. `{ created, out, status, check, printed }`: the code, what the command printed, the page's last status,
 * the check as the page made it, and the six digits the terminal printed. */
export async function pairDevice({ bin, env, key, origin, name = "Test App", args = [] }) {
  const pub = typeof key === "string" ? key : key.pub;
  const created = await requestCode(pub, origin, name);
  if (!created.code) return { created, out: { status: null, stdout: "", stderr: "" }, status: created, check: null };
  const child = spawn(bin, ["pair", created.code, "--relay", RELAY, "--yes", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  const out = { status: null, stdout: "", stderr: "" };
  child.stdout.on("data", (d) => (out.stdout += d));
  child.stderr.on("data", (d) => (out.stderr += d));
  let exited = false;
  const ended = new Promise((r) => child.on("close", (code) => ((exited = true), (out.status = code), r())));
  const { status, check } = await pageSide(created, () => exited);
  await ended;
  const printed = /Check code\s+(\d{3} \d{3})/.exec(out.stderr.replace(/\x1b\[[0-9;]*m/g, ""))?.[1];
  return { created, out, status, check, printed };
}

/** The page's X25519 offer for `device`, signed with its Ed25519 `signingKey` (§2.5). */
async function makeOffer(signingKey, device) {
  const pair = await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
  const pub = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const sig = b64(await crypto.subtle.sign("Ed25519", signingKey, enc.encode(`webacp/e2e-offer/v1\n${device}\n${pub}`)));
  return { secret: pair.privateKey, pub, params: { pub, sig } };
}

const nonceOf = (n) => {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(n));
  return iv;
};
const AAD = enc.encode("webacp/e2e/v1");

/** The device's accept checked against `devicePub` (whose id must be `device`), and the session's keys. */
async function finishOffer(offer, accept, device, devicePub) {
  if ((await deviceIdOf(devicePub)) !== device) throw new Error("the device key does not match the device id");
  const verify = await crypto.subtle.importKey("raw", unb64(devicePub), { name: "Ed25519" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", verify, unb64(accept.sig), enc.encode(`webacp/e2e-accept/v1\n${device}\n${offer.pub}\n${accept.pub}`)))) {
    throw new Error("the answer is not signed by the device");
  }
  const theirs = await crypto.subtle.importKey("raw", unb64(accept.pub), { name: "X25519" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "X25519", public: theirs }, offer.secret, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const salt = new Uint8Array([...unb64(offer.pub), ...unb64(accept.pub)]);
  const key = (info, usage) => crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(info) }, hkdf, { name: "AES-GCM", length: 256 }, false, [usage]);
  const send = await key("webacp/e2e/v1 page>device", "encrypt");
  const recv = await key("webacp/e2e/v1 device>page", "decrypt");
  let sendN = 0, recvN = 0;
  return {
    async seal(text) {
      const n = sendN++;
      const c = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonceOf(n), additionalData: AAD }, send, enc.encode(text));
      return JSON.stringify({ jsonrpc: "2.0", method: "_webacp/e2e", params: { n, c: b64(c) } });
    },
    async open({ n, c }) {
      if (n !== recvN) throw new Error(`frame ${n} out of order (expected ${recvN})`);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonceOf(n), additionalData: AAD }, recv, unb64(c));
      recvN++;
      return dec.decode(plain);
    },
  };
}

/** A WebSocket to `url` that speaks end to end encrypted (§2.5), as every page must: on each "online" it
 * offers keys signed with `signingKey` and checks the device's answer against `devicePub`; listeners get
 * that "online" once the keys are agreed, then every message opened. `send` seals (and waits for the keys);
 * `sendPlain` sends as it is (for checking what the device does with it). In plaintext only the relay's
 * notices and the handshake are taken; `raw` lists every method as it came over the wire. */
export function sealedSocket(url, init, { signingKey, device, devicePub }) {
  const ws = new WebSocket(url, init);
  const listeners = { message: [], close: [] };
  const emit = (type, event) => { for (const f of listeners[type]) f(event); };
  let session = null, offer = null, chain = Promise.resolve(), sendChain = Promise.resolve();
  let release, ready = new Promise((r) => (release = r));
  const socket = {
    raw: [],
    get session() { return session; },
    get readyState() { return ws.readyState; },
    addEventListener(type, f) { listeners[type]?.push(f); },
    close: (...args) => ws.close(...args),
    sendPlain: (text) => ws.send(text),
    send(text) {
      sendChain = sendChain.then(() => ready).then(async () => ws.readyState === 1 && ws.send(await session.seal(text))).catch(() => {});
      return sendChain;
    },
  };
  ws.addEventListener("close", (e) => emit("close", { code: e.code, reason: e.reason }));
  ws.addEventListener("message", (e) => {
    chain = chain.then(async () => {
      const m = JSON.parse(e.data);
      socket.raw.push(m.method ?? "(response)");
      if (m.method === "_webacp/status" && m.params?.device === "online") {
        session = null;
        offer = await makeOffer(signingKey, device);
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_webacp/e2e/offer", params: offer.params }));
        socket.online = e.data;
        return;
      }
      if (m.method === "_webacp/status" && m.params?.device === "offline") {
        session = null;
        ready = new Promise((r) => (release = r));
      }
      if (m.method === "_webacp/e2e/accept" && offer) {
        session = await finishOffer(offer, m.params, device, devicePub);
        offer = null;
        release();
        emit("message", { data: socket.online });
        return;
      }
      if (m.method === "_webacp/e2e") {
        if (!session) return;
        emit("message", { data: await session.open(m.params) });
        return;
      }
      // In plaintext only the relay's notices and the device's refusal of the handshake.
      if (["_webacp/status", "_webacp/closed", "_webacp/e2e/refused"].includes(m.method)) emit("message", { data: e.data });
    }).catch((error) => {
      socket.error = String(error);
      ws.close();
    });
  });
  return socket;
}

export const results = { failures: 0 };
const shown = (extra) => (typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 900);
/** One PASS/FAIL line; `extra` is shown when the check fails. */
export const check = (ok, what, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${shown(extra)})` : ""}`);
  if (!ok) results.failures++;
};
/** The summary line, and the exit code. */
export function finish() {
  console.log(results.failures ? `\n${results.failures} FAILED` : "\nall passed");
  process.exit(results.failures ? 1 : 0);
}
