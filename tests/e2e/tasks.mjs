// Scheduled tasks and push subscriptions over a real channel (docs/PROTOCOL.md §3.14, §3.15): an app puts a task, runs
// it now, and is told how it went; the run is recorded as a conversation of the app; another app sees none of it; a
// `once` task runs by itself. A fake agent (fake-agent.mjs): no quota spent. No push is sent: the test subscribes
// nothing (a subscription's endpoint is a real push service).
// node tests/e2e/tasks.mjs <webacp> <root>      (WEBACP_E2E_RELAY: the local relay, default ws://127.0.0.1:8787)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, root] = process.argv.slice(2);
const RELAY = process.env.WEBACP_E2E_RELAY ?? "ws://127.0.0.1:8787";
const HTTP = RELAY.replace(/^ws/, "http");
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-tasks-"));
const apps = path.join(home, "apps");
const logFile = path.join(home, "agent.jsonl");
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");
const str = JSON.stringify;
fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(apps)}
[memory]
enabled = false
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
unattended_meta = { fakeAgent = { contained = true } }
`);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info" };
const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

async function newPage(origin) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const key = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const headers = { "content-type": "application/json", Origin: origin };
  const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers, body: str({ key, name: "Test App" }) })).json();
  spawnSync(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, encoding: "utf8", input: "" });
  const { device } = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key}`)).json();
  return { pair, key, device, origin, nextId: 1, pending: new Map(), changed: [], waiters: [] };
}

