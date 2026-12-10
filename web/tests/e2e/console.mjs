// The console end to end (webacp DESIGN.md §16): the computer signs in with
// a wallet; the console signs in with the same wallet, opens the computer,
// signs an agent in (a link, a one-time code, a pasted code), installs one,
// sets an API key, sees its own browser, restarts webacp and finds the
// computer again. A stand-in sub3 (cast signs), fake agents and a fake login.
//
//   node tests/e2e/console.mjs <webacp> <root> <webacp>/tests/e2e
//
// A relay that trusts the stand-in sub3:
//   (cd crates/webacp-relay && npx wrangler dev --port 8787 --var GITHUB_REPO:local/webacp --var SUB3:http://127.0.0.1:8799)
// The console: npm run build && npx wrangler dev --port 5283 (CONSOLE_URL to change).
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [bin, root, here] = process.argv.slice(2);
const fake = `${here}/fake-agent.mjs`;
const fakeLogin = `${here}/fake-login.mjs`;
const CONSOLE = process.env.CONSOLE_URL ?? 'http://localhost:5280/console';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8787';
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
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-console-'));
const loginFile = path.join(home, 'fake-login-done');
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`apps_dir = ${str(path.join(home, 'apps'))}
manage_origins = [${str(new URL(CONSOLE).origin)}]
[[agents]]
id = "fake"
name = "Fake Agent"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(path.join(home, 'agent.jsonl'))} }
login = ["node", ${str(fakeLogin)}]
status = ["node", ${str(fakeLogin)}, "status"]
keys = ["FAKE_API_KEY"]
[[agents]]
id = "later"
name = "Later Agent"
command = "later-agent-not-here"
install = "echo fetching it; sleep 1; echo done"
[account]
sub3 = ${str(SUB3)}
chain_id = 5042
rpc = "http://127.0.0.1:9"
`
);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info', WEBACP_NO_BROWSER: '1', FAKE_LOGIN_FILE: loginFile };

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
}, { relay: RELAY, sub3: SUB3 });
const page = await context.newPage();
page.on('dialog', (d) => d.accept());
const shot = (name) => page.screenshot({ path: path.join(home, `${name}.png`), fullPage: true }).catch(() => {});
const text = () => page.locator('main').innerText().catch(() => '');
const until = async (what, ms = 20000) => {
	for (let i = 0; i < ms / 250; i++) {
		if (await what().catch(() => false)) return true;
		await sleep(250);
	}
	return false;
};
let up;
try {
	const signedIn = await login();
	check(signedIn.code === 0, 'the computer signs in with the wallet', signedIn.log.slice(-300));
	up = spawn(bin, ['up', '--relay', RELAY, '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });
	let upLog = '';
	up.stderr.on('data', (d) => (upLog += d));
	check(await until(async () => upLog.includes('connected to the relay')), 'and shares', upLog.slice(-400));

	await page.goto(CONSOLE);
	await page.getByRole('button', { name: 'Sign in with your wallet' }).click();
	check(await until(async () => (await text()).includes('online')), 'the console signs in and lists the computer, online', await text());
	check((await text()).includes('Free until'), 'with the free week');
	await page.locator('.computers button').first().click();
	check(await until(async () => (await text()).includes('Fake Agent') && (await text()).includes('not signed in')), 'it opens the computer and sees its agents', await text());
	await shot('computer');

	// Sign the fake agent in: link and code shown, the pasted code finishes it.
	const fakeRow = page.locator('.agents li', { hasText: 'Fake Agent' });
	await fakeRow.getByRole('button', { name: 'Sign in' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('ABCD-EFGH')), 'the sign-in shows the one-time code', await fakeRow.innerText());
	check((await fakeRow.locator('a').first().getAttribute('href')) === 'https://login.example/device?flow=test', 'and the link to open');
	await shot('signing-in');
	await fakeRow.locator('.paste input').fill('good-code');
	await fakeRow.getByRole('button', { name: 'Send' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('signed in') && !(await fakeRow.innerText()).includes('not signed in')), 'the pasted code signs it in', await fakeRow.innerText());

	// Check: it starts. Try it: it answers (the fake agent says "done").
	await fakeRow.getByRole('button', { name: 'Check' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('It starts')), 'Check starts the agent and says so', await fakeRow.innerText());
	await fakeRow.getByRole('button', { name: 'Try it' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('It works') && (await fakeRow.innerText()).includes('done')), 'Try it sends one message and shows the reply', await fakeRow.innerText());

	// Install the other one.
	const laterRow = page.locator('.agents li', { hasText: 'Later Agent' });
	await laterRow.getByRole('button', { name: 'Install' }).click();
	check(await until(async () => (await laterRow.innerText()).includes('Installed.')), 'an install runs and says so', await laterRow.innerText());

	// An API key.
	await fakeRow.getByRole('button', { name: 'API key' }).click();
	await fakeRow.locator('form.key input').fill('sk-console-test');
	await fakeRow.getByRole('button', { name: 'Save' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('API key set')), 'an API key is set', await fakeRow.innerText());
	const secrets = JSON.parse(fs.readFileSync(path.join(home, 'secrets.json'), 'utf8'));
	check(secrets.fake?.FAKE_API_KEY === 'sk-console-test', 'and kept on the computer');

	check((await text()).includes('this one'), 'it sees its own browser among those let in', await text());

	// goose on Claude Code's sign-in (Claude Code is signed in on this computer).
	const gooseRow = page.locator('.agents li', { hasText: 'goose' });
	const useClaude = gooseRow.getByRole('button', { name: "Use Claude Code's sign-in" });
	if (await useClaude.isEnabled().catch(() => false)) {
		await useClaude.click();
		check(await until(async () => (await gooseRow.innerText()).includes("using Claude Code's sign-in")), 'goose can use Claude Code\'s sign-in', await gooseRow.innerText());
		await gooseRow.getByRole('button', { name: 'Stop using it' }).click();
		check(await until(async () => !(await gooseRow.innerText()).includes('using Claude')), 'and stop using it');
	} else console.log('SKIP  goose: Claude Code is not signed in on this computer');

	// A terminal: type a command, see its output.
	await page.getByRole('button', { name: 'Terminal' }).click();
	const screen = page.locator('.terminal .xterm-rows');
	check(await until(async () => (await screen.innerText()).trim().length > 0), 'a terminal opens on the computer', await page.locator('.terminal').innerText().catch(() => ''));
	await page.locator('.terminal .xterm-helper-textarea').focus();
	await page.keyboard.type('echo console-$((6*7))');
	await page.keyboard.press('Enter');
	check(await until(async () => (await screen.innerText()).includes('console-42')), 'a command typed there runs on the computer', (await screen.innerText()).slice(-300));
	await shot('terminal');
	await page.getByRole('button', { name: 'Hide terminal' }).click();
	await shot('managed');

	// Restart: the computer goes away and comes back.
	await page.getByRole('button', { name: 'Restart webacp' }).click();
	check(await until(async () => (await text()).includes('Restarting')), 'restart is asked');
	check(await until(async () => upLog.split('connected to the relay').length > 2, 30000), 'webacp restarts on the computer', upLog.slice(-400));
} finally {
	up?.kill('SIGINT');
	sub3.close();
	await browser.close();
	await sleep(500);
	if (failures || process.env.KEEP) console.log(`screenshots and logs kept in ${home}`);
	if (!failures && !process.env.KEEP) fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
