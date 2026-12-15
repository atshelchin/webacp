// What every end-to-end script needs: base64url, waiting, a page's signing
// key, and PASS/FAIL lines with a count. Each script keeps the helpers it
// tunes for itself (opening a connection, starting a device).

/** The local relay: WEBACP_E2E_RELAY, default ws://127.0.0.1:8787. */
export const RELAY = process.env.WEBACP_E2E_RELAY ?? "ws://127.0.0.1:8787";
export const HTTP = RELAY.replace(/^ws/, "http");

export const b64 = (buf) => Buffer.from(buf).toString("base64url");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** `p`, or "timeout" after `ms`. */
export const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "timeout")]);

/** A page's Ed25519 key (PROTOCOL §2.1): `{ pair, pub }`. */
export async function newKey(extractable = false) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, extractable, ["sign", "verify"]);
  return { pair, pub: b64(await crypto.subtle.exportKey("raw", pair.publicKey)) };
}
/** `text` signed with a key from `newKey`, base64url. */
export const sign = async (key, text) => b64(await crypto.subtle.sign("Ed25519", key.pair.privateKey, new TextEncoder().encode(text)));

export const results = { failures: 0 };
const shown = (extra) => (typeof extra === "string" ? extra : JSON.stringify(extra)).slice(0, 900);
/** One PASS/FAIL line; `extra` is shown when the check fails. */
export const check = (ok, what, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${!ok && extra !== "" ? `  (${shown(extra)})` : ""}`);
  if (!ok) results.failures++;
};
/** The summary line, and the exit code. */
export function finish() {
  console.log(results.failures ? `\n${results.failures} FAILED` : "\nall passed");
  process.exit(results.failures ? 1 : 0);
}
