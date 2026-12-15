// Several pages on one agent (docs/PROTOCOL.md §3.13) through a real relay and a real `webacp up`: a single page is
// served as before; the app's other browser attaches and reads what was said; two prompts at once wait their turn on
// the device and each page gets both replies once; speech and files answer only the page that asked; a page stops
// and the other stays; the last one leaves and the agent is kept for the app to come back to. Another app's page and
// another key are refused. A fake agent (fake-agent.mjs: a real child process, no quota). Not covered here: a
// question answered by one of several pages, mirrored page tools.
// node tests/e2e/terminals.mjs <webacp> <root>      (WEBACP_E2E_RELAY: the local relay, default ws://127.0.0.1:8787)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, rootArg] = process.argv.slice(2);
const RELAY = process.env.WEBACP_E2E_RELAY ?? "ws://127.0.0.1:8787";
const HTTP = RELAY.replace(/^ws/, "http");
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");
const scratch = os.tmpdir();
let failures = 0;
const str = JSON.stringify;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${typeof extra === "string" ? extra : str(extra)})`.slice(0, 900) : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

const root = fs.realpathSync(rootArg);
const home = fs.mkdtempSync(path.join(scratch, "e2e-home-"));
const logFile = path.join(home, "agent.jsonl");
const REPLY = "The quick brown fox jumps over the lazy dog, twice over and back.";
fs.writeFileSync(path.join(home, "config.toml"), `relay = ${str(RELAY)}
apps_dir = ${str(path.join(home, "apps"))}
auto_update = false
park_minutes = 1
[speech]
auto = false
[memory]
enabled = false
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)}, FAKE_AGENT_REPLY = ${str(REPLY)}, FAKE_AGENT_CHUNK_MS = "80" }
`);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info" };
const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const agents = () => spawnSync("pgrep", ["-f", `${fake}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean)
  .filter((pid) => spawnSync("ps", ["eww", "-p", pid], { encoding: "utf8" }).stdout.includes(home));

async function newPage(origin, firstId) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const key = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const headers = { "content-type": "application/json", Origin: origin };
  const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers, body: str({ key, name: "Test App" }) })).json();
  spawnSync(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, encoding: "utf8", input: "" });
  const { device } = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key}`)).json();
  return { pair, key, device, origin, nextId: firstId, pending: new Map(), heard: [] };
}

async function open(page) {
  const ts = Date.now();
  const sig = b64(await crypto.subtle.sign("Ed25519", page.pair.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${page.device}\n${ts}`)));
  page.heard = [];
  page.ws = new WebSocket(`${RELAY}/v1/connect?device=${page.device}&key=${page.key}&ts=${ts}&sig=${sig}`, { headers: { Origin: page.origin } });
  await within(new Promise((online) => page.ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status" && m.params.device === "online") return online();
    if (m.method === "_webacp/status") return;
    page.heard.push(m);
    if (m.id !== undefined && !m.method) page.pending.get(m.id)?.(m);
  })), 8000);
  page.send = (method, params = {}) => {
    const id = page.nextId++;
    const answer = within(new Promise((r) => page.pending.set(id, r)), 20000);
    page.ws.send(str({ jsonrpc: "2.0", id, method, params }));
    return { id, answer };
  };
  page.request = (method, params = {}) => page.send(method, params).answer;
  return page;
}
const methods = (page, from = 0) => page.heard.slice(from).map((m) => m.method ?? (m.error ? "error" : "answer"));
const said = (page, from = 0) => page.heard.slice(from).filter((m) => m.method === "session/update").map((m) => m.params.update.content?.text ?? "").join("");
const notices = (page, method, from = 0) => page.heard.slice(from).filter((m) => m.method === method);
const text = (words) => [{ type: "text", text: words }];

// Two browsers of one app, one of another.
const pa = await newPage("https://term.example", 1);
const pb = await newPage("https://term.example", 1000);
const pc = await newPage("https://other.example", 2000);
const config = fs.readFileSync(path.join(home, "config.toml"), "utf8");
check(/auto = false/.test(config) && /enabled = false/.test(config) && config.includes(RELAY), "the home's settings are as written (no speech install, no memory upkeep, the local relay)", config);

