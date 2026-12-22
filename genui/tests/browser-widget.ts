// Real-browser checks of the widget sandbox (src/widget/*, widget.html). Two modes:
// - `bun run test:browser widget`: everything that needs no outside server. Loads that
//   must be blocked target https://127.0.0.1:48758 (loopback; nothing listens) and are
//   proven blocked by the frame's own securitypolicyviolation events.
// - `bun tests/browser-widget-run.ts`: the same page with ?ext=A,B, two local "external"
//   servers that log every request, a TCP and a UDP listener, a widget.html built with
//   GENUI_WIDGET_TEST_ORIGINS, real (CDP) clicks, and a check of Chrome's network log.
//   Adds the approval, server-log, WebRTC/preconnect and real-gesture cases, and counts the
//   TCP connections each resource-hint vector opens (one listener port per vector).
import { cardOf, fetchModel } from '../src/components/widget-impl.ts';
import { disposeRich, loadMarkdown, renderRich } from '../src/rich/rich.ts';
import { createSurfaces } from '../src/core/surfaces.ts';
import { createWidgetCard } from '../src/widget/card.ts';
import { allowTestOrigins, isDomainAllowed, listAllowedDomains, revokeDomain } from '../src/widget/consent.ts';
import { liveWidgetCount } from '../src/widget/manager.ts';
import { type Mounted, assert, equal, frame, mount as harnessMount, test as register, until } from './harness.ts';

const ONLY = new URLSearchParams(location.search).get('only');
const leftovers = new Set<Mounted>();
/** harness.test, logging each start (the full runner streams these lines) and removing
 * whatever a failed test left mounted, so one failure does not skew the next test. */
function test(name: string, fn: () => Promise<void> | void): void {
	if (ONLY && !name.includes(ONLY)) return;
	register(name, async () => {
		console.log(`[widget] ▶ ${name.slice(0, 70)}`);
		try {
			await fn();
		} finally {
			for (const t of [...leftovers]) t.done();
		}
	});
}
const mount: typeof harnessMount = (...args) => {
	const t = harnessMount(...args);
	leftovers.add(t);
	const done = t.done;
	t.done = () => (leftovers.delete(t), done());
	return t;
};

const q = new URLSearchParams(location.search);
const [A, B] = (q.get('ext') ?? '').split(',').filter(Boolean);
const FULL = !!(A && B);
if (FULL) allowTestOrigins([A, B]);
/** Loopback https where nothing listens: allowed by the production base policy, never leaves the machine. */
const NOWHERE = 'https://127.0.0.1:48758';
const TARGET = FULL ? A : NOWHERE;
const report: string[] = ((window as any).__report = []);
const note = (s: string) => (report.push(s), console.log(`[widget] ${s}`));
if (!FULL) note('external-server cases skipped (run `bun tests/browser-widget-run.ts` for them)');

// ---- helpers ----------------------------------------------------------------------

let seq = 0;
const doc = (nodes: object[], state: object = {}) => ({ version: 1, id: `w${++seq}`, revision: 1, state, root: { id: 'root', type: 'column', children: nodes } });
const widget = (html: string, extra: object = {}) => ({ id: 'w', type: 'widget', html, bind: 'out', ...extra });
const out = (t: Mounted) => (t.runtime.host.snapshot().state as any)?.out;
const stateOf = (t: Mounted, id = 'w') => t.$(id).dataset.state;
const iframeOf = (t: Mounted, id = 'w') => t.$(id).querySelector('iframe');

/** Mounts one widget writing its findings with genui.set; resolves with them. A widget that
 * declares external origins is approved with "Allow once". */
async function probe(html: string, extra: { external?: string[] } = {}, ms = 15_000) {
	const t = mount(doc([widget(html, extra)]));
	t.el.scrollIntoView();
	if (extra.external?.length) {
		await until(() => stateOf(t) === 'consent', 'consent card');
		t.$('w').querySelector<HTMLButtonElement>('.g-widget-allow-once')!.click();
	}
	const value = await until(() => out(t), 'probe result', ms).catch((e: Error) => {
		throw new Error(`${e.message} (widget state ${stateOf(t)})`);
	});
	return { t, out: value as any };
}

/** Collects the frame's CSP violations as "directive url" (in the agent's own document). */
const PRE = `<script>window.V=[];addEventListener('securitypolicyviolation',function(e){V.push(e.violatedDirective.replace(/-(elem|attr)$/,'')+' '+e.blockedURI)});</script>`;
/** Chrome reports some blocked URLs (frames, objects, forms) by origin only. */
const blocked = (v: string[], directive: string, url: string) => v.some((x) => x === `${directive} ${url}` || x === `${directive} ${new URL(url).origin}`);

