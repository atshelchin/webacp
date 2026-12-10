// The file viewer (/f/) end to end: pair from the demo, then open files on the computer by link. Pictures show,
// audio and video play and seek (ranged reads through the service worker), PDFs are served, large text is cut,
// HTML is shown as text and never runs, files with secrets are refused, a browser that knows no computer is asked
// to sign in, and inside the demo the viewer reads through the demo's connection. Real relay, real `webacp`, no
// agent. System Chrome, headless.
//
//   node tests/e2e/files.mjs <webacp> <root>
//
// Env: SITE (default http://localhost:5280), RELAY (default ws://127.0.0.1:8787).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [bin, rootArg] = process.argv.slice(2);
const SITE = process.env.SITE ?? 'http://localhost:5280';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8787';
let failures = 0;
const check = (ok, what, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && extra !== '' ? `  (${extra})` : ''}`);
	if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = JSON.stringify;

const root = fs.realpathSync(rootArg);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-viewer-'));
const dir = fs.mkdtempSync(path.join(root, 'viewer-'));
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info' };

// The files.
const wav = (seconds) => {
	const rate = 8000;
	const n = rate * seconds;
	const b = Buffer.alloc(44 + n * 2);
	b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
	b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
	b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
	for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
	return b;
};
fs.writeFileSync(path.join(dir, 'tone.wav'), wav(90)); // 1.4 MB: more than one part
fs.writeFileSync(path.join(dir, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
fs.writeFileSync(path.join(dir, 'big.log'), 'line of the log\n'.repeat(100_000)); // 1.6 MB
fs.writeFileSync(path.join(dir, 'page.html'), '<h1>Hi</h1><script>document.title = "ran"; parent.document.title = "ran"</script>\n');
fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=secret\n');
fs.writeFileSync(path.join(dir, 'doc.pdf'), '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const video = !spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=30', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-g', '25', '-movflags', '+faststart', path.join(dir, 'clip.mp4')]).error;

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext();
await context.addInitScript(({ relay }) => localStorage.setItem('webacp.relay', relay), { relay: RELAY });
const page = await context.newPage();
const shot = (p, name) => p.screenshot({ path: path.join(home, `${name}.png`) }).catch(() => {});
let up;
try {
	await page.goto(`${SITE}/demo`);
	await page.getByRole('button', { name: 'Connect your computer' }).click();
	const code = (await page.locator('.waiting strong').textContent({ timeout: 15000 }))?.trim() ?? '';
	const paired = spawnSync(bin, ['pair', code, '--relay', RELAY, '--yes'], { env, encoding: 'utf8', input: '' });
	check(paired.status === 0, 'the computer pairs with the demo', paired.stderr.slice(-300));
	up = spawn(bin, ['up', '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });
	let upLog = '';
	up.stderr.on('data', (d) => (upLog += d));
	for (let i = 0; i < 100 && !upLog.includes('connected to the relay'); i++) await sleep(100);
	await page.locator('textarea').first().waitFor({ timeout: 30000 });
	const device = await page.evaluate(
		(relay) =>
			new Promise((resolve) => {
				const open = indexedDB.open('webacp', 1);
				open.onsuccess = () => {
					const get = open.result.transaction('pairings').objectStore('pairings').get(relay);
					get.onsuccess = () => resolve(get.result?.devices?.[0]?.id ?? '');
				};
			}),
		RELAY
	);
	check(!!device, 'the page knows the computer', device);
	const link = (name) => `${SITE}/f/#${new URLSearchParams({ d: device, p: path.join(dir, name) })}`;

	// A picture.
	const viewer = await context.newPage();
	const ranges = [];
	viewer.on('request', (r) => r.url().includes('/f/raw/') && ranges.push(r.headers().range ?? ''));
	const raws = [];
	viewer.on('response', (r) => r.url().includes('/f/raw/') && raws.push(r.status()));
	await viewer.goto(link('pixel.png'));
	await viewer.locator('main img').waitFor({ timeout: 20000 });
	const width = await viewer.locator('main img').evaluate((img) => new Promise((r) => (img.complete ? r(img.naturalWidth) : (img.onload = () => r(img.naturalWidth)))));
	check(width === 1, 'a picture shows, through the service worker', `${width}`);
	check((await viewer.locator('header strong').textContent()) === 'pixel.png' && (await viewer.title()).startsWith('pixel.png'), 'with its name');

	// Audio, seeking.
	await viewer.goto(link('tone.wav'));
	await viewer.locator('audio').waitFor({ timeout: 20000 });
	const duration = await viewer.locator('audio').evaluate((a) => new Promise((r) => (a.readyState >= 1 ? r(a.duration) : (a.onloadedmetadata = () => r(a.duration)))));
	check(Math.abs(duration - 90) < 1, 'audio plays: its length is known', `${duration}`);
	const seeked = await viewer.locator('audio').evaluate(
		(a) =>
			new Promise((r) => {
				a.onseeked = () => r(a.currentTime);
				a.onerror = () => r(`error ${a.error?.code}`);
				a.currentTime = 80;
				setTimeout(() => r('timeout'), 15000);
			})
	);
	check(typeof seeked === 'number' && seeked >= 79, 'and seeks near its end', `${seeked}`);
	check(raws.includes(206), 'in parts (206 answers to range requests)', str(raws));

	// Video.
	if (video) {
		await viewer.goto(link('clip.mp4'));
		await viewer.locator('video').waitFor({ timeout: 20000 });
		const v = await viewer.locator('video').evaluate(
			(el) =>
				new Promise((r) => {
					const done = () => r({ duration: el.duration, width: el.videoWidth, at: el.currentTime });
					el.onerror = () => r({ error: el.error?.code });
					const seek = () => {
						el.onseeked = done;
						el.currentTime = 25;
					};
					if (el.readyState >= 1) seek();
					else el.onloadedmetadata = seek;
					setTimeout(() => r('timeout'), 15000);
				})
		);
		check(Math.abs(v.duration - 30) < 1 && v.width === 320 && v.at >= 24, 'a video plays and seeks', JSON.stringify(v));
		await shot(viewer, 'video');
	} else console.log('SKIP  video (no ffmpeg)');

	// A PDF: served as one, from the computer.
	await viewer.goto(link('doc.pdf'));
	await viewer.locator('main iframe').waitFor({ timeout: 20000 });
	const pdf = await viewer.evaluate(async () => {
		const src = document.querySelector('main iframe').getAttribute('src');
		const r = await fetch(src);
		return { type: r.headers.get('content-type'), start: (await r.text()).slice(0, 5) };
	});
	check(pdf.type === 'application/pdf' && pdf.start === '%PDF-', 'a PDF is served as a PDF', JSON.stringify(pdf));

	// Large text: the first part.
	await viewer.goto(link('big.log'));
	await viewer.locator('main pre').waitFor({ timeout: 20000 });
	const pre = await viewer.locator('main pre').textContent();
	check(pre.length === 1 << 20 && pre.startsWith('line of the log'), 'large text shows its first 1 MB', `${pre.length}`);
	check(await viewer.getByText(/The first 1\.0 MB of 1\.5 MB/).isVisible(), 'and says so');

	// HTML: text, never run.
	await viewer.goto(link('page.html'));
	await viewer.locator('main pre').waitFor({ timeout: 20000 });
	check((await viewer.locator('main pre').textContent()).includes('<script>') && !(await viewer.title()).includes('ran'), 'a web page is shown as its text, not run');
	const served = await viewer.evaluate(async () => {
		const tok = crypto.randomUUID();
		return { unknown: (await fetch(`/f/raw/${tok}/x`)).status };
	});
	check(served.unknown === 404, 'a token no page made is nothing', JSON.stringify(served));
	const download = await viewer.locator('a.button', { hasText: 'Download' }).getAttribute('href');
	const headers = await viewer.evaluate(async (href) => Object.fromEntries((await fetch(href)).headers), download);
	check(
		headers['content-type'].startsWith('text/plain') && headers['content-security-policy']?.startsWith('sandbox') && headers['content-disposition']?.startsWith('attachment') && headers['x-content-type-options'] === 'nosniff',
		'served as plain text, sandboxed, to save',
		JSON.stringify(headers)
	);
	const tab = await context.newPage();
	await tab.goto(`${SITE}${download.replace('?download', '')}`).catch(() => {});
	await sleep(500);
	check(!(await tab.title()).includes('ran') && !(await viewer.title()).includes('ran'), 'opened on its own, it still does not run');
	await tab.close();

	// Secrets.
	await viewer.goto(link('.env'));
	await viewer.locator('main .bad').waitFor({ timeout: 20000 });
	check(/passwords or keys/.test(await viewer.locator('main .bad').textContent()), 'a file with secrets is refused');

	// Another browser: no pairing, no sign-in.
	const stranger = await (await browser.newContext()).newPage();
	await stranger.addInitScript(({ relay }) => localStorage.setItem('webacp.relay', relay), { relay: RELAY });
	await stranger.goto(link('pixel.png'));
	await stranger.getByRole('button', { name: 'Sign in with your wallet' }).waitFor({ timeout: 20000 });
	check(true, 'a browser that knows no computer is asked to sign in');
	await stranger.goto(`${link('pixel.png')}&r=${encodeURIComponent('wss://relay.example')}`);
	await stranger.locator('main .bad').waitFor({ timeout: 20000 });
	check(/another relay/.test(await stranger.locator('main .bad').textContent()), 'a link naming a relay this browser does not use is not followed');

	// Inside the demo, through its connection (the dev server's demo only: it gives tests `window.hub`).
	if (!(await page.evaluate(() => !!window.hub))) throw 'skip';
	let sockets = 0;
	page.on('websocket', (ws) => ws.url().startsWith(RELAY) && sockets++);
	await page.evaluate((p) => window.hub.current.openFile(p), path.join(dir, 'tone.wav'));
	const frame = page.frameLocator('iframe.file-viewer');
	await frame.locator('audio').waitFor({ timeout: 20000 });
	const inDemo = await frame.locator('audio').evaluate((a) => new Promise((r) => (a.readyState >= 1 ? r(a.duration) : (a.onloadedmetadata = () => r(a.duration)))));
	check(Math.abs(inDemo - 90) < 1, 'in the demo, audio opens in the viewer and plays', `${inDemo}`);
	check(sockets === 0, 'reading through the demo’s connection (none of its own)', `${sockets}`);
	await page.evaluate((p) => window.hub.current.openFile(p), path.join(dir, 'pixel.png'));
	await sleep(1500);
	check((await page.locator('img.shot').count()) >= 1, 'a small picture still shows in the conversation');
	await shot(page, 'demo');
} catch (error) {
	if (error === 'skip') console.log('SKIP  the viewer inside the demo (a built site: run against the dev server)');
	else check(false, 'no errors', error instanceof Error ? error.stack : String(error));
} finally {
	up?.kill();
	await browser.close();
	fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed (screenshots in ${home})` : 'all passed');
process.exit(failures ? 1 : 0);
