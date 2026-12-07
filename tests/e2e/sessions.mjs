// M2 + M3 end to end: E2E encryption, resume with replay, agent limit, page
// tool cancel, status, require_e2e, several devices, program pairing.
// node --experimental-strip-types m3.mjs <webacp> <root> <web/src/lib/e2e.ts>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [bin, root, e2ePath] = process.argv.slice(2);
const E2E = await import(e2ePath);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
const ORIGIN = "https://app.example";
const project = `${root}/project`;
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

function newHome(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-m3-${name}-`));
  return { dir, env: { ...process.env, WEBACP_HOME: dir, RUST_LOG: "webacp=info" } };
}
const cli = (home, ...args) => spawnSync(bin, args, { env: home.env, encoding: "utf8", input: "" });
function up(home) {
  const p = spawn(bin, ["up", "--root", root], { env: home.env, stdio: ["ignore", "ignore", "pipe"] });
  p.log = ""; p.stderr.on("data", (d) => (p.log += d));
  p.ready = within(new Promise((r) => { const t = setInterval(() => { if (p.log.includes("connected to the relay")) { clearInterval(t); r(true); } }, 100); }), 20000);
  return p;
}
async function newKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  return { pair, pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}
const sign = async (key, text) => b64(await crypto.subtle.sign("Ed25519", key.pair.privateKey, new TextEncoder().encode(text)));
async function pairWith(home, key, { origin = ORIGIN, name = "Test App" } = {}) {
  const headers = { "content-type": "application/json" };
  if (origin) headers.Origin = origin;
  const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers, body: JSON.stringify({ key: key.pub, name }) })).json();
  const out = cli(home, "pair", created.code, "--relay", RELAY, "--yes");
  const status = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key.pub}`)).json();
  return { created, out, status };
}

class Page {
  constructor(key, device, { origin = ORIGIN, devicePub, idBase = 1 } = {}) {
    Object.assign(this, { key, device, origin, devicePub, nextId: idBase, pending: new Map(), raw: [], updates: [], other: [], chain: Promise.resolve(), session: null });
    this.onTool = null;
  }
  async open({ e2e = false } = {}) {
    const ts = Date.now();
    const sig = await sign(this.key, `webacp/connect/v1\n${this.device}\n${ts}`);
    const opts = this.origin ? { headers: { Origin: this.origin } } : undefined;
    this.ws = new WebSocket(`${RELAY}/v1/connect?device=${this.device}&key=${this.key.pub}&ts=${ts}&sig=${sig}`, opts);
    this.closed = new Promise((r) => {
      this.ws.addEventListener("close", (e) => r({ code: e.code, reason: e.reason }));
      this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.method === "_webacp/closed") r(m.params); });
    });
    let online; this.online = new Promise((r) => (online = r));
    let accepted; const accept = new Promise((r) => (accepted = r));
    this.ws.addEventListener("message", async (e) => {
      const m = JSON.parse(e.data);
      this.raw.push(m.method ?? "(response)");
      if (m.method === "_webacp/status") { if (m.params.device === "online") online(true); return; }
      if (m.method === "_webacp/e2e/accept") { accepted(m.params); return; }
      if (m.method === "_webacp/e2e") {
        let inner;
        try { inner = JSON.parse(await this.session.open(m.params)); } catch (err) { this.other.push({ e2eError: String(err) }); return; }
        return this.dispatch(inner);
      }
      this.dispatch(m);
    });
    await within(this.online, 8000);
    if (e2e) {
      const offer = await E2E.makeOffer(this.key.pair.privateKey, this.device);
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_webacp/e2e/offer", params: offer.params }));
      const acc = await within(accept, 5000);
      this.session = await E2E.finish(offer, acc, this.device, this.devicePub);
    }
    return this;
  }
  send(obj) {
    const text = JSON.stringify(obj);
    this.chain = this.chain.then(async () => this.ws.send(this.session ? await this.session.seal(text) : text));
    return this.chain;
  }
  sendPlain(obj) { this.ws.send(JSON.stringify(obj)); }
  request(method, params = {}) {
    const id = this.nextId++;
    const p = new Promise((resolve) => this.pending.set(id, resolve));
    this.send({ jsonrpc: "2.0", id, method, params });
    return p;
  }
  dispatch(m) {
    if (m.id !== undefined && !m.method) {
      const resolve = this.pending.get(m.id);
      if (resolve) { this.pending.delete(m.id); resolve(m); } else this.other.push(m);
      return;
    }
    if (m.method === "session/request_permission") {
      const allow = m.params.options.find((o) => o.kind === "allow_once") ?? m.params.options[0];
      this.send({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: allow.optionId } } });
      return;
    }
    if (m.method === "_webacp/tools/call") { this.onTool?.(m); return; }
    if (m.method === "session/update") { this.updates.push(m.params.update); return; }
    this.other.push(m);
  }
  text() { return this.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content?.text ?? "").join(""); }
  close() { this.ws.close(); }
}