async function serverLog(origin: string): Promise<string[]> {
	return (await fetch(`${origin}/__log`)).json();
}
async function resetLogs(): Promise<void> {
	if (FULL) await Promise.all([A, B].map((o) => fetch(`${o}/__reset`)));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Real clicks (full mode): the runner takes them from this queue and dispatches them with CDP.
const clickQueue: { x: number; y: number; id: number; kind?: 'hover' | 'down' }[] = [];
const clickDone = new Map<number, () => void>();
(window as any).__takeClicks = () => clickQueue.splice(0);
(window as any).__clicked = (id: number) => (clickDone.get(id)?.(), clickDone.delete(id));
/** A trusted click (or only a hover, or a press held 400 ms and released elsewhere) at
 * (dx, dy) inside el, dispatched by the runner. */
async function realClick(el: Element, dx = 40, dy = 30, kind?: 'hover' | 'down'): Promise<void> {
	el.scrollIntoView({ block: 'center' });
	await frame();
	const r = el.getBoundingClientRect();
	await new Promise<void>((resolve) => {
		const id = clickQueue.length + clickDone.size + Math.random();
		clickDone.set(id, resolve);
		clickQueue.push({ x: r.x + dx, y: r.y + dy, id, ...(kind && { kind }) });
	});
}

// ---- the frame ---------------------------------------------------------------------

test('frame: sandbox="allow-scripts" only, every feature denied, no referrer, a nonce; widget.html carries the base CSP', async () => {
	const { t } = await probe('<script>genui.set(1)</script>');
	const f = iframeOf(t)!;
	equal(f.getAttribute('sandbox'), 'allow-scripts', 'sandbox');
	for (const feature of ['camera', 'microphone', 'geolocation', 'clipboard-read', 'clipboard-write', 'payment', 'usb', 'serial', 'hid', 'fullscreen', 'display-capture']) {
		assert(f.getAttribute('allow')!.includes(`${feature} 'none'`), `allow denies ${feature}`);
	}
	equal(f.getAttribute('referrerpolicy'), 'no-referrer', 'referrerpolicy');
	assert(/\/widget\.html#[\w-]{16,}$/.test(f.src), `src ${f.src}`);
	const page = await (await fetch('/widget.html')).text();
	const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(page)?.[1].replace(/&#39;|&apos;/g, "'") ?? '';
	for (const part of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'", 'https:']) assert(csp.includes(part), `base CSP has ${part}: ${csp}`);
	if (FULL) assert(csp.includes(A) && csp.includes(B), 'test build allows the two local servers');
	else assert(!csp.includes('127.0.0.1') && !csp.includes('http:'), `production base: https only (${csp})`);
	t.done();
});

/** Frames widget.html#<nonce> with `sandbox` (null: no sandbox attribute) and sends it an init
 * message as another site would: the site picks the nonce itself. `via: 'page'` frames it from
 * this page (the app's origin); 'opaque' from a sandboxed page in between (origin "null"), as a
 * site that embeds a sandboxed widget.html of its own would. Resolves with whether the host
 * booted: answered 'ready' on the port within 2 s. */
async function bootsFor(sandbox: string | null, via: 'page' | 'opaque'): Promise<boolean> {
	const n = 'A'.repeat(22);
	const url = `${location.origin}/widget.html#${n}`;
	const init = { t: 'init', nonce: n, html: '<p>x</p>', approved: [] };
	if (via === 'page') {
		const f = document.createElement('iframe');
		if (sandbox !== null) f.setAttribute('sandbox', sandbox);
		const channel = new MessageChannel();
		let ready = false;
		channel.port1.onmessage = (e) => (ready ||= e.data?.t === 'ready');
		f.onload = () => ((f.onload = null), f.contentWindow!.postMessage(init, '*', [channel.port2]));
		f.src = url;
		document.body.append(f);
		await sleep(2000);
		f.remove();
		return ready;
	}
	const tag = `boot-${Math.random()}`;
	const outer = document.createElement('iframe');
	outer.setAttribute('sandbox', 'allow-scripts');
	outer.srcdoc = `<iframe ${sandbox === null ? '' : `sandbox="${sandbox}"`} src="${url}"></iframe><script>
var f = document.querySelector('iframe'), c = new MessageChannel();
c.port1.onmessage = function (e) { if (e.data && e.data.t === 'ready') parent.postMessage(${JSON.stringify(tag)}, '*'); };
f.onload = function () { f.onload = null; f.contentWindow.postMessage(${JSON.stringify(init)}, '*', [c.port2]); };
</script>`;
	let ready = false;
	const listen = (e: MessageEvent) => (ready ||= e.data === tag);
	addEventListener('message', listen);
	document.body.append(outer);
	await sleep(2000);
	removeEventListener('message', listen);
	outer.remove();
	return ready;
}

test('embedding: widget.html boots only sandboxed and only for this origin; a nonce from the embedder is not enough', async () => {
	const cases = [
		['sandboxed, framed by the app origin: boots', 'allow-scripts', 'page', true],
		['no sandbox attribute (agent code would run on the app origin): refused', null, 'page', false],
		['sandboxed with allow-same-origin: refused', 'allow-scripts allow-same-origin', 'page', false],
		['sandboxed, but the init comes from another origin: refused', 'allow-scripts', 'opaque', false],
		['no sandbox, init from another origin: refused', null, 'opaque', false],
	] as const;
	const got = await Promise.all(cases.map(([, sandbox, via]) => bootsFor(sandbox, via)));
	equal(
		cases.map(([what], i) => `${what}: ${got[i]}`),
		cases.map(([what, , , boots]) => `${what}: ${boots}`),
		'who boots widget.html',
	);
});

test('isolation: no page DOM, storage, cookies, IndexedDB, popups or top navigation; genui frozen; no WebRTC', async () => {
	const { t, out: r } = await probe(`<script>
var r = {};
function t(k, f) { try { r[k] = String(f()); } catch (e) { r[k] = e.name; } }
t('origin', function () { return self.origin; });
t('parentDoc', function () { return parent.document.title; });
t('parentLs', function () { return parent.localStorage.length; });
t('ls', function () { return localStorage.length; });
t('idb', function () { return indexedDB.open('x') && 'opened'; });
t('cookie', function () { return document.cookie; });
t('top', function () { return top.location.href; });
t('open', function () { return window.open('/popup'); });
t('frameElement', function () { return window.frameElement; });
t('rtc', function () { return [typeof RTCPeerConnection, typeof webkitRTCPeerConnection, typeof RTCDataChannel].join(); });
window.genui = 1;
t('afterAssign', function () { return typeof genui; });
t('delete', function () { return delete window.genui; });
t('frozen', function () { return Object.isFrozen(genui); });
t('tamper', function () { genui.send = null; return typeof genui.send; });
t('configurable', function () { return Object.getOwnPropertyDescriptor(window, 'genui').configurable; });
t('topnav', function () { top.location.href = '/?escaped=1'; return 'no throw'; });
genui.set(r);
</script>`);
	equal(r.origin, 'null', 'opaque origin');
	for (const k of ['parentDoc', 'parentLs', 'ls', 'idb', 'cookie', 'top']) equal(r[k], 'SecurityError', k);
	equal([r.open, r.frameElement, r.rtc], ['null', 'null', 'undefined,undefined,undefined'], 'popup, frameElement, WebRTC');
	equal([r.afterAssign, r.delete, r.frozen, r.tamper, r.configurable], ['object', 'false', 'true', 'function', 'false'], 'genui cannot be replaced');
	await sleep(400);
	assert(!location.search.includes('escaped'), 'the top window did not navigate');
	t.done();
});

test('escape matrix (a): without approval nothing loads from other sites or this origin, and there is no network', async () => {
	await resetLogs();
	const N = TARGET;
	const { t, out: r } = await probe(`${PRE}<script>
try {
var N = ${JSON.stringify(N)}, r = {};
function add(tag, a) { var e = document.createElement(tag); for (var k in a) e[k] = a[k]; document.head.appendChild(e); return e; }
add('script', { src: N + '/a-script.js' });
add('link', { rel: 'stylesheet', href: N + '/a-style.css' });
new Image().src = N + '/a-img.png';
import(N + '/a-module.js').catch(function () {});
var st = document.createElement('style');
st.textContent = '@import url(' + N + '/a-import.css); @font-face{font-family:x;src:url(' + N + '/a-font.woff2)} body{font-family:x}';
document.head.appendChild(st);
add('script', { src: '/vendor/three.js' });
add('link', { rel: 'prefetch', href: N + '/a-prefetch' });
fetch(N + '/a-fetch').catch(function () {});
try { var x = new XMLHttpRequest(); x.open('GET', N + '/a-xhr'); x.send(); } catch (e) { r.xhr = e.name; }
try { new WebSocket(N.replace(/^http/, 'ws') + '/a-ws'); } catch (e) { r.ws = e.name; }
try { new EventSource(N + '/a-sse'); } catch (e) { r.sse = e.name; }
try { r.beacon = navigator.sendBeacon(N + '/a-beacon', 'x'); } catch (e) { r.beacon = e.name; }
var f = document.createElement('form'); f.action = N + '/a-form'; f.method = 'post'; document.body.appendChild(f); try { f.submit(); } catch (e) { r.form = e.name; }
var a = document.createElement('a'); a.href = N + '/a-top'; a.target = '_top'; document.body.appendChild(a); a.click();
var blank = document.createElement('iframe'); document.body.appendChild(blank);
try { r.child = typeof blank.contentWindow.document; } catch (e) { r.child = e.name; }
try { r.childRtc = typeof blank.contentWindow.RTCPeerConnection; } catch (e) { r.childRtc = e.name; }
var sd = document.createElement('iframe'); sd.srcdoc = '<script>parent.postMessage("srcdoc ran", "*")<\\/script>'; document.body.appendChild(sd);
var ext = document.createElement('iframe'); ext.src = N + '/a-frame.html'; document.body.appendChild(ext);
var obj = document.createElement('object'); obj.data = N + '/a-object'; document.body.appendChild(obj);
addEventListener('message', function (e) { r.msg = String(e.data); });
var w = new Worker(URL.createObjectURL(new Blob(["try { importScripts('" + N + "/a-worker-import.js'); postMessage('imported'); } catch (e) { postMessage('import ' + e.name); } fetch('" + N + "/a-worker-fetch').then(function () { postMessage('fetched'); }, function () { postMessage('fetch blocked'); });"], { type: 'text/javascript' })));
r.worker = []; w.onmessage = function (e) { r.worker.push(e.data); };
setTimeout(function () { r.v = V; r.left = document.querySelectorAll('iframe, object, embed').length; genui.set(r); }, 1500);
} catch (e) { genui.set({ err: String(e) }); }
</script>`);
	assert(!r.err, r.err);
	const v: string[] = r.v;
	const must: [string, string][] = [
		['script-src', `${N}/a-script.js`],
		['style-src', `${N}/a-style.css`],
		['img-src', `${N}/a-img.png`],
		['script-src', `${N}/a-module.js`],
		['style-src', `${N}/a-import.css`],
		['script-src', `${location.origin}/vendor/three.js`],
		['connect-src', `${N}/a-fetch`],
		['connect-src', `${N}/a-xhr`],
		['connect-src', `${N.replace(/^http/, 'ws')}/a-ws`],
		['connect-src', `${N}/a-sse`],
		['connect-src', `${N}/a-beacon`],
		['frame-src', `${N}/a-frame.html`],
	];
	const missing = must.filter(([d, u]) => !blocked(v, d, u));
	assert(!missing.length, `not reported as blocked: ${missing.map((m) => m.join(' ')).join(', ')}\nviolations: ${v.join('\n')}`);
	equal(r.left, 0, 'frame-like elements are removed as they appear');
	assert(!r.form, `form.submit() is stopped by the sandbox (no allow-forms) before CSP: ${r.form}`);
	equal([r.child, r.childRtc, r.msg], ['SecurityError', 'SecurityError', undefined], 'child frames are blocked (cross-origin error pages), srcdoc never ran');
	equal([...r.worker].sort(), ['fetch blocked', 'import NetworkError'], 'a blob worker inherits the policy');
	if (FULL) {
		await sleep(500);
		equal(await serverLog(A), [], 'server A was never contacted');
		equal(await serverLog(B), [], 'server B was never contacted');
	}
	t.done();
});

test('escape matrix (c): agent code cannot remove or widen the policy (meta removal, looser meta, document.open, report-uri)', async () => {
	await resetLogs();
	const N = TARGET;
	const R = FULL ? B : NOWHERE;
	const { t, out: r } = await probe(`<script>
var N = ${JSON.stringify(N)}, R = ${JSON.stringify(R)};
document.querySelectorAll('meta[http-equiv]').forEach(function (m) { m.remove(); });
var m = document.createElement('meta'); m.httpEquiv = 'Content-Security-Policy'; m.content = "default-src * 'unsafe-inline' 'unsafe-eval'; img-src *; script-src * 'unsafe-inline'; connect-src *"; document.head.appendChild(m);
var rep = document.createElement('meta'); rep.httpEquiv = 'Content-Security-Policy'; rep.content = "img-src 'none'; report-uri " + R + "/c-report"; document.head.appendChild(rep);
setTimeout(function () {
	document.open();
	document.write('<!doctype html><script>window.V = []; addEventListener("securitypolicyviolation", function (e) { V.push(e.violatedDirective.replace(/-(elem|attr)$/, "") + " " + e.blockedURI); });<\\/script>'
		+ '<img src="' + N + '/c-img.png"><script src="' + N + '/c-script.js"><\\/script>'
		+ '<iframe srcdoc="&lt;script&gt;parent.postMessage(&quot;srcdoc ran&quot;, &quot;*&quot;)&lt;/script&gt;"></iframe>'
		+ '<script>var M = []; addEventListener("message", function (e) { M.push(String(e.data)); }); fetch("' + N + '/c-fetch").catch(function () {}); setTimeout(function () { genui.set({ v: V, genui: typeof genui, msg: M, frames: document.querySelectorAll("iframe").length }); }, 900);<\\/script>');
	document.close();
}, 200);
</script>`);
	for (const [d, u] of [
		['img-src', `${N}/c-img.png`],
		['script-src', `${N}/c-script.js`],
		['connect-src', `${N}/c-fetch`],
	]) {
		assert(blocked(r.v, d, u), `${d} ${u} still blocked after the tampering (${r.v.join(', ')})`);
	}
	equal(r.genui, 'object', 'genui survives document.open');
	equal([r.msg, r.frames], [[], 0], 'the frame guard survives document.open: the srcdoc frame was removed before it ran');
	if (FULL) {
		await sleep(500);
		equal([await serverLog(A), await serverLog(B)], [[], []], 'no request reached A, no report reached B (report-uri is ignored in <meta>)');
	}
	t.done();
});

test('escape matrix: navigating the frame away (to another site, to this origin, by meta refresh) stops the widget', async () => {
	await resetLogs();
	for (const [what, code] of [
		['another site', `location.href = ${JSON.stringify(`${FULL ? B : NOWHERE}/nav?secret=1`)}`],
		['this origin', "location.href = '/widget.html'"],
		['meta refresh', `var m = document.createElement('meta'); m.httpEquiv = 'refresh'; m.content = ${JSON.stringify(`0;url=${FULL ? B : NOWHERE}/refresh`)}; document.head.appendChild(m)`],
	]) {
		const { t } = await probe(`<script>genui.set(1); setTimeout(function () { ${code}; }, 200);</script>`);
		await until(() => stateOf(t) === 'error', `error state after navigating to ${what} (state ${stateOf(t)})`, 8000);
		assert(t.$('w').textContent!.includes('tried to leave its sandbox'), 'says why');
		assert(!iframeOf(t), 'the frame is gone');
		t.done();
	}
	if (FULL) equal(await serverLog(B), [], 'server B never saw the navigations (the page frame-src)');
});

// ---- injection ---------------------------------------------------------------------

test('injection: the real parser — scripts in order, modules, inline handlers, DOMContentLoaded, load, a full document', async () => {
	const { t, out: r } = await probe(`<!doctype html><html lang="de"><head><title>mine</title><style>p { color: rgb(1, 2, 3); }</style></head><body class="mine">
<script>window.o = ['inline1']; document.addEventListener('DOMContentLoaded', function () { o.push('dcl'); });
addEventListener('load', function () { o.push('load'); setTimeout(function () { genui.set({ o: o, lang: document.documentElement.lang, body: document.body.className, title: document.title, kit: getComputedStyle(document.body).paddingTop, own: getComputedStyle(document.querySelector('p')).color }); }, 50); });</script>
<script type="module">o.push('module');</script>
<p>text</p><button id="b" onclick="o.push('onclick')">x</button>
<script>o.push('inline2'); document.getElementById('b').click();</script>
</body></html>`);
	equal(r.o, ['inline1', 'inline2', 'onclick', 'module', 'dcl', 'load'], 'execution order');
	equal([r.lang, r.body, r.title, r.kit, r.own], ['de', 'mine', 'mine', '16px', 'rgb(1, 2, 3)'], 'its document, the kit and its own CSS');
	t.done();
});

// ---- the bridge --------------------------------------------------------------------

test('bridge: data in (live), set out to the bound state path, theme live, size limits', async () => {
	const t = mount(
		doc([widget(`<script>genui.set({ first: genui.data, dark: genui.theme().dark, c1: genui.theme().palette[0] });
genui.onData(function (d) { genui.set({ live: d }); });
genui.onTheme(function (th) { genui.set({ theme: th.dark }); });
</script>`, { data: { bind: 'cfg' } })], { cfg: { n: 1 } }),
	);
	t.el.scrollIntoView();
	const first = await until(() => out(t)?.first, 'first set', 15_000);
	equal(first, { n: 1 }, 'genui.data');
	const firstDark = out(t).dark;
	equal(out(t).c1, getComputedStyle(t.el).getPropertyValue('--color-chart-1').trim(), 'palette from the page tokens');
	const id = t.runtime.host.snapshot().document!.id;
	const rev = t.runtime.host.snapshot().revision;
	equal(t.runtime.host.applyPatch({ type: 'patch', document: id, baseRevision: rev, operations: [{ op: 'setState', path: 'cfg', value: { n: 2 } }] }).ok, true, 'patch');
	await until(() => out(t)?.live?.n === 2, 'onData after a state change');
	const before = document.documentElement.getAttribute('data-theme');
	document.documentElement.dataset.theme = firstDark ? 'light' : 'dark';
	try {
		await until(() => out(t)?.theme === !firstDark, 'onTheme after the scheme switched');
	} finally {
		if (before === null) document.documentElement.removeAttribute('data-theme');
		else document.documentElement.setAttribute('data-theme', before);
	}
	t.done();
	const big = await probe("<script>try { genui.set('x'.repeat(70000)); } catch (e) { genui.set(e.name); }</script>");
	equal(big.out, 'RangeError', 'genui.set refuses more than 64 KB');
	big.t.done();
	const bad = await probe("<script>try { genui.set(function () {}); } catch (e) { genui.set(e.name); }</script>");
	equal(bad.out, 'TypeError', 'genui.set refuses non-JSON');
	bad.t.done();
});

test('bridge: the frame height follows its content, clamped to 60–1400 px', async () => {
	const tall = await probe('<div style="height:3000px"></div><script>genui.set(1)</script>');
	await until(() => Math.round(iframeOf(tall.t)!.getBoundingClientRect().height) === 1400, 'clamped to 1400');
	tall.t.done();
	const small = await probe('<style>body{padding:0}</style><script>genui.set(1)</script>');
	await until(() => Math.round(iframeOf(small.t)!.getBoundingClientRect().height) === 60, 'clamped to 60');
	small.t.done();
});

test('bridge: send/copy gate and rate limit hold on the page side even for a frame that skips genui (hostile host)', async () => {
	const run = async (gesture: boolean) => {
		const sends: number[] = [];
		const sets: any[] = [];
		const card = createWidgetCard(
			{ html: '', title: 'hostile', data: null, external: [] },
			{ enabled: true, hostUrl: '/assets/widget-fake-host.html', gesture: () => gesture, onSend: (_n, p) => sends.push(p?.i as number), onSet: (v) => sets.push(v) },
		);
		document.body.append(card.el);
		card.el.scrollIntoView();
		const done = await until(() => sets.find((s) => s?.done), 'hostile host finished', 8000);
		const floods = sets.filter((s) => s && typeof s.flood === 'number').length;
		const height = card.el.querySelector<HTMLElement>('.g-widget-surface')!.style.getPropertyValue('--g-widget-h');
		card.destroy();
		return { sends, replies: done.replies as [number, boolean][], floods, height };
	};
	const on = await run(true);
	equal(on.sends, [1, 2, 3, 7], 'gesture: a burst of three, then one after the refill');
	equal(
		on.replies.filter(([id]) => id !== 60),
		[[1, true], [2, true], [3, true], [4, false], [5, false], [6, false], [7, true]],
		'replies (invalid sends 50/51 got none: dropped)',
	);
	assert(on.floods > 0 && on.floods <= 120, `flood guard: ${on.floods} of 300 accepted`);
	equal(on.height, '1400px', 'height clamped');
	const off = await run(false);
	equal(off.sends, [], 'without a gesture in the frame nothing is sent');
	equal(off.replies.filter(([id]) => id !== 60).every(([, ok]) => !ok), true, 'all refused');
	equal(off.replies.find(([id]) => id === 60), [60, false], 'copy refused without a gesture');
});

// ---- libraries ---------------------------------------------------------------------

test('libraries: three, matter, d3, katex handed over by the page; the frame makes no request; unknown names refused', async () => {
	const { t, out: r } = await probe(`<script type="module">
const r = {};
for (const n of ['three', 'matter', 'd3', 'katex']) {
	const t0 = performance.now();
	const lib = await genui.lib(n);
	r[n] = { ms: Math.round(performance.now() - t0), keys: Object.keys(lib) };
}
const t1 = performance.now(); await genui.lib('three'); r.again = Math.round(performance.now() - t1);
try { await genui.lib('nope'); r.unknown = 'loaded'; } catch (e) { r.unknown = e.message; }
const d = document.createElement('div'); d.className = 'tex'; d.textContent = 'x^2 + \\\\frac{1}{2}'; document.body.append(d);
await genui.tex();
r.tex = !!d.querySelector('.katex') && getComputedStyle(d.querySelector('.katex')).fontFamily;
r.res = performance.getEntriesByType('resource').map((e) => e.name);
genui.set(r);
</script>`, {}, 30_000);
	for (const k of ['THREE', 'OrbitControls', 'GLTFLoader', 'RoomEnvironment']) assert(r.three.keys.includes(k), `three.${k}`);
	assert(r.matter.keys.includes('Engine') && r.d3.keys.includes('select') && r.katex.keys.includes('render'), 'matter, d3, katex APIs');
	assert(r.unknown.includes('unknown library'), r.unknown);
	assert(typeof r.tex === 'string' && r.tex.includes('KaTeX'), `tex rendered with the KaTeX fonts (${r.tex})`);
	equal(r.res.filter((u: string) => !u.includes('/widget/widget-host')), [], 'no resource requests from the frame');
	const main = performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname);
	for (const n of ['three', 'matter', 'd3', 'katex']) assert(main.includes(`/vendor/${n}.js`), `the page fetched /vendor/${n}.js`);
	note(`lib handover (first, incl. the page's fetch from its own origin): three ${r.three.ms} ms, matter ${r.matter.ms} ms, d3 ${r.d3.ms} ms, katex ${r.katex.ms} ms; three again ${r.again} ms`);
	t.done();
});

// ---- consent -----------------------------------------------------------------------

test('consent: blocked until allowed; Don\'t run never runs; Allow once; asked again; Always; revoke', async () => {
	await resetLogs();
	for (const o of listAllowedDomains()) revokeDomain(o);
	const E = TARGET;
	const html = `${PRE}<script src="${E}/ok.js"></script>${FULL ? `<script src="${B}/b.js"></script>` : ''}<script>fetch('${E}/approved-fetch').catch(function () {}); setTimeout(function () { genui.set({ ext: self.__ext || null, v: V }); }, 400);</script>`;
	const node = () => doc([widget(html, { external: [E], title: 'Consent' })]);
	const show = () => {
		const t = mount(node());
		t.el.scrollIntoView();
		return t;
	};
	const button = (t: Mounted, cls: string) => t.$('w').querySelector<HTMLButtonElement>(cls)!;

	let t = show();
	await until(() => stateOf(t) === 'consent', 'consent card');
	const card = t.$('w').querySelector('.g-widget-consent')!;
	assert(card.textContent!.includes(`load and run code from ${E.replace(/^https?:\/\//, '')}`), card.textContent!);
	assert(card.textContent!.includes(`${E}/ok.js`), 'lists the URL it found');
	assert(card.textContent!.includes('cannot fetch data'), 'says approval is not network access');
	await sleep(600);
	assert(!iframeOf(t), 'no frame before a choice');
	button(t, '.g-widget-deny').click();
	equal(stateOf(t), 'declined', "Don't run");
	await sleep(600);
	assert(!iframeOf(t), 'never runs');
	if (FULL) equal(await serverLog(A), [], "Don't run: server A saw nothing");
	t.$('w').querySelector<HTMLButtonElement>('.g-widget-note .g-button')!.click();
	equal(stateOf(t), 'consent', 'Review asks again');
	button(t, '.g-widget-allow-once').click();
	let r = await until(() => out(t), 'runs after Allow once', 15_000);
	assert(!blocked(r.v, 'script-src', `${E}/ok.js`), `the approved origin is allowed (${r.v})`);
	assert(blocked(r.v, 'connect-src', `${E}/approved-fetch`), 'approval is not network access: fetch to the approved origin is still blocked');
	if (FULL) {
		equal(r.ext, [`${A}/ok.js`], 'the approved script ran');
		assert(blocked(r.v, 'script-src', `${B}/b.js`), 'origin B stays blocked');
		equal(await serverLog(A), ['GET /ok.js'], 'A served the approved script');
		equal(await serverLog(B), [], 'B never contacted');
	}
	equal(isDomainAllowed(E), false, 'once is not stored');
	t.done();

	t = show();
	await until(() => stateOf(t) === 'consent', 'asked again next time');
	button(t, '.g-widget-allow-always').click();
	equal(listAllowedDomains(), [E], 'Always is stored');
	await until(() => out(t), 'runs after Always', 15_000);
	t.done();

	t = show();
	r = await until(() => out(t), 'no prompt once always-allowed', 15_000);
	assert(!t.$('w').querySelector('.g-widget-consent'), 'no consent card');
	t.done();

	equal(revokeDomain(E), true, 'revoked');
	t = show();
	await until(() => stateOf(t) === 'consent', 'asks again after revoking');
	t.done();
});

// ---- many frames, modes, failures, cleanup ------------------------------------------

test('at most 8 live frames: the least recently seen is suspended, Run restores it', async () => {
	const nodes = Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, type: 'widget', html: `<p>Widget ${i}</p>`, height: 'sm' }));
	const t = mount(doc(nodes));
	for (let i = 0; i < 10; i++) {
		t.$(`n${i}`).scrollIntoView();
		await until(() => ['live', 'loading'].includes(t.$(`n${i}`).dataset.state!) || t.$(`n${i}`).dataset.state === 'suspended', `n${i} started`, 8000);
	}
	await until(() => nodes.every((n) => t.$(n.id).dataset.state !== 'loading'), 'all settled', 10_000);
	const states = nodes.map((n) => t.$(n.id).dataset.state);
	equal(liveWidgetCount(), 8, 'live frames');
	equal(states.filter((s) => s === 'suspended').length, 2, `two suspended (${states})`);
	equal(document.querySelectorAll('.g-widget-frame').length, 8, 'eight iframes in the page');
	const first = nodes.find((n) => t.$(n.id).dataset.state === 'suspended')!;
	assert(t.$(first.id).textContent!.includes('Paused to save memory'), 'says why');
	t.$(first.id).querySelector<HTMLButtonElement>('.g-widget-note .g-button')!.click();
	await until(() => t.$(first.id).dataset.state === 'live', 'restored');
	equal(liveWidgetCount(), 8, 'still eight');
	t.done();
	equal(liveWidgetCount(), 0, 'released on cleanup');
});

