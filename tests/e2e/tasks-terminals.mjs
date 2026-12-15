// Scheduled tasks beside several pages on one agent (docs/PROTOCOL.md §3.13, §3.14): while a task runs and when it
// ends, every connected page of the app is told (the one that started an agent, the one attached to it, one on no
// agent); nobody attaches to the task's own run; a page that watches the conversations hears of the task's; a page
// that left the agent but stays connected is still told. A fake agent (fake-agent.mjs): no quota spent.
// node tests/e2e/tasks-terminals.mjs <webacp> <root>      (WEBACP_E2E_RELAY: the local relay, default ws://127.0.0.1:8787)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, root] = process.argv.slice(2);
const RELAY = process.env.WEBACP_E2E_RELAY ?? "ws://127.0.0.1:8787";
const HTTP = RELAY.replace(/^ws/, "http");
const ORIGIN = "https://cards.example";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);
const str = JSON.stringify;

const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-tasks-terminals-"));
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");
fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(path.join(home, "apps"))}
[memory]
enabled = false
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(path.join(home, "agent.jsonl"))} }
`);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info" };

// A browser of the app: its key, paired.
async function newBrowser() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const key = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const headers = { "content-type": "application/json", Origin: ORIGIN };
  const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers, body: str({ key, name: "Test App" }) })).json();
  spawnSync(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, encoding: "utf8", input: "" });
  const { device } = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key}`)).json();
  return { pair, key, device };
}

