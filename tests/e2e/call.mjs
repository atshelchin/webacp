// A voice call (docs/PROTOCOL.md §3.8.1, DESIGN.md §18.8): the page only sends its microphone (16 kHz PCM) and
// plays what it is sent. The device hears a turn end, transcribes it, prompts the agent itself, reads the reply
// aloud; talking over the reply stops its voice and the agent's turn, and the next prompt says what was heard.
// Needs the local relay (crates/webacp-relay: npm run dev), a built speech program, English and German installed,
// and two recordings of people talking (16 kHz mono 16-bit WAV, a few seconds each).
//
// node tests/e2e/call.mjs <webacp> <root> <speech-models-dir> <english.wav> <german.wav>
//   WEBACP_SPEECH_BIN: the speech program (default: target/release/webacp-speech). DEBUG=<file>: the device's log there,
//   and the call's notifications printed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, root, models, english, german] = process.argv.slice(2);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELAY = process.env.WEBACP_E2E_RELAY ?? "ws://127.0.0.1:8787";
const HTTP = RELAY.replace(/^ws/, "http");
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);
const str = JSON.stringify;

// Longer than a reply's gist (about 320 characters), and written slowly enough (~12 s) to be talked over.
const REPLY = "The weather today is mild and dry. In the morning it will be cloudy. By noon the sun comes out. " +
  "The afternoon stays warm, around twenty degrees. In the evening a light wind picks up from the west. " +
  "Tomorrow looks much the same, perhaps a little cooler. Rain is not expected before the weekend. " +
  "On Saturday showers move in from the coast and last into Sunday morning. " +
  "Sunday afternoon clears up again, and next week starts bright and calm, with highs near eighteen degrees.";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-call-"));
fs.mkdirSync(path.join(home, "data", "speech"), { recursive: true });
fs.symlinkSync(path.resolve(models), path.join(home, "data", "speech", "models"));
const logFile = path.join(home, "agent.jsonl");
fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(path.join(home, "apps"))}
[speech]
auto = false
lang = "en"
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(path.join(HERE, "fake-agent.mjs"))}]
env = { FAKE_AGENT_LOG = ${str(logFile)}, FAKE_AGENT_REPLY = ${str(REPLY)}, FAKE_AGENT_CHUNK_MS = "80" }
`);
const speechBin = process.env.WEBACP_SPEECH_BIN ?? path.resolve(HERE, "../../target/release/webacp-speech");
const env = { ...process.env, WEBACP_HOME: home, WEBACP_SPEECH_BIN: speechBin, RUST_LOG: process.env.RUST_LOG ?? "webacp=info" };
const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

/** A WAV file's samples (16 kHz mono 16-bit). */
function pcmOf(file) {
  const b = fs.readFileSync(file);
  const at = b.indexOf("data") + 8;
  if (b.readUInt32LE(24) !== 16000 || b.readUInt16LE(22) !== 1 || b.readUInt16LE(34) !== 16) throw new Error(`${file}: not 16 kHz mono 16-bit`);
  return new Int16Array(b.buffer.slice(b.byteOffset + at, b.byteOffset + b.length - ((b.length - at) % 2)));
}
const silence = (seconds) => new Int16Array(Math.round(seconds * 16000));
/** A quiet room: a little noise, not digital silence. */
const room = (seconds) => Int16Array.from(silence(seconds), () => Math.round((Math.random() - 0.5) * 60));

async function newPage(origin) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const key = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const headers = { "content-type": "application/json", Origin: origin };
  const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers, body: str({ key, name: "Test App" }) })).json();
  spawnSync(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, encoding: "utf8", input: "" });
  const { device } = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key}`)).json();
  return { pair, key, device, origin, nextId: 1, pending: new Map(), heard: [], strays: [] };
}

