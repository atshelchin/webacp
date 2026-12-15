// The chat page for tests/views-run.ts (part 2's secondary surfaces): the whole
// app against the fake device of tests/fake-relay.ts (in-process), with a richer
// fake computer set up here (folders to browse and share, goals and proposals, a
// computer that can be "updated", an agent to install), Chrome's fake camera and
// microphone, and instrumentation the runner reads: every getUserMedia stream
// (are its tracks stopped?), requestAnimationFrame calls, links opened, toasts,
// and a guard that records an interactive element pressed with the pointer that
// leaves the page before the pointer is released. The runner drives everything
// with real CDP pointer and key input; this page only sets up and answers (window.T).
import type { ChatEnv, Conversation, Hub } from '../src/chat/types.ts';
import { createHub } from '../src/chat/hub.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { blockMounter, createApp } from '../src/chat-ui/app.ts';
import { validateConfig } from '../src/app/config.ts';
import { loadLanguage, pickStrings } from '../src/i18n/i18n.ts';
import { signal } from '../src/signal.ts';
import { memoryBackend } from '../src/storage.ts';
import { World, chatAgent } from './fake-relay.ts';

(globalThis as any).Bun ??= { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };

const params = new URLSearchParams(location.search);
const lang = params.get('lang') === 'zh' ? 'zh' : 'en';

// ---- instrumentation ------------------------------------------------------------------
const streams: MediaStream[] = [];
let silentMic = params.has('silent');
const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async (constraints) => {
	let stream: MediaStream;
	if (silentMic && constraints?.audio) {
		// A microphone that delivers only digital silence (a muted or wrong input).
		const ctx = new AudioContext();
		const gain = ctx.createGain();
		gain.gain.value = 0;
		const osc = ctx.createOscillator();
		osc.connect(gain);
		const dest = ctx.createMediaStreamDestination();
		gain.connect(dest);
		osc.start();
		stream = dest.stream;
	} else stream = await gum(constraints);
	streams.push(stream);
	return stream;
};
let rafs = 0;
const nativeRaf = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (fn) => {
	rafs++;
	return nativeRaf(fn);
};
const opened: string[] = [];
window.open = ((url?: string | URL) => {
	opened.push(String(url));
	return null;
}) as typeof window.open;