// A page of that browser: one connection. `next(method, wanted)`: the next notification of that kind `wanted` takes,
// those that came before it was asked for included.
async function open(browser) {
  const page = { nextId: 1, pending: new Map(), got: [], waiters: [] };
  const ts = Date.now();
  const sig = b64(await crypto.subtle.sign("Ed25519", browser.pair.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${browser.device}\n${ts}`)));
  page.ws = new WebSocket(`${RELAY}/v1/connect?device=${browser.device}&key=${browser.key}&ts=${ts}&sig=${sig}`, { headers: { Origin: ORIGIN } });
  await within(new Promise((online) => page.ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status") { if (m.params.device === "online") online(); return; }
    if (m.id !== undefined && !m.method) return page.pending.get(m.id)?.(m);
    if (!m.method) return;
    page.got.push(m);
    page.waiters = page.waiters.filter((w) => !w());
  })), 8000);
  page.request = (method, params = {}) => {
    const id = page.nextId++;
    const answer = new Promise((r) => page.pending.set(id, r));
    page.ws.send(str({ jsonrpc: "2.0", id, method, params }));
    return within(answer, 20000);
  };
  page.next = (method, wanted, ms = 30000) => within(new Promise((r) => {
    const look = () => {
      const at = page.got.findIndex((m) => m.method === method && wanted(m.params));
      if (at < 0) return false;
      r(page.got.splice(at, 1)[0].params);
      return true;
    };
    if (!look()) page.waiters.push(look);
  }), ms);
  return page;
}

const [deskBrowser, phoneBrowser] = [await newBrowser(), await newBrowser()];
const up = spawn(bin, ["up", "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
check(upLog.includes("connected to the relay"), "device is up", upLog);

try {
  // The desk's page starts an agent and a session; the phone's page attaches to it; a third page watches the
  // conversations and is on no agent.
  const desk = await open(deskBrowser);
  const dir = (await desk.request("_webacp/workspace"))?.result?.path;
  await desk.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake" } } });
  const own = (await desk.request("session/new", { cwd: dir, mcpServers: [] }))?.result?.sessionId;
  const phone = await open(phoneBrowser);
  let r = await phone.request("_webacp/attach", { sessionId: own, label: "phone" });
  check(typeof own === "string" && r?.result?.terminal === 2, "a second page is attached to the first page's agent", str(r));
  const watcher = await open(deskBrowser);
  r = await watcher.request("_webacp/conversations", { watch: true });
  check(Array.isArray(r?.result?.conversations), "a third page watches the app's conversations", str(r));
  const pages = [["the page that started the agent", desk], ["the page attached to it", phone], ["the page on no agent", watcher]];

  // A task that takes a few seconds, started from the attached page.
  const task = { id: "slow-review", title: "Slow review", prompt: "SLOW: prepare today's review list.", schedule: { kind: "interval", minutes: 60 }, agent: "fake" };
  r = await desk.request("_webacp/tasks/put", task);
  check(r?.result?.task?.id === "slow-review", "a task is put", str(r));
  r = await phone.request("_webacp/tasks/run", { id: "slow-review" });
  check(r?.result?.started === true, "and run from the attached page", str(r));
  for (const [who, page] of pages) {
    const told = await page.next("_webacp/tasks/changed", (p) => p.task?.running === true);
    check(told?.id === "slow-review", `it runs: ${who} is told`, str(told));
  }
  const began = await watcher.next("_webacp/conversations/changed", (p) => p.sessions?.some((s) => s.sessionId !== own && s.what.includes("prompt")));
  const run = began?.sessions?.find((s) => s.sessionId !== own)?.sessionId;
  check(typeof run === "string", "the watching page hears of the task's conversation", str(began));

  // While it runs: it is the device's own run.
  r = await watcher.request("_webacp/attach", { sessionId: run });
  check(r?.error?.code === -32002, "nobody attaches to the task's run", str(r));
  r = await watcher.request("_webacp/info");
  check(r?.result?.running === null && r.result.parked?.length === 0 && r.result.limits?.runningAgents === 2, "it is no page's running or parked agent; it counts as one running agent", str({ running: r?.result?.running, parked: r?.result?.parked, limits: r?.result?.limits }));
  r = await desk.request("_webacp/info");
  check(str(r?.result?.running?.sessions) === str([own]), "the first page's own agent is as before", str(r?.result?.running));
  // A voice call (§3.8.1) is made on the agent a page is on: not on the task's run; on its own agent it gets as far
  // as this computer having no speech installed.
  r = await watcher.request("_webacp/voice/call", { sessionId: run });
  check(r?.error?.code === -32002, "no voice call on the task's run", str(r));
  r = await desk.request("_webacp/voice/call", { sessionId: own });
  check(r?.error?.code === -32002 && /speech/i.test(r.error.message) && (await desk.request("_webacp/info"))?.result?.speech?.call?.rate === 16000, "a call on the page's own agent needs only speech installed here", str(r));
  r = await watcher.request("_webacp/tasks");
  check(r?.result?.tasks?.[0]?.running === true, "the task is seen running", str(r?.result?.tasks?.[0]));
  r = await watcher.request("_webacp/conversations/read", { sessionId: run });
  const asked = r?.result?.entries?.[0]?.msg?.params?.prompt;
  check(asked?.[0]?._meta?.webacp?.context === true && asked[0].text.startsWith("<webacp-task>") && asked[1]?.text === task.prompt, "its record is read meanwhile: the device's words marked as context, then the task's prompt", str(asked));

  // It ends.
  for (const [who, page] of pages) {
    const told = await page.next("_webacp/tasks/changed", (p) => p.task?.last && p.task.running === false);
    check(told?.task?.last?.status === "needs_you" && told.task.last.sessionId === run, `it ends: ${who} is told how`, str(told?.task?.last));
  }
  const went = await watcher.next("_webacp/conversations/changed", (p) => p.sessions?.some((s) => s.sessionId === run && s.what.includes("turn")));
  check(went !== "timeout", "the watching page hears that the conversation went on", str(went));
  r = await watcher.request("_webacp/attach", { sessionId: run });
  check(r?.error?.code === -32002, "afterwards there is no agent to attach to either: the conversation is opened from its record", str(r));

  // The person names the task's conversation.
  r = await watcher.request("_webacp/conversations/rename", { sessionId: run, title: "Mine" });
  check(r?.result?.titleBy === "person", "the person names the task's conversation", str(r));
  const named = await watcher.next("_webacp/conversations/changed", (p) => p.sessions?.some((s) => s.sessionId === run && s.what.includes("title")), 5000);
  check(named !== "timeout", "which the watching page hears too", str(named));
  r = await desk.request("_webacp/conversations");
  const entry = r?.result?.conversations?.find((c) => c.sessionId === run);
  check(entry?.title === "Mine" && entry.titleBy === "person" && entry.task === "slow-review", "the name is theirs, and it is still the task's conversation", str(entry));

  // The attached page leaves the agent, not the device: it is still told.
  r = await phone.request("_webacp/stop");
  check(r?.result?.stopped === true && r.result.ended === false, "the attached page leaves the agent, which goes on", str(r));
  r = await desk.request("_webacp/tasks/run", { id: "slow-review" });
  const again = await phone.next("_webacp/tasks/changed", (p) => p.task?.last && p.task.running === false && p.task.last.sessionId !== run, 40000);
  check(r?.result?.started === true && again?.task?.last?.status === "needs_you", "still connected, it is told of the next run", str(again));
  for (const [, page] of pages) page.ws.close();
} finally {
  up.kill("SIGINT");
  await sleep(1000);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
