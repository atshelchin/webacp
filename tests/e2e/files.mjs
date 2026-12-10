// Reading files from a page (docs/PROTOCOL.md §3.12): whole files, parts of large ones (what the file viewer at
// webacp.dev/f plays and seeks audio and video with), and the files webacp never sends: outside the shared folders,
// or holding secrets. No agent needed.
// node tests/e2e/files.mjs <webacp> <root>
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [bin, rootArg] = process.argv.slice(2);
const RELAY = "ws://127.0.0.1:8787";
const HTTP = "http://127.0.0.1:8787";
let failures = 0;
const check = (ok, what, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${extra})` : ""}`); if (!ok) failures++; };
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);
const str = JSON.stringify;

const root = fs.realpathSync(rootArg);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "webacp-files-"));
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info" };
const dir = fs.mkdtempSync(path.join(root, "files-"));
const big = crypto.randomBytes(3_000_000 + 123);
fs.writeFileSync(path.join(dir, "clip.mp4"), big);
fs.writeFileSync(path.join(dir, "notes.md"), "# Notes\n");
fs.writeFileSync(path.join(dir, ".env"), "TOKEN=secret\n");
fs.writeFileSync(path.join(dir, ".env.example"), "TOKEN=\n");
fs.mkdirSync(path.join(dir, ".ssh"));
fs.writeFileSync(path.join(dir, ".ssh", "config"), "Host x\n");
fs.writeFileSync(path.join(dir, "server.pem"), "-----BEGIN PRIVATE KEY-----\n");
const outside = path.join(home, "outside.txt");
fs.writeFileSync(outside, "not shared\n");

const pair = await globalThis.crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
const key = b64(await globalThis.crypto.subtle.exportKey("raw", pair.publicKey));
const created = await (await fetch(`${HTTP}/v1/pair`, { method: "POST", headers: { "content-type": "application/json", Origin: "https://files.example" }, body: str({ key, name: "Files" }) })).json();
spawnSync(bin, ["pair", created.code, "--relay", RELAY, "--yes"], { env, encoding: "utf8", input: "" });
const { device } = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key}`)).json();

const up = spawn(bin, ["up", "--root", root], { env, stdio: ["ignore", "ignore", "pipe"] });
let upLog = ""; up.stderr.on("data", (d) => (upLog += d));
for (let i = 0; i < 200 && !upLog.includes("connected to the relay"); i++) await sleep(100);
check(upLog.includes("connected to the relay"), "device is up", upLog);

try {
  const ts = Date.now();
  const sig = b64(await globalThis.crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(`webacp/connect/v1\n${device}\n${ts}`)));
  const ws = new WebSocket(`${RELAY}/v1/connect?device=${device}&key=${key}&ts=${ts}&sig=${sig}`, { headers: { Origin: "https://files.example" } });
  const pending = new Map();
  let nextId = 1;
  await within(new Promise((online) => ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.method === "_webacp/status" && m.params.device === "online") return online();
    if (m.id !== undefined && !m.method) pending.get(m.id)?.(m);
  })), 8000);
  const request = (method, params = {}) => {
    const id = nextId++;
    const answer = new Promise((r) => pending.set(id, r));
    ws.send(str({ jsonrpc: "2.0", id, method, params }));
    return within(answer, 20000);
  };
  const read = (name, extra = {}) => request("_webacp/file/read", { path: path.join(dir, name), ...extra });

  let r = await read("notes.md");
  check(r?.result?.text === "# Notes\n" && r.result.mime === "text/markdown" && r.result.modified > 0, "a whole file, with its type and time", str(r));
  r = await read("clip.mp4", { preview: true });
  check(r?.error?.code === -32602, "a 3 MB file is too large to read whole for a preview", str(r));

  r = await read("clip.mp4", { offset: 0, length: 0 });
  check(r?.result?.size === big.length && r.result.mime === "video/mp4" && r.result.base64 === "", "its size and type, reading nothing", str(r).slice(0, 200));
  const parts = [];
  let offset = 0;
  for (;;) {
    r = await read("clip.mp4", { offset, length: 5_000_000 });
    const bytes = Buffer.from(r?.result?.base64 ?? "", "base64");
    if (!bytes.length) break;
    parts.push(bytes);
    offset += bytes.length;
    if (parts.length > 10) break;
  }
  check(parts.length === 3 && parts[0].length === 1 << 20, "read in parts of at most 1 MiB", parts.map((p) => p.length).join());
  check(Buffer.concat(parts).equals(big), "the parts make the file exactly");
  r = await read("clip.mp4", { offset: 2_999_000, length: 100 });
  check(Buffer.from(r?.result?.base64 ?? "", "base64").equals(big.subarray(2_999_000, 2_999_100)), "a part from the middle (seeking)");
  r = await read("clip.mp4", { offset: -1 });
  check(r?.error?.code === -32602, "a bad offset is refused", str(r));

  for (const name of [".env", ".ssh/config", "server.pem"]) {
    r = await read(name);
    check(r?.error?.code === -32001 && /passwords or keys/.test(r.error.message), `${name} is never sent`, str(r));
    r = await read(name, { offset: 0 });
    check(r?.error?.code === -32001, `${name} is never sent in parts either`, str(r));
  }
  r = await read(".env.example");
  check(Buffer.from(r?.result?.base64 ?? "", "base64").toString() === "TOKEN=\n", "an example .env is", str(r));
  r = await request("_webacp/file/read", { path: outside, offset: 0 });
  check(r?.error?.code === -32602 && /not inside a folder/.test(r.error.message), "nothing outside the shared folders", str(r));
  r = await request("_webacp/file/read", { path: path.join(home, "device.key") });
  check(r?.error?.code !== undefined && !r.result, "not webacp's own keys", str(r));
  ws.close();
} finally {
  up.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
