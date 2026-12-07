// M1 end-to-end: pairing, refusals, impersonation, revocation, device authority.
// node m1.mjs <webacp binary> <root>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [bin, root] = process.argv.slice(2);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
const ORIGIN = "https://app.example";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-m1-"));
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info" };
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${extra ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");

async function newKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const pub = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { pair, pub };
}
const sign = async (key, text) => b64(await crypto.subtle.sign("Ed25519", key.pair.privateKey, new TextEncoder().encode(text)));

async function startPairing(key, origin = ORIGIN) {
  const r = await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { Origin: origin, "content-type": "application/json" }, body: JSON.stringify({ key: key.pub, name: "Test App" }) });
  return r.json();
}
const status = async (code, key) => (await fetch(`${HTTP}/v1/pair/status?code=${code}&key=${key.pub}`)).json();
const cli = (...args) => spawnSync(bin, args, { env, encoding: "utf8", input: "" });

async function connect(key, device, { origin = ORIGIN, ts = Date.now(), sig } = {}) {
  sig ??= await sign(key, `webacp/connect/v1\n${device}\n${ts}`);
  const ws = new WebSocket(`${RELAY}/v1/connect?device=${device}&key=${key.pub}&ts=${ts}&sig=${sig}`, { headers: { Origin: origin } });
  const result = { ws, messages: [] };
  // The end of a connection: the relay's `_webacp/closed` notice (or, failing that, the close event).
  result.closed = new Promise((r) => {
    ws.addEventListener("close", (e) => r({ code: e.code, reason: e.reason, via: "event" }));
    ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.method === "_webacp/closed") r({ ...m.params, via: "notice" }); });
  });
  result.online = new Promise((r) => ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data); result.messages.push(m);
    if (m.method === "_webacp/status" && m.params.device === "online") r(true);
  }));
  return result;
}
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r("timeout"), ms))]);

// 1. Pair.
const key = await newKey();
const created = await startPairing(key);
check(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(created.code ?? ""), "relay hands out a pairing code", created.code);
check((await status(created.code, key)).status === "pending", "status is pending before approval");
const stranger = await newKey();
check((await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${stranger.pub}`)).status === 404, "another key cannot read the pairing status");
const info = await (await fetch(`${HTTP}/v1/pair/info?code=${created.code.toLowerCase()}`)).json();
check(info.origin === ORIGIN && info.name === "Test App", "device sees the origin and name (code typed in lower case)");
const noOrigin = await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: key.pub }) });
check(noOrigin.status === 400, "pairing without an Origin is refused");

const paired = cli("pair", created.code, "--relay", RELAY, "--yes");
check(paired.status === 0, "`webacp pair --yes` succeeds", paired.stderr.trim().split("\n").at(-1));
const approved = await status(created.code, key);
check(approved.status === "approved" && /^[a-z2-7]{24}$/.test(approved.device), "page learns the device id", approved.device);
const device = approved.device;
check(cli("pair", created.code, "--relay", RELAY, "--yes").status !== 0, "a used code cannot be used again");
const apps = cli("apps");
check(apps.stdout.includes(ORIGIN), "`webacp apps` lists the pairing");
const config = fs.readFileSync(path.join(home, "config.toml"), "utf8");
check(config.includes(RELAY), "pairing saved the relay in config.toml");
check((fs.statSync(path.join(home, "device.key")).mode & 0o777) === 0o600, "device.key is 0600");

// 2. Serve.
const up = spawn(bin, ["up", "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
await within(new Promise((r) => { const t = setInterval(() => { if (upLog.includes("connected to the relay")) { clearInterval(t); r(); } }, 100); }), 15000);
check(upLog.includes("connected to the relay"), "`webacp up` connects with its signed URL");

const good = await connect(key, device);
check((await within(good.online, 5000)) === true, "paired browser connects and sees the device online");
good.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "_webacp/info", params: {} }));
await new Promise((r) => setTimeout(r, 500));
const infoReply = good.messages.find((m) => m.id === 1);
check(infoReply?.result?.device === device, "_webacp/info answers through the paired channel");
check(infoReply?.result?.agents?.every((a) => a.deniedModes.length === 0), "no built-in agent denies a mode");

// 3. Refusals.
const wrongOrigin = await connect(key, device, { origin: "https://evil.example" });
check((await within(wrongOrigin.closed, 5000)).code === 4003, "same key from another website: 4003");
const unpaired = await connect(stranger, device);
check((await within(unpaired.closed, 5000)).code === 4003, "unpaired key: 4003");
const badSig = await connect(key, device, { sig: await sign(stranger, `webacp/connect/v1\n${device}\n${Date.now()}`) });
check((await within(badSig.closed, 5000)).code === 4001, "signature by another key: 4001");
const stale = await connect(key, device, { ts: Date.now() - 10 * 60 * 1000 });
check((await within(stale.closed, 5000)).code === 4002, "a ten-minute-old timestamp: 4002");

// 4. Impersonating the device.
const ts = Date.now();
const fakeSig = await sign(stranger, `webacp/device/v1\n${device}\n${ts}`);
const fake = spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "-H", "Upgrade: websocket", "-H", "Connection: Upgrade",
  `${HTTP}/v1/device?id=${device}&pub=${stranger.pub}&ts=${ts}&sig=${fakeSig}`], { encoding: "utf8" }).stdout;
check(fake === "401", "another key cannot connect as this device", fake);

// 5. The device decides: a pairing the relay knows but the device has forgotten.
const key2 = await newKey();
const c2 = await startPairing(key2);
check(cli("pair", c2.code, "--relay", RELAY, "--yes").status === 0, "second pairing");
const pairings = JSON.parse(fs.readFileSync(path.join(home, "pairings.json"), "utf8"));
fs.writeFileSync(path.join(home, "pairings.json"), JSON.stringify(pairings.filter((p) => p.key !== key2.pub)));
const forgotten = await connect(key2, device);
const closedByDevice = await within(forgotten.closed, 5000);
check(closedByDevice.code === 4004 && /not paired/.test(closedByDevice.reason), "device refuses a browser it has no pairing for", `${closedByDevice.code} ${closedByDevice.reason}`);

// 6. Revoke: the open page is cut off at once, and cannot come back.
const revoked = cli("revoke", ORIGIN);
check(revoked.status === 0, "`webacp revoke` succeeds", revoked.stderr.trim());
const cut = await within(good.closed, 5000);
check(cut.code === 4003, "the open page is disconnected on revoke", `${cut.code} ${cut.reason}`);
const again = await connect(key, device);
check((await within(again.closed, 5000)).code === 4003, "and cannot reconnect");

// 7. Installer templating.
const sh = await (await fetch(`${HTTP}/install.sh?pair=k7qm-2xpd`)).text();
check(sh.includes('PAIR="${WEBACP_PAIR:-K7QM-2XPD}"') && sh.includes(`RELAY="\${WEBACP_RELAY:-${RELAY}}"`) && sh.includes('REPO="${WEBACP_REPO:-local/webacp}"'), "install.sh carries the code, relay and repository");
const evil = await (await fetch(`${HTTP}/install.sh?pair=%22%3Brm%20-rf%20~%3B%22`)).text();
check(evil.includes('PAIR="${WEBACP_PAIR:-}"'), "a malformed code is left out of the script");
const ps1 = await (await fetch(`${HTTP}/install.ps1?pair=K7QM2XPD`)).text();
check(ps1.includes("'K7QM-2XPD'"), "install.ps1 carries the code");

up.kill("SIGINT");
fs.rmSync(home, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