async function open(page) {
  const ts = Date.now();
  const sig = b64(await crypto.subtle.sign("Ed25519", page.pair.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${page.device}\n${ts}`)));
  page.ws = new WebSocket(`${RELAY}/v1/connect?device=${page.device}&key=${page.key}&ts=${ts}&sig=${sig}`, { headers: { Origin: page.origin } });
  await within(new Promise((online) => page.ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status" && m.params.device === "online") return online();
    if (m.method === "_webacp/tasks/changed") {
      page.changed.push(m.params);
      page.waiters = page.waiters.filter((w) => !w(m.params));
    }
    if (m.id !== undefined && !m.method) page.pending.get(m.id)?.(m);
  })), 8000);
  page.request = (method, params = {}) => {
    const id = page.nextId++;
    const answer = new Promise((r) => page.pending.set(id, r));
    page.ws.send(str({ jsonrpc: "2.0", id, method, params }));
    return within(answer, 20000);
  };
  // The next `_webacp/tasks/changed` that `wanted` accepts (from now on).
  page.next = (wanted, ms = 30000) => within(new Promise((r) => page.waiters.push((p) => wanted(p) && (r(p), true))), ms);
  return page;
}

const first = await newPage("https://cards.example");
const second = await newPage("https://other.example");
const up = spawn(bin, ["up", "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
check(upLog.includes("connected to the relay"), "device is up", upLog);

try {
  const page = await open(first);
  const other = await open(second);
  let r = await page.request("_webacp/info");
  check(r?.result?.features?.includes("tasks") && r.result.features.includes("push"), "the device says it does tasks and push", str(r?.result?.features));
  r = await page.request("_webacp/tasks");
  check(str(r?.result?.tasks) === "[]" && r.result.limits?.tasks === 16 && r.result.limits?.minInterval === 15 && Object.keys(r.result.limits).length === 2, "no tasks yet, and the limits", str(r));
  check(Math.abs(r?.result?.now - Date.now()) < 5000 && r.result.utcOffset === -new Date().getTimezoneOffset(), "with the computer's time and offset", str(r?.result));
  check(!fs.existsSync(path.join(apps, "cards.example")), "asking makes no folder");

  const prompt = "Prepare today's review list.";
  const task = { id: "daily-review", title: "Daily review", prompt, schedule: { kind: "interval", minutes: 60 }, agent: "fake" };
  r = await page.request("_webacp/tasks/put", { ...task, schedule: { kind: "interval", minutes: 5 } });
  check(r?.error?.code === -32602 && !fs.existsSync(path.join(apps, "cards.example")), "a task that is not valid is refused, nothing written", str(r));
  let told = page.next((p) => p.id === "daily-review");
  r = await page.request("_webacp/tasks/put", task);
  const put = r?.result?.task;
  check(put?.id === "daily-review" && put.enabled === true && put.running === false && put.last === null && put.next === put.created + 3600000, "put: the task, with its next run", str(r));
  check(str((await told)?.task) === str(put), "and the page is told", str(page.changed));
  const dir = (await page.request("_webacp/workspace"))?.result?.path;
  check(fs.existsSync(path.join(dir ?? "", ".webacp/tasks.json")), "kept in the app's folder", dir);

  r = await other.request("_webacp/tasks");
  check(str(r?.result?.tasks) === "[]", "another app sees none of it", str(r));
  r = await other.request("_webacp/tasks/run", { id: "daily-review" });
  check(r?.error?.code === -32602, "and cannot run it", str(r));
  r = await other.request("_webacp/tasks/remove", { id: "daily-review" });
  check(r?.result?.removed === false, "or remove it", str(r));

  const started = page.next((p) => p.task?.running === true);
  const ended = page.next((p) => p.task?.last && p.task.running === false);
  r = await page.request("_webacp/tasks/run", { id: "daily-review" });
  check(r?.result?.started === true, "run now: started", str(r));
  r = await page.request("_webacp/tasks/run", { id: "daily-review" });
  check(r?.error?.code === -32002, "not twice at once", str(r));
  r = await page.request("_webacp/tasks/run", { id: "nope" });
  check(r?.error?.code === -32602, "an unknown task cannot run", str(r));
  check((await started)?.id === "daily-review", "the page is told it runs", str(page.changed));
  const last = (await ended)?.task?.last;
  check(last?.status === "needs_you" && last.seen === false && last.ended >= last.at, "and how it ended: something was refused", str(last));
  check(str(last?.refused) === str(["run a command: curl https://example.com/cards", "change a hidden file: .webacp/tasks.json"]), "what was refused, in words", str(last?.refused));
  check(last?.summary === "12 cards due; list is in data/today.md", "the first line of what the agent said", last?.summary);
  check(fs.existsSync(path.join(dir, "data/today.md")), "the agent changed a file of the folder");
  const run = logged();
  const heard = run.find((e) => e.task)?.text ?? "";
  check(heard.startsWith("<webacp-context>") && heard.includes("AGENTS.md") && heard.includes('<webacp-task>This is a scheduled run of the task "Daily review"') && heard.endsWith(prompt), "the agent was told the folder's rules, that nobody is there, then the task", heard.slice(0, 400));
  check(str(run.find((e) => e.answers)?.answers) === str(["no", "yes", "no"]), "and its requests were answered by the device", str(run));
  check(last?.contained === true && str(run.find((e) => e.opened)?.meta) === str({ fakeAgent: { contained: true } }) && heard.includes("is not available or is refused in this run"), "the agent was started as it starts when nobody watches, and the result says so", str(run.find((e) => e.opened)));
  check(other.changed.length === 0, "the other app's page heard nothing", str(other.changed));

  r = await page.request("_webacp/conversations");
  const recorded = r?.result?.conversations?.find((c) => c.sessionId === last?.sessionId);
  check(recorded?.task === "daily-review" && recorded.title === "Daily review" && recorded.agent === "fake" && recorded.cwd === dir, "the run is a conversation of the app, listed with its task", str(r?.result));
  r = await page.request("_webacp/conversations/read", { sessionId: last?.sessionId });
  const entries = r?.result?.entries ?? [];
  const asked = entries[0]?.msg?.params?.prompt;
  check(entries[0]?.from === "page" && asked?.length === 2 && asked[0].text?.startsWith("<webacp-task>") && asked[0]._meta?.webacp?.context === true && asked[1].type === "text" && asked[1].text === prompt && Object.keys(asked[1]).length === 2, "recorded: the device's words marked as context, then the task's prompt as what was asked", str(entries[0]));
  check(recorded?.title === "Daily review" && !str(entries).includes("<webacp-context>") && str(entries).includes("12 cards due") && entries.at(-1)?.msg?.result?.stopReason === "end_turn", "the folder's rules are not in the record; the agent's words are", str(entries).slice(0, 300));

  r = await page.request("_webacp/tasks/seen", { ids: ["daily-review"] });
  const listed = (await page.request("_webacp/tasks"))?.result?.tasks ?? [];
  check(str(r?.result) === "{}" && listed[0]?.last?.seen === true && listed[0].next === put.next, "seen is kept; a run by hand left the schedule alone", str(listed));
  const appsOut = spawnSync(bin, ["apps"], { env, encoding: "utf8" }).stdout;
  check(appsOut.includes("scheduled tasks: daily-review"), "`webacp apps` shows what is scheduled", appsOut);

  // A task whose time comes: nobody asks, it runs.
  const soon = page.next((p) => p.id === "soon" && p.task?.last, 60000);
  r = await page.request("_webacp/tasks/put", { ...task, id: "soon", title: "Soon", schedule: { kind: "once", at: Date.now() + 2000 } });
  check(r?.result?.task?.next > Date.now(), "a task for later is put", str(r));
  const ran = (await soon)?.task;
  check(ran?.last?.status === "needs_you" && ran.next === null && ran.last.at >= r?.result?.task?.next, "it runs at its time by itself, once", str(ran));
  r = await page.request("_webacp/tasks/put", { ...task, id: "past", schedule: { kind: "once", at: Date.now() - 1000 } });
  check(r?.error?.code === -32602, "a time that has passed is refused", str(r));

  // Push: what is not a push service is refused; with no subscription nothing is sent.
  const keys = { p256dh: b64(Buffer.alloc(65, 4)), auth: b64(Buffer.alloc(16, 1)) };
  r = await page.request("_webacp/push/subscribe", { endpoint: "https://fcm.googleapis.com.evil.example/x", keys, vapid: { publicKey: keys.p256dh, privateKey: b64(Buffer.alloc(32, 1)) } });
  check(r?.error?.code === -32602, "an endpoint that is not a push service's is refused", str(r));
  r = await page.request("_webacp/push/subscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys, vapid: { publicKey: keys.p256dh, privateKey: b64(Buffer.alloc(32, 1)) } });
  check(r?.error?.code === -32602 && !fs.existsSync(path.join(home, "push.json")), "and keys that are not keys", str(r));
  r = await page.request("_webacp/push/test");
  check(r?.result?.sent === 0 && str(r.result.failed) === "[]" && Object.keys(r.result).length === 2, "a test with no subscription sends nothing", str(r));
  r = await page.request("_webacp/push/unsubscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/x" });
  check(r?.result?.removed === false, "nothing to unsubscribe", str(r));

  told = page.next((p) => p.id === "daily-review" && p.removed === true);
  r = await page.request("_webacp/tasks/remove", { id: "daily-review" });
  check(r?.result?.removed === true && (await told)?.removed === true, "remove: gone, and the page is told", str(r));
  page.ws.close();
  other.ws.close();
} finally {
  up.kill("SIGINT");
  await sleep(1000);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
