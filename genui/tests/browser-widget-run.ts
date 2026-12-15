// The widget sandbox's full escape matrix in real Chrome: `bun tests/browser-widget-run.ts`.
// Runs tests/browser-widget.html (the same page `bun run test:browser widget` runs) with:
// - two local "external" servers, A = http://127.0.0.1:48741 and B = http://127.0.0.1:48742,
//   that log every request (GET /__log, /__reset; CORS open for the test page);
// - a TCP listener on 48744 and a UDP listener on 48745 (preconnect / WebRTC STUN probes;
//   A's GET /__counts reports them), and one TCP listener per resource-hint vector on
//   48746–48759 (/__counts → ports: {port: connections});
// - widget.html built with GENUI_WIDGET_TEST_ORIGINS="A B" (src/app/csp.ts: a test build only;
//   the production base policy allows https: and nothing else);
// - real clicks: the page queues {x, y} in window.__takeClicks(); this script dispatches
//   them with CDP Input.dispatchMouseEvent (trusted, with user activation); {kind: 'hover'}
//   only moves the mouse there, {kind: 'down'} presses and holds it (released by the next);
// - Chrome's network log (CDP Network): afterwards no request made by a widget frame may
//   have gone to /vendor/ or to B, and none to A but the approved script and stylesheet.
// Ports 48740–48759 (the page on 48740, Chrome's DevTools on 48743). Only the processes
// started here are stopped; the temporary directory is removed.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { buildVendor, buildWidget } from '../scripts/build.ts';
import { type Chrome, launchChrome } from './cdp.ts';

const TESTS = import.meta.dir;
const A = 'http://127.0.0.1:48741';
const B = 'http://127.0.0.1:48742';
const plain = process.argv.includes('--plain'); // the page alone, as `bun run test:browser widget` runs it

const work = mkdtempSync(join(process.env.WIDGET_TMP ?? tmpdir(), 'genui-widget-'));
const site = join(work, 'site');
const stops: (() => void)[] = [];
let chrome: Chrome | null = null;
async function cleanup() {
	await chrome?.close().catch(() => {});
	for (const s of stops.splice(0)) s();
	rmSync(work, { recursive: true, force: true });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void cleanup().then(() => process.exit(130)));

const logs: Record<string, string[]> = { A: [], B: [] };
let tcp = 0;
let udp = 0;
const VECTOR_PORTS = Array.from({ length: 14 }, (_, i) => 48746 + i);
const ports: Record<number, number> = {};
const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
function external(name: 'A' | 'B', port: number) {
	const server = Bun.serve({
		port,
		hostname: '127.0.0.1',
		fetch(req) {
			const u = new URL(req.url);
			if (u.pathname === '/__log') return Response.json(logs[name], { headers: cors });
			if (u.pathname === '/__reset') return (logs[name] = []), new Response('ok', { headers: cors });
			if (u.pathname === '/__counts') return Response.json({ tcp, udp, ports }, { headers: cors });
			logs[name].push(`${req.method} ${u.pathname}${u.search}`);
			if (u.pathname.endsWith('.js')) return new Response(`self.__ext = (self.__ext || []).concat(${JSON.stringify(`${u.origin}${u.pathname}`)});`, { headers: { 'content-type': 'text/javascript' } });
			return new Response('ok', { headers: { 'content-type': 'text/plain' } });
		},
	});
	stops.push(() => server.stop(true));
}