const A = newHome("a");
const B = newHome("b");
fs.writeFileSync(path.join(A.dir, "config.toml"), "max_agents = 1\n");

// ---- Pairing: device key and check code reach the page ----------------------
const key = await newKey();
const pa = await pairWith(A, key);
const device = pa.status.device;
check(pa.status.status === "approved" && typeof pa.status.devicePub === "string", "approval carries the device's public key");
check(typeof pa.status.deviceName === "string" && pa.status.deviceName.length > 0, "and its name", pa.status.deviceName);
check((await E2E.deviceIdOf(pa.status.devicePub)) === device, "the page can check the key against the device id");
const printed = /Check code: (\d{3} \d{3})/.exec(pa.out.stderr)?.[1];
const computed = await E2E.checkCode(key.pub, pa.status.devicePub);
check(printed && printed === computed, "the terminal's check code equals the page's", `${printed} / ${computed}`);

const upA = up(A);
check((await upA.ready) === true, "device A is up");

// ---- E2E ---------------------------------------------------------------------
const p1 = await new Page(key, device, { devicePub: pa.status.devicePub, idBase: 1000 }).open({ e2e: true });
check(p1.session !== null, "end-to-end handshake completes");
const info = await within(p1.request("_webacp/info"), 5000);
check(info?.result?.device === device && info.result.name === pa.status.deviceName, "an encrypted request gets an encrypted answer");
const afterAccept = p1.raw.slice(p1.raw.indexOf("_webacp/e2e/accept") + 1);
check(afterAccept.length > 0 && afterAccept.every((m) => m === "_webacp/e2e"), "after the handshake the relay carries only _webacp/e2e frames", afterAccept.join(","));
p1.sendPlain({ jsonrpc: "2.0", id: 1999, method: "_webacp/info" });
await sleep(800);
check(!p1.other.some((m) => m.id === 1999) && !p1.pending.has(1999), "plaintext on an encrypted channel is dropped");

// ---- An encrypted agent session ---------------------------------------------
const init = await within(p1.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "claude" } } }), 120000);
check(init?.result?.protocolVersion === 1, "initialize (encrypted) starts Claude Code");
const s1 = await within(p1.request("session/new", { cwd: project, mcpServers: [] }), 60000);
const sessionId = s1?.result?.sessionId;
check(!!sessionId, "session/new (encrypted)");
const r1 = await within(p1.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Reply with exactly the word: marmalade" }] }), 120000);
check(r1?.result?.stopReason === "end_turn" && /marmalade/i.test(p1.text()), "a prompt round trip, encrypted", p1.text().trim().slice(0, 40));

// ---- Agent limit (max_agents = 1) -------------------------------------------
const p2 = await new Page(key, device, { idBase: 2000 }).open();
const second = await within(p2.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "claude" } } }), 10000);
check(second?.error?.code === -32002 && /limit/.test(second.error.message), "a second agent is refused at the limit", second?.error?.message);

// ---- Status ------------------------------------------------------------------
await sleep(2500);
const st = cli(A, "status").stdout;
check(/running\s+yes/.test(st) && st.includes(`page      ${ORIGIN}  running claude`), "`webacp status` shows the page and its agent");
p2.close();

// ---- Resume, with what was said meanwhile -------------------------------------
p1.updates = [];
const longTurn = p1.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Count from 1 to 40, one number per line, nothing else." }] });
const turnId = p1.nextId - 1;
while (!p1.updates.some((u) => u.sessionUpdate === "agent_message_chunk")) await sleep(50);
p1.close();
await sleep(2000);
const p3 = await new Page(key, device, { devicePub: pa.status.devicePub, idBase: 3000 }).open({ e2e: true });
const info3 = await within(p3.request("_webacp/info"), 5000);
const parked = info3?.result?.parked ?? [];
check(parked.length === 1 && parked[0].sessions.includes(sessionId), "the run waits for its page, listed in _webacp/info", JSON.stringify(parked[0] ?? {}));
const resumed = await within(p3.request("_webacp/resume", {}), 10000);
check(resumed?.result?.run?.sessions?.includes(sessionId) && resumed.result.initialize?.protocolVersion === 1, "_webacp/resume hands back the run and its initialize answer", `buffered ${resumed?.result?.buffered}`);
await within(new Promise((r) => { const t = setInterval(() => { if (p3.other.some((m) => m.id === turnId)) { clearInterval(t); r(); } }, 100); }), 120000);
const oldAnswer = p3.other.find((m) => m.id === turnId);
check(oldAnswer?.result?.stopReason === "end_turn", "the answer to the prompt sent before the page left arrives after resume");
check(/40/.test(p3.text()), "with the text the agent wrote meanwhile", `${p3.text().length} chars`);
p3.updates = [];
const r3 = await within(p3.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "What single word did I ask you to reply with at the start? Answer with that word only." }] }), 120000);
check(r3?.result?.stopReason === "end_turn" && /marmalade/i.test(p3.text()), "the resumed session remembers the conversation", p3.text().trim().slice(0, 40));

