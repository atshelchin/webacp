// Speech on the computer (docs/DESIGN.md §18, PROTOCOL.md §3.8): what is installed, reading a reply aloud sentence by
// sentence as it arrives, stopping, choosing a voice, hearing a recording, and a voice message reaching the agent as
// words. Needs the local relay (crates/webacp-relay: npm run dev), a built speech program and installed models.
//
// node tests/e2e/speech.mjs <webacp> <root> <speech-models-dir>
//   <speech-models-dir>: a `speech/models` folder with Japanese, Russian, Mandarin, Cantonese, English and German installed (`webacp speech add ja ru zh yue en de`).
//   WEBACP_SPEECH_BIN: the speech program (default: target/release/webacp-speech).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [bin, root, models] = process.argv.slice(2);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);
const str = JSON.stringify;

const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-speech-"));
fs.mkdirSync(path.join(home, "data", "speech"), { recursive: true });
fs.symlinkSync(path.resolve(models), path.join(home, "data", "speech", "models"));
const logFile = path.join(home, "agent.jsonl");
fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(path.join(home, "apps"))}
[speech]
auto = false
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(path.join(HERE, "fake-agent.mjs"))}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
`);
const speechBin = process.env.WEBACP_SPEECH_BIN ?? path.resolve(HERE, "../../target/release/webacp-speech");
const env = { ...process.env, WEBACP_HOME: home, WEBACP_SPEECH_BIN: speechBin, RUST_LOG: "webacp=info" };
const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

async function newPage(origin) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
  const key = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const headers = { "content-type": "application/json", Origin: origin };
  const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers, body: str({ key, name: "Test App" }) })).json();
  spawnSync(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, encoding: "utf8", input: "" });
  const { device } = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key}`)).json();
  return { pair, key, device, origin, nextId: 1, pending: new Map(), heard: [] };
}

