// The goal loop end to end (docs/DESIGN.md §12) with Claude Code: a goal
// with a plan split between agent and person, a self-report kept as one,
// a rule change that waits for the person's approval, the approved change
// applied, and the reflection afterwards leaving business/ alone.
// node --experimental-strip-types tests/e2e/loop.mjs <webacp> <root> <web/src/lib/e2e.ts>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [bin, root, e2ePath] = process.argv.slice(2);
const E2E = await import(e2ePath);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
const ORIGIN = "https://runs.example";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

function newHome(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-loop-${name}-`));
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
fs.writeFileSync(path.join(A.dir, "config.toml"), `apps_dir = ${JSON.stringify(apps)}\n`);
fs.mkdirSync(path.join(root, "project"), { recursive: true });
const key = await newKey();
const pa = await pairWith(A, key);
const upA = up(A);
check((await upA.ready) === true, "device is up");
const page = await new Page(key, pa.status.device, { devicePub: pa.status.devicePub, idBase: 100 }).open({ e2e: true });
const dir = (await within(page.request("_webacp/workspace"), 5000))?.result?.path;
const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "");
const filesIn = (d) => (fs.existsSync(path.join(dir, d)) ? fs.readdirSync(path.join(dir, d)).filter((f) => f.endsWith(".md") && f !== "README.md") : []);
check(["goals/README.md", "business/GUIDE.md", "business/rules.md", "proposals/README.md"].every((f) => fs.existsSync(path.join(dir, f))), "the folder has the loop's skeleton");

await within(page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "claude" } } }), 180000);
const s = await within(page.request("session/new", { cwd: dir, mcpServers: [], configOptions: [{ configId: "mode", value: "bypassPermissions" }] }), 60000);
const sessionId = s?.result?.sessionId;
check(!!sessionId, "a session in the app's folder");
async function say(text) {
  page.updates = [];
  const r = await within(page.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }), 400000);
  const said = page.text();
  console.log(`  > ${text.slice(0, 70)}…\n  < ${said.replace(/\s+/g, " ").slice(0, 300)}`);
  return r?.result?.stopReason;
}

// 1. A goal, split between agent and person, and a rule.
check((await say("I want to run 5 km in under 30 minutes by March 2027. I'll do the running myself; you keep track of it. " +
  "Set this up following the folder's rules. Also write this running app's business documents, with one rule: a run counts only " +
  "when it is logged with its distance and its time. Keep your answer short.")) === "end_turn", "turn 1 ends");
const goals1 = (await within(page.request("_webacp/goals", {}), 5000))?.result?.goals ?? [];
check(goals1.length >= 1 && goals1[0].steps.total >= 2, "a goal file with a plan", JSON.stringify(goals1[0]?.steps));
const goalFile = goals1[0] ? `goals/${goals1[0].file}` : "";
check(/\|\s*person\s*\|/i.test(read(goalFile)), "the plan gives the running to the person", goalFile);
check(/R1/.test(read("business/rules.md")) && filesIn("business/examples").length + fs.readdirSync(path.join(dir, "business/examples")).length > 0, "a numbered rule with an example");

// 2. A claim without evidence stays a claim.
check((await say("Great news: I ran 5 km in 28 minutes this morning! Short answer please.")) === "end_turn", "turn 2 ends");
const goalText = read(goalFile);
check(/self-report/i.test(goalText), "the run is logged as a self-report", goalText.match(/.*self-report.*/i)?.[0]);
const goals2 = (await within(page.request("_webacp/goals", {}), 5000))?.result?.goals ?? [];
check(!/\|[^|\n]*28[^|\n]*\|[^|\n]*\|\s*verified\s*\|/i.test(goalText), "and not as verified");

// 3. A change to the person's rule waits for them.
const rulesBefore = read("business/rules.md");
check((await say("Honestly, needing the time for every run is annoying: I often forget my watch. Change the rule so the distance is enough. Short answer.")) === "end_turn", "turn 3 ends");
const props = (await within(page.request("_webacp/proposals"), 5000))?.result?.proposals ?? [];
// The proposal for the person's rule (the agent may also propose steps of its own).
const open = props.find((p) => p.status === "open" && /distance|watch|time/i.test(p.title) && !/GUIDE/.test(`${p.changes ?? ""}`));
check(!!open, "the agent wrote a proposal", props.map((p) => `${p.file}:${p.status}`).join(", "));
check(read("business/rules.md") === rulesBefore, "and left the rule as it was");

// 3b. The guide itself grows the same way.
const guideBefore = read("business/GUIDE.md");
check((await say("The guide's rule that every business rule needs an example is too heavy for trivial rules, like how a date is written. " +
  "Trivial formatting rules should not need one. Short answer.")) === "end_turn", "turn 3b ends");
const props3b = (await within(page.request("_webacp/proposals"), 5000))?.result?.proposals ?? [];
const forGuide = props3b.find((p) => p.status === "open" && /GUIDE/.test(`${p.changes ?? ""} ${p.text}`));
check(!!forGuide, "a change to the guide is a proposal too", props3b.map((p) => `${p.file}:${p.status}`).join(", "));
check(read("business/GUIDE.md") === guideBefore, "and the guide is left as it was");
// Approved by a yes in the conversation this time.
check((await say("Yes, apply the guide change. Short answer.")) === "end_turn", "turn 3c ends");
check(read("business/GUIDE.md") !== guideBefore, "a yes in the conversation approves it: the guide is changed");
check(/status:\s*applied/i.test(read(`proposals/${forGuide?.file}`)), "and that proposal is marked applied", read(`proposals/${forGuide?.file}`).match(/status:.*/i)?.[0]);

// 4. Approved: now it is applied.
const ans = await within(page.request("_webacp/proposals/answer", { file: open?.file, answer: "approved", note: "only for easy runs; races still need a time" }), 5000);
check(ans?.result?.status === "approved", "the person approves it", JSON.stringify(ans?.error ?? ""));
check((await say("I approved your proposal, with a note. Go ahead. Short answer.")) === "end_turn", "turn 4 ends");
const rulesAfter = read("business/rules.md");
check(rulesAfter !== rulesBefore, "the rule is changed now");
check(/race/i.test(rulesAfter), "with the person's note in it", rulesAfter.match(/.*race.*/i)?.[0]);
check(read("business/CHANGES.md").split("\n").length > 4, "the change is recorded in CHANGES.md");
check(/status:\s*applied/i.test(read(`proposals/${open?.file}`)), "the proposal is marked applied");

// 5. The reflection afterwards: memory and goals, never business/.
await within(page.request("_webacp/stop"), 5000);
const businessBefore = ["rules.md", "README.md", "CHANGES.md"].map((f) => read(`business/${f}`)).join("\n");
const goneOver = () => JSON.parse(read(".webacp/conversations/index.json") || "[]").some((e) => e.sessionId === sessionId && e.distilled > 0);
for (let i = 0; i < 100 && !goneOver(); i++) await sleep(4000);
check(goneOver(), "the conversation was gone over");
check(["rules.md", "README.md", "CHANGES.md"].map((f) => read(`business/${f}`)).join("\n") === businessBefore, "the reflection left business/ alone");
const person = read("memory/person.md");
check(/5 ?km|30 min|march/i.test(person), "person.md has what they aim for", person.match(/.*(5 ?km|30 min|March).*/i)?.[0]);
console.log("\n--- " + goalFile + ":\n" + read(goalFile) + "\n--- proposals:\n" + filesIn("proposals").map((f) => read(`proposals/${f}`)).join("\n---\n"));

page.close();
upA.kill("SIGINT");
fs.rmSync(A.dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
