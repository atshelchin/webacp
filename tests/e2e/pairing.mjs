// M1 end-to-end: pairing with the check (commit, then reveal), refusals, impersonation, revocation, device
// authority, every page end-to-end encrypted.
// node tests/e2e/pairing.mjs <webacp binary> <root>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RELAY, HTTP, b64, sleep, within, check, sign, newKey, finish, pairDevice, requestCode, pageSide, commitment, checkCode, deviceIdOf, sealedSocket } from "./lib.mjs";

const [bin, root] = process.argv.slice(2);
const ORIGIN = "https://app.example";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-m1-"));
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info" };


const status = async (code, key) => (await fetch(`${HTTP}/v1/pair/status?code=${code}&key=${key.pub}`)).json();
const cli = (...args) => spawnSync(bin, args, { env, encoding: "utf8", input: "" });
const post = (p, body) => fetch(`${HTTP}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** A page's connection, end-to-end encrypted (`devicePub`), or in the clear (`plain`, what a page of 0.10.4 did). */
async function connect(key, device, { origin = ORIGIN, ts = Date.now(), sig, devicePub, plain = false } = {}) {
  sig ??= await sign(key, `webacp/connect/v1\n${device}\n${ts}`);
  const url = `${RELAY}/v1/connect?device=${device}&key=${key.pub}&ts=${ts}&sig=${sig}`;
  const ws = plain ? new WebSocket(url, { headers: { Origin: origin } }) : sealedSocket(url, { headers: { Origin: origin } }, { signingKey: key.pair.privateKey, device, devicePub: devicePub ?? DEVICE_PUB });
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

// 1. Pair, with the check: the page commits to a nonce, the device answers with its own, the page reveals.
const key = await newKey();
const created = await requestCode(key.pub, ORIGIN);
check(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(created.code ?? ""), "relay hands out a pairing code", created.code);
check((await status(created.code, key)).status === "pending", "status is pending before approval");
const stranger = await newKey();
check((await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${stranger.pub}`)).status === 404, "another key cannot read the pairing status");
const info = await (await fetch(`${HTTP}/v1/pair/info?code=${created.code.toLowerCase()}`)).json();
check(info.origin === ORIGIN && info.name === "Test App", "device sees the origin and name (code typed in lower case)");
check(info.key === key.pub && info.commit === (await commitment(key.pub, created.nonce)) && info.nonce === null, "and the page key and commitment, not the nonce", JSON.stringify(info));
const early = await post("/v1/pair/reveal", { code: created.code, key: key.pub, nonce: created.nonce });
check(early.status === 409, "the page cannot reveal before the device answered", early.status);
const noOrigin = await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: key.pub }) });
check(noOrigin.status === 400, "pairing without an Origin is refused");

const child = spawn(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, stdio: ["ignore", "pipe", "pipe"] });
let pairOut = ""; child.stderr.on("data", (d) => (pairOut += d));
let exited = false; const pairExit = new Promise((r) => child.on("close", (c) => ((exited = true), r(c))));
// A wrong nonce, as a relay that swapped the page's key would need: refused, the right one still works.
for (let i = 0; i < 100 && (await status(created.code, key)).status !== "check"; i++) await sleep(100);
const wrong = await post("/v1/pair/reveal", { code: created.code, key: key.pub, nonce: b64(crypto.getRandomValues(new Uint8Array(32))) });
check(wrong.status === 400, "a nonce that does not open the commitment is refused", wrong.status);
const side = await pageSide(created, () => exited);
check((await pairExit) === 0, "`webacp pair --yes` succeeds", pairOut.trim().split("\n").at(-1));
const approved = side.status;
check(approved.status === "approved" && /^[a-z2-7]{24}$/.test(approved.device), "page learns the device id", approved.device);
check(side.check?.devicePub === approved.devicePub && (await deviceIdOf(approved.devicePub)) === approved.device, "the key it checked is the key approved, and the device id's own");
const printed = /Check code\s+(\d{3} \d{3})/.exec(pairOut.replace(/\x1b\[[0-9;]*m/g, ""))?.[1];
check(printed && printed === side.check?.code, "the terminal shows the six digits the page shows", `${printed} / ${side.check?.code}`);
const device = approved.device;
const DEVICE_PUB = approved.devicePub;
check(cli("pair", created.code, "--relay", RELAY, "--yes").status !== 0, "a used code cannot be used again");

// A page without the check (0.10.4): the device refuses it with a reason, and says why.
const oldPage = await newKey();
const oldCode = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { Origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ key: oldPage.pub, name: "Old App" }) })).json();
const refusedOld = cli("pair", oldCode.code, "--relay", RELAY, "--yes");
check(refusedOld.status !== 0 && /old check code/.test(refusedOld.stderr), "a page without the check is refused, saying why", refusedOld.stderr.trim().split("\n").slice(-2).join(" "));
check((await status(oldCode.code, oldPage)).reason === "page_outdated", "and the page reads the reason", JSON.stringify(await status(oldCode.code, oldPage)));
// A device without the check (0.10.4): it approves without answering; the relay refuses with a reason the page reads.
const oldDevice = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const oldPub = b64(await crypto.subtle.exportKey("raw", oldDevice.publicKey));
const oldId = await deviceIdOf(oldPub);
const newPage = await newKey();
const forOld = await requestCode(newPage.pub, ORIGIN);
const ts0 = Date.now();
const approveSig = b64(await crypto.subtle.sign("Ed25519", oldDevice.privateKey, new TextEncoder().encode(`webacp/approve/v1\n${forOld.code.replace("-", "")}\n${oldId}\n${ts0}`)));
const oldApprove = await post("/v1/pair/approve", { code: forOld.code, device: oldId, pub: oldPub, name: "old-mac", ts: ts0, sig: approveSig });
const oldBody = await oldApprove.json();
check(oldApprove.status === 409 && /webacp update/.test(oldBody.error), "a device without the check cannot approve, and is told to update", `${oldApprove.status} ${oldBody.error}`);
check((await status(forOld.code, newPage)).reason === "device_outdated", "the page reads that the device is older", JSON.stringify(await status(forOld.code, newPage)));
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
check((await within(good.online, 5000)) === true, "paired browser connects, agrees on keys, and sees the device online");
good.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "_webacp/info", params: {} }));
await new Promise((r) => setTimeout(r, 500));
const infoReply = good.messages.find((m) => m.id === 1);
check(infoReply?.result?.device === device, "_webacp/info answers through the paired, encrypted channel");
check(good.ws.raw.slice(good.ws.raw.indexOf("_webacp/e2e/accept") + 1).every((m) => m === "_webacp/e2e"), "after the handshake the relay carries only _webacp/e2e frames", good.ws.raw.join(","));
check(infoReply?.result?.agents?.every((a) => a.deniedModes.length === 0), "no built-in agent denies a mode");
// A page in the clear, with a paired key (a page of 0.10.4, or a relay that knows the key): -32004, said why.
const clear = await connect(key, device, { plain: true });
await within(clear.online, 5000);
clear.ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "_webacp/info", params: {} }));
await sleep(500);
const refusedClear = clear.messages.find((m) => m.id === 2);
check(refusedClear?.error?.code === -32004 && /only end-to-end encrypted/.test(refusedClear.error.message), "a page in the clear is refused (-32004), with a reason", JSON.stringify(refusedClear));
clear.ws.close();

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
check((await pairDevice({ bin, env, key: key2, origin: ORIGIN })).out.status === 0, "second pairing");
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
finish();
