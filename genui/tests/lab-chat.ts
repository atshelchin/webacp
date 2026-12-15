// A lab page for the chat page's loading states and long conversations (not a test
// page of `bun run test:browser`): the real views against the fake device of
// tests/fake-relay.ts, in-process. Driven by tests/perf-thread.ts and
// tests/loading-shots.ts through the query:
//   ?perf=none|cv|window|both   a synthetic 2 000-item conversation opened in the thread
//                               (cv: content-visibility, window: the rendered window);
//                               sets window.__perf with the measures
//   ?state=boot|frame|thread|failed|syncing|offline|earlier
//                               one loading state, held still for a screenshot
// Sets body[data-ready] when the measure is done or the state is on screen.
import { ConversationImpl } from '../src/chat/conversation.ts';
import { type HubImpl, createHub } from '../src/chat/hub.ts';
import type { ChatEnv, HistoryEntry } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { blockMounter, createApp } from '../src/chat-ui/app.ts';
import { createThread } from '../src/chat-ui/thread.ts';
import { validateConfig } from '../src/app/config.ts';
import { pickStrings } from '../src/i18n/i18n.ts';
import { signal } from '../src/signal.ts';
import { type KvBackend, memoryBackend } from '../src/storage.ts';
import { applyTheme } from '../src/styles/theme.ts';
import { World, chatAgent } from './fake-relay.ts';

(globalThis as any).Bun ??= { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };

const q = new URLSearchParams(location.search);
const checked = validateConfig({ id: 'lab', brand: { name: 'Language Studio', primaryColor: '#2563EB', accentColor: '#0EA5E9' }, chat: { greeting: 'What shall we practise today?' } });
if (!checked.ok) throw new Error(checked.errors.join('; '));
const app = checked.value;
const { s } = pickStrings('en');
applyTheme(app.brand, 'system');
const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(fn: () => T, what: string, ms = 8000): Promise<T> => {
	const end = performance.now() + ms;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (performance.now() > end) throw new Error(`timed out: ${what}`);
		await sleep(20);
	}
};

/** The chat page with its own hub over `env`. */
function page(env: Partial<ChatEnv>, relay: string, mount = true) {
	const blocks = blockMounter();
	const started = signal(false);
	const hub = createHub({ appId: 'lab', appName: 'Lab', relay, e2e: false, lang: 'en', mountUi: blocks.mountUi, env, timing: { save: 10, onlineStep: 10 } }) as HubImpl;
	const prefs = new Map<string, string>();
	const ui = createApp({
		hub,
		s,
		lang: 'en',
		app,
		account: null,
		capabilities: {},
		uiMounts: blocks.uiMounts,
		started,
		appearance: signal('system'),
		setAppearance() {},
		language: 'auto',
		setLanguage() {},
		prefs: { getPref: (k) => prefs.get(k) ?? null, setPref: (k, v) => void (v === null ? prefs.delete(k) : prefs.set(k, v)) },
		toast() {},
	});
	if (mount) document.body.append(ui.el);
	void hub.start().finally(() => started.set(true));
	return { hub, ui };
}

async function world(o: Parameters<typeof chatAgent>[1] = {}) {
	const w = await new World({ deviceName: 'studio-mac', park: true }).local();
	const agent = chatAgent(w, { delay: 0, ...o });
	const kv = memoryBackend();
	await w.paired(kv);
	return { w, agent, kv };
}
const envOf = (w: World, kv: KvBackend, extra: Partial<ChatEnv> = {}) =>
	({ prefs: memoryPrefs(), session: memoryPrefs(), kv, fetch: w.fetch, socket: w.socket, location: { hash: () => '', replaceHash() {} }, ...extra }) as Partial<ChatEnv>;

// ---- a synthetic long conversation ---------------------------------------------------------------