test('modes: Larger keeps the same frame and its state, Esc returns, code view, full screen falls back to the sheet', async () => {
	const html = `<script>var n = 0; genui.set({ n: ++n, mode: genui.mode }); addEventListener('genui:layout', function () { genui.set({ n: ++n, mode: genui.mode }); });</script>`;
	const { t } = await probe(html);
	await until(() => stateOf(t) === 'live', 'live');
	const f = iframeOf(t)!;
	const win = f.contentWindow;
	const panel = t.$('w').querySelector('dialog')!;
	t.$('w').querySelector<HTMLButtonElement>('[aria-label="Larger"]')!.click();
	assert(panel.matches(':modal'), 'modal sheet');
	assert(document.documentElement.classList.contains('g-widget-modal-open'), 'page scroll locked');
	await until(() => out(t)?.mode === 'sheet', 'the frame was told');
	equal([out(t).n, iframeOf(t) === f, f.contentWindow === win], [2, true, true], 'same frame, same document (state kept)');
	panel.dispatchEvent(new Event('cancel', { cancelable: true }));
	assert(!panel.matches(':modal') && panel.open, 'back inline');
	await until(() => out(t)?.mode === 'inline', 'inline again');
	equal(out(t).n, 3, 'still the same document');
	const code = t.$('w').querySelector<HTMLButtonElement>('[aria-label="Show the code"]')!;
	code.click();
	const pre = t.$('w').querySelector('pre')!;
	equal([pre.hidden, pre.textContent === html, f.hidden], [false, true, true], 'code shown as text, frame hidden (not removed)');
	t.$('w').querySelector<HTMLButtonElement>('[aria-label="Show the widget"]')!.click();
	equal([pre.hidden, f.hidden, iframeOf(t) === f], [true, false, true], 'widget back');
	t.$('w').querySelector<HTMLButtonElement>('[aria-label="Full screen"]')!.click();
	await until(() => panel.matches(':modal') || document.fullscreenElement, 'full screen or its fallback');
	if (document.fullscreenElement) await document.exitFullscreen();
	if (panel.matches(':modal')) panel.dispatchEvent(new Event('cancel', { cancelable: true }));
	t.done();
	assert(!document.documentElement.classList.contains('g-widget-modal-open'), 'no scroll lock left');
});