async function open(page) {
  const ts = Date.now();
  const sig = b64(await crypto.subtle.sign("Ed25519", page.pair.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${page.device}\n${ts}`)));
  page.ws = new WebSocket(`${RELAY}/v1/connect?device=${page.device}&key=${page.key}&ts=${ts}&sig=${sig}`, { headers: { Origin: page.origin } });
  await within(new Promise((online) => page.ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status" && m.params.device === "online") return online();
    if (m.id !== undefined && !m.method) return page.pending.has(m.id) ? page.pending.get(m.id)(m) : page.strays.push(m);
    if (m.method) page.heard.push({ at: performance.now(), ...m });
    if (process.env.DEBUG && m.method?.startsWith("_webacp/voice/")) console.log("   ", m.method, str(m.params));
  })), 8000);
  page.request = (method, params = {}) => {
    const id = page.nextId++;
    const answer = new Promise((r) => page.pending.set(id, r));
    page.ws.send(str({ jsonrpc: "2.0", id, method, params }));
    return within(answer, 60000);
  };
  page.notify = (method, params) => page.ws.send(str({ jsonrpc: "2.0", method, params }));
  return page;
}

async function hear(page, test, ms = 30000) {
  for (let waited = 0; waited < ms; waited += 20) {
    const found = page.heard.find(test);
    if (found) return found;
    await sleep(20);
  }
  return null;
}

/**
 * The page's microphone: `samples` sent 64 ms at a time, `speed` times faster than real time; while the agent's
 * voice plays (`playing()`), each piece says what was playing, as a page that plays it does.
 */
async function talk(page, samples, { speed = 1, playing = () => null } = {}) {
  const PIECE = 1024;
  const t0 = performance.now();
  for (let i = 0; i < samples.length; i += PIECE) {
    const piece = samples.subarray(i, i + PIECE);
    const params = { data: Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength).toString("base64") };
    const p = playing();
    if (p) params.playing = p;
    page.notify("_webacp/voice/hear", params);
    const due = t0 + ((i + PIECE) / 16000) * 1000 / speed;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
  }
}

const page = await newPage("https://call.example");
const up = spawn(bin, ["up", "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => { upLog += d; if (process.env.DEBUG) fs.appendFileSync(process.env.DEBUG, d); });
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
check(upLog.includes("connected to the relay"), "device is up", upLog.slice(-500));

try {
  await sleep(2000);
  await open(page);
  const info = (await page.request("_webacp/info")).result;
  check(info?.speech?.call?.rate === 16000, "the device says it takes calls, at 16 kHz", str(info?.speech));
  await page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake" } } });
  const sessionId = (await page.request("session/new", { cwd: root, mcpServers: [] })).result.sessionId;
  const refused = await page.request("_webacp/voice/call", { sessionId: "nobody" });
  check(refused.error?.code === -32602, "a call in a session the channel does not have is refused", str(refused));
  const call = await page.request("_webacp/voice/call", { sessionId, pause: 1, context: [{ type: "text", text: "(from the page)" }] });
  check(call.result?.rate === 16000 && call.result?.encoding === "s16le", "the call is on", str(call));

  // 1. The person says something and pauses: it reaches the agent as words, and the reply is read aloud.
  const t0 = performance.now();
  await talk(page, room(1), { speed: 4 });
  await talk(page, pcmOf(english), { speed: 4 });
  const startedTalking = await hear(page, (m) => m.method === "_webacp/voice/hearing" && m.params.on === true, 1000);
  check(!!startedTalking, "the device notices the person talking");
  await talk(page, room(1.6), { speed: 4 });
  const heard = await hear(page, (m) => m.method === "_webacp/voice/heard");
  check(/\w{3,}/.test(heard?.params.text ?? ""), `their words are heard (${((heard?.at ?? NaN) - t0).toFixed(0)} ms after the audio began): "${heard?.params.text}"`, str(heard?.params));
  const turn = heard?.params.turn;
  let prompt;
  for (let i = 0; i < 100 && !(prompt = logged().find((e) => e.text?.includes(heard?.params.text))); i++) await sleep(50);
  check(!!prompt && prompt.text.includes("(Voice conversation:") && prompt.text.includes("(from the page)"), "the agent gets them, with the voice note and the page's context", str(prompt));
  const firstAudio = await hear(page, (m) => m.method === "_webacp/speech/audio" && m.params.stream === "call-1");
  check(!!firstAudio, `the reply is read aloud (first sound ${((firstAudio?.at ?? NaN) - (heard?.at ?? NaN)).toFixed(0)} ms after the words were heard)`);
  const ended = await hear(page, (m) => m.method === "_webacp/voice/turn_ended" && m.params.turn === turn);
  check(ended?.params.stopReason === "end_turn", "the turn's end is told", str(ended?.params));
  check(page.strays.length === 0, "the answer to the device's own prompt does not reach the page", str(page.strays));
  const done = await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === "call-1");
  const said = page.heard.filter((m) => m.method === "_webacp/speech/audio" && m.params.stream === "call-1" && m.params.text).map((m) => m.params.text).join(" ");
  check(!!done && said.length > 100 && said.length < REPLY.length, `its gist is read, not all of it (${said.length} of ${REPLY.length} characters)`, said);

  // 2. Talking over the next reply: its voice ducks, then stops; the agent's turn is cancelled.
  page.heard = [];
  await talk(page, pcmOf(english), { speed: 4 });
  await talk(page, room(1.6), { speed: 4 });
  const heard2 = await hear(page, (m) => m.method === "_webacp/voice/heard");
  const audio2 = await hear(page, (m) => m.method === "_webacp/speech/audio" && m.params.stream === "call-2");
  check(!!audio2, "a second turn, its reply being read");
  // The page plays the pieces as they come (each about as long as it is): the one playing now.
  const playStart = performance.now();
  const playing = () => {
    const pieces = page.heard.filter((m) => m.method === "_webacp/speech/audio" && m.params.stream === "call-2");
    let t = playStart;
    for (const m of pieces) {
      t += (Buffer.from(m.params.data, "base64").length / 2 / m.params.rate) * 1000;
      if (t > performance.now()) return { stream: "call-2", seq: m.params.seq };
    }
    return pieces.length && !page.heard.some((m) => m.method === "_webacp/voice/barge" && m.params.action === "interrupt") ? { stream: "call-2", seq: pieces.at(-1).params.seq } : null;
  };
  await talk(page, room(2.5), { playing });
  const overAt = performance.now();
  await talk(page, pcmOf(german).subarray(0, 16000 * 2), { playing });
  const duck = page.heard.find((m) => m.method === "_webacp/voice/barge" && m.params.action === "duck");
  const interrupt = page.heard.find((m) => m.method === "_webacp/voice/barge" && m.params.action === "interrupt");
  check(!!duck && !!interrupt && interrupt.at - overAt < 1500, `talking over it: ducked, then stopped ${((interrupt?.at ?? NaN) - overAt).toFixed(0)} ms after they began`, str(page.heard.filter((m) => m.method === "_webacp/voice/barge").map((m) => m.params)));
  check(!page.heard.slice(0, page.heard.indexOf(duck)).some((m) => m.method === "_webacp/voice/barge"), "nothing before they spoke (its echo-free voice alone ducks nothing)");
  const stopped = await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === "call-2", 5000);
  check(stopped?.params.stopped === true, "its voice stops", str(stopped?.params));
  const ended2 = await hear(page, (m) => m.method === "_webacp/voice/turn_ended" && m.params.turn === heard2?.params.turn, 5000);
  check(ended2?.params.stopReason === "cancelled" && logged().some((e) => e.cancel === sessionId), "the agent's turn is cancelled", str(ended2?.params));
  await talk(page, pcmOf(german).subarray(16000 * 2), { speed: 4 });
  await talk(page, room(1.6), { speed: 4 });
  const heard3 = await hear(page, (m) => m.method === "_webacp/voice/heard" && m.params.turn !== heard2?.params.turn);
  let prompt3;
  for (let i = 0; i < 100 && !(prompt3 = logged().find((e) => heard3 && e.text?.includes(heard3.params.text))); i++) await sleep(50);
  check(/They heard it up to "[^"]+"/.test(prompt3?.text ?? ""), "the next prompt tells the agent how far they heard it", prompt3?.text);
  check(heard3?.params.text.length > 0, `what they said over it is heard too: "${heard3?.params.text}"`);

  // 3. Hanging up: nothing more is heard.
  await page.request("_webacp/voice/hangup");
  page.heard = [];
  await talk(page, pcmOf(english), { speed: 8 });
  await talk(page, room(1.6), { speed: 8 });
  await sleep(1000);
  check(!page.heard.some((m) => m.method.startsWith("_webacp/voice/")), "after hanging up, nothing is heard");
} finally {
  up.kill();
  await sleep(300);
  // (`up` may have been installing agents found on this computer into the test's folder: their files may still land.)
  try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); } catch (error) { console.log(`(left ${home}: ${error.code})`); }
  page.ws?.close();
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
