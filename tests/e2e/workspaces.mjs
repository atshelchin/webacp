// App workspaces end to end (docs/DESIGN.md §11): the app's folder, the
// rules every agent is told there, conversation records, another agent
// picking up the data, export and import. Needs Claude Code and Codex.
// node --experimental-strip-types tests/e2e/workspaces.mjs <webacp> <root> <web/src/lib/e2e.ts>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [bin, root, e2ePath] = process.argv.slice(2);
const E2E = await import(e2ePath);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
const ORIGIN = "https://notes.example";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

function newHome(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-ws-${name}-`));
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
const appsA = path.join(A.dir, "apps");
fs.writeFileSync(path.join(A.dir, "config.toml"), `apps_dir = ${JSON.stringify(appsA)}\n`);
fs.mkdirSync(path.join(root, "project"), { recursive: true });

const key = await newKey();
const pa = await pairWith(A, key);
const device = pa.status.device;
const upA = up(A);
check((await upA.ready) === true, "device is up");

// ---- The app's folder ----------------------------------------------------------
const page = await new Page(key, device, { devicePub: pa.status.devicePub, idBase: 100 }).open({ e2e: true });
let info = await within(page.request("_webacp/info"), 5000);
check(info?.result && info.result.workspace === null, "no folder before the app asks for one");
const ws1 = await within(page.request("_webacp/workspace"), 5000);
const dir = ws1?.result?.path;
check(ws1?.result?.created === true && dir === fs.realpathSync(path.join(appsA, "notes.example")), "_webacp/workspace makes the app's folder, named by its origin", dir);
check(["AGENTS.md", "CLAUDE.md", "data", "files", "migrations", "memory/INDEX.md", "memory/person.md", ".webacp/app.json"].every((f) => fs.existsSync(path.join(dir, f))), "with its skeleton, memory included");
const personBefore = fs.readFileSync(path.join(dir, "memory/person.md"), "utf8");
const ws2 = await within(page.request("_webacp/workspace"), 5000);
check(ws2?.result?.created === false && ws2.result.path === dir, "asking again gives the same folder");
info = await within(page.request("_webacp/info"), 5000);
check(info?.result?.workspace === dir, "_webacp/info shows it");

// Another app's folder is not this page's.
fs.mkdirSync(path.join(appsA, "other.example/.webacp"), { recursive: true });

// ---- Claude Code makes the data --------------------------------------------------
let init = await within(page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "claude" } } }), 180000);
check(init?.result?.protocolVersion === 1, "Claude Code starts");
const elsewhere = await within(page.request("session/new", { cwd: path.join(appsA, "other.example"), mcpServers: [] }), 10000);
check(elsewhere?.error?.code === -32001, "a session in another app's folder is refused", elsewhere?.error?.message);
const s1 = await within(page.request("session/new", { cwd: dir, mcpServers: [], configOptions: [{ configId: "mode", value: "bypassPermissions" }] }), 60000);
const session1 = s1?.result?.sessionId;
check(!!session1, "a session opens in the app's folder although it is not shared", s1?.error?.message);

const t1 = await within(page.request("session/prompt", { sessionId: session1, prompt: [{ type: "text", text:
  "First, quote the first sentence of the instructions you were given by the MCP server named webacp (exactly, in double quotes), or say NONE if there are none. " +
  "Then: this app keeps a reading list. I want to read 20 science fiction books this year, starting with Dune by Frank Herbert. " +
  "Make the list's storage following this folder's rules, add Dune, and show me the row you stored. Keep the answer short." }] }), 300000);
check(t1?.result?.stopReason === "end_turn", "the turn ends", t1?.result?.stopReason ?? JSON.stringify(t1?.error));
const said = page.text();
check(said.includes("data folder of the web app at https://notes.example"), "the agent was told the folder's rules (webacp MCP instructions, no page tools registered)", said.slice(0, 200));
const dbs = fs.readdirSync(path.join(dir, "data")).filter((f) => /\.(db|sqlite3?)$/.test(f));
check(dbs.length > 0, "the agent made a database in data/", dbs.join(","));
check(fs.readdirSync(path.join(dir, "migrations")).length > 0, "and a migration script", fs.readdirSync(path.join(dir, "migrations")).join(","));
const agentsMd = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
check(!agentsMd.includes("(none yet)") || /reading|book/i.test(agentsMd), "and described it in AGENTS.md");

// ---- The record -------------------------------------------------------------------
const listed = await within(page.request("_webacp/conversations"), 5000);
const conv = listed?.result?.conversations?.[0];
check(conv?.sessionId === session1 && conv.agent === "claude" && conv.title.startsWith("First, quote"), "_webacp/conversations lists it, with agent and title", JSON.stringify(conv));
const rec = await within(page.request("_webacp/conversations/read", { sessionId: session1 }), 5000);
const entries = rec?.result?.entries ?? [];
check(entries[0]?.from === "page" && entries[0]?.msg?.method === "session/prompt", "the record starts with the prompt", entries[0]?.msg?.params?.update?.sessionUpdate);
const last = entries.at(-1);
check(last?.from === "agent" && last?.msg?.result?.stopReason === "end_turn", "and ends with the turn's answer");
const chunks = entries.filter((e) => e.msg?.params?.update?.sessionUpdate === "agent_message_chunk");
const streamed = page.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").length;
check(chunks.length > 0 && chunks.length < streamed, "message chunks are joined", `${streamed} streamed → ${chunks.length} recorded`);
check(chunks.map((e) => e.msg.params.update.content.text).join("") === said, "without losing a character");
check(entries.some((e) => e.msg?.params?.update?.sessionUpdate === "tool_call"), "tool calls are recorded");
await within(page.request("_webacp/stop"), 5000);

// ---- Another agent picks it up --------------------------------------------------------
page.updates = [];
init = await within(page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "codex" } } }), 240000);
check(init?.result?.protocolVersion === 1, "Codex starts");
const s2 = await within(page.request("session/new", { cwd: dir, mcpServers: [], _meta: { webacp: { continues: session1 } } }), 60000);
const session2 = s2?.result?.sessionId;
check(!!session2, "a Codex session goes on from Claude Code's");
const t2 = await within(page.request("session/prompt", { sessionId: session2, prompt: [{ type: "text", text:
  "Without running any command or reading any file: what is my goal for this year, and what exactly did the stored row look like when it was shown to me? Two short lines." }] }), 300000);
check(t2?.result?.stopReason === "end_turn", "Codex's turn ends", t2?.result?.stopReason ?? JSON.stringify(t2?.error));
const codexSaid = page.text();
check(/20/.test(codexSaid) && /dune/i.test(codexSaid), "Codex knows the conversation so far, tool output included", codexSaid.slice(0, 400));
check(!page.updates.some((u) => u.sessionUpdate === "tool_call"), "without reading anything: the device handed it over", page.updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => u.title).join(" | "));
await within(page.request("_webacp/stop"), 5000);
const all = await within(page.request("_webacp/conversations"), 5000);
const thread = all?.result?.conversations;
check(thread?.length === 1 && thread[0].sessionId === session2 && thread[0].segments?.map((s) => s.sessionId).join() === `${session1},${session2}`, "one conversation, two sessions", JSON.stringify(thread?.map((c) => [c.sessionId, c.segments?.length])));
const rec2 = await within(page.request("_webacp/conversations/read", { sessionId: session2 }), 5000);
check(!JSON.stringify(rec2?.result).includes("earlier-conversation"), "the handover is not recorded again");

// ---- The memory ------------------------------------------------------------------------
// Claude Code's run ended: the device goes over its conversation in the background.
const goneOver = (session) => JSON.parse(fs.readFileSync(path.join(dir, ".webacp/conversations/index.json"), "utf8")).some((e) => e.sessionId === session && e.distilled > 0);
for (let i = 0; i < 90 && !goneOver(session1); i++) await sleep(4000);
check(goneOver(session1), "the record notes how far it was gone over");
const person = fs.readFileSync(path.join(dir, "memory/person.md"), "utf8");
check(person !== personBefore, "the conversation went into the app's memory");
check(/20|science fiction|sci-fi/i.test(person), "what the person aims for is in person.md", person.slice(0, 600));
check(fs.readdirSync(path.join(dir, "data")).filter((f) => /\.(db|sqlite3?)$/.test(f)).join() === dbs.join(), "the upkeep made no database");
// Codex's session gets its turn too (after it settles): let it finish before the export.
for (let i = 0; i < 90 && !goneOver(session2); i++) await sleep(4000);
check(goneOver(session2), "Codex's session is gone over too");
console.log("\n--- memory/ after both:\n" + fs.readdirSync(path.join(dir, "memory")).map((f) => `## ${f}\n${fs.readFileSync(path.join(dir, "memory", f), "utf8")}`).join("\n") + "---\n");
page.close();
await sleep(2500); // `status` is written every 2 s: export checks it

// ---- Export and import -------------------------------------------------------------------
const packed = path.join(A.dir, "notes.tar.gz");
const ex = cli(A, "export", ORIGIN, "-o", packed);
check(ex.status === 0 && fs.existsSync(packed), "webacp export packs the folder", ex.stderr.trim());
upA.kill("SIGINT");

const B = newHome("b");
const appsB = path.join(B.dir, "apps");
fs.writeFileSync(path.join(B.dir, "config.toml"), `apps_dir = ${JSON.stringify(appsB)}\n`);
const im = cli(B, "import", packed);
const moved = path.join(appsB, "notes.example");
check(im.status === 0 && fs.existsSync(path.join(moved, "data", dbs[0] ?? "x")), "webacp import puts it back under the same name", im.stderr.trim());
check(fs.readFileSync(path.join(moved, ".webacp/conversations", `${session1}.jsonl`), "utf8").length > 0, "with its conversations");
const again = cli(B, "import", packed);
check(again.status !== 0 && /--replace/.test(again.stderr), "importing over it needs --replace");
const replaced = cli(B, "import", packed, "--replace");
check(replaced.status === 0 && fs.readdirSync(appsB).some((n) => n.startsWith(".notes.example.before-import-")), "--replace keeps the old folder beside it");

// The new computer: pair the same origin with a new key, and the page finds its folder.
const key2 = await newKey();
const pb = await pairWith(B, key2);
const upB = up(B);
check((await upB.ready) === true, "the new computer is up");
const pageB = await new Page(key2, pb.status.device, { devicePub: pb.status.devicePub }).open();
const wsB = await within(pageB.request("_webacp/workspace"), 5000);
check(wsB?.result?.created === false && wsB.result.path === fs.realpathSync(moved), "after pairing again the app gets the imported folder");
const convB = await within(pageB.request("_webacp/conversations"), 5000);
check(convB?.result?.conversations?.[0]?.segments?.length === 2, "and its conversation");
pageB.close();
upB.kill("SIGINT");

for (const h of [A, B]) fs.rmSync(h.dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
