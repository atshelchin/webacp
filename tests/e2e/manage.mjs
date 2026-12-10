// Managing a computer from a page (docs/DESIGN.md §16): install an agent,
// sign it in with a link, a one-time code and a pasted code, set its API
// key; only from a management site, end to end encrypted. A fake agent and
// a fake login (fake-login.mjs): nothing real is installed or signed in.
// node --experimental-strip-types tests/e2e/manage.mjs <webacp> <root> <web/src/lib/e2e.ts>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, root, e2ePath] = process.argv.slice(2);
const E2E = await import(e2ePath);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
const CONSOLE = "https://console.example";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);
const str = JSON.stringify;
const here = path.dirname(fileURLToPath(import.meta.url));

const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-manage-"));
const loginFile = path.join(home, "fake-login-done");
fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(path.join(home, "apps"))}
manage_origins = [${str(CONSOLE)}]
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(path.join(here, "fake-agent.mjs"))}]
env = { FAKE_AGENT_LOG = ${str(path.join(home, "agent.jsonl"))}, FAKE_LOGIN_FILE = ${str(loginFile)} }
install = "echo fetching the fake agent; sleep 1; echo installed it"
login = ["node", ${str(path.join(here, "fake-login.mjs"))}]
status = ["node", ${str(path.join(here, "fake-login.mjs"))}, "status"]
keys = ["FAKE_API_KEY"]
`);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info", FAKE_LOGIN_FILE: loginFile, WEBACP_NO_BROWSER: "1" };

async function newKey() {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  return { pair, pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}
const signEd = async (key, text) => b64(await crypto.subtle.sign("Ed25519", key.pair.privateKey, new TextEncoder().encode(text)));

async function pair(origin) {
  const key = await newKey();
  const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { "content-type": "application/json", Origin: origin }, body: str({ key: key.pub, name: "Console" }) })).json();
  spawnSync(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, encoding: "utf8", input: "" });
  const status = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key.pub}`)).json();
  return { key, device: status.device, devicePub: status.devicePub, origin };
}

async function open({ key, device, devicePub, origin }, encrypt = true) {
  const ts = Date.now();
  const sig = await signEd(key, `webacp/connect/v1\n${device}\n${ts}`);
  const ws = new WebSocket(`${RELAY}/v1/connect?device=${device}&key=${key.pub}&ts=${ts}&sig=${sig}`, { headers: { Origin: origin } });
  const page = { ws, pending: new Map(), nextId: 1, session: null, chain: Promise.resolve(), notes: [] };
  let online; const isOnline = new Promise((r) => (online = r));
  let accept; const accepted = new Promise((r) => (accept = r));
  ws.addEventListener("message", async (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status") { if (m.params.device === "online") online(true); return; }
    if (m.method === "_webacp/e2e/accept") return accept(m.params);
    const inner = m.method === "_webacp/e2e" ? JSON.parse(await page.session.open(m.params)) : m;
    if (inner.id !== undefined && !inner.method) { page.pending.get(inner.id)?.(inner); page.pending.delete(inner.id); }
    else if (inner.method) page.notes.push(inner);
  });
  await within(isOnline, 8000);
  if (encrypt) {
    const offer = await E2E.makeOffer(key.pair.privateKey, device);
    ws.send(str({ jsonrpc: "2.0", method: "_webacp/e2e/offer", params: offer.params }));
    page.session = await E2E.finish(offer, await within(accepted, 8000), device, devicePub);
  }
  page.request = (method, params = {}) => {
    const id = page.nextId++;
    const answer = new Promise((r) => page.pending.set(id, r));
    const text = str({ jsonrpc: "2.0", id, method, params });
    page.chain = page.chain.then(async () => ws.send(page.session ? await page.session.seal(text) : text));
    return within(answer, 30000);
  };
  return page;
}

async function untilDone(page, job) {
  let last;
  for (let i = 0; i < 60; i++) {
    last = (await page.request("_webacp/manage/job", { job }))?.result;
    if (last?.state !== "running") return last;
    await sleep(500);
  }
  return last;
}