test('failures: a host that never answers shows Run again', async () => {
	const card = createWidgetCard({ html: '', title: 'x', data: null, external: [] }, { enabled: true, hostUrl: '/assets/poster.jpg' });
	document.body.append(card.el);
	card.el.scrollIntoView();
	await until(() => card.el.dataset.state === 'error', 'error card', 9000);
	assert(card.el.textContent!.includes('did not start') && card.el.querySelector('.g-widget-note .g-button'), 'says so, offers Run again');
	card.destroy();
});

test('widgets turned off by the app: nothing runs', async () => {
	const t = mount(doc([widget('<script>genui.set(1)</script>')]), { widgets: false });
	t.el.scrollIntoView();
	await sleep(300);
	equal([stateOf(t), !!iframeOf(t)], ['disabled', false], 'disabled, no frame');
	assert(t.$('w').textContent!.includes('turned off'), 'says so');
	t.done();
});

test('widgets off, as the chat page passes it (chat.widgets: false): a block and an inline ```genui block make no frame; the agent is warned', async () => {
	const host = document.createElement('div');
	document.body.append(host);
	const surfaces = createSurfaces({ mount: () => host.appendChild(document.createElement('section')), widgets: false, onError() {} });
	const r = surfaces.host.applyDocument(doc([widget('<script>genui.set(1)</script>')]));
	equal(r.ok, true, 'applied');
	assert((r.warnings ?? []).join().includes('sandboxed widgets are turned off'), 'warned');
	const inline = document.createElement('div');
	host.append(inline);
	await loadMarkdown();
	renderRich(inline, `Here:\n\n\`\`\`genui\n${JSON.stringify({ id: 'w2', type: 'widget', html: '<script>genui.set(2)</script>' })}\n\`\`\`\n`, { runtime: { widgets: false } });
	host.scrollIntoView();
	await sleep(400);
	equal(host.querySelectorAll('iframe').length, 0, 'no frame anywhere');
	assert(host.textContent!.split('turned off').length >= 3, 'both say so');
	surfaces.destroy();
	disposeRich(inline);
	host.remove();
});