const PARA = 'Practising a little every day works better than a long session once a week: the words come back when you need them, and the grammar settles in by itself. ';
const CODE = '```ts\n' + Array.from({ length: 12 }, (_, i) => `const word${i} = lookup('wort-${i}', { lang: 'de', strict: ${i % 2 === 0} });`).join('\n') + '\n```';
const TABLE = '| Word | Meaning | Example |\n| --- | --- | --- |\n' + Array.from({ length: 6 }, (_, i) => `| Wort ${i} | word ${i} | Das ist Wort ${i}. |`).join('\n');
const CHART = '```chart\n' + JSON.stringify({ kind: 'bar', title: 'Words this week', data: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].map((label, i) => ({ label, value: 3 + ((i * 7) % 5) })) }) + '\n```';
const MERMAID = '```mermaid\nflowchart LR\n  A[New word] --> B{Known?}\n  B -->|yes| C[Next]\n  B -->|no| D[Practise] --> B\n```';
const blockDoc = (i: number) => ({
	version: 1,
	id: `quiz-${i}`,
	revision: 1,
	title: `Quiz ${i}`,
	state: { answer: '', note: `Question ${i}` },
	root: { id: 'root', type: 'column', children: [{ id: 'q', type: 'text', text: { bind: 'note' } }, { id: 'answer', type: 'input', bind: 'answer', label: 'Answer' }, { id: 'go', type: 'button', text: 'Check' }] },
});

/** 2 000 items: turns of rich text (tables, code), 40 tool rows, 10 GenUI blocks, charts and diagrams. */
function fill(c: ConversationImpl, total = 2000) {
	let turn = 0;
	let tools = 0;
	let blocks = 0;
	let charts = 0;
	let diagrams = 0;
	const room = () => c.thread.list.length < total;
	while (room()) {
		turn++;
		c.thread.push({ kind: 'user', text: `Question ${turn}: how do I use word ${turn} in a sentence?` });
		if (room() && turn % 9 === 0) c.thread.push({ kind: 'thought', text: 'The person wants an example sentence and a short explanation.', started: 1, ended: 2 });
		if (room() && tools < 40 && turn % 20 === 3) {
			tools++;
			c.thread.push({ kind: 'tool', callId: `t${tools}`, title: `Read data/words-${tools}.json`, status: 'completed', toolKind: 'read', content: [{ type: 'text', text: JSON.stringify({ word: `wort-${tools}`, seen: tools }, null, 2).repeat(3) }], rawInput: { path: `data/words-${tools}.json` } });
		}
		if (!room()) break;
		let text = `${PARA}${turn % 2 ? PARA : ''}\n\n- one point\n- another point`;
		if (turn % 3 === 0) text += `\n\n${CODE}`;
		if (turn % 5 === 0) text += `\n\n${TABLE}`;
		if (charts < 5 && turn % 150 === 7) (charts++, (text += `\n\n${CHART}`));
		if (diagrams < 3 && turn % 250 === 11) (diagrams++, (text += `\n\n${MERMAID}`));
		c.thread.push({ kind: 'agent', text });
		if (room() && blocks < 10 && turn % 85 === 40) {
			blocks++;
			c.surfaces.host.applyDocument(blockDoc(blocks)); // pushes its `ui` item
		}
	}
	return { turns: turn, tools, blocks, charts, diagrams, items: c.thread.list.length };
}

const percentile = (list: number[], p: number) => {
	const sorted = [...list].sort((a, b) => a - b);
	return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! : 0;
};
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

