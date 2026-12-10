// Signing in with a wallet, from the page (webacp PROTOCOL.md §2.8): the
// computer signed in with `webacp login`, the page signs in with the same
// wallet and reaches it without a pairing code; Settings lists the browser
// and can revoke; after the free week the page says where to become a
// member. A stand-in sub3 (its sign-in pop-up, token keys, memberships)
// signs with Foundry's `cast`; the fake agent spends no quota.
//
//   node tests/e2e/account.mjs <webacp> <root> <fake-agent.mjs>
//
// The relay must trust the stand-in sub3, with a short free week:
//   (cd crates/webacp-relay && npx wrangler dev --port 8797 --var GITHUB_REPO:local/webacp \
//      --var SUB3:http://127.0.0.1:8799 --var SUB3_PRODUCT:webacp/test --var TRIAL_MS:45000 --var ACCESS_TTL_MS:500)
// Env: DEMO_URL (default http://localhost:5280/demo), RELAY (default ws://127.0.0.1:8797).
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [bin, root, fake] = process.argv.slice(2);
const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/demo';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8797';
const SUB3 = 'http://127.0.0.1:8799';
let failures = 0;
const check = (ok, what, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && extra !== '' ? `  (${extra})` : ''}`);
	if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = JSON.stringify;
const b64 = (buf) => Buffer.from(buf).toString('base64url');

// --- wallets (fresh every run: the relay remembers accounts and their free week) ---
const walletKey = `0x${crypto.randomBytes(32).toString('hex')}`;
const address = execFileSync('cast', ['wallet', 'address', '--private-key', walletKey], { encoding: 'utf8' }).trim();
const owner = address.toLowerCase();
const iso = (s) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
function signed(audience, key) {
	const issued = Math.floor(Date.now() / 1000);
	const until = issued + 30 * 86400;
	const message = [
		'127.0.0.1:8799 wants you to sign in with your Ethereum account:', address, '',
		key ? `Sign in to ${audience} with sub3, and let the key it keeps in this browser act for you there until ${iso(until)}.` : `Sign in to ${audience} with sub3.`, '',
		`URI: ${SUB3}/login`, 'Version: 1', 'Chain ID: 5042', `Nonce: ${crypto.randomBytes(32).toString('hex')}`, `Issued At: ${iso(issued)}`,
		...(key ? [`Expiration Time: ${iso(until)}`] : []),
		'Resources:', `- ${audience}`, ...(key ? [`- urn:sub3:key:ed25519:${key}`] : [])
	].join('\n');
	const signature = execFileSync('cast', ['wallet', 'sign', '--private-key', walletKey, message], { encoding: 'utf8' }).trim();
	return { address, token: token(audience, issued), expiresAt: issued + 7 * 86400, siwe: { message, signature }, ...(key ? { keyExpiresAt: until } : {}) };
}

// --- the stand-in sub3 ---
const tokenKey = crypto.generateKeyPairSync('ed25519');
const members = new Set();
function token(audience, issued) {
	const enc = (o) => b64(Buffer.from(str(o)));
	const input = `${enc({ alg: 'EdDSA', typ: 'JWT', kid: 'test' })}.${enc({ iss: SUB3, sub: owner, aud: audience, iat: issued, exp: issued + 7 * 86400 })}`;
	return `${input}.${b64(crypto.sign(null, Buffer.from(input), tokenKey.privateKey))}`;
}
// Its sign-in pop-up: the opening page's origin from the hello (sub3 spec §3.1), signed by the wallet.
const LOGIN = `<!doctype html><title>stand-in sub3</title><p>signing in…</p><script>
const key = new URLSearchParams(location.search).get('key');
addEventListener('message', async (e) => {
	if (e.data?.type !== 'sub3:hello') return;
	const result = await (await fetch('/sign?key=' + encodeURIComponent(key) + '&origin=' + encodeURIComponent(e.origin))).json();
	e.source.postMessage({ type: 'sub3:result', result }, e.origin);
	setTimeout(() => close(), 100);
});
opener.postMessage({ type: 'sub3:ready' }, '*');
</script>`;
const sub3 = http
	.createServer((req, res) => {
		const url = new URL(req.url, SUB3);
		if (url.pathname === '/login') return res.writeHead(200, { 'content-type': 'text/html' }).end(LOGIN);
		res.setHeader('content-type', 'application/json');
		if (url.pathname === '/sign') {
			const key = url.searchParams.get('key').replace(/^ed25519:/, '');
			return res.end(str(signed(url.searchParams.get('origin'), key)));
		}
		if (url.pathname === '/.well-known/jwks.json') {
			return res.end(str({ keys: [{ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid: 'test', x: tokenKey.publicKey.export({ format: 'jwk' }).x }] }));
		}
		if (url.pathname === '/v1/access') {
			const active = members.has(url.searchParams.get('user'));
			return res.end(str({ membership: active ? { active: true, end: Math.floor(Date.now() / 1000) + 86400 } : null, lifetime: [] }));
		}
		res.writeHead(404).end('{}');
	})
	.listen(8799, '127.0.0.1');

// --- the computer ---
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-demo-account-'));
const logFile = path.join(home, 'agent.jsonl');
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`apps_dir = ${str(path.join(home, 'apps'))}
[memory]
agent = "fake"
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
[account]
sub3 = ${str(SUB3)}
chain_id = 5042
rpc = "http://127.0.0.1:9"
`
);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info', WEBACP_NO_BROWSER: '1' };
const prompts = () =>
	fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => 'text' in e && !e.upkeep) : [];

/** `webacp login`, this script standing in for the browser on the computer. */
async function login() {
	const p = spawn(bin, ['login', '--relay', RELAY], { env, stdio: ['ignore', 'ignore', 'pipe'] });
	let log = '';
	p.stderr.on('data', (d) => (log += d));
	for (let i = 0; i < 100 && !log.includes('/login?'); i++) await sleep(100);
	const loopback = new URL(decodeURIComponent(/return=(\S+)/.exec(log)?.[1] ?? '')).origin;
	await fetch(`${loopback}/result`, { method: 'POST', body: b64(Buffer.from(str(signed(loopback)))) });
	return { code: await new Promise((r) => p.on('exit', r)), log };
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext();
await context.addInitScript(({ relay, sub3 }) => {
	localStorage.setItem('webacp.relay', relay);
	localStorage.setItem('webacp.sub3', sub3);
	localStorage.setItem('webacp.agent', 'fake');
}, { relay: RELAY, sub3: SUB3 });
const page = await context.newPage();
const shot = (name) => page.screenshot({ path: path.join(home, `${name}.png`) }).catch(() => {});
let up;
try {
	const signedIn = await login();
	check(signedIn.code === 0, 'the computer signs in with the wallet', signedIn.log.slice(-300));
	up = spawn(bin, ['up', '--relay', RELAY, '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });
	let upLog = '';
	up.stderr.on('data', (d) => (upLog += d));
	for (let i = 0; i < 100 && !upLog.includes('connected to the relay'); i++) await sleep(100);
	check(upLog.includes('connected to the relay'), 'and shares', upLog.slice(-500));

	await page.goto(DEMO);
	await page.getByRole('button', { name: 'Sign in with your wallet' }).click();
	const box = page.locator('textarea').first();
	await box.waitFor({ timeout: 30000 }).catch(() => {});
	for (let i = 0; i < 60 && !(await box.isEnabled().catch(() => false)); i++) await sleep(500);
	check(await box.isEnabled().catch(() => false), 'the page signs in and reaches the computer, no pairing code', await page.locator('body').innerText().catch(() => ''));
	await shot('signed-in');

	const words = 'hello through the wallet sign-in';
	await box.fill(words);
	await box.press('Enter');
	for (let i = 0; i < 60 && !prompts().some((p) => p.text.includes(words)); i++) await sleep(500);
	check(prompts().some((p) => p.text.includes(words)), 'the agent gets the message');
	const grants = JSON.parse(fs.readFileSync(path.join(home, 'grants.json'), 'utf8'));
	check(grants.length === 1 && grants[0].origin === new URL(DEMO).origin && /Chrome/.test(grants[0].label), 'the computer remembers this browser, by its label', str(grants));

	await page.getByRole('button', { name: 'Settings' }).click();
	const panel = page.locator('section.account');
	await panel.getByText('this one').waitFor({ timeout: 10000 }).catch(() => {});
	const shown = await panel.innerText().catch(() => '');
	check(shown.includes(`${address.slice(0, 6)}`) && shown.includes('this one') && /Free until/.test(shown), 'Settings shows the wallet, the free week and this browser', shown);
	await shot('settings');

	// After the free week: the page says where to become a member; paying lets it back in.
	const left = (await (await fetch(`${RELAY.replace(/^ws/, 'http')}/v1/devices`, { headers: { Authorization: `Bearer ${token(new URL(DEMO).origin, Math.floor(Date.now() / 1000))}`, Origin: new URL(DEMO).origin } })).json()).account?.trialEnds - Date.now();
	if (left > 0) await sleep(left + 1500);
	await page.reload();
	const banner = page.locator('.banner.upgrade');
	await banner.waitFor({ timeout: 20000 }).catch(() => {});
	check(await banner.isVisible().catch(() => false), 'after the free week the page says to become a member', await page.locator('body').innerText().catch(() => ''));
	await shot('upgrade');
	members.add(owner);
	await sleep(1000);
	await banner.getByRole('button', { name: 'try again' }).click().catch(() => {});
	for (let i = 0; i < 60 && !(await box.isEnabled().catch(() => false)); i++) await sleep(500);
	check(await box.isEnabled().catch(() => false) && !(await banner.isVisible().catch(() => false)), 'a member gets back in');

	// Signing out in the page leaves the computer out of the list.
	await page.getByRole('button', { name: 'Settings' }).click().catch(() => {});
	await page.locator('section.account').getByRole('button', { name: 'Sign out' }).click();
	await page.getByRole('button', { name: 'Sign in with your wallet' }).first().waitFor({ timeout: 10000 }).catch(() => {});
	check(await page.getByRole('button', { name: 'Sign in with your wallet' }).first().isVisible().catch(() => false), 'signing out in the page drops the computer from it');
} finally {
	up?.kill('SIGINT');
	sub3.close();
	await browser.close();
	await sleep(500);
	if (failures) console.log(`screenshots and logs kept in ${home}`);
	else fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