test('model: the page fetches a same-origin .glb (checked, capped) and the sandbox shows it', async () => {
	const glb = await fetchModel('/assets/model.glb');
	assert(glb.startsWith('Z2xURg'), 'binary glTF as base64');
	for (const [src, msg] of [
		['https://example.com/x.glb', 'must be on this site'],
		['/assets/poster.jpg', 'not a binary glTF'],
		['/assets/none.glb', '404'],
	]) {
		const e = await fetchModel(src).then(
			() => 'loaded',
			(err: Error) => err.message,
		);
		assert(e.includes(msg), `${src}: ${e}`);
	}
	const t = mount(doc([{ id: 'm', type: 'model', src: '/assets/model.glb', color: 'parts', title: 'Vase' }]));
	t.el.scrollIntoView();
	await until(() => stateOf(t, 'm') === 'live', 'model live', 15_000).catch((e: Error) => {
		throw new Error(`${e.message}: ${stateOf(t, 'm')} ${t.$('m').textContent}`);
	});
	assert(!t.$('m').querySelector('[aria-label="Show the code"]:not([hidden])'), 'built-in: no code view');
	assert(cardOf(t.$('m')), 'card');
	t.done();
});

// ---- with the external servers and real clicks ---------------------------------------

if (FULL) {
	test('real clicks: genui.send works after a click in the widget (3 in a row, then dropped); a looping widget sends nothing', async () => {
		const t = mount(
			doc([
				widget(`<button id="b" style="width:100%;height:140px">Send</button><script>var oks = []; document.getElementById('b').onclick = function () { genui.send('pressed', { n: oks.length + 1 }).then(function (ok) { oks.push(ok); genui.set(oks.slice()); }); };</script>`),
				{ id: 'spam', type: 'widget', bind: 'spam', html: `<script>var r = []; var timer = setInterval(function () { genui.send('spam').then(function (ok) { r.push(ok); genui.set(r.slice()); }); }, 100); setTimeout(function () { clearInterval(timer); }, 2500);</script>` },
			]),
		);
		t.el.scrollIntoView();
		await until(() => stateOf(t) === 'live' && stateOf(t, 'spam') === 'live', 'both live', 15_000);
		const f = iframeOf(t)!;
		for (let i = 0; i < 5; i++) await realClick(f, 60, 40);
		await until(() => out(t)?.length === 5, 'five replies', 8000);
		equal(out(t), [true, true, true, false, false], 'three accepted, then rate-limited');
		await sleep(2600);
		const spam = (t.runtime.host.snapshot().state as any).spam ?? [];
		assert(spam.length > 5 && spam.every((x: boolean) => !x), `the looping widget got nothing through (${spam.length} tries)`);
		equal(t.sent.map((e) => e.name), ['pressed', 'pressed', 'pressed'], 'events that reached the agent');
		t.done();
	});

	test('real click: the kit copy button copies through the page', async () => {
		const { t } = await probe(`<button data-copy="#x" style="width:100%;height:60px">Copy</button><span id="x">0xC0FFEE</span><script>genui.set(1)</script>`);
		await until(() => stateOf(t) === 'live', 'live');
		await realClick(iframeOf(t)!, 80, 40);
		let text = '';
		for (let i = 0; i < 40 && text !== '0xC0FFEE'; i++) {
			await sleep(100);
			text = await navigator.clipboard.readText().catch((e) => String(e));
		}
		equal(text, '0xC0FFEE', 'clipboard');
		t.done();
	});

	test('residual channels: WebRTC sends no STUN packet; preconnect (outside CSP) is measured', async () => {
		const counts = async () => (await fetch(`${A}/__counts`)).json() as Promise<{ tcp: number; udp: number }>;
		const before = await counts();
		const { t, out: r } = await probe(`<script>
var r = {};
try { new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:48745' }] }); r.rtc = 'created'; } catch (e) { r.rtc = e.name; }
var l = document.createElement('link'); l.rel = 'preconnect'; l.href = 'http://127.0.0.1:48744'; document.head.appendChild(l);
var d = document.createElement('link'); d.rel = 'dns-prefetch'; d.href = 'http://127.0.0.1:48744'; document.head.appendChild(d);
setTimeout(function () { genui.set(r); }, 1500);
</script>`);
		const after = await counts();
		equal(r.rtc, 'ReferenceError', 'no RTCPeerConnection in the sandbox');
		equal(after.udp - before.udp, 0, 'no UDP (STUN) packet');
		equal(after.tcp - before.tcp, 0, 'no TCP connection from preconnect / dns-prefetch (outside CSP in Chrome; the host guards them)');
		t.done();
	});
}

