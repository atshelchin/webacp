// One fresh wallet and local sub3 per end-to-end run. Neither browser
// uses the person's wallet, account or browser profile.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { check, failures, finish, sleep } from './test-device.mjs';
import { chromium } from 'playwright-core';

export const SUB3 = 'http://127.0.0.1:8799';
const str = JSON.stringify;
const b64 = (buf) => Buffer.from(buf).toString('base64url');

// --- wallets (fresh every run: the relay remembers accounts and their free week) ---
const walletKey = `0x${crypto.randomBytes(32).toString('hex')}`;
export const address = execFileSync('cast', ['wallet', 'address', '--private-key', walletKey], { encoding: 'utf8' }).trim();
export const owner = address.toLowerCase();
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
export const members = new Set();
export function token(audience, issued) {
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

/** Exercise the CLI's real callback page. It sends the result with its own nonce. */
async function login(bin, relay, env, page) {
	const p = spawn(bin, ['login', '--relay', relay], { env, stdio: ['ignore', 'ignore', 'pipe'] });
	const exited = new Promise((resolve) => p.once('exit', resolve));
	let log = '';
	p.stderr.on('data', (d) => (log += d));
	try {
		for (let i = 0; i < 100 && !log.includes('/login?'); i++) await sleep(100);
		const back = new URL(decodeURIComponent(/return=(\S+)/.exec(log)?.[1] ?? ''));
		back.hash = 'sub3=' + b64(Buffer.from(str(signed(back.origin))));
		await page.goto(back.href);
		await page.getByText('Signed in.', { exact: false }).waitFor({ timeout: 10000 });
		return { code: await exited, log };
	} finally {
		if (p.exitCode === null) p.kill();
	}
}

export async function runWallet({ bin, root, home, relay, url, loginFile }, scenario) {
	const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info', WEBACP_NO_BROWSER: '1' };
	if (loginFile) env.FAKE_LOGIN_FILE = loginFile;
	const browser = await chromium.launch({ channel: 'chrome', headless: true });
	let up;
	try {
		const context = await browser.newContext();
		await context.addInitScript(({ relay, sub3, demo }) => {
			localStorage.setItem('webacp.relay', relay);
			localStorage.setItem('webacp.sub3', sub3);
			if (demo) localStorage.setItem('webacp.agent', 'fake');
		}, { relay, sub3: SUB3, demo: !loginFile });
		const page = await context.newPage();
		if (loginFile) page.on('dialog', (d) => d.accept());
		const shot = (name) => page.screenshot({ path: path.join(home, `${name}.png`), fullPage: !!loginFile }).catch(() => {});
		const signedIn = await login(bin, relay, env, page);
		check(signedIn.code === 0, 'the computer signs in with the wallet', signedIn.log.slice(-300));
		up = spawn(bin, ['up', '--relay', relay, '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });
		let upLog = '';
		up.stderr.on('data', (d) => (upLog += d));
		for (let i = 0; i < (loginFile ? 200 : 100) && !upLog.includes('connected to the relay'); i++) await sleep(100);
		check(upLog.includes('connected to the relay'), 'and shares', upLog.slice(-500));
		await page.goto(url);
		await page.getByRole('button', { name: 'Sign in with your wallet' }).click();
		await scenario({ page, shot, log: () => upLog });
	} finally {
		up?.kill('SIGINT');
		sub3.close();
		await browser.close();
		await sleep(500);
		if (failures || (loginFile && process.env.KEEP)) console.log(`screenshots and logs kept in ${home}`);
		else try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); } catch {}
	}
	finish();
}