async function perf(mode: string) {
	const cv = mode === 'cv' || mode === 'both';
	const windowed = mode === 'window' || mode === 'both';
	if (!cv) {
		const off = new CSSStyleSheet();
		off.replaceSync('.c-thread > * { content-visibility: visible !important; }');
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, off];
	}
	const { w, kv } = await world();
	const { hub, ui } = page(envOf(w, kv), w.relay, false);
	await until(() => hub.current.peek().status.peek() === 'online', 'online');
	const c = new ConversationImpl(hub);
	const made = fill(c);
	// The frame of the page around the thread (sidebar width, header, composer space).
	const shell = document.createElement('div');
	shell.style.cssText = 'display:grid;grid-template-columns:272px minmax(0,1fr);height:100vh';
	const side = document.createElement('aside');
	const main = document.createElement('main');
	main.className = 'c-main';
	const body = document.createElement('div');
	body.className = 'c-body';
	main.append(body);
	shell.append(side, main);
	document.body.append(shell);
	const longTasks: { start: number; end: number }[] = [];
	new PerformanceObserver((list) => {
		for (const e of list.getEntries()) longTasks.push({ start: e.startTime, end: e.startTime + e.duration });
	}).observe({ type: 'longtask', buffered: false });

	// Open: the view of a 2 000-item conversation.
	await frame();
	const t0 = performance.now();
	const view = createThread(ui.ctx, c, { window: windowed ? undefined : Infinity });
	body.append(view.el);
	const script = performance.now() - t0;
	await frame();
	await frame();
	const firstContent = performance.now() - t0;
	await sleep(3000); // lazy chunks (highlighting, charts, diagrams) and their work
	const late = longTasks.filter((x) => x.end > t0);
	const interactive = Math.max(firstContent, ...late.map((x) => x.end - t0));
	const scroller = view.el.querySelector<HTMLElement>('.c-scroller')!;
	// Half the rendered tool rows open.
	view.el.querySelectorAll<HTMLButtonElement>('.c-tool:not([data-own]) .c-tool-row:not(:disabled)').forEach((b, i) => i % 2 === 0 && b.click());
	await frame();
	const nodes = document.getElementsByTagName('*').length;
	const rendered = view.el.querySelectorAll('[data-item-id]').length;

	// Scrolling up through it (fast, 400 px a frame), then down again: frame times.
	const scrollFrames: number[] = [];
	let last = await frame();
	for (let i = 0; i < 240 && scroller.scrollTop > 0; i++) {
		scroller.scrollTop -= 400;
		const now = await frame();
		scrollFrames.push(now - last);
		last = now;
	}
	for (let i = 0; i < 120; i++) {
		scroller.scrollTop += 800;
		const now = await frame();
		scrollFrames.push(now - last);
		last = now;
	}
	const nodesAfterScroll = document.getElementsByTagName('*').length;
	view.toBottom();
	await frame();
	await frame();
	(window as any).gc?.();
	await sleep(200);
	const memory = (performance as any).memory?.usedJSHeapSize ?? 0;

	// Streaming at the bottom: one chunk at a time, layout included (as the browser does it per frame).
	c.busy.set(true);
	c.thread.push({ kind: 'agent', text: 'Here' });
	await frame();
	const chunks: number[] = [];
	for (let i = 0; i < 200; i++) {
		const t = performance.now();
		c.thread.append('agent', ` word${i}${i % 40 === 39 ? '\n\n' : ''}`);
		void scroller.scrollHeight; // style and layout now
		chunks.push(performance.now() - t);
		if (i % 10 === 0) await frame();
	}
	c.busy.set(false);
	(window as any).__perf = {
		mode,
		made,
		openScript: round(script),
		firstContent: round(firstContent),
		interactive: round(interactive),
		longTasks: late.length,
		longest: round(Math.max(0, ...late.map((x) => x.end - x.start))),
		nodes,
		nodesAfterScroll,
		rendered,
		scroll: { frames: scrollFrames.length, mean: round(scrollFrames.reduce((a, b) => a + b, 0) / scrollFrames.length), p95: round(percentile(scrollFrames, 95)), max: round(Math.max(...scrollFrames)), over50: scrollFrames.filter((x) => x > 50).length },
		heapMB: round(memory / 1048576),
		chunk: { median: round(percentile(chunks, 50), 2), p95: round(percentile(chunks, 95), 2), max: round(Math.max(...chunks), 2) },
	};
	document.body.dataset.ready = '1';
}

// ---- loading states, held still ------------------------------------------------------------------

async function bootFrame() {
	// The frame index.html paints before any script ran (the same markup).
	const html = await (await fetch('/__index.html')).text();
	const boot = new DOMParser().parseFromString(html, 'text/html').getElementById('boot');
	if (!boot) throw new Error('index.html has no #boot');
	document.body.append(document.importNode(boot, true));
}

/** A tab whose last conversation is kept in this browser (two turns and a block). */
async function keptTab(w: World, kv: KvBackend) {
	const store = { prefs: memoryPrefs(), session: memoryPrefs() };
	const first = page(envOf(w, kv, store), w.relay, false);
	const c = first.hub.current.peek() as ConversationImpl;
	await until(() => c.phase.peek() === 'ready', 'ready');
	await c.send(`Teach me five German words for the kitchen\n!say ${'Here are five words you will use every day in a kitchen. '.repeat(2)}\n\n| Word | Meaning |\n| --- | --- |\n| der Löffel | spoon |\n| die Gabel | fork |\n| das Messer | knife |`);
	await c.send('And how do I say "the cup"?\n!say **die Tasse** — and a mug is *der Becher*. Want a short quiz on these?');
	await c.flush();
	first.hub.stop();
	first.ui.dispose();
	return store;
}