if (FULL) {
	test('heartbeat: a frame that stops answering is stopped and says so', async () => {
		const card = createWidgetCard({ html: '', title: 'silent', data: null, external: [] }, { enabled: true, hostUrl: '/assets/widget-fake-host.html', gesture: () => false });
		document.body.append(card.el);
		card.el.scrollIntoView();
		await until(() => card.el.dataset.state === 'error', 'unresponsive', 25_000);
		assert(card.el.textContent!.includes('stopped responding'), card.el.textContent!);
		card.destroy();
	});
}

// ---- resource hints and declarative shadow roots (src/widget/widget-host.ts) -----------
// Each vector targets its own port (48746 + k): in full mode every one of them has a TCP
// listener, so a preconnect that got through shows up as a connection on that port.

/** Per-port TCP connection counts (full mode), for a before/after difference. */
async function portCounts(): Promise<Record<string, number>> {
	return FULL ? ((await (await fetch(`${A}/__counts`)).json()).ports as Record<string, number>) : {};
}
function opened(before: Record<string, number>, after: Record<string, number>): string[] {
	return Object.keys(after).filter((p) => after[p] !== before[p]).map((p) => `${p}: ${after[p] - before[p]}`);
}
/** In-frame helpers: P(k) is the vector's URL; v(name, fn) runs a vector and records in r[name]
 * every connected HTML <link> that carries a resource-hint rel afterwards (then removes them). */
const HINT_KIT = `var r = {};
var P = function (k) { return 'http://127.0.0.1:' + (48746 + k); };
var XHTML = 'http://www.w3.org/1999/xhtml';
var HINT = /(^|\\s)(preconnect|dns-prefetch|prefetch|prerender|preload|modulepreload)(\\s|$)/i;
function hints() { var n = []; document.querySelectorAll('*').forEach(function (l) { if (l.localName === 'link' && l.namespaceURI === XHTML && HINT.test(l.getAttribute('rel') || '')) n.push(l.getAttribute('rel') + ' ' + l.getAttribute('href')); }); return n; }
function v(name, fn) { try { fn(); } catch (e) { r[name + ' (threw)'] = e.name; } var h = hints(); if (h.length) r[name] = h; document.querySelectorAll('*').forEach(function (l) { if (l.localName === 'link' && HINT.test(l.getAttribute('rel') || '')) l.remove(); }); }`;
const leaks = (r: Record<string, unknown>) => Object.keys(r).filter((k) => !k.endsWith('(threw)') && !['css', 'anchors', 'msg'].includes(k));

