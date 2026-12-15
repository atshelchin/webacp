import { spawn, spawnSync, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RELAY, b64, sleep } from "./lib.mjs";

// Local test accounts only. The account suite exercises a free trial;
// program keys run with an active membership throughout.
export function accountFixture(bin, { trial = false } = {}) {
  const SUB3_PORT = Number(process.env.WEBACP_E2E_SUB3_PORT ?? 8799);
  const SUB3 = `http://127.0.0.1:${SUB3_PORT}`;
  const str = JSON.stringify;

  const members = new Set();
  const tokenKey = crypto.generateKeyPairSync("ed25519");
  const sub3 = http.createServer((req, res) => {
    const url = new URL(req.url, SUB3);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/.well-known/jwks.json") {
      const x = tokenKey.publicKey.export({ format: "jwk" }).x;
      return res.end(str({ keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: "test", x }] }));
    }
    if (url.pathname === "/v1/access") {
      const active = !trial || members.has(url.searchParams.get("user"));
      return res.end(str({ membership: active ? { active: true, end: Math.floor(Date.now() / 1000) + 86400 } : null, lifetime: [] }));
    }
    res.statusCode = 404; res.end("{}");
  }).listen(SUB3_PORT, "127.0.0.1");

  function token(owner, audience, issued = Math.floor(Date.now() / 1000)) {
    const enc = (o) => b64(Buffer.from(str(o)));
    const input = `${enc({ alg: "EdDSA", typ: "JWT", kid: "test" })}.${enc({ iss: SUB3, sub: owner, aud: audience, iat: issued, exp: issued + 7 * 86400 })}`;
    return `${input}.${b64(crypto.sign(null, Buffer.from(input), tokenKey.privateKey))}`;
  }

  // --- wallets and sub3's messages ---
  const wallet = () => {
    const key = `0x${crypto.randomBytes(32).toString("hex")}`;
    return { key, address: execFileSync("cast", ["wallet", "address", "--private-key", key], { encoding: "utf8" }).trim() };
  };
  const signWith = (w, message) => execFileSync("cast", ["wallet", "sign", "--private-key", w.key, message], { encoding: "utf8" }).trim();
  const iso = (s) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  // kind: "plain", "browser", or a use label ("program-<device id>", "ci", …): sub3's general form (contract §2).
  function signIn(w, audience, key, { kind = "browser", issued = Math.floor(Date.now() / 1000), days = 30 } = {}) {
    const until = issued + days * 86400;
    const statement = kind === "plain" ? `Sign in to ${audience} with sub3.`
      : kind === "browser" ? `Sign in to ${audience} with sub3, and let the key it keeps in this browser act for you there until ${iso(until)}.`
      : `Sign in to ${audience} with sub3, and let its "${kind}" key, which may be used outside this browser, act for you there until ${iso(until)}.`;
    const lines = [
      `127.0.0.1:${SUB3_PORT} wants you to sign in with your Ethereum account:`, w.address, "", statement, "",
      `URI: ${SUB3}/login`, "Version: 1", "Chain ID: 5042", `Nonce: ${crypto.randomBytes(32).toString("hex")}`, `Issued At: ${iso(issued)}`,
      ...(kind === "plain" ? [] : [`Expiration Time: ${iso(until)}`]),
      "Resources:", `- ${audience}`, ...(kind === "plain" ? [] : [`- urn:sub3:key:ed25519:${key}`]),
      ...(kind === "plain" || kind === "browser" ? [] : [`- urn:sub3:key-use:${kind}`]),
    ];
    const message = lines.join("\n");
    return { message, signature: signWith(w, message) };
  }

  // --- the computer ---
  const home = fs.mkdtempSync(path.join(os.tmpdir(), trial ? "webacp-account-" : "webacp-program-key-"));
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");
  fs.writeFileSync(path.join(home, "config.toml"), `apps_dir = ${str(path.join(home, "apps"))}
  [[agents]]
  id = "fake"
  name = "Fake"
  command = "node"
  args = [${str(fake)}]
  env = { FAKE_AGENT_LOG = ${str(path.join(home, "agent.jsonl"))} }
  [account]
  sub3 = ${str(SUB3)}
  chain_id = 5042
  rpc = "http://127.0.0.1:9"
  `);
  const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: "webacp=info", WEBACP_NO_BROWSER: "1" };
  const owner = wallet(), stranger = wallet();
  const ownerLower = owner.address.toLowerCase();
  const cli = (...args) => spawnSync(bin, args, { env, encoding: "utf8" });

  // `webacp login`, with this script as the browser: it signs in on the page
  // the CLI names and hands the result to the CLI's loopback address.
  async function login(w, { audience } = {}) {
    const p = spawn(bin, ["login", "--relay", RELAY], { env, stdio: ["ignore", "ignore", "pipe"] });
    const exited = new Promise(resolve => p.once("exit", resolve));
    let log = ""; p.stderr.on("data", (d) => (log += d));
    for (let i = 0; i < 100 && !log.includes("/login?"); i++) await sleep(100);
    const back = decodeURIComponent(/return=([^\s]+)/.exec(log)?.[1] ?? "");
    const loopback = new URL(back).origin;
    const siwe = signIn(w, audience ?? loopback, null, { kind: "plain" });
    const result = { address: w.address, token: token(w.address.toLowerCase(), loopback), expiresAt: 0, siwe };
    // As the callback page does: the nonce it is served, the result beside it, as JSON.
    const nonce = /const nonce = "([^"]+)"/.exec(await (await fetch(back)).text())?.[1];
    await fetch(new URL("result", back), {
      method: "POST", headers: { Origin: loopback, "content-type": "application/json" },
      body: str({ result: b64(Buffer.from(str(result))), nonce }),
    });
    return { code: await exited, log };
  }
  return { sub3, members, signIn, token, login, cli, env, home, owner, stranger, ownerLower };
}