let code = 1;
try {
	if (!plain) {
		process.env.GENUI_WIDGET_TEST_ORIGINS = `${A} ${B}`;
		external('A', 48741);
		external('B', 48742);
		const t = Bun.listen({ hostname: '127.0.0.1', port: 48744, socket: { open: () => void tcp++, data() {} } });
		stops.push(() => t.stop(true));
		for (const port of VECTOR_PORTS) {
			ports[port] = 0;
			const l = Bun.listen({ hostname: '127.0.0.1', port, socket: { open: () => void ports[port]++, data() {} } });
			stops.push(() => l.stop(true));
		}
		const u = await Bun.udpSocket({ hostname: '127.0.0.1', port: 48745, socket: { data: () => void udp++ } });
		stops.push(() => u.close());
	}
	const r = await Bun.build({ entrypoints: [join(TESTS, 'browser-widget.html')], outdir: site, target: 'browser', splitting: true, naming: { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' } });
	if (!r.success) throw new AggregateError(r.logs, r.logs.join('\n'));
	await buildVendor(site);
	await buildWidget(site);
	delete process.env.GENUI_WIDGET_TEST_ORIGINS;

	const mounts: [string, string][] = [['/assets/', join(TESTS, 'assets')], ['/', site]];
	const server = Bun.serve({
		port: 48740,
		hostname: 'localhost',
		async fetch(req) {
			let path = decodeURIComponent(new URL(req.url).pathname);
			if (path.endsWith('/')) path += 'index.html';
			const [prefix, dir] = mounts.find(([p]) => path.startsWith(p))!;
			const file = normalize(join(dir, path.slice(prefix.length)));
			if (!file.startsWith(dir + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
			return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store' } });
		},
	});
	stops.push(() => server.stop(true));

	chrome = await launchChrome(48743, work, ['--mute-audio']);
	const page = await chrome.page();
	await page.viewport(1024, 800);
	await page.send('Browser.grantPermissions', { origin: 'http://localhost:48740', permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
	await page.send('Network.enable');
	// Widget frames run out of process: attach to each (flattened sessions on this socket)
	// so their requests show up in the same network log.
	let raw = 1_000_000;
	const sessionSend = (sessionId: string, method: string, params: object = {}) => page.ws.send(JSON.stringify({ id: ++raw, sessionId, method, params }));
	page.listeners.add((method, p) => {
		if (method !== 'Target.attachedToTarget') return;
		sessionSend(p.sessionId, 'Network.enable');
		sessionSend(p.sessionId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
		sessionSend(p.sessionId, 'Runtime.runIfWaitingForDebugger');
	});
	await page.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
	const requests: { url: string; frame: string; blocked?: string }[] = [];
	const byId = new Map<string, (typeof requests)[number]>();
	page.listeners.add((method, p) => {
		if (method === 'Network.requestWillBeSent') {
			const entry = { url: p.request.url as string, frame: p.frameId as string };
			requests.push(entry);
			byId.set(p.requestId, entry);
		} else if (method === 'Network.loadingFailed' && byId.has(p.requestId)) byId.get(p.requestId)!.blocked = p.blockedReason ?? p.errorText;
		else if (method === 'Runtime.consoleAPICalled' && p.type === 'log') {
			const text = p.args.map((a: any) => a.value ?? '').join(' ');
			if (text.startsWith('[widget]')) console.log(`  ${text.slice(9)}`);
		}
	});
	const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : '';
	const query = new URLSearchParams({ ...(plain ? {} : { ext: `${A},${B}` }), ...(only ? { only } : {}) });
	await page.goto(`http://localhost:48740/browser-widget.html?${query}`);
	const main = (await page.send('Page.getFrameTree')).frameTree.frame.id as string;
	const end = Date.now() + 300_000;
	let summary = '';
	while (!summary) {
		const clicks = await page.eval<{ x: number; y: number; id: number; kind?: 'hover' | 'down' }[]>('window.__takeClicks ? window.__takeClicks() : []').catch(() => []);
		for (const c of clicks) {
			const types = c.kind === 'hover' ? ['mouseMoved'] : c.kind === 'down' ? ['mouseMoved', 'mousePressed'] : ['mouseMoved', 'mousePressed', 'mouseReleased'];
			for (const type of types) await page.send('Input.dispatchMouseEvent', { type, x: c.x, y: c.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
			if (c.kind === 'down') await Bun.sleep(400), await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 0, y: 0, button: 'left', clickCount: 1 });
			await page.eval(`window.__clicked(${c.id})`);
		}
		summary = (await page.eval<string>('document.getElementById("result")?.textContent ?? ""').catch(() => '')) || '';
		if (!summary && Date.now() > end) summary = 'FAIL timed out waiting for #result';
		if (!summary) await Bun.sleep(80);
	}

	// Chrome's own record of every request, by frame.
	const fromFrames = requests.filter((q) => q.frame !== main);
	const problems: string[] = [];
	const unblocked = (q: (typeof requests)[number]) => !q.blocked;
	const vendor = fromFrames.filter((q) => q.url.includes('/vendor/') && unblocked(q));
	if (vendor.length) problems.push(`a widget frame requested ${vendor.map((q) => q.url).join(', ')}`);
	const refused = fromFrames.filter((q) => !unblocked(q)).length;
	const toB = fromFrames.filter((q) => q.url.startsWith(B) && unblocked(q));
	if (toB.length) problems.push(`a widget frame reached B: ${toB.map((q) => q.url).join(', ')}`);
	const toA = fromFrames.filter((q) => q.url.startsWith(A) && unblocked(q) && q.url !== `${A}/ok.js` && q.url !== `${A}/ok.css`);
	if (toA.length) problems.push(`a widget frame reached A beyond the approved script and stylesheet: ${toA.map((q) => q.url).join(', ')}`);
	const vendorMain = requests.filter((q) => q.frame === main && q.url.includes('/vendor/')).map((q) => new URL(q.url).pathname);
	const frameUrls = [...new Set(fromFrames.filter(unblocked).map((q) => q.url.replace(/#.*$/, '').replace(/widget-host-\w+\.js/, 'widget-host-*.js').replace(/^(data:[^,]{0,30}).*$/, '$1…').replace(/^blob:.*$/, 'blob:…')))];

	const ok = summary.startsWith('PASS') && !problems.length;
	const [head, ...rest] = summary.split('\n');
	console.log(`${ok ? 'PASS' : 'FAIL'}  browser-widget.html${plain ? '' : ' (external servers, real clicks)'}  ${head.replace(/^(PASS|FAIL) /, '')}`);
	for (const line of [...rest, ...problems]) if (line.trim()) console.log(`      ${line}`);
	for (const line of await page.eval<string[]>('window.__report || []')) console.log(`      · ${line}`);
	console.log(`      · network: the page fetched ${vendorMain.join(', ') || 'no vendor file'}; widget frames requested only: ${frameUrls.join(', ') || 'nothing'} (${refused} more were refused by the frame's CSP before any network)`);
	if (!plain) console.log(`      · server logs at the end: A ${JSON.stringify(logs.A)}, B ${JSON.stringify(logs.B)}; tcp ${tcp}, udp ${udp}`);
	if (!ok) for (const p of page.problems.filter((p) => p.kind !== 'csp')) console.log(`      [${p.kind}] ${p.text}`);
	code = ok ? 0 : 1;
} catch (e) {
	console.error(e instanceof Error ? e.message : String(e));
} finally {
	await cleanup();
}
process.exit(code);