const console_ = await pair(CONSOLE);
const other = await pair("https://books.example");
const up = spawn(bin, ["up", "--relay", RELAY, "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);

try {
  const page = await open(console_);
  let r = await page.request("_webacp/info");
  check(r?.result?.manage === true, "the console may manage this computer");
  r = await page.request("_webacp/manage");
  const fake = r?.result?.agents?.find((a) => a.id === "fake");
  check(fake?.install === "installer" && fake?.login === true && str(fake?.keys) === str(["FAKE_API_KEY"]) && fake?.signedIn === false, "it sees the agent: how to install it, sign it in, its keys, and that it is not signed in", str(fake));

  // Install.
  r = await page.request("_webacp/manage/install", { id: "fake" });
  let job = await untilDone(page, r?.result?.job);
  check(job?.state === "done" && job.output.includes("installed it"), "an install runs the agent's recipe and reports it", str(job));

  // Sign in: the link and the code go to the page; the pasted code goes back.
  r = await page.request("_webacp/manage/login", { id: "fake" });
  const loginJob = r?.result?.job;
  for (let i = 0; i < 40 && !(job = (await page.request("_webacp/manage/job", { job: loginJob }))?.result)?.prompt; i++) await sleep(250);
  check(job?.url === "https://login.example/device?flow=test" && job?.code === "ABCD-EFGH" && job?.prompt === "code", "the login's link, one-time code and prompt reach the page", str(job));
  r = await page.request("_webacp/manage/job/input", { job: loginJob, text: "good-code" });
  job = await untilDone(page, loginJob);
  check(job?.state === "done", "the pasted code finishes the login", str(job));
  r = await page.request("_webacp/manage");
  check(r?.result?.agents?.find((a) => a.id === "fake")?.signedIn === true, "and the agent now reads as signed in");
  r = await page.request("_webacp/manage/job/input", { job: loginJob, text: "x\nrm -rf /" });
  check(r?.error?.code === -32602, "input is one line only", str(r));

  // A key: set, never sent back, in the agent's environment; removed.
  r = await page.request("_webacp/manage/key", { id: "fake", name: "FAKE_API_KEY", value: "sk-test-123" });
  check(str(r?.result?.keysSet) === str(["FAKE_API_KEY"]) && !str(r).includes("sk-test-123"), "a key is set and not sent back", str(r));
  const secrets = path.join(home, "secrets.json");
  check((fs.statSync(secrets).mode & 0o777) === 0o600, "kept readable by the user only");
  r = await page.request("_webacp/manage/key", { id: "fake", name: "OTHER_KEY", value: "x" });
  check(r?.error?.code === -32602, "only the agent's own key names", str(r));
  r = await page.request("_webacp/manage/key", { id: "fake", name: "FAKE_API_KEY", value: null });
  check(str(r?.result?.keysSet) === "[]", "and removed", str(r));

  // goose runs on Claude Code's sign-in: a choice, not a login.
  r = await page.request("_webacp/manage");
  const goose = r?.result?.agents?.find((a) => a.id === "goose");
  check(goose?.choices?.[0]?.id === "claude-code" && goose?.chosen === null && !r.result.agents.some((a) => a.id === "cursor"), "goose offers Claude Code's sign-in; Cursor is gone", str(goose));
  r = await page.request("_webacp/manage/use", { id: "goose", choice: "claude-code" });
  const gooseEnv = JSON.parse(fs.readFileSync(path.join(home, "secrets.json"), "utf8")).goose;
  check(r?.result?.chosen === "claude-code" && gooseEnv?.GOOSE_PROVIDER === "claude-code", "choosing it sets goose's provider", str(r));
  r = await page.request("_webacp/manage/use", { id: "goose", choice: null });
  check(r?.result?.chosen === null && !JSON.parse(fs.readFileSync(path.join(home, "secrets.json"), "utf8")).goose, "and undoing it clears it", str(r));

  // A terminal: the person's shell, as if logged in here.
  r = await page.request("_webacp/manage/terminal/open", { cols: 120, rows: 30 });
  const term = r?.result?.term;
  check(!!term, "a terminal opens", str(r));
  const screen = () => page.notes.filter((n) => n.method === "_webacp/manage/terminal/output" && n.params.term === term).map((n) => Buffer.from(n.params.data, "base64url").toString()).join("");
  await page.request("_webacp/manage/terminal/input", { term, data: "echo webacp-$((40+2)) && echo $COLUMNS\r" });
  for (let i = 0; i < 40 && !screen().includes("webacp-42"); i++) await sleep(250);
  check(screen().includes("webacp-42"), "a command runs and its output comes back", screen().slice(-300));
  r = await page.request("_webacp/manage/terminal/resize", { term, cols: 90, rows: 20 });
  check(!r?.error, "it can be resized", str(r));
  await page.request("_webacp/manage/terminal/input", { term, data: "exit\r" });
  for (let i = 0; i < 40 && !page.notes.some((n) => n.method === "_webacp/manage/terminal/exit" && n.params.term === term); i++) await sleep(250);
  check(page.notes.some((n) => n.method === "_webacp/manage/terminal/exit" && n.params.term === term), "exiting the shell ends it, and the page is told");
  r = await page.request("_webacp/manage/terminal/input", { term, data: "x" });
  check(r?.error?.code === -32602, "an ended terminal takes no input", str(r));

  const log = fs.readFileSync(path.join(home, "manage.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check(log.length >= 4 && log.every((e) => e.origin === CONSOLE), "every action is logged with the page it came from", str(log.map((e) => e.action)));
  page.ws.close();

  // Not from another site, and not without encryption.
  const books = await open(other);
  r = await books.request("_webacp/manage");
  check(r?.error?.code === -32001 && (await books.request("_webacp/info"))?.result?.manage === false, "another site may not manage it", str(r));
  r = await books.request("_webacp/manage/terminal/open", {});
  check(r?.error?.code === -32001, "nor open a terminal", str(r));
  books.ws.close();
  const plainPage = await open(console_, false);
  r = await plainPage.request("_webacp/manage/install", { id: "fake" });
  check(r?.error?.code === -32001, "nor the console without end-to-end encryption", str(r));
  plainPage.ws.close();
} finally {
  up.kill("SIGINT");
  await sleep(500);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