async function open(page) {
  const ts = Date.now();
  const sig = b64(await crypto.subtle.sign("Ed25519", page.pair.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${page.device}\n${ts}`)));
  page.ws = new WebSocket(`${RELAY}/v1/connect?device=${page.device}&key=${page.key}&ts=${ts}&sig=${sig}`, { headers: { Origin: page.origin } });
  await within(new Promise((online) => page.ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status" && m.params.device === "online") return online();
    if (m.id !== undefined && !m.method) return page.pending.get(m.id)?.(m);
    if (m.method) page.heard.push({ at: performance.now(), ...m });
  })), 8000);
  page.request = (method, params = {}) => {
    const id = page.nextId++;
    const answer = new Promise((r) => page.pending.set(id, r));
    page.ws.send(str({ jsonrpc: "2.0", id, method, params }));
    return within(answer, 60000);
  };
  return page;
}

/** Wait until the page has heard a notification matching `test`. */
async function hear(page, test, ms = 30000) {
  for (let waited = 0; waited < ms; waited += 50) {
    const found = page.heard.find(test);
    if (found) return found;
    await sleep(50);
  }
  return null;
}

function wav(pcm16, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm16.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([h, pcm16]);
}

const page = await newPage("https://voice.example");
const up = spawn(bin, ["up", "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
check(upLog.includes("connected to the relay"), "device is up", upLog.slice(-500));

try {
  await sleep(2000);
  await open(page);

  // What is installed.
  const info = (await page.request("_webacp/info")).result;
  check(info?.speech?.engine === "webacp-speech" && info.speech.languages.includes("ja"), "the device says it has Japanese speech", str(info?.speech));
  const sinfo = (await page.request("_webacp/speech/info")).result;
  const ja = sinfo?.languages?.ja;
  check(ja?.installed === true && ja.voice === "supertonic3:F1", "speech info: Japanese installed, its default voice", str(ja));
  check(ja?.voices?.length === 10 && ja.voices.some((v) => v.id === "supertonic3:M2"), "speech info: its ten voices", str(ja?.voices?.map((v) => v.id)));
  check(sinfo?.languages?.ru?.installed === true && sinfo.languages.ru.recognizer.startsWith("Parakeet"), "speech info: Russian, heard by Parakeet", str(sinfo?.languages?.ru));
  const missing = Object.entries(sinfo?.languages ?? {}).find(([, l]) => !l.installed);
  check(!missing || missing[1].download > 0, "speech info: a language not installed, and its download size", str(missing));

  // Warm the models, then read a reply aloud as it "arrives".
  const warm = (await page.request("_webacp/speech/warm", { lang: "ja" })).result;
  check(warm?.warming === true, "warming the models", str(warm));
  await sleep(3000);
  const reply = "はい、わかりました。まず設定ファイルを開いて、ポート番号を確認してください。次に、サーバーを再起動します。";
  page.heard = [];
  const started = performance.now();
  let firstComplete = null;
  for (let i = 0; i < reply.length; i += 3) {
    const r = await page.request("_webacp/speech/say", { stream: "r1", text: reply.slice(i, i + 3), lang: "ja-JP", more: true });
    if (i === 0) check(r.result?.voice === "supertonic3:F1" && r.result?.lang === "ja", "say: the voice and language used", str(r));
    if (firstComplete === null && reply.slice(0, i + 3).includes("。")) firstComplete = performance.now();
    await sleep(25);
  }
  await page.request("_webacp/speech/say", { stream: "r1", text: "", lang: "ja", more: false });
  const done = await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === "r1");
  const audio = page.heard.filter((m) => m.method === "_webacp/speech/audio" && m.params.stream === "r1");
  check(done && done.params.stopped === false, "the reply is read to the end", str(done?.params));
  check(audio.length > 3 && audio.every((m, i) => m.params.seq === i && m.params.rate === 24000), "audio comes in order, 24 kHz", str(audio.map((m) => m.params.seq)));
  const firstAudio = audio[0]?.at ?? Infinity;
  const latency = firstAudio - firstComplete;
  check(latency < 1500, `first sound ${latency.toFixed(0)} ms after the first sentence was complete`, "too slow");
  const sentences = audio.filter((m) => m.params.text).map((m) => m.params.text);
  check(sentences.length === 3 && sentences[0] === "はい、わかりました。", "said sentence by sentence", str(sentences));
  const pcm = Buffer.concat(audio.map((m) => Buffer.from(m.params.data, "base64")));
  const seconds = pcm.length / 2 / 24000;
  check(seconds > 4 && seconds < 20, `${seconds.toFixed(1)} s of speech`);
  console.log(`      (reply sent over ${((performance.now() - started) / 1000).toFixed(1)} s; speech ${seconds.toFixed(1)} s)`);

  // Hear it back.
  const heard = (await page.request("_webacp/speech/transcribe", { data: wav(pcm, 24000).toString("base64"), lang: "ja" })).result;
  check(heard?.lang === "ja" && heard.text.includes("設定ファイル") && heard.text.includes("再起動"), "what was said is heard back", str(heard));

  // Another voice; an unknown one falls back to the default.
  const m2 = (await page.request("_webacp/speech/say", { stream: "v", text: "こんにちは。", lang: "ja", voice: "supertonic3:M2" })).result;
  check(m2?.voice === "supertonic3:M2", "a voice the page chose", str(m2));
  const bad = (await page.request("_webacp/speech/say", { stream: "v2", text: "こんにちは。", lang: "ja", voice: "nope:x" })).result;
  check(bad?.voice === "supertonic3:F1", "an unknown voice: the default", str(bad));
  const unknown = await page.request("_webacp/speech/say", { stream: "v3", text: "Hallo.", lang: "nl" });
  check(unknown.error && /no speech for|not installed/.test(unknown.error.message), "a language without speech is refused", str(unknown));

  // Russian: Supertonic speaks, Parakeet hears.
  page.heard = [];
  await page.request("_webacp/speech/say", { stream: "ru", text: "Сегодня хорошая погода. Давайте погуляем в парке.", lang: "ru" });
  await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === "ru");
  const ruPcm = Buffer.concat(page.heard.filter((m) => m.method === "_webacp/speech/audio").map((m) => Buffer.from(m.params.data, "base64")));
  const ruHeard = (await page.request("_webacp/speech/transcribe", { data: wav(ruPcm, 24000).toString("base64"), lang: "ru" })).result;
  check(/погод/i.test(ruHeard?.text ?? "") && /парк/i.test(ruHeard?.text ?? ""), "Russian said and heard back", str(ruHeard));
  await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === "v2");

  // Mandarin (MOSS) and Cantonese (canto): spoken frame by frame, so the first sound comes early; heard back.
  for (const [lang, text, words] of [["zh", "今天天气很好，我们一起去公园散步吧。", ["天气", "公园"]], ["yue", "我哋下次再嚟啦。", ["下次"]], ["en", "The meeting starts at half past three.", ["meeting", "three"]], ["de", "Morgen wird es regnen.", ["Morgen", "regnen"]]]) {
    page.heard = [];
    const asked = performance.now();
    await page.request("_webacp/speech/say", { stream: lang, text, lang });
    const first = await hear(page, (m) => m.method === "_webacp/speech/audio" && m.params.stream === lang);
    await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === lang);
    const pcm = Buffer.concat(page.heard.filter((m) => m.method === "_webacp/speech/audio").map((m) => Buffer.from(m.params.data, "base64")));
    const back = (await page.request("_webacp/speech/transcribe", { data: wav(pcm, 24000).toString("base64"), lang })).result;
    const latency = (first?.at ?? Infinity) - asked;
    check(words.every((w) => back?.text?.includes(w)), `${lang}: said and heard back (first sound after ${latency.toFixed(0)} ms)`, str(back));
    // Not told the language: the right recognizer still hears it.
    const guessed = (await page.request("_webacp/speech/transcribe", { data: wav(pcm, 24000).toString("base64") })).result;
    check(words.every((w) => guessed?.text?.includes(w)), `${lang}: heard without being told the language`, str(guessed));
  }

  // A Chinese sentence for an English voice: said by the Mandarin voice.
  page.heard = [];
  const mixed = (await page.request("_webacp/speech/say", { stream: "mix", text: "Here is the plan. 今天下午三点去医院看牙医。", lang: "en" })).result;
  await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === "mix");
  const mixPcm = Buffer.concat(page.heard.filter((m) => m.method === "_webacp/speech/audio").map((m) => Buffer.from(m.params.data, "base64")));
  const mixHeard = (await page.request("_webacp/speech/transcribe", { data: wav(mixPcm, 24000).toString("base64"), lang: "zh" })).result;
  check(mixed?.voice?.startsWith("pocket-en") && /牙医|医院/.test(mixHeard?.text ?? ""), "a sentence in another language gets that language's voice", str(mixHeard));

  // Stop in the middle.
  page.heard = [];
  await page.request("_webacp/speech/say", { stream: "long", text: "これはとても長い文章です。一文目を読み終わる前に止めます。二文目も三文目も、読まれないはずです。四文目もあります。", lang: "ja" });
  await hear(page, (m) => m.method === "_webacp/speech/audio" && m.params.stream === "long");
  await page.request("_webacp/speech/stop", { stream: "long" });
  const stopped = await hear(page, (m) => m.method === "_webacp/speech/done" && m.params.stream === "long");
  const n = page.heard.filter((m) => m.method === "_webacp/speech/audio").length;
  await sleep(2000);
  const after = page.heard.filter((m) => m.method === "_webacp/speech/audio").length;
  check(stopped?.params.stopped === true && after === n, "stop: it ends at once, nothing more comes", `stopped=${str(stopped?.params)} audio ${n} → ${after}`);

  // A voice message reaches the agent as words.
  page.heard = [];
  await page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: "fake" } } });
  const session = await page.request("session/new", { cwd: root, mcpServers: [] });
  await page.request("session/prompt", { sessionId: session.result.sessionId, prompt: [{ type: "audio", mimeType: "audio/wav", data: wav(pcm, 24000).toString("base64") }] });
  const told = logged().map((e) => e.text ?? "").find((t) => t.includes("Voice message")) ?? "";
  check(told.includes("transcribed on this computer") && told.includes("設定ファイル"), "a voice message reaches the agent as words", told.slice(0, 200));
  const transcript = await hear(page, (m) => m.method === "_webacp/voice/transcript", 2000);
  check(transcript?.params?.text?.includes("設定ファイル") && transcript.params.language === "ja", "the page is told the words", str(transcript?.params));
} finally {
  page.ws?.close();
  up.kill();
  await sleep(300);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
