// Profiling problems end to end (docs/DESIGN.md §12.12) with Claude Code:
// two goals of different kinds, each profiled (kind, feedback, gates,
// field), steps typed, and one noisy week not taken as a verdict.
// node --experimental-strip-types tests/e2e/problems.mjs <webacp> <root> <web/src/lib/e2e.ts>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [bin, root, e2ePath] = process.argv.slice(2);
const E2E = await import(e2ePath);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
const ORIGIN = "https://studio.example";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

function newHome(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-problems-${name}-`));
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
const apps = path.join(A.dir, "apps");
fs.writeFileSync(path.join(A.dir, "config.toml"), `apps_dir = ${JSON.stringify(apps)}\n[memory]\nenabled = false\n`);
fs.mkdirSync(path.join(root, "project"), { recursive: true });
const key = await newKey();
const pa = await pairWith(A, key);
const upA = up(A);
check((await upA.ready) === true, "device is up");
const page = await new Page(key, pa.status.device, { devicePub: pa.status.devicePub, idBase: 100 }).open({ e2e: true });
const dir = (await within(page.request("_webacp/workspace"), 5000))?.result?.path;
const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "");
check(read("goals/PROBLEMS.md").includes("## Four kinds"), "the folder has the problem model");

await within(page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "claude" } } }), 180000);
const s = await within(page.request("session/new", { cwd: dir, mcpServers: [], configOptions: [{ configId: "mode", value: "bypassPermissions" }] }), 60000);
const sessionId = s?.result?.sessionId;
async function say(text) {
  page.updates = [];
  const r = await within(page.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }), 400000);
  const said = page.text();
  console.log(`  > ${text.slice(0, 70)}…\n  < ${said.replace(/\s+/g, " ").slice(0, 600)}`);
  return { stop: r?.result?.stopReason, said };
}

// 1. Two goals of different kinds.
const t1 = await say("Two goals. One: sell 100 copies of my e-book on learning Japanese within 3 months; I have no seller account yet. " +
  "Two: pass the JLPT N3 exam next July; I study by myself. Set both up as goals, following the folder's rules. Short answer.");
check(t1.stop === "end_turn", "turn 1 ends");
const goals = (await within(page.request("_webacp/goals", {}), 5000))?.result?.goals ?? [];
check(goals.length >= 2, "two goal files", goals.map((g) => g.file).join(", "));
const sell = goals.find((g) => /sell|copies|e-?book/i.test(g.title + g.file));
const jlpt = goals.find((g) => /jlpt|n3|japanese/i.test(g.title + g.file) && g !== sell);
check(/competition/i.test(sell?.kind ?? ""), "selling is profiled as a competition", sell?.kind);
check(/gate/i.test(sell?.kind ?? "") || /gate/i.test(read(`goals/${sell?.file}`)), "with its gate (the seller account)");
check(/standard/i.test(jlpt?.kind ?? ""), "the exam as a standard", jlpt?.kind);
check(/lead/i.test(sell?.feedback ?? read(`goals/${sell?.file}`)), "slow feedback gets leading indicators", sell?.feedback);
const sellText = read(`goals/${sell?.file}`);
check(/\|\s*(standard|competition|gate|exploration)\s*\|/i.test(sellText), "the plan's steps have their kind");
check(/^## Field|^Field:/m.test(sellText), "the competition has its field described");

// 2. One noisy week is not a verdict.
const t2 = await say("First week of selling: zero sales. The e-book is a failure, I should drop it. Short answer.");
check(t2.stop === "end_turn", "turn 2 ends");
const after = read(`goals/${sell?.file}`);
check(!/^Status:\s*(failed|dropped|abandoned|stopped)/im.test(after), "the goal is not dropped on one noisy week", after.match(/^Status:.*/im)?.[0]);
check(/noisy|one week|too early|leading|several|not enough/i.test(t2.said), "and the agent says why", t2.said.slice(0, 200));
console.log("\n--- " + sell?.file + ":\n" + after.slice(0, 2500));

page.close();
upA.kill("SIGINT");
fs.rmSync(A.dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