const up = spawn(bin, ["up", "--root", root, "--relay", RELAY], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
check(upLog.includes("connected to the relay"), "device is up", upLog);

try {
  const a = await open(pa);
  let r = await a.request("_webacp/info");
  const info = r?.result ?? {};
  check(info.features?.includes("terminals"), "info.features has terminals", info.features);
  check(info.limits?.parkSeconds === 60 && info.limits?.maxParked === 8 && info.limits?.terminals === 8 && info.limits?.queued === 16, "limits: park_minutes = 1 from config.toml, the rest by default", info.limits);
  check(info.speech?.engine === "webacp-speech" && info.speech?.languages?.length === 0, "0.10's speech in info, nothing installed", info.speech);
  check(info.version === "0.10.4", "version 0.10.4", info.version);

  // --- one page alone: nothing new on the wire ---
  const dir = (await a.request("_webacp/workspace"))?.result?.path;
  r = await a.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake", label: "MacBook" } } });
  check(r?.result?.protocolVersion === 1, "the agent (a real process) starts", r);
  r = await a.request("session/new", { cwd: dir, mcpServers: [] });
  const session = r?.result?.sessionId;
  check(typeof session === "string", "a session", r);
  let mark = a.heard.length;
  r = await a.request("session/prompt", { sessionId: session, prompt: [
    { type: "text", text: "<app-guide>Draw.</app-guide>", _meta: { webacp: { context: true } } }, ...text("one: alone")] });
  check(r?.result?.stopReason === "end_turn" && said(a, mark) === REPLY, "alone: the reply streams, the turn ends", methods(a, mark));
  check(methods(a, mark).every((m) => m === "session/update" || m === "answer"), "alone: no turn_started / queue / terminals notices", methods(a, mark));
  const told = logged().at(-3)?.text ?? logged().find((e) => e.text?.includes("one: alone"))?.text ?? "";
  check(told.includes("<app-guide>Draw.</app-guide>") && told.includes("one: alone"), "the agent got the marked block and the words", told.slice(-200));
  r = await a.request("_webacp/conversations", { watch: true });
  check(r?.result?.conversations?.[0]?.title === "one: alone", "the title is the person's words, not the marked block", r?.result?.conversations);

  // --- a second browser of the app attaches; another app cannot ---
  const c = await open(pc);
  r = await c.request("_webacp/attach", { sessionId: session });
  check(r?.error?.code === -32002, "a page of another app cannot attach", r);
  const b = await open(pb);
  mark = a.heard.length;
  r = await b.request("_webacp/attach", { sessionId: session, label: "iPhone" });
  const att = r?.result ?? {};
  check(att.terminal === 2 && att.terminals?.length === 2 && att.terminals[0].label === "MacBook" && att.turn === null && att.record?.lines > 0, "the app's other browser attaches", r);
  await sleep(300);
  check(notices(a, "_webacp/terminals", mark)[0]?.params?.terminals?.length === 2, "the first page hears of it", methods(a, mark));
  r = await b.request("_webacp/conversations/read", { sessionId: session, offset: 0, limit: att.record?.lines });
  check(str(r?.result?.entries ?? []).includes("one: alone") && str(r?.result?.entries ?? []).includes("lazy dog") || str(r?.result).includes("one: alone"), "and reads what was said before it came", str(r).slice(0, 300));

  // --- B's turn: A mirrors it; A sends meanwhile: it waits its turn ---
  const [ma, mb] = [a.heard.length, b.heard.length];
  const two = b.send("session/prompt", { sessionId: session, prompt: text("two: from the phone") });
  await sleep(400);
  const three = a.send("session/prompt", { sessionId: session, prompt: text("three: while busy") });
  const r2 = await two.answer;
  const r3 = await three.answer;
  await sleep(300);
  check(r2?.result?.stopReason === "end_turn" && r3?.result?.stopReason === "end_turn", "both prompts are answered, each to its sender", [r2, r3]);
  const startedA = notices(a, "_webacp/turn_started", ma);
  const startedB = notices(b, "_webacp/turn_started", mb);
  check(startedA.length === 2 && startedA[0].params.mine === false && startedA[0].params.from.label === "iPhone" && startedA[0].params.prompt[0].text === "two: from the phone"
    && startedA[1].params.mine === true && typeof startedA[1].params.queued === "string", "A: the phone's turn, then its own that waited", startedA.map((m) => m.params));
  check(startedB.length === 2 && startedB[0].params.mine === true && startedB[1].params.mine === false && startedB[1].params.prompt[0].text === "three: while busy", "B: its own turn, then A's", startedB.map((m) => m.params));
  check(said(a, ma) === REPLY + REPLY && said(b, mb) === REPLY + REPLY, "both pages got both replies, whole and once", [said(a, ma).length, said(b, mb).length]);
  const queueA = notices(a, "_webacp/queue", ma);
  check(queueA.length === 2 && queueA[0].params.items.length === 1 && queueA[0].params.items[0].mine === true && queueA[0].params.items[0].request === three.id && queueA[1].params.items.length === 0, "the queue is shown, then empties", queueA.map((m) => m.params));
  check(!a.heard.slice(ma).some((m) => m.id === two.id && !m.method) && !b.heard.slice(mb).some((m) => m.id === three.id && !m.method), "no page gets another's answer");
  const order = logged().filter((e) => e.text).map((e) => e.text.split("\n").at(-1));
  check(str(order.slice(-2)) === str(["two: from the phone", "three: while busy"]), "the agent got them one at a time, in order", order);
  const times = logged().filter((e) => e.replyStarted || e.replyEnded).slice(-4).map((e) => e.replyStarted ?? e.replyEnded);
  check(times.length === 4 && times[1] <= times[2], "the second turn started after the first ended", times);
  await sleep(500);
  check(notices(a, "_webacp/conversations/changed", ma).length >= 1, "a page that watches hears the conversations changed", methods(a, ma));

  // --- 0.10 and 0.9 requests are each connection's own ---
  const [sa, sb] = [a.heard.length, b.heard.length];
  r = await b.request("_webacp/speech/say", { stream: "reply", text: "Hello.", more: false });
  check(r?.error?.code === -32002, "no speech installed: say is refused (and to that page alone)", r);
  r = await b.request("_webacp/speech/info");
  check(r?.result?.engine === "webacp-speech", "speech/info answers an attached page", str(r).slice(0, 120));
  fs.writeFileSync(path.join(dir, "notes.md"), "0123456789");
  const ra = await a.request("_webacp/file/read", { path: "notes.md" });
  const rb = await b.request("_webacp/file/read", { path: "notes.md" });
  check(ra?.result?.text === "0123456789" && rb?.result?.text === "0123456789", "a relative path reads the same from both pages", [ra, rb]);
  const ha = await a.request("_webacp/file/read", { path: "~/.webacp-e2e-no-such-file" });
  const hb = await b.request("_webacp/file/read", { path: "~/.webacp-e2e-no-such-file" });
  check(ha?.error && str(ha.error) === str(hb?.error), "a ~/ path is answered the same to both", [ha, hb]);
  await sleep(300);
  check(methods(a, sa).every((m) => m === "answer" || m === "error") && methods(b, sb).every((m) => m === "answer" || m === "error"), "none of it reaches the other page", [methods(a, sa), methods(b, sb)]);

  // --- a voice message (no speech installed: saved, as 0.7) reaches the other page as the agent got it ---
  const wav = Buffer.alloc(44 + 3200); wav.write("RIFF", 0); wav.write("WAVE", 8); wav.writeUInt32LE(16000, 24);
  const vb = b.heard.length, va = a.heard.length;
  r = await a.request("session/prompt", { sessionId: session, prompt: [{ type: "audio", mimeType: "audio/wav", data: wav.toString("base64") }] });
  await sleep(300);
  const voice = notices(b, "_webacp/turn_started", vb)[0]?.params?.prompt ?? [];
  const savedAt = /saved at (\S+\.wav)/.exec(voice[0]?.text ?? "")?.[1];
  check(r?.result?.stopReason === "end_turn" && voice.length === 1 && voice[0].type === "text" && voice[0].text.startsWith("[The person sent a voice message") && !str(b.heard.slice(vb)).includes(wav.toString("base64").slice(0, 200)), "the other page sees the note, not the recording", voice);
  check(notices(b, "_webacp/voice/transcript", vb).length === 0 && notices(a, "_webacp/voice/transcript", va).length === 0, "no transcript without speech recognition");
  if (savedAt && savedAt.includes("webacp")) fs.rmSync(savedAt, { force: true });

  // --- stop with another page on the agent: only this page leaves ---
  mark = b.heard.length;
  r = await a.request("_webacp/stop");
  check(r?.result?.stopped === true && r.result.ended === false, "stop with another page on it: only this page leaves", r);
  await sleep(300);
  check(notices(b, "_webacp/terminals", mark).at(-1)?.params?.terminals?.length === 1 && agents().length === 1, "the other page stays, the agent runs", [methods(b, mark), agents()]);
  mark = b.heard.length;
  r = await b.request("session/prompt", { sessionId: session, prompt: text("four: the phone alone") });
  check(r?.result?.stopReason === "end_turn" && said(b, mark) === REPLY && methods(b, mark).every((m) => m === "session/update" || m === "answer"), "alone again: as a single page", methods(b, mark));

  // --- the last page goes: the agent waits; the app's pages take it up again ---
  b.ws.close();
  await sleep(800);
  check(agents().length === 1, "the last page left: the agent waits (parked)", agents());
  r = await a.request("_webacp/info");
  check(r?.result?.parked?.length === 1 && r.result.running === null, "the key that started it sees it parked", [r?.result?.parked, r?.result?.running]);
  const b2 = await open(pb);
  r = await b2.request("_webacp/info");
  check(r?.result?.parked?.length === 0, "another key does not (resume is the starter's)", r?.result?.parked);
  r = await b2.request("_webacp/attach", { sessionId: session, label: "iPhone" });
  check(r?.result?.terminal === 3 && r.result.terminals.length === 1, "but any page of the app attaches to it", r);
  r = await a.request("_webacp/attach", { sessionId: session, label: "MacBook" });
  check(r?.result?.terminal === 4 && r.result.terminals.length === 2, "and the first page comes back to it", r);
  mark = a.heard.length;
  r = await b2.request("session/prompt", { sessionId: session, prompt: text("five: after the wait") });
  await sleep(300);
  check(r?.result?.stopReason === "end_turn" && said(a, mark) === REPLY, "the conversation goes on, on both", methods(a, mark));

  // --- everyone stops: the agent ends ---
  r = await b2.request("_webacp/stop");
  check(r?.result?.ended === false, "one stops", r);
  r = await a.request("_webacp/stop");
  check(r?.result?.stopped === true && r.result.ended === undefined, "the last one stops: the answer of old", r);
  for (let i = 0; i < 80 && agents().length; i++) await sleep(100);
  check(agents().length === 0, "and the agent's process is gone", agents());
  r = await a.request("_webacp/attach", { sessionId: session });
  check(r?.error?.code === -32002, "nothing to attach to then", r);

  // --- a page left alone with a parked agent; the device stops: no process is left ---
  r = await a.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake" } } });
  r = await a.request("session/new", { cwd: dir, mcpServers: [] });
  a.ws.close();
  await sleep(800);
  check(agents().length === 1, "a new agent, parked when its page left", agents());
  for (const p of [b2, c]) p.ws.close();
} catch (error) {
  check(false, "the test ran through", String(error?.stack ?? error));
} finally {
  up.kill("SIGINT");
  for (let i = 0; i < 100 && agents().length; i++) await sleep(100);
  check(agents().length === 0, "after the device stops, no agent process is left", agents());
  const panics = upLog.split("\n").filter((l) => /panicked|ERROR/.test(l));
  check(panics.length === 0, "no panic or error in the device's log", panics);
  if (failures) console.log(upLog.split("\n").slice(-40).join("\n"));
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