// The guard: what was pressed must still be in the page when the pointer comes up.
const interactive = 'button, input, textarea, select, a[href], [role="treeitem"]';
const describe = (el: Element) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}${el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''}`;
let pressed: Element | null = null;
const replaced: string[] = [];
const clicks: string[] = [];
addEventListener(
	'pointerdown',
	(e) => {
		pressed = (e.target as Element).closest?.(interactive) ?? null;
	},
	true,
);
new MutationObserver(() => {
	if (pressed && !pressed.isConnected) {
		replaced.push(describe(pressed));
		pressed = null;
	}
}).observe(document.body, { childList: true, subtree: true });
addEventListener(
	'pointerup',
	() => {
		if (pressed && !pressed.isConnected) replaced.push(describe(pressed));
	},
	true,
);
addEventListener('click', (e) => clicks.push(describe(e.target as Element)), true);
// A click that closes its own surface removes the pressed button after the click: not a replacement.
addEventListener('click', () => (pressed = null), true);

// ---- the fake computer ------------------------------------------------------------------
const checked = validateConfig({ id: 'views-browser', brand: { name: 'Views test' }, chat: { greeting: 'Hello there' } });
if (!checked.ok) throw new Error(checked.errors.join('; '));
await loadLanguage(lang === 'zh' ? 'zh' : 'en');
const { s } = pickStrings(lang);
const world = await new World().local();
// A 0.6 device: these views include the goal loop (0.3–0.7), the device's transcripts and the voice conversation (before 0.7).
const agent = chatAgent(world, { delay: 3, version: '0.6.0' });
const h = world.handlers;
const fail = (code: number, message: string) => ({ code, message });
/** Folders on the fake computer: path → its subfolders' names. */
const fs = new Map<string, string[]>([
	['/home/u', ['projects', 'Documents', 'Music', 'Pictures']],
	['/home/u/projects', ['site', 'notes', 'api', 'design-system', 'mobile-app', 'scripts', 'archive', 'experiments', 'docs']],
	['/home/u/projects/site', ['src', 'public']],
	['/home/u/projects/site/src', []],
	['/home/u/projects/notes', []],
	['/home/u/Documents', ['Reports', 'Taxes', 'Letters']],
	['/home/u/Documents/Reports', ['2025', '2026']],
	['/Volumes/Data', ['Backups', 'Photos']],
]);
const state = { listDelay: 120, browseDelay: 150, refuseCreate: '' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inRoot = (p: string) => agent.roots.some((r) => p === r || p.startsWith(`${r}/`));
h['_webacp/folders'] = async (p: any) => {
	await sleep(state.listDelay);
	if (!p.path) return { path: null, parent: null, folders: agent.roots.map((r) => ({ name: r.split('/').pop(), path: r })), home: '/home/u' };
	const path = String(p.path).replace(/^~/, '/home/u').replace(/\/$/, '');
	if (!inRoot(path)) throw fail(-32001, `${p.path} is not in a shared folder`);
	const names = fs.get(path) ?? [];
	return { path, parent: path.split('/').slice(0, -1).join('/') || null, folders: names.map((name) => ({ name, path: `${path}/${name}` })), home: '/home/u' };
};
h['_webacp/folders/create'] = async (p: any) => {
	await sleep(40);
	if (state.refuseCreate) throw fail(-32001, state.refuseCreate);
	const list = fs.get(p.parent) ?? [];
	if (list.includes(p.name)) throw fail(-32001, `A folder named “${p.name}” is already there`);
	fs.set(p.parent, [...list, p.name]);
	fs.set(`${p.parent}/${p.name}`, []);
	return { name: p.name, path: `${p.parent}/${p.name}` };
};
h['_webacp/browse'] = async (p: any) => {
	if (agent.lockRoots) throw fail(-32001, 'This computer does not let pages change its shared folders.');
	await sleep(state.browseDelay);
	const shared = (path: string) => agent.roots.includes(path);
	if (!p.path) return { path: null, parent: null, folders: [{ name: 'u', path: '/home/u', shared: false, kind: 'home' }, { name: 'Data', path: '/Volumes/Data', shared: false, kind: 'disk' }] };
	const names = fs.get(p.path) ?? [];
	return { path: p.path, parent: p.path.split('/').slice(0, -1).join('/'), folders: names.map((name) => ({ name, path: `${p.path}/${name}`, shared: shared(`${p.path}/${name}`) })) };
};
const addRoot = h['_webacp/roots/add']!;
h['_webacp/roots/add'] = (p: any, ...rest: any[]) => {
	const r = (addRoot as any)(p, ...rest);
	const added = r.added as string;
	if (!fs.has(added)) fs.set(added, []);
	return r;
};
h['_webacp/proposals/answer'] = (p: any) => {
	agent.answers.push(p);
	agent.proposals = agent.proposals.map((x: any) => (x.file === p.file ? { ...x, status: p.answer } : x));
	return { file: p.file, status: p.answer };
};
// The agent that is not installed yet: goose, until the runner "installs" it.
let gooseInstalled = false;
const info = h['_webacp/info']!;
h['_webacp/info'] = (p: any, conn: any, ...rest: any[]) => {
	const r = (info as any)(p, conn, ...rest);
	return { ...r, agents: r.agents.map((a: any) => (a.id === 'goose' ? { ...a, available: gooseInstalled } : a)) };
};

const kv = memoryBackend();
await world.paired(kv);
const blocks = blockMounter();
const toasts: string[] = [];
const hub: Hub = createHub({
	appId: 'views-browser',
	appName: 'Views test',
	relay: world.relay,
	lang,
	mountUi: blocks.mountUi,
	env: { prefs: memoryPrefs(), session: memoryPrefs(), kv, fetch: world.fetch, socket: world.socket, location: { hash: () => '', replaceHash() {} } } as Partial<ChatEnv>,
	timing: { save: 10, onlineStep: 10 },
});
const started = signal(false);
const ui = createApp({
	hub,
	s,
	lang,
	app: checked.value,
	account: null,
	capabilities: {},
	uiMounts: blocks.uiMounts,
	started,
	appearance: signal('system'),
	setAppearance() {},
	language: lang,
	setLanguage() {},
	prefs: (() => {
		const m = new Map<string, string>();
		return { getPref: (k: string) => m.get(k) ?? null, setPref: (k: string, v: string | null) => void (v === null ? m.delete(k) : m.set(k, v)) };
	})(),
	toast: (text) => void toasts.push(text),
});
document.body.append(ui.el);
void hub.start().finally(() => started.set(true));

const c = (): Conversation => hub.current.peek();
const thread = () => (c() as any).thread as { push(item: any): { id: number }; update(id: number, fn: (i: any) => any): void };
const visible = (el: Element | null): el is HTMLElement => !!el && (el as HTMLElement).getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

/** A picture to look at: a gradient, a grid and a big number (`w` × `h`). */
function picture(n: number, w = 1200, hgt = 800): string {
	const canvas = document.createElement('canvas');
	canvas.width = w;
	canvas.height = hgt;
	const g = canvas.getContext('2d')!;
	const grad = g.createLinearGradient(0, 0, w, hgt);
	grad.addColorStop(0, ['#1e3a8a', '#065f46', '#7c2d12'][n % 3]!);
	grad.addColorStop(1, ['#93c5fd', '#6ee7b7', '#fdba74'][n % 3]!);
	g.fillStyle = grad;
	g.fillRect(0, 0, w, hgt);
	g.strokeStyle = 'rgba(255,255,255,0.35)';
	for (let x = 0; x < w; x += 50) g.strokeRect(x, 0, 0.5, hgt);
	for (let y = 0; y < hgt; y += 50) g.strokeRect(0, y, w, 0.5);
	g.fillStyle = '#fff';
	g.font = 'bold 280px system-ui, sans-serif';
	g.textAlign = 'center';
	g.textBaseline = 'middle';
	g.fillText(String(n + 1), w / 2, hgt / 2);
	return canvas.toDataURL('image/png');
}

/** A 16 kHz 16-bit mono WAV with a varying loudness (so its bars have a shape). */
function wav(seconds: number): { data: string; url: string } {
	const rate = 16000;
	const n = Math.round(seconds * rate);
	const bytes = new Uint8Array(44 + n * 2);
	const v = new DataView(bytes.buffer);
	const str = (at: number, t: string) => [...t].forEach((ch, i) => (bytes[at + i] = ch.charCodeAt(0)));
	str(0, 'RIFF');
	v.setUint32(4, 36 + n * 2, true);
	str(8, 'WAVE');
	str(12, 'fmt ');
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, rate, true);
	v.setUint32(28, rate * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	str(36, 'data');
	v.setUint32(40, n * 2, true);
	for (let i = 0; i < n; i++) {
		const t = i / rate;
		const env = Math.abs(Math.sin(t * 2.3)) * (0.3 + 0.7 * Math.abs(Math.sin(t * 0.7)));
		v.setInt16(44 + i * 2, Math.round(Math.sin(t * 2 * Math.PI * 220) * env * 20000), true);
	}
	let bin = '';
	for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return { data: btoa(bin), url: URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })) };
}

(window as any).T = {
	s,
	agent,
	world,
	hub,
	c,
	state,
	fs,
	async box(selector: string) {
		const el = [...document.querySelectorAll(selector)].find(visible);
		if (!el) return null;
		el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		// A new device card can move again when the thread's resize observer
		// follows it. Press only when the button actually owns its centre.
		if (el.closest('.c-device')) {
			await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			const rect = el.getBoundingClientRect();
			if (!el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return null;
		}
		const r = el.getBoundingClientRect();
		return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, left: r.left, top: r.top } : null;
	},
	visible: (selector: string) => [...document.querySelectorAll(selector)].filter(visible).length,
	texts: (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter(visible).map((e) => e.textContent?.trim() ?? ''),
	text: (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find(visible)?.textContent?.trim() ?? null,
	attr: (selector: string, name: string) => document.querySelector(selector)?.getAttribute(name) ?? null,
	async sameFor(selector: string, frames = 30, during?: string) {
		const first = document.querySelector(selector);
		if (!first) return 'missing';
		for (let i = 0; i < frames; i++) {
			if (during) await (0, eval)(during);
			await new Promise((r) => nativeRaf(r));
			const now = document.querySelector(selector);
			if (now !== first || !first.isConnected) return `replaced after ${i + 1} frames`;
		}
		return 'same';
	},
	/** Marks the node at `selector` to check later that it is still the same one. */
	mark(selector: string, name: string) {
		(window as any)[`__mark_${name}`] = document.querySelector(selector);
		return !!(window as any)[`__mark_${name}`];
	},
	same(selector: string, name: string) {
		const m = (window as any)[`__mark_${name}`];
		return !!m && m.isConnected && document.querySelector(selector) === m;
	},
	replaced: () => replaced.splice(0),
	markLast(selector: string) {
		document.querySelectorAll('[data-test-last]').forEach((e) => e.removeAttribute('data-test-last'));
		[...document.querySelectorAll(selector)].at(-1)?.setAttribute('data-test-last', '');
	},
	/** Between checks: nothing left open from the one before. */
	async reset() {
		for (const d of document.querySelectorAll('dialog[open]')) (d as HTMLDialogElement).close();
		document.querySelectorAll('.c-fold-pop, .c-options, .c-menu').forEach((e) => e.remove());
		if (c().voice.conversing.peek()) await c().voice.converse(false);
		// A card a failed check left waiting would keep the turn going.
		for (const item of c().items.peek()) {
			if (item.kind === 'device' && item.outcome === undefined) await c().answerDevice(item.id, { decline: true });
			if (item.kind === 'permission' && item.answer === undefined) c().answerPermission(item.id, null);
		}
		if (c().busy.peek()) c().cancel();
		for (let i = 0; i < 100 && (c().busy.peek() || c().status.peek() !== 'online'); i++) await sleep(50);
		replaced.length = 0;
	},
	clicks: () => clicks.splice(0),
	/** A stand-in speechSynthesis (voices, utterances noted, each "said" in `ms`); never a sound. */
	mockSpeech(ms = 4000) {
		const voices = [
			{ name: 'Test English', lang: 'en-US', voiceURI: 'test-en', localService: true, default: true },
			{ name: 'Test Deutsch', lang: 'de-DE', voiceURI: 'test-de', localService: true, default: false },
		];
		const spoken: { text: string; lang: string }[] = ((window as any).__spoken = []);
		let current: any = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const synth = {
			getVoices: () => voices,
			addEventListener() {},
			removeEventListener() {},
			speak(u: any) {
				current = u;
				spoken.push({ text: u.text, lang: u.lang });
				timer = setTimeout(() => current === u && ((current = null), u.onend?.({})), ms);
			},
			cancel() {
				clearTimeout(timer);
				const u = current;
				current = null;
				u?.onerror?.({ error: 'interrupted' });
			},
			pause() {},
			resume() {},
		};
		Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
		(window as any).SpeechSynthesisUtterance = class {
			lang = '';
			voice = null;
			rate = 1;
			constructor(readonly text: string) {}
		};
	},
	spoken: () => (window as any).__spoken ?? [],
	liveTracks: () => streams.flatMap((st) => st.getTracks()).filter((t) => t.readyState === 'live').length,
	videoTracks: () => streams.flatMap((st) => st.getVideoTracks()).map((t) => t.readyState),
	streams: () => streams.length,
	silent(on: boolean) {
		silentMic = on;
	},
	async rafsDuring(ms: number) {
		const before = rafs;
		await sleep(ms);
		return rafs - before;
	},
	opened: () => opened.slice(),
	toasts: () => toasts.slice(),
	active: () => describe(document.activeElement ?? document.body),
	activeText: () => (document.activeElement as HTMLElement | null)?.textContent?.trim() ?? '',
	ready: () => c().status.peek() === 'online' && !!c().modes.peek(),
	idle: () => c().status.peek() === 'online' && !c().busy.peek(),
	send: (text: string) => void c().send(text),
	/** A page tool through the agent; its permission request (not part of these views) is allowed. */
	async tool(text: string) {
		void c().send(text);
		for (let i = 0; i < 150; i++) {
			const w = c().waitingItem.peek();
			if (w?.kind === 'permission') {
				c().answerPermission(w.id, w.options.find((o) => o.kind === 'allow_once')?.optionId ?? w.options[0]!.optionId);
				return 'allowed';
			}
			if (w?.kind === 'device') return 'card';
			await sleep(30);
		}
		return 'none';
	},
	/** Images in the thread, as the agent would show them. */
	pushImages(n: number, w = 1200, hgt = 800) {
		for (let i = 0; i < n; i++) thread().push({ kind: 'image', src: picture(i, w, hgt), from: i % 2 ? 'user' : 'agent' });
	},
	pushUserImage(alt: string) {
		thread().push({ kind: 'user', text: 'Here is a photo', attachments: [{ name: alt, kind: 'image', src: picture(5, 900, 1200) }] });
	},
	/** A voice message the person sent (kept: real peaks; `lost`: after a reload without audio). */
	pushVoice(lost = false, seconds = 2.4) {
		const clip = wav(seconds);
		const item = thread().push({ kind: 'user', text: '', audio: lost ? { url: '', seconds } : { url: clip.url, seconds, data: clip.data, mime: 'audio/wav' } });
		return item.id;
	},
	transcribe(id: number, text: string) {
		thread().update(id, () => ({ text }));
	},
	pushFile(chars = 1800) {
		const line = 'A line of notes for the other device to receive through its camera.\n';
		const text = line.repeat(Math.ceil(chars / line.length)).slice(0, chars);
		thread().push({ kind: 'file', name: 'notes.md', mime: 'text/markdown', size: text.length, text });
	},
	pushUpdate() {
		thread().push({ kind: 'update', device: 'test-mac', version: '0.1.1', why: 'Voice messages', commands: { unix: 'curl -fsSL https://webacp.dev/install.sh | sh', windows: 'irm https://webacp.dev/install.ps1 | iex' } });
	},
	setVersion(version: string) {
		const i = hub.info.peek();
		if (i) (hub.info as any).set({ ...i, version });
	},
	updating(on: boolean) {
		(hub as any).updating.set(on);
	},
	goals() {
		agent.goals = [
			{ file: 'goals/reading.md', title: 'Read 12 books this year', doneWhen: 'Twelve books are in the reading log', kind: 'habit', feedback: 'Weekly check', steps: { total: 12, verified: 7, selfReported: 8 }, waiting: ['Log the book you finished'], toVerify: ['Book 8: “The Left Hand of Darkness”'], recheck: null },
			{ file: 'goals/budget.md', title: 'Keep the monthly budget', kind: 'metric', steps: { total: 4, verified: 2, selfReported: 2 }, waiting: [], toVerify: [], recheck: { text: '2026-12-01 Compare spending with the plan', date: '2026-12-01', due: true } },
		];
		agent.proposals = [
			{ file: 'proposals/weekly-review.md', title: 'Add a weekly review', status: 'open', why: 'Two goals slipped in November', text: 'Every Sunday, a short review of the goals.' },
			{ file: 'proposals/old.md', title: 'An answered one', status: 'approved', text: 'Done before.' },
		];
	},
	goalsChurn(on: boolean) {
		clearInterval((window as any).__goalsChurn);
		if (on) (window as any).__goalsChurn = setInterval(() => void hub.loadLoop(), 60);
	},
	installGoose() {
		gooseInstalled = true;
	},
	toolLog(entries: [string, string][]) {
		const now = Date.now();
		(hub as any).toolLog.set(entries.map(([name, detail], i) => ({ name, detail, at: now - i * 60_000 })));
	},
	async addTextAttachment() {
		await c().addFiles([new File(['hello from a text file\n'.repeat(20)], 'hello.txt', { type: 'text/plain' })]);
	},
	/** A hash of a canvas's pixels (does it animate?). */
	canvasHash(selector: string) {
		const canvas = document.querySelector<HTMLCanvasElement>(selector);
		if (!canvas || !canvas.width) return null;
		const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
		let hash = 0;
		for (let i = 0; i < data.length; i += 7) hash = (hash * 31 + data[i]!) | 0;
		return hash;
	},
	keepCanvas(selector: string) {
		(window as any).__canvas = document.querySelector(selector);
	},
	keptCanvas: () => {
		const k = (window as any).__canvas as HTMLCanvasElement | undefined;
		return k ? { connected: k.isConnected, width: k.width } : null;
	},
	viewer() {
		const img = document.querySelector<HTMLImageElement>('.c-viewer .c-vw-img');
		if (!img) return null;
		const m = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([\d.]+)\)/.exec(img.style.transform);
		return { src: img.src.slice(0, 40), alt: img.alt, count: document.querySelector('.c-vw-count')?.textContent, pct: document.querySelector('.c-vw-pct')?.textContent, x: m ? Number(m[1]) : 0, y: m ? Number(m[2]) : 0, scale: m ? Number(m[3]) : 1, overflow: document.documentElement.style.overflow, download: (document.querySelector('.c-viewer a.c-vw-btn') as HTMLAnchorElement | null)?.download };
	},
	rect(selector: string) {
		const el = [...document.querySelectorAll<HTMLElement>(selector)].find(visible);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, vh: innerHeight, vw: innerWidth };
	},
	/** Elements inside `selector` that stick out of the viewport horizontally. */
	overflowing(selector: string) {
		const root = document.querySelector(selector);
		if (!root) return ['missing'];
		const out: string[] = [];
		for (const el of [root, ...root.querySelectorAll('*')]) {
			if (!visible(el)) continue;
			const r = el.getBoundingClientRect();
			if (r.right > innerWidth + 0.5 || r.left < -0.5) out.push(`${describe(el)} ${Math.round(r.left)}–${Math.round(r.right)}`);
		}
		return out.slice(0, 5);
	},
};
