// Accounts (docs/DESIGN.md §14): a computer signs in with a wallet, a page
// signed in with the same wallet connects without pairing, and the device
// lets it in only with the owner's own signature for the page's key. A
// stand-in sub3 (token keys, memberships) and the fake agent: no quota spent.
// Wallet signatures by Foundry's `cast`.
//
// A relay that trusts the stand-in sub3, with a short free "week":
//   (cd crates/webacp-relay && npm run dev -- --var SUB3:http://127.0.0.1:8799 \
//      --var SUB3_PRODUCT:webacp/test --var TRIAL_MS:25000 --var ACCESS_TTL_MS:500)
// node --experimental-strip-types tests/e2e/account.mjs <webacp> <root> <clients/ts/index.ts>
import fs from "node:fs";
import path from "node:path";
import { RELAY, HTTP, sleep, within, check, sign as signEd, newKey, finish, startDevice, pairDevice } from "./lib.mjs";
import { accountFixture } from "./account-fixture.mjs";

const [bin, root, e2ePath] = process.argv.slice(2);
const E2E = await import(e2ePath);
const ORIGIN = "https://books.example";
const str = JSON.stringify;
const { sub3, members, signIn, token, login, cli, env, home, owner, stranger, ownerLower } = accountFixture(bin, { trial: true });

class Page {
  constructor(key, device, devicePub, { origin = ORIGIN, token: t } = {}) {
    Object.assign(this, { key, device, devicePub, origin, token: t, nextId: 1, pending: new Map(), session: null, chain: Promise.resolve(), notes: [] });
  }
  async open() {
    const ts = Date.now();
    const sig = await signEd(this.key, `webacp/connect/v1\n${this.device}\n${ts}`);
    const q = this.token ? `&token=${this.token}` : "";
    this.ws = new WebSocket(`${RELAY}/v1/connect?device=${this.device}&key=${this.key.pub}&ts=${ts}&sig=${sig}${q}`, { headers: { Origin: this.origin } });
    this.closed = new Promise((r) => {
      this.ws.addEventListener("close", (e) => r({ code: e.code, reason: e.reason }));
      this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.method === "_webacp/closed") r(m.params); });
    });
    let online; const isOnline = new Promise((r) => (online = r));
    this.accepted = new Promise((r) => (this.accept = r));
    this.ws.addEventListener("message", async (e) => {
      const m = JSON.parse(e.data);
      if (m.method === "_webacp/status") { if (m.params.device === "online") online(true); return; }
      if (m.method === "_webacp/e2e/accept") return this.accept(m.params);
      if (m.method === "_webacp/e2e/refused") return this.accept({ refused: m.params.reason });
      const inner = m.method === "_webacp/e2e" ? JSON.parse(await this.session.open(m.params)) : m;
      if (inner.id !== undefined && !inner.method) { this.pending.get(inner.id)?.(inner); this.pending.delete(inner.id); } else this.notes.push(inner);
    });
    const first = await within(Promise.race([isOnline, this.closed]), 8000);
    return first === true ? this : first;
  }
  async offer(grant, label = "test browser") {
    const offer = await E2E.makeOffer(this.key.pair.privateKey, this.device);
    this.ws.send(str({ jsonrpc: "2.0", method: "_webacp/e2e/offer", params: { ...offer.params, ...(grant ? { grant, label } : {}) } }));
    const acc = await within(Promise.race([this.accepted, this.closed.then((c) => ({ refused: c.reason }))]), 10000);
    if (acc === "timeout" || acc.refused !== undefined) return acc;
    this.session = await E2E.finishOffer(offer, acc, this.device, this.devicePub);
    return "ok";
  }
  request(method, params = {}) {
    const id = this.nextId++;
    const answer = new Promise((r) => this.pending.set(id, r));
    const text = str({ jsonrpc: "2.0", id, method, params });
    this.chain = this.chain.then(async () => this.ws.send(this.session ? await this.session.seal(text) : text));
    return within(answer, 10000);
  }
}

const devicesOf = async (t, origin = ORIGIN) => {
  const r = await fetch(`${HTTP}/v1/devices`, { headers: { Authorization: `Bearer ${t}`, Origin: origin } });
  return { status: r.status, body: await r.json() };
};