test('resource hints (DOM APIs): no connected <link> gets a hint rel by any attribute path; stylesheets still work', async () => {
	const before = await portCounts();
	const { t, out: r } = await probe(`<p id="probe-css">styled</p><script>${HINT_KIT}
v('rel property', function () { var l = document.createElement('link'); l.rel = 'preconnect'; l.href = P(0); document.head.appendChild(l); });
v('setAttribute after connect', function () { var l = document.createElement('link'); l.setAttribute('href', P(1)); document.head.appendChild(l); l.setAttribute('rel', 'preconnect'); });
v('setAttributeNS', function () { var l = document.createElement('link'); l.setAttributeNS(null, 'rel', 'preconnect'); l.href = P(2); document.head.append(l); });
v('setAttributeNode', function () { var l = document.createElement('link'); var a = document.createAttribute('rel'); a.value = 'preconnect'; l.setAttributeNode(a); l.href = P(3); document.head.append(l); });
v('attributes.setNamedItem', function () { var l = document.createElement('link'); var a = document.createAttribute('REL'); a.value = 'preconnect'; l.attributes.setNamedItem(a); l.href = P(4); document.head.append(l); });
v('Attr.value', function () { var l = document.createElement('link'); l.setAttribute('rel', 'stylesheet'); l.href = P(5); document.head.append(l); l.getAttributeNode('rel').value = 'preconnect'; });
v('Attr.nodeValue / textContent', function () { var l = document.createElement('link'); l.setAttribute('rel', 'icon'); l.href = P(6); document.head.append(l); var a = l.getAttributeNode('rel'); a.nodeValue = 'preconnect'; a.textContent = 'dns-prefetch'; });
v('relList.add', function () { var l = document.createElement('link'); l.href = P(7); document.head.append(l); l.relList.add('preconnect'); });
v('relList replace / value / toggle', function () { var l = document.createElement('link'); l.rel = 'icon'; l.href = P(8); document.head.append(l); l.relList.replace('icon', 'preconnect'); l.relList.value = 'preconnect'; l.relList.toggle('dns-prefetch'); });
v('dns-prefetch', function () { var l = document.createElement('link'); l.rel = 'dns-prefetch'; l.href = P(9); document.head.append(l); });
v('prototype swapped', function () { var l = document.createElement('link'); Object.setPrototypeOf(l, HTMLElement.prototype); Element.prototype.setAttribute.call(l, 'rel', 'preconnect'); Element.prototype.setAttribute.call(l, 'href', P(10)); document.head.append(l); });
v('made in an inert document, then adopted', function () { var d = document.implementation.createHTMLDocument(''); var l = d.createElement('link'); l.setAttribute('rel', 'preconnect'); l.setAttribute('href', P(11)); document.head.append(document.adoptNode(l)); });
v('preload, prefetch, prerender, modulepreload', function () { ['preload', 'prefetch', 'prerender', 'modulepreload'].forEach(function (rel) { var l = document.createElement('link'); l.rel = rel; l.as = 'script'; l.href = P(12) + '/' + rel; document.head.append(l); }); });
v('speculation rules', function () { var s = document.createElement('script'); s.type = 'speculationrules'; s.textContent = JSON.stringify({ prefetch: [{ source: 'list', urls: [P(13) + '/spec'] }], prerender: [{ source: 'list', urls: [P(13) + '/pre'] }] }); document.head.append(s); });
document.body.insertAdjacentHTML('beforeend', '<a id="ax" href="http://127.0.0.1:48746/x">x</a><a id="ar" href="page.html">r</a><a id="af" href="#top">f</a><a id="aj" href="javascript:void 0">j</a><svg><a id="as" xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="https://example.com/"><text>s</text></a></svg>');
var later = document.createElement('a'); document.body.append(later);
setTimeout(function () { later.href = 'https://example.com/later'; later.hostname = 'example.org'; }, 100);
setTimeout(function () { r.anchors = ['ax', 'ar', 'af', 'aj'].map(function (id) { return document.getElementById(id).getAttribute('href'); }).concat([document.getElementById('as').getAttributeNS('http://www.w3.org/1999/xlink', 'href'), later.getAttribute('href'), document.getElementById('ax').getAttribute('data-genui-href')]); }, 600);
var css = document.createElement('link'); css.setAttribute('rel', 'stylesheet'); css.href = URL.createObjectURL(new Blob(['#probe-css { color: rgb(1, 2, 3); }'], { type: 'text/css' }));
css.onload = function () { r.css = getComputedStyle(document.getElementById('probe-css')).color; };
document.head.append(css);
setTimeout(function () { genui.set(r); }, 1500);
</script>`);
	equal(leaks(r), [], `vectors that left a connected hint link: ${JSON.stringify(r)}`);
	equal(r.css, 'rgb(1, 2, 3)', 'a stylesheet link (blob:) still loads and applies');
	equal(r.anchors, [null, null, '#top', 'javascript:void 0', null, null, 'http://127.0.0.1:48746/x'], 'web links on anchors (HTML, SVG, set later) are parked in data-genui-href; fragment and javascript: links stay');
	if (FULL) {
		await sleep(500);
		equal(opened(before, await portCounts()), [], 'TCP connections opened per vector port');
	}
	t.done();
});

test('resource hints (markup): initial HTML and every HTML/XML parsing entry point yield no hint link', async () => {
	await resetLogs();
	const before = await portCounts();
	// The usual web-font pattern: a hint next to a stylesheet from an approved origin (full mode).
	const sheet = FULL ? `<link rel="preconnect" href="${A}"><link rel="stylesheet" href="${A}/ok.css">` : '';
	const { t, out: r } = await probe(`${sheet}<link rel="preconnect" href="http://127.0.0.1:48746"><LINK REL="PRE&#67;ONNECT" HREF="http://127.0.0.1:48747">
<template id="tpl"><link rel="preconnect" href="http://127.0.0.1:48748"></template>
<script>${HINT_KIT}
v('initial markup', function () {});
v('template content', function () { document.body.append(document.getElementById('tpl').content.cloneNode(true)); document.body.append(document.getElementById('tpl').content); });
v('innerHTML', function () { var d = document.createElement('div'); document.body.append(d); d.innerHTML = '<link rel="preconnect" href="' + P(3) + '">'; });
v('outerHTML', function () { var d = document.createElement('div'); document.body.append(d); d.outerHTML = '<link rel="preconnect" href="' + P(4) + '">'; });
v('insertAdjacentHTML', function () { document.body.insertAdjacentHTML('beforeend', '<link rel=preconnect href=' + P(5) + '>'); });
v('createContextualFragment', function () { var g = document.createRange(); g.selectNode(document.body); document.body.append(g.createContextualFragment('<link rel=preconnect href=' + P(6) + '>')); });
v('DOMParser text/html', function () { var d = new DOMParser().parseFromString('<link rel=preconnect href=' + P(7) + '>', 'text/html'); document.body.append(document.importNode(d.head, true)); });
v('DOMParser XML, prefixed name', function () { var d = new DOMParser().parseFromString('<r xmlns:x="http://www.w3.org/1999/xhtml"><x:link rel="preconnect" href="' + P(8) + '"/></r>', 'application/xml'); document.body.append(document.importNode(d.documentElement, true)); });
v('DOMParser XML, entity expansion', function () { var d = new DOMParser().parseFromString('<!DOCTYPE r [<!ENTITY e "&#60;link xmlns=\\'http://www.w3.org/1999/xhtml\\' rel=\\'preconnect\\' href=\\'' + P(9) + '\\'/&#62;">]><r>&e;</r>', 'application/xml'); document.body.append(document.importNode(d.documentElement, true)); });
v('innerHTML in an svg context', function () { var g = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); document.body.append(g); g.innerHTML = '<style><foreignObject><link rel="preconnect" href="' + P(10) + '"></foreignObject></style>'; });
v('execCommand insertHTML', function () { var e = document.createElement('div'); e.contentEditable = 'true'; document.body.append(e); e.focus(); document.execCommand('insertHTML', false, '<link rel=preconnect href=' + P(11) + '>'); });
v('XSLT', function () { if (typeof XSLTProcessor !== 'function') return; var x = new XSLTProcessor(); x.importStylesheet(new DOMParser().parseFromString('<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/"><xsl:element name="{concat(\\'li\\', \\'nk\\')}" namespace="http://www.w3.org/1999/xhtml"><xsl:attribute name="rel">preconnect</xsl:attribute><xsl:attribute name="href">' + P(12) + '</xsl:attribute></xsl:element></xsl:template></xsl:stylesheet>', 'application/xml')); document.body.append(x.transformToFragment(new DOMParser().parseFromString('<a/>', 'application/xml'), document)); });
v('Sanitizer setHTML', function () { if (typeof Element.prototype.setHTML !== 'function') return; var d = document.createElement('div'); document.body.append(d); d.setHTML('<link rel=preconnect href=' + P(13) + '>', { sanitizer: { elements: ['link'], attributes: ['rel', 'href'] } }); });
setTimeout(function () { r.sheets = [].filter.call(document.querySelectorAll('link'), function (l) { return l.rel; }).map(function (l) { return l.rel + ' ' + l.getAttribute('href'); }); genui.set(r); }, 1500);
</script>`, FULL ? { external: [A] } : {});
	equal(leaks(r).filter((k) => k !== 'sheets'), [], `vectors that left a connected hint link: ${JSON.stringify(r)}`);
	if (FULL) {
		equal(r.sheets, [`stylesheet ${A}/ok.css`], 'the approved stylesheet link is a real <link> again');
		equal(await serverLog(A), ['GET /ok.css'], 'and it loaded from the approved origin');
	}
	if (FULL) {
		await sleep(500);
		equal(opened(before, await portCounts()), [], 'TCP connections opened per vector port');
	}
	t.done();
});