// ---- Page tool cancelled by the agent ------------------------------------------
const reg = await within(p3.request("_webacp/tools/register", { tools: [{ name: "slow_lookup", description: "Looks something up. Takes several minutes.", inputSchema: { type: "object", properties: {} } }] }), 5000);
check(reg?.result?.registered === 1, "tools registered after resume");
const s2 = await within(p3.request("session/new", { cwd: project, mcpServers: [] }), 60000);
let called; const calledP = new Promise((r) => (called = r));
p3.onTool = (m) => called(m);
const toolTurn = p3.request("session/prompt", { sessionId: s2.result.sessionId, prompt: [{ type: "text", text: "Call the slow_lookup tool now." }] });
const call = await within(calledP, 90000);
check(call !== "timeout", "the agent calls the page tool");
p3.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: s2.result.sessionId } });
const cancelNote = await within(new Promise((r) => { const t = setInterval(() => { const n = p3.other.find((m) => m.method === "_webacp/tools/cancel"); if (n) { clearInterval(t); r(n); } }, 100); }), 30000);
check(cancelNote !== "timeout" && cancelNote.params.id === call.id, "session/cancel reaches the page as _webacp/tools/cancel", cancelNote === "timeout" ? "no notice" : cancelNote.params.id);
const toolTurnEnd = await within(toolTurn, 30000);
check(toolTurnEnd?.result?.stopReason === "cancelled", "and the turn ends cancelled", toolTurnEnd?.result?.stopReason);
p3.close();
await sleep(500);

// ---- Several devices for one page ---------------------------------------------
const pb = await pairWith(B, key);
check(pb.status.status === "approved" && pb.status.device !== device, "the same page key pairs a second device");
const upB = up(B);
await upB.ready;
async function presence(k, dev) {
  const ts = Date.now();
  const sig = await sign(k, `webacp/connect/v1\n${dev}\n${ts}`);
  const r = await fetch(`${HTTP}/v1/presence?device=${dev}&key=${k.pub}&ts=${ts}&sig=${sig}`);
  return { status: r.status, body: await r.json() };
}
check((await presence(key, device)).body.online === true && (await presence(key, pb.status.device)).body.online === true, "presence: both devices online");
upB.kill("SIGINT");
await sleep(1500);
check((await presence(key, pb.status.device)).body.online === false, "presence: device B offline after it stops");
check((await presence(await newKey(), device)).status === 403, "presence refuses an unpaired key");
const pB = await new Page(key, pb.status.device, { idBase: 4000 });
pB.ws = null;

// ---- A program (an app's server) pairs and connects without an Origin -----------
const bot = await newKey();
const botInfoCode = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: bot.pub, name: "build-bot" }) })).json();
const botInfo = await (await fetch(`${HTTP}/v1/pair/info?code=${botInfoCode.code}`)).json();
check(botInfo.kind === "program" && botInfo.origin === null, "a pairing without Origin is a program's", JSON.stringify(botInfo));
const noName = await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: bot.pub }) });
check(noName.status === 400, "a program must give a name");
const botPaired = cli(A, "pair", botInfoCode.code, "--relay", RELAY, "--yes");
check(botPaired.status === 0 && /PROGRAM/.test(botPaired.stderr), "the device says plainly it is a program");
const botPage = await new Page(bot, device, { origin: null, idBase: 5000 }).open();
const botInfo2 = await within(botPage.request("_webacp/info"), 5000);
check(botInfo2?.result?.device === device, "the program connects without an Origin");
const botAsPage = await new Page(bot, device, { origin: ORIGIN, idBase: 6000 }).open().catch(() => null);
check((await within(botAsPage.closed, 5000)).code === 4003, "the program's key is refused from a web page");
check(cli(A, "apps").stdout.includes('program "build-bot"'), "`webacp apps` lists it as a program");
check(cli(A, "revoke", "build-bot").status === 0 && (await within(botPage.closed, 5000)).code === 4003, "revoke by name cuts the program off");

// ---- require_e2e ------------------------------------------------------------------
upA.kill("SIGINT");
await sleep(6000); // the parked run ends with the process
fs.writeFileSync(path.join(A.dir, "config.toml"), fs.readFileSync(path.join(A.dir, "config.toml"), "utf8") + "require_e2e = true\n");
const upA2 = up(A);
await upA2.ready;
const plain = await new Page(key, device, { idBase: 7000 }).open();
const refused = await within(plain.request("_webacp/info"), 5000);
check(refused?.error?.code === -32004, "require_e2e: a plaintext request is refused", refused?.error?.message);
plain.close();
const enc = await new Page(key, device, { devicePub: pa.status.devicePub, idBase: 8000 }).open({ e2e: true });
check((await within(enc.request("_webacp/info"), 5000))?.result?.device === device, "require_e2e: an encrypted page works");
enc.close();

upA2.kill("SIGINT");
await sleep(500);
for (const h of [A, B]) fs.rmSync(h.dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
