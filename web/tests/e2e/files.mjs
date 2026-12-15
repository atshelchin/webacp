// The file viewer (/f/) end to end: pair from the demo, then open files on the computer by link. Pictures show,
// audio and video play and seek (ranged reads through the service worker), PDFs are served, large text is cut,
// web pages and SVG show on the preview origin with their pictures and styles but no script, no redirect and
// nothing from outside their folder, files with secrets are refused, a browser that knows no computer is asked
// to sign in, and inside the demo the viewer reads through the demo's connection and widgets run on the preview
// origin, cut off from the page. Real relay, real `webacp`, no agent. System Chrome, headless.
//
//   node tests/e2e/files.mjs <webacp> <root>
//
// Env: SITE (default http://localhost:5280), PREVIEW (default http://localhost:5282: `node build.mjs --dev` and
// `wrangler dev --port 5282` in preview/), RELAY (default ws://127.0.0.1:8787).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [bin, rootArg] = process.argv.slice(2);
const SITE = process.env.SITE ?? 'http://localhost:5280';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8787';
const PREVIEW = process.env.PREVIEW ?? 'http://localhost:5282';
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
// A web site in a folder: a style, a picture, another page; and what it must not do.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
fs.mkdirSync(path.join(dir, 'site', 'img'), { recursive: true });
fs.writeFileSync(path.join(dir, 'outside.png'), PNG);
fs.writeFileSync(path.join(dir, 'site', 'img', 'dot.png'), PNG);
fs.writeFileSync(path.join(dir, 'site', '.env'), 'TOKEN=secret\n');
fs.writeFileSync(path.join(dir, 'site', 'style.css'), 'h1 { color: rgb(1, 2, 3) }\n');
fs.writeFileSync(path.join(dir, 'site', 'other.html'), '<!doctype html><p id="o">The other page</p>\n');
fs.writeFileSync(
	path.join(dir, 'site', 'index.html'),
	`<!doctype html><html><head><meta http-equiv="refresh" content="2;url=https://example.com/"><link rel="preconnect" href="https://example.com"><link rel="stylesheet" href="style.css"></head>
<body><h1 id="t">Hello</h1><img id="dot" src="img/dot.png"><img id="up" src="../outside.png"><img id="ext" src="https://example.com/x.png"><img id="env" src=".env">
<a id="out" href="https://example.com/">out</a> <a id="in" href="other.html">in</a>
<iframe id="inner" srcdoc="<script>parent.parent.document.title='ran'</script>"></iframe>
<form action="https://example.com/"><button id="send">send</button></form>
<script>document.title = 'ran'; parent.document.title = 'ran'</script></body></html>\n`
);
fs.writeFileSync(path.join(dir, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><script>document.title="ran"</script><circle id="c" cx="20" cy="20" r="10"/></svg>\n');
fs.writeFileSync(path.join(dir, 'doc.pdf'), '%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const video = !spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=30', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-g', '25', '-movflags', '+faststart', path.join(dir, 'clip.mp4')]).error;

// Pages this test serves itself (the demo with a policy, below) count as public to Chrome's local network checks,
// which then refuse their frames from localhost: off, for this test's own servers.
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-features=LocalNetworkAccessChecks'] });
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

	// A web page: shown on the preview origin, with its style and pictures, and nothing else.
	// Requests to other sites that went out (the policy blocks them before: net::ERR_BLOCKED_BY_CSP).
	const outside = [];
	context.on('requestfinished', (r) => /example\.com/.test(r.url()) && outside.push(r.url()));
	context.on('requestfailed', (r) => /example\.com/.test(r.url()) && !/BLOCKED_BY_CSP|^csp$/.test(r.failure()?.errorText ?? '') && outside.push(`${r.url()} ${r.failure()?.errorText}`));
	let popups = 0;
	context.on('page', () => popups++);
	await viewer.goto(link('site/index.html'));
	const shell = viewer.frameLocator(`main iframe[src="${PREVIEW}/p/"]`);
	const inner = shell.frameLocator('iframe');
	await inner.locator('#t').waitFor({ timeout: 20000 });
	const look = await inner.locator('body').evaluate(async () => {
		const img = (id) => new Promise((r) => { const el = document.getElementById(id); el.complete ? r(el.naturalWidth) : (el.onload = el.onerror = () => r(el.naturalWidth)); });
		return {
			color: getComputedStyle(document.getElementById('t')).color,
			dot: await img('dot'),
			up: await img('up'),
			ext: await img('ext'),
			env: await img('env'),
			title: document.title,
			meta: !!document.querySelector('meta[http-equiv]'),
			preconnect: !!document.querySelector('link[rel=preconnect]'),
			srcdoc: document.getElementById('inner').hasAttribute('srcdoc'),
			target: document.getElementById('out').target,
			origin: location.origin
		};
	});
	check(look.origin === PREVIEW, 'a web page shows on the preview origin, not on this site', look.origin);
	check(look.color === 'rgb(1, 2, 3)' && look.dot === 1, 'with its style and its pictures, from its folder', JSON.stringify(look));
	check(look.title !== 'ran' && !(await viewer.title()).includes('ran'), 'its scripts do not run', look.title);
	check(look.up === 0 && look.env === 0, 'nothing outside its folder, nor a file with secrets in it', JSON.stringify(look));
	check(look.ext === 0 && !look.meta && !look.preconnect && !look.srcdoc && look.target === '_blank', 'redirects, early connections, inline frames and leaving links taken out', JSON.stringify(look));
	await inner.locator('#out').click();
	await inner.locator('#send').click();
	await sleep(2500); // past the meta refresh's 2 s
	check(popups === 0 && outside.length === 0 && (await inner.locator('#t').count()) === 1, 'it reaches no other site: no redirect, link or form', JSON.stringify({ popups, outside }));
	await inner.locator('#in').click();
	await inner.locator('#o').waitFor({ timeout: 10000 });
	check(true, 'its links to its own pages work');
	const direct = await context.newPage();
	const res = await direct.goto(`${PREVIEW}/p/`);
	check(res.ok() && /inside it/.test(await direct.locator('#note').textContent()), 'the preview shell on its own does nothing');
	await direct.close();
	await viewer.getByRole('button', { name: 'Show the source' }).click();
	await viewer.locator('main pre').waitFor({ timeout: 10000 });
	check((await viewer.locator('main pre').textContent()).includes('<script>'), 'and its source is one click away');

	// An SVG: drawn, its script not run.
	await viewer.goto(link('pic.svg'));
	const svg = viewer.frameLocator(`main iframe[src="${PREVIEW}/p/"]`).frameLocator('iframe');
	await svg.locator('#c').waitFor({ timeout: 20000 });
	const svgTitle = await svg.locator('#c').evaluate(() => document.title);
	check(svgTitle !== 'ran' && !(await viewer.title()).includes('ran'), 'an SVG is drawn, its script not run', svgTitle);

	// HTML on this site: text, never run.
	await viewer.goto(link('page.html'));
	await viewer.getByRole('button', { name: 'Show the source' }).click();
	await viewer.locator('main pre').waitFor({ timeout: 20000 });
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

	// Files as agents write them in a message: inline code with a path from the conversation's folder (after checking
	// the file is there), a relative link, an absolute link with a line number; not a command or a missing file.
	const sub = path.basename(dir);
	fs.mkdirSync(path.join(dir, '合成 大西瓜'));
	fs.writeFileSync(path.join(dir, '合成 大西瓜', 'notes.md'), '# 笔记\n');
	await page.evaluate(
		({ root, sub }) => {
			const chat = window.hub.current;
			chat.cwd = root;
			chat.items.push({
				kind: 'agent',
				id: 990002,
				text: `I made \`${sub}/pixel.png\` and [the page](${sub}/site/index.html), see [notes](<${root}/${sub}/合成 大西瓜/notes.md:3>). Run \`npm run build\`; \`${sub}/missing.png\` is not there yet; \`${sub}/.env\` holds secrets.`
			});
		},
		{ root, sub }
	);
	const message = page.locator('.md').last();
	const named = message.locator(`code[data-webacp-file="${sub}/pixel.png"]`);
	check(await named.waitFor({ timeout: 10000 }).then(() => true).catch(() => false), 'inline code naming a file there becomes a link');
	await sleep(1000);
	const plain = await message.locator('code:not([data-webacp-file])').allTextContents();
	check(plain.length === 3 && plain.includes('npm run build'), 'a command, a missing file and a file with secrets stay plain code', JSON.stringify(plain));
	const shots = await page.locator('img.shot').count();
	await named.click();
	await sleep(1500);
	check((await page.locator('img.shot').count()) === shots + 1, 'tapping it opens the file (a picture, from the conversation’s folder)');
	const viewers = await page.locator('iframe.file-viewer').count();
	await message.getByRole('link', { name: 'the page' }).click();
	await page.waitForFunction((n) => document.querySelectorAll('iframe.file-viewer').length > n, viewers, { timeout: 10000 }).catch(() => {});
	check((await page.locator('iframe.file-viewer').count()) === viewers + 1, 'a relative link opens the file in the viewer, not as a web address');
	await message.getByRole('link', { name: 'notes' }).click();
	const notes = await page.getByText(/笔记/).first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
	check(notes, 'an absolute link with a line number after it, spaces and non-Latin letters in its path, opens the file');

	// A widget: on the preview origin, scripts run, the page is out of its reach.
	await page.evaluate(() =>
		window.hub.current.items.push({
			kind: 'widget',
			id: 990001,
			title: 'Probe',
			html: `<div id="out">…</div><script>var r=[];try{r.push(eval('1+1'))}catch(e){r.push('no eval')}try{r.push(parent.document.title)}catch(e){r.push('page out of reach')}try{localStorage.length;r.push('storage')}catch(e){r.push('no storage')}r.push(self.origin);document.getElementById('out').textContent=r.join('|')<\/script>`
		})
	);
	const widget = page.frameLocator(`iframe[src="${PREVIEW}/w/"]`);
	await widget.locator('#out').filter({ hasText: '|' }).waitFor({ timeout: 15000 });
	const probe = await widget.locator('#out').textContent();
	check(probe === '2|page out of reach|no storage|null', 'a widget runs on the preview origin, with no origin of its own and the page out of reach', probe);
	await shot(page, 'demo');

	// The demo under a policy that allows no eval (as webacp.dev serves it, scripts/headers.mjs; inline scripts
	// allowed here for the dev server's own): graphs, diagrams, charts and widgets still draw, nothing is refused.
	const strict = await context.newPage();
	await strict.route(/\/demo$/, async (route) => {
		const response = await route.fetch();
		const csp = `default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net/npm/forma-3d@0.4.5/; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' https: wss: ws: ${RELAY.replace(/^ws/, 'http')}; frame-src 'self' blob: ${PREVIEW}; worker-src 'self'; object-src 'none'; base-uri 'self'`;
		await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
	});
	await strict.addInitScript(() => {
		window.__refused = [];
		addEventListener('securitypolicyviolation', (e) => window.__refused.push(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`));
	});
	await strict.goto(`${SITE}/demo`);
	await strict.locator('textarea').first().waitFor({ timeout: 30000 });
	await strict.evaluate((html) => {
		const items = window.hub.current.items;
		items.push({ kind: 'graph', id: 990010, spec: { functions: [{ fn: 'a*x^2+b' }, { implicit: 'y^2-x^3-7' }], params: [{ name: 'a', min: -2, max: 2, value: 1 }, { name: 'b', min: -2, max: 2, value: 0 }] } });
		items.push({ kind: 'agent', id: 990011, text: 'A diagram:\n\n```mermaid\ngraph TD\n  A[Start] --> B[End]\n```\n\nAnd $e^{i\\pi}+1=0$.' });
		items.push({ kind: 'widget', id: 990012, title: 'Probe', html });
	}, `<div id="out">…</div><script>document.getElementById('out').textContent='ran:'+eval('2*3')<\/script>`);
	await strict.locator('.plot svg path.line').first().waitFor({ timeout: 15000 });
	const curves = await strict.locator('.plot svg path.line').evaluateAll((paths) => paths.filter((p) => (p.getAttribute('d') ?? '').length > 20).length);
	check(curves >= 2, 'a graph draws its curves (explicit and implicit) with no eval on the page', `${curves}`);
	await strict.locator('figure.diagram:not(.loading)').first().waitFor({ timeout: 15000 });
	check((await strict.locator('figure.diagram svg').count()) >= 1, 'a diagram draws', await strict.locator('figure.diagram').first().textContent());
	await strict.frameLocator(`iframe[src="${PREVIEW}/w/"]`).locator('#out').filter({ hasText: 'ran:' }).waitFor({ timeout: 15000 });
	check((await strict.frameLocator(`iframe[src="${PREVIEW}/w/"]`).locator('#out').textContent()) === 'ran:6', 'a widget runs its scripts on its own origin');
	await sleep(500);
	const refused = await strict.evaluate(() => window.__refused);
	check(refused.length === 0, 'and the page asked for nothing its policy refuses', JSON.stringify(refused));
	await shot(strict, 'strict');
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