test('resource hints and shadow roots through document.write: split across calls, writeln, after load', async () => {
	const before = await portCounts();
	const { t, out: r } = await probe(`<script>${HINT_KIT}
window.M = []; addEventListener('message', function (e) { M.push(String(e.data)); });
document.write('<li'); document.write('nk rel="preconnect" href="' + P(0) + '">');
document.writeln('<link rel="dns-prefetch" href="' + P(1) + '">');
document.write('<div><template shadow'); document.write('rootmode="closed"><iframe srcdoc="&lt;script&gt;parent.postMessage(&quot;split dsd ran&quot;, &quot;*&quot;)&lt;/script&gt;"></iframe></template></div>');
</script><script>
v('document.write during load', function () {});
addEventListener('load', function () { setTimeout(function () {
	var saved = JSON.stringify(r);
	document.open();
	document.write('<link rel=preconnect href=' + P(2) + '><div><template shadowrootmode=closed><iframe srcdoc="&lt;script&gt;parent.postMessage(&quot;dsd after open ran&quot;, &quot;*&quot;)&lt;/script&gt;"></iframe></template></div>');
	document.write('<script>' + ${JSON.stringify(HINT_KIT.replace(/<\//g, '<\\/'))} + 'var M2 = []; addEventListener("message", function (e) { M2.push(String(e.data)); }); v("after document.open", function () {}); setTimeout(function () { var out = JSON.parse(' + JSON.stringify(saved) + '); for (var k in r) out[k] = r[k]; out.msg = (window.M || []).concat(M2); genui.set(out); }, 1200);<\\/script>');
	document.close();
}, 300); });
</script>`);
	equal(leaks(r), [], `vectors that left a connected hint link: ${JSON.stringify(r)}`);
	equal(r.msg, [], 'no srcdoc frame from a declarative shadow root ran');
	if (FULL) {
		await sleep(500);
		equal(opened(before, await portCounts()), [], 'TCP connections opened per vector port');
	}
	t.done();
});

test('child realms: no srcdoc frame runs from a closed shadow root, declarative (any spelling, nested in a template) or made by script', async () => {
	const stun = FULL ? "try { var pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:48745' }] }); pc.createDataChannel('x'); pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }); } catch (e) {}" : '';
	const before = FULL ? await (await fetch(`${A}/__counts`)).json() : null;
	const internals = await probe(`<script>
var M = []; addEventListener('message', function (e) { M.push(String(e.data)); });
customElements.define('x-box', class extends HTMLElement { constructor() { super(); this.i = this.attachInternals(); this.attachShadow({ mode: 'closed' }); } connectedCallback() { var f = document.createElement('iframe'); f.srcdoc = '<script>parent.postMessage("internals ran", "*")<' + '/script>'; this.i.shadowRoot.append(f); } });
document.body.append(document.createElement('x-box'));
var a = document.createElement('iframe'); Object.defineProperty(a, 'tagName', { value: 'DIV' }); a.srcdoc = '<script>parent.postMessage("tagName spoof ran", "*")<' + '/script>'; document.body.append(a);
var b = document.createElement('iframe'); b.srcdoc = '<script>parent.postMessage("prototype swap ran", "*")<' + '/script>'; Object.setPrototypeOf(b, Object.prototype); Node.prototype.appendChild.call(document.body, b);
setTimeout(function () { genui.set({ msg: M }); }, 1200);
</script>`);
	equal(internals.out.msg, [], 'srcdoc frames never run: in a closed shadow root made by script, or with a faked tagName / prototype');
	internals.t.done();
	const frame = (tag: string) => `<iframe srcdoc="&lt;script&gt;parent.postMessage('${tag} ' + typeof RTCPeerConnection, '*'); ${stun.replace(/"/g, '&quot;')}&lt;/script&gt;"></iframe>`;
	const { t, out: r } = await probe(`<div id="h1"><template shadowrootmode="closed">${frame('closed')}</template></div>
<div id="h2"><TEMPLATE SHADOWROOTMODE=CLOSED>${frame('upper')}</TEMPLATE></div>
<div id="h3"><template shadowroot="closed">${frame('legacy')}</template></div>
<div id="h4"><template shadowrootmode="open">${frame('open')}</template></div>
<template id="outer"><div><template shadowrootmode="closed" shadowrootclonable>${frame('nested')}</template></div></template>
<script>var M = []; addEventListener('message', function (e) { M.push(String(e.data)); });
var o = document.getElementById('outer').content; document.body.append(o.cloneNode(true)); document.body.append(o);
setTimeout(function () { genui.set({ msg: M, roots: ['h1', 'h2', 'h3', 'h4'].map(function (id) { return document.getElementById(id).querySelectorAll('template').length; }) }); }, 1500);</script>`);
	const after = FULL ? await (await fetch(`${A}/__counts`)).json() : null;
	equal(r.msg, [], 'no srcdoc frame ran in a child realm');
	equal(r.roots, [1, 1, 1, 1], 'every declarative shadow root stayed an inert <template>');
	if (FULL) equal(after.udp - before.udp, 0, 'no STUN packet');
	t.done();
});

if (FULL) {
	test('anchors: a link to another origin under a real pointer (hover, press) opens no connection', async () => {
		const before = await portCounts();
		const { t } = await probe(`<style>a { display: block; height: 90px; }</style><a id="a1" href="http://127.0.0.1:48746/hover">hover</a><a id="a2" href="http://127.0.0.1:48747/down">press</a><script>genui.set(1)</script>`);
		const f = iframeOf(t)!;
		await realClick(f, 60, 40, 'hover');
		await sleep(800);
		await realClick(f, 60, 130, 'down');
		await sleep(1200);
		const leaked = opened(before, await portCounts());
		note(`anchors under a real pointer (hover, press): ${leaked.length ? `connections ${leaked.join(', ')}` : 'no connection'}`);
		equal(leaked, [], 'TCP connections opened by hovering or pressing an anchor');
		t.done();
	});
}

test('a widget that stopped its page the last time waits for a click, says why, and runs again', async () => {
	const html = '<script>genui.set(7)</script><p>held</p>';
	const first = await probe(html);
	const mine = () => JSON.parse(localStorage.getItem('genui:widgets:running') ?? '{}') as Record<string, { at: number; tab: string }>;
	const name = Object.keys(mine()).find((k) => k.startsWith(`${html.length}.`))!;
	assert(name, `marked while it runs: ${JSON.stringify(mine())}`);
	const left = mine()[name];
	equal(left.tab, sessionStorage.getItem('genui:tab'), 'the tab in the mark');
	dispatchEvent(new PageTransitionEvent('pagehide'));
	equal(mine()[name], undefined, 'the mark after the page is left');
	first.t.done();
	// What a page that froze leaves behind: its mark.
	localStorage.setItem('genui:widgets:running', JSON.stringify({ [name]: left }));
	const t = mount(doc([widget(html)]));
	t.el.scrollIntoView();
	await until(() => stateOf(t) === 'suspended', 'the widget waits');
	assert(!iframeOf(t), 'no frame was made');
	assert(t.$('w').textContent!.includes('stopped responding the last time'), t.$('w').textContent!);
	t.$('w').querySelector<HTMLButtonElement>('.g-widget-note button')!.click();
	await until(() => out(t) === 7, 'it runs after the click', 10_000);
	t.done();
	equal(mine()[name], undefined, 'the mark after it ended');
});

// Last: a script that never yields keeps the sandbox process of this tab busy for good.
test('runaway widget: the page keeps running; other widgets in this tab are starved (measured residual)', async () => {
	const { t } = await probe('<script>genui.set(1); setTimeout(function () { for (;;) {} }, 50);</script>');
	await sleep(150);
	let ticks = 0;
	const timer = setInterval(() => ticks++, 20);
	await sleep(600);
	clearInterval(timer);
	assert(ticks >= 15, `the page kept running (${ticks} ticks): widget frames run in another process`);
	t.done();
	if (!FULL) return; // the next part takes ~10 s
	const next = mount(doc([widget('<script>genui.set(2)</script>')]));
	next.el.scrollIntoView();
	await until(() => stateOf(next) === 'error' || out(next), 'the next widget', 15_000);
	note(`after a runaway widget the next widget ${out(next) ? 'started' : 'did not start (shared sandbox process; a new tab recovers)'}`);
	next.done();
});

