// An app's own setup (docs/PROTOCOL.md §3.11): its rules told to the agent, its files, its part of the upkeep, listing
// its folder. A fake agent (fake-agent.mjs): no quota spent.
// node tests/e2e/app-setup.mjs <webacp> <root>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, root] = process.argv.slice(2);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-setup-"));
const apps = path.join(home, "apps");
const logFile = path.join(home, "agent.jsonl");
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");
const str = JSON.stringify;
fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(apps)}
[memory]
agent = "fake"
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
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
  return { pair, key, device, origin, nextId: 1, pending: new Map() };
}

async function open(page) {
  const ts = Date.now();
  const sig = b64(await crypto.subtle.sign("Ed25519", page.pair.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${page.device}\n${ts}`)));
  page.ws = new WebSocket(`${RELAY}/v1/connect?device=${page.device}&key=${page.key}&ts=${ts}&sig=${sig}`, { headers: { Origin: page.origin } });
  await within(new Promise((online) => page.ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status" && m.params.device === "online") return online();
    if (m.id !== undefined && !m.method) page.pending.get(m.id)?.(m);
  })), 8000);
  page.request = (method, params = {}) => {
    const id = page.nextId++;
    const answer = new Promise((r) => page.pending.set(id, r));
    page.ws.send(str({ jsonrpc: "2.0", id, method, params }));
    return within(answer, 20000);
  };
  return page;
}

// One session of the fake agent in `cwd`, one prompt: what the agent was told.
async function tell(page, cwd, words, continues) {
  const session = await page.request("session/new", { cwd, mcpServers: [], ...(continues ? { _meta: { webacp: { continues } } } : {}) });
  page.last = session?.result?.sessionId;
  await page.request("session/prompt", { sessionId: page.last, prompt: [{ type: "text", text: words }] });
  return logged().find((e) => e.text?.includes(words) && !e.upkeep)?.text ?? "";
}

const first = await newPage("https://books.example");
const up = spawn(bin, ["up", "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
check(upLog.includes("connected to the relay"), "device is up", upLog);

try {
  await sleep(3000);
  check(!fs.existsSync(path.join(home, "data/voice-venv")) && !fs.existsSync(path.join(home, "data/models")), "starting installs and downloads nothing for speech");

  const page = await open(first);
  let r = await page.request("_webacp/workspace/files");
  check(r?.error?.code === -32602, "no listing before there is a folder", str(r));
  const setup = {
    rules: "Keep the reading list in lists/books.md.",
    upkeep: { prompt: "Bring lists/ up to date.", writable: ["lists"], readOnly: ["lists/README.md"] },
    files: [{ path: "lists/README.md", content: "How the lists work.\n" }],
  };
  r = await page.request("_webacp/workspace/setup", setup);
  const dir = r?.result?.path;
  check(r?.result?.created === true && r.result.files.join() === "lists/README.md", "setup makes the folder and writes the app's files", str(r));
  r = await page.request("_webacp/workspace/setup", setup);
  check(r?.result?.created === false && r.result.files.length === 0, "again: nothing is written over", str(r));
  r = await page.request("_webacp/workspace/setup", { upkeep: { writable: ["data"] } });
  check(r?.error?.code === -32602, "data/ cannot be given to the upkeep", str(r));
  r = await page.request("_webacp/workspace/files");
  const names = r?.result?.entries?.map((e) => e.name) ?? [];
  check(names.includes("lists") && names.includes("AGENTS.md") && !names.includes(".webacp"), "the folder is listed, without .webacp", str(names));
  r = await page.request("_webacp/workspace/files", { path: "lists" });
  const readme = r?.result?.entries?.[0];
  check(readme?.name === "README.md", "and a folder inside it", str(r));
  r = await page.request("_webacp/file/read", { path: readme?.path });
  check(str(r?.result).includes("How the lists work"), "a listed file can be read", str(r));
  // The app writes its own files (0.8): what the demo's goal loop needs for answers.
  r = await page.request("_webacp/workspace/write", { path: "proposals/x.md", content: "# X\nStatus: approved\n" });
  const listedP = (await page.request("_webacp/workspace/files", { path: "proposals" }))?.result?.entries ?? [];
  const readP = listedP[0] && (await page.request("_webacp/file/read", { path: listedP[0].path }))?.result?.text;
  check(r?.result?.bytes > 0 && readP === "# X\nStatus: approved\n", "the app writes a file of its own folder, and reads it back", str(r));
  r = await page.request("_webacp/workspace/write", { path: "data/app.db", content: "x" });
  check(r?.error?.code === -32602, "but not in data/", str(r));
  r = await page.request("_webacp/workspace/files", { path: "../.." });
  check(r?.error?.code === -32602, "nothing outside the folder is listed", str(r));

  r = await page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake" } } });
  check(r?.result?.protocolVersion === 1, "the agent starts", str(r));
  let told = await tell(page, dir, "hello in the app folder");
  check(told.includes("Keep the reading list in lists/books.md.") && told.includes("AGENTS.md"), "told the folder's rules and the app's", told);
  check(!told.includes("goals/") && !told.includes("business/"), "not the built-in goal loop", told);
  told = await tell(page, fs.realpathSync(root), "hello in a project folder");
  check(told.includes("memory/) is in that folder") && !told.includes("goals/"), "elsewhere too: no goals", told);
  const projectSession = page.last;
  r = await page.request("_webacp/conversations");
  const recorded = r?.result?.conversations?.find((c) => c.sessionId === projectSession);
  check(recorded?.cwd === fs.realpathSync(root), "a conversation in a project folder is recorded too, with where it worked", str(r?.result));
  told = await tell(page, dir, "go on from the project conversation", projectSession);
  check(told.includes("hello in a project folder"), "and another session goes on from it", told.slice(0, 300));

  // A voice message the page could not hear itself: saved here, the agent told where.
  const wav = Buffer.alloc(44 + 32000); wav.write("RIFF", 0); wav.write("WAVE", 8); wav.writeUInt32LE(32000, 28);
  await page.request("session/prompt", { sessionId: page.last, prompt: [{ type: "audio", mimeType: "audio/wav", data: wav.toString("base64") }] });
  const heard = logged().filter((e) => e.text && !e.upkeep).at(-1)?.text ?? "";
  const saved = /saved at (\S+\.wav)/.exec(heard)?.[1];
  check(heard.includes("voice message instead of typing") && saved && fs.existsSync(saved), "a voice message the page could not hear reaches the agent as a saved file", heard.slice(0, 200));

  await page.request("_webacp/stop");
  for (let i = 0; i < 90 && logged().filter((e) => e.file).length < 5; i++) await sleep(1000);
  const upkeep = logged().find((e) => e.upkeep)?.text ?? "";
  check(upkeep.includes("Bring lists/ up to date.") && upkeep.includes("memory/, lists/ only") && !upkeep.includes("business/"), "the upkeep does what the app asks", upkeep);
  const answers = Object.fromEntries(logged().filter((e) => e.file).map((e) => [e.file, e.allowed]));
  check(str(answers) === str({ "memory/person.md": true, "lists/books.md": true, "lists/README.md": false, "goals/read.md": false, "data/app.db": false }), "and may change only what the app named", str(answers));
  page.ws.close();

  const plain = await open(await newPage("https://plain.example"));
  const own = (await plain.request("_webacp/workspace"))?.result?.path;
  await plain.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake" } } });
  told = await tell(plain, own, "hello from an app that did not set up");
  check(told.includes("AGENTS.md") && !told.includes("goals/") && !told.includes("business/"), "an app that did not set up gets the folder's rules, no goal loop (the demo brings its own)", told);
  check(!fs.existsSync(path.join(own, "goals")) && !fs.existsSync(path.join(own, "business")), "and its new folder has no goal-loop templates");
  await plain.request("_webacp/stop");
  plain.ws.close();
} finally {
  up.kill("SIGINT");
  await sleep(1000);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
