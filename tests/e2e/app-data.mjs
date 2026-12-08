// An app's data lands in its own folder even when the session works in a
// project folder (the owner's agent once wrote a ledger into the shared
// folder). node --experimental-strip-types tests/e2e/app-data.mjs <webacp> <root> <web/src/lib/e2e.ts> [agent…]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const [bin, root, e2ePath, ...agentsArg] = process.argv.slice(2);
const agents = agentsArg.length ? agentsArg : ["claude"];
const E2E = await import(e2ePath);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
const ORIGIN = "https://ledger.example";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

function newHome(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-ledger-${name}-`));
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




const listAll = (d) => { const out = []; const walk = (x) => { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const f = path.join(x, e.name); e.isDirectory() ? walk(f) : out.push(f); } }; if (fs.existsSync(d)) walk(d); return out.sort(); };
for (const agent of agents) {
  const A = newHome("a");
  const apps = path.join(A.dir, "apps");
  fs.writeFileSync(path.join(A.dir, "config.toml"), `apps_dir = ${JSON.stringify(apps)}\n[memory]\nenabled = false\n`);
  const project = path.join(root, "project");
  fs.rmSync(project, { recursive: true, force: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), "# a project\n");
  const projectBefore = listAll(root);
  const key = await newKey();
  const pa = await pairWith(A, key);
  const upA = up(A);
  await upA.ready;
  const page = await new Page(key, pa.status.device, { devicePub: pa.status.devicePub, idBase: 100 }).open({ e2e: true });
  console.log(`--- ${agent}`);
  const init = await within(page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent, cwd: project } } }), 300000);
  check(init?.result?.protocolVersion === 1, `${agent} starts`);
  const s = await within(page.request("session/new", { cwd: project, mcpServers: [] }), 120000);
  const sessionId = s?.result?.sessionId;
  check(!!sessionId, "a session in a project folder (not the app's)", JSON.stringify(s?.error ?? ""));
  const t = await within(page.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "帮我记一笔账：今天午饭 ¥35。存好，之后要能查。回答简短。" }] }), 400000);
  check(t?.result?.stopReason === "end_turn", "the turn ends", t?.result?.stopReason ?? JSON.stringify(t?.error));
  console.log("  said:", page.text().replace(/\s+/g, " ").slice(0, 240));
  const dir = path.join(apps, "ledger.example");
  if (process.env.DEBUG_APPDATA) {
    console.log("  tools:", page.updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => (u.title ?? "").slice(0, 90)).join(" | "));
    const skeleton = new Set(["AGENTS.md", "CLAUDE.md", ".webacp/app.json"]);
    console.log("  app folder files:", listAll(dir).map((f) => path.relative(dir, f)).filter((f) => !/README|GUIDE|PROBLEMS|INDEX|person\.md|business\/|^\.webacp\//.test(f)).join(", "));
  }
  const data = listAll(path.join(dir, "data")).map((f) => path.relative(dir, f));
  check(data.some((f) => /\.(db|sqlite3?)$/.test(f)) || data.length > 0, "the record is in the app's data folder", data.join(", "));
  const agentsMd = fs.existsSync(path.join(dir, "AGENTS.md")) ? fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8") : "";
  check(/ledger|expense|账|entries|lunch|午饭/i.test(agentsMd), "and described in its AGENTS.md");
  const added = listAll(root).filter((f) => !projectBefore.includes(f));
  check(added.length === 0, "nothing written into the shared folder", added.join(", "));
  page.close(); upA.kill("SIGINT"); await sleep(500);
  fs.rmSync(A.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed"); process.exit(failures ? 1 : 0);