let up;
try {
  // 1. The computer signs in.
  const signedIn = await login(owner);
  const account = JSON.parse(fs.readFileSync(path.join(home, "account.json"), "utf8"));
  check(signedIn.code === 0 && account.owner === ownerLower && !account.token, "`webacp login` keeps the owner and tells the relay", signedIn.log);
  const wrongSite = await login(owner, { audience: "https://evil.example" });
  check(wrongSite.code !== 0, "a sign-in made for another site is not taken for this computer", wrongSite.log.slice(-200));

  up = startDevice(bin, root, env, "--relay", RELAY);
  check(await up.ready === true, "the computer shares", up.log.slice(-1500));

  // 2. A page signed in with the same wallet finds the computer.
  const pageToken = token(ownerLower, ORIGIN);
  const deviceId = cli("status").stdout.match(/Device\s+(\S+)/)?.[1];
  let r = await devicesOf(pageToken);
  const device = r.body.devices?.find((d) => d.id === deviceId);
  check(r.status === 200 && device?.online === true && (await E2E.deviceIdOf(device.pub)) === device.id, "the page finds the computer, online, with its key", str(r.body));
  check((await devicesOf(pageToken, "https://other.example")).status === 401, "a token for another site lists nothing");
  check((await devicesOf(token(ownerLower, ORIGIN).slice(0, -4) + "AAAA")).status === 401, "a forged token lists nothing");

  // 3. Connecting: the relay checks the token, the device checks the owner's signature.
  const key = await newKey();
  let page = await new Page(key, device.id, device.pub, { token: pageToken }).open();
  check(page instanceof Page, "the relay lets the owner's page through without pairing", str(page));
  r = await page.request("_webacp/info");
  check(r?.error?.code === -32005, "nothing reaches the device before the owner's permission", str(r));
  check(String((await page.offer(null)).refused).includes("Sign in"), "an offer without the permission is refused");
  page.ws.close();

  const tries = [
    ["another site's permission", signIn(owner, "https://other.example", key.pub)],
    ["a permission for another browser key", signIn(owner, ORIGIN, (await newKey()).pub)],
    ["a stranger's wallet", signIn(stranger, ORIGIN, key.pub)],
    ["an expired permission", signIn(owner, ORIGIN, key.pub, { issued: Math.floor(Date.now() / 1000) - 31 * 86400 })],
  ];
  const forged = signIn(owner, ORIGIN, key.pub);
  tries.push(["a permission with other words", { message: forged.message.replace("act for you there", "act for you everywhere"), signature: forged.signature }]);
  for (const [what, grant] of tries) {
    page = await new Page(key, device.id, device.pub, { token: pageToken }).open();
    const outcome = await page.offer(grant);
    check(outcome !== "ok" && outcome !== "timeout", `refused: ${what}`, str(outcome));
    page.ws.close();
  }

  page = await new Page(key, device.id, device.pub, { token: pageToken }).open();
  check((await page.offer(signIn(owner, ORIGIN, key.pub), "Chrome on a phone")) === "ok", "the owner's signature for this site and key lets the page in");
  r = await page.request("_webacp/info");
  check(r?.result?.device === device.id, "and then it works as a paired page does", str(r));
  r = await page.request("_webacp/account");
  const mine = r?.result?.grants?.find((g) => g.this);
  check(r?.result?.owner === ownerLower && mine?.origin === ORIGIN && mine?.label === "Chrome on a phone", "it can list the browsers let in", str(r?.result));
  const apps = cli("apps");
  check(apps.stdout.includes(ORIGIN) && apps.stdout.includes("Signed in as"), "`webacp apps` lists it too", apps.stdout);
  page.ws.close();

  // Remembered: the next connection needs no new signature.
  page = await new Page(key, device.id, device.pub, { token: pageToken }).open();
  check((await page.offer(null)) === "ok", "a key let in once is remembered until it expires");

  // 4. Another account's page, or a stranger's token, gets nowhere.
  const strangerPage = await new Page(await newKey(), device.id, device.pub, { token: token(stranger.address.toLowerCase(), ORIGIN) }).open();
  check(!(strangerPage instanceof Page) && /another account/.test(strangerPage.reason ?? ""), "a stranger's page is refused by the relay", str(strangerPage));

  // 5. Revoking: from a page, the key is dropped at once and refused after.
  const second = await newKey();
  const p2 = await new Page(second, device.id, device.pub, { token: pageToken }).open();
  check((await p2.offer(signIn(owner, ORIGIN, second.pub))) === "ok", "a second browser signs in");
  r = await page.request("_webacp/account/revoke", { key: second.pub });
  check(r?.result?.grants?.length === 1, "the first revokes the second", str(r));
  const gone = await within(p2.closed, 8000);
  check(gone !== "timeout", "the second is disconnected at once", str(gone));
  const p2again = await new Page(second, device.id, device.pub, { token: pageToken }).open();
  check(p2again instanceof Page && (await p2again.offer(signIn(owner, ORIGIN, second.pub))).refused?.includes("revoked"), "and refused afterwards, even with a fresh signature");
  const atRelay = await fetch(`${HTTP}/v1/account/revoke`, { method: "POST", headers: { Authorization: `Bearer ${pageToken}`, Origin: ORIGIN, "content-type": "application/json" }, body: str({ key: second.pub }) });
  const p2relay = await new Page(second, device.id, device.pub, { token: pageToken }).open();
  check(atRelay.status === 200 && !(p2relay instanceof Page) && /revoked/.test(p2relay.reason ?? ""), "revoked at the relay too: it no longer gets through", str(p2relay));

  // 6. The free week, then a membership.
  const trialLeft = (await devicesOf(pageToken)).body.account?.trialEnds - Date.now();
  if (trialLeft > 0) await sleep(trialLeft + 1000);
  const late = await new Page(key, device.id, device.pub, { token: pageToken }).open();
  check(!(late instanceof Page) && late.code === 4005 && /upgrade_required/.test(late.reason), "after the free week the page is told to become a member", str(late));
  members.add(ownerLower);
  await sleep(1000);
  const member = await new Page(key, device.id, device.pub, { token: pageToken }).open();
  check(member instanceof Page && (await member.offer(null)) === "ok", "a member gets in again");
  member.ws.close();

  // 7. Signing out: the account's pages are refused (pairings would stay).
  const out = cli("logout", "--relay", RELAY);
  check(out.status === 0 && !fs.existsSync(path.join(home, "account.json")), "`webacp logout` forgets the owner", out.stderr);
  await sleep(2500);
  const after = await new Page(key, device.id, device.pub, { token: pageToken }).open();
  check(!(after instanceof Page), "after signing out, the account's pages are refused", str(after));

  // 8. A computer with no owner has a free week of its own too: signing out or in again does not start another.
  const paired = await newKey();
  const pairing = await pairDevice({ bin, env, key: paired, origin: ORIGIN });
  check(pairing.out.status === 0, "a page pairs with the signed-out computer", pairing.out.stderr.slice(-400));
  const unowned = await new Page(paired, device.id, device.pub).open();
  check(
    !(unowned instanceof Page) && unowned.code === 4005 && /^upgrade_required: sign_in: .*webacp login/.test(unowned.reason) && /item=/.test(unowned.reason) && !/user=/.test(unowned.reason),
    "past its free week, a paired page is told to sign the computer in and become a member",
    str(unowned)
  );
  const strangerLower = stranger.address.toLowerCase();
  check((await login(stranger)).code === 0, "the computer signs in with another wallet");
  await sleep(1000);
  const fresh = await new Page(paired, device.id, device.pub).open();
  check(
    !(fresh instanceof Page) && fresh.code === 4005 && !fresh.reason.includes("sign_in") && fresh.reason.endsWith(`&user=${strangerLower}`),
    "a new wallet does not start the computer's free week again; the whole payment link arrives",
    str(fresh)
  );
  members.add(strangerLower);
  await sleep(1000);
  const paid = await new Page(paired, device.id, device.pub).open();
  check(paid instanceof Page && (await paid.offer(null)) === "ok", "once that wallet is a member, the paired page gets in");
  paid.ws?.close();
} finally {
  up?.kill("SIGINT");
  sub3.close();
  await sleep(500);
  fs.rmSync(home, { recursive: true, force: true });
}
finish();