async function state(name: string) {
	if (name === 'boot') return bootFrame();
	const { w, agent, kv } = await world();
	if (name === 'frame') {
		// The pairing is still being read (a slow disk): the frame's grey shapes, sidebar rows too.
		const slowKv: KvBackend = { ...kv, get: () => new Promise(() => {}) };
		page(envOf(w, slowKv), w.relay);
		return until(() => document.querySelector('.c-blank .c-skel') && document.querySelector('.c-hist-skel'), 'frame skeleton');
	}
	if (name === 'thread' || name === 'failed' || name === 'syncing') {
		// Conversations this browser lists but keeps no copy of (another browser had them).
		const entries: HistoryEntry[] = [
			{ sessionId: 'rec-1', agent: 'claude', agentName: 'Claude Code', cwd: '/home/u/webacp-apps/genui.test', title: 'Kitchen words', updated: Date.now() - 60_000, record: 'rec-1.jsonl' },
			{ sessionId: 'rec-2', agent: 'claude', agentName: 'Claude Code', cwd: '/home/u/webacp-apps/genui.test', title: 'Past tense drill', updated: Date.now() - 3_600_000, record: 'rec-2.jsonl' },
			{ sessionId: 'rec-3', agent: 'claude', agentName: 'Claude Code', cwd: '/home/u/webacp-apps/genui.test', title: 'Travel phrases for Berlin', updated: Date.now() - 86_400_000 * 3, record: 'rec-3.jsonl' },
		];
		if (name === 'syncing') w.handlers['_webacp/conversations'] = () => new Promise(() => {}); // the computer's list never arrives
		const { hub } = page(envOf(w, kv), w.relay);
		const c = hub.current.peek() as ConversationImpl;
		await until(() => c.status.peek() === 'online' && hub.ready.peek(), 'online');
		hub.commitHistory(entries);
		if (name === 'syncing') return until(() => !document.querySelector('.c-sync')!.hasAttribute('hidden'), 'syncing hint');
		let pages = 0;
		w.handlers['_webacp/conversations/read'] = () => {
			if (name === 'failed') throw Object.assign(new Error('x'), { code: undefined });
			// The first page comes, the rest takes its time.
			return pages++ ? new Promise(() => {}) : { entries: [{}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}], next: 12 };
		};
		if (name === 'failed') {
			w.setOnline(false);
			await until(() => c.status.peek() === 'offline', 'offline');
		}
		void hub.openHistory(entries[0]!);
		return name === 'failed'
			? until(() => document.querySelector('.c-load-note'), 'the offline note')
			: (await until(() => document.querySelector('.c-skel-caption:not([hidden])'), 'caption'), sleep(300));
	}
	if (name === 'offline') {
		const store = await keptTab(w, kv);
		w.online = false;
		page(envOf(w, kv, store), w.relay);
		return until(() => document.querySelector('.c-offline-note') && document.querySelector('.c-thread [data-item-id]'), 'offline note and the kept conversation');
	}
	if (name === 'earlier') {
		// Held still: nothing loads by itself while the screenshot is taken.
		(window as any).IntersectionObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		};
		const { hub } = page(envOf(w, kv), w.relay);
		const c = hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready', 'ready');
		const conv = new ConversationImpl(hub);
		fill(conv, 160);
		(hub.current as any).set(conv);
		await frame();
		await frame();
		const scroller = document.querySelector<HTMLElement>('.c-scroller')!;
		scroller.scrollTop = 0;
		return until(() => !document.querySelector('.c-earlier')!.hasAttribute('hidden'), '"Show earlier messages"');
	}
	void agent;
	throw new Error(`unknown state ${name}`);
}

try {
	if (q.has('perf')) await perf(q.get('perf')!);
	else {
		await state(q.get('state') ?? 'boot');
		document.body.dataset.ready = '1';
	}
} catch (e) {
	document.body.dataset.ready = 'error';
	document.body.dataset.error = e instanceof Error ? e.message : String(e);
	console.error(e);
}
