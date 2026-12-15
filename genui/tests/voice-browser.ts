// The chat page for tests/voice-run.ts: the whole app against the fake device of
// tests/fake-relay.ts (in-process), with the browser's REAL microphone path
// (Chrome's fake capture device: a beep) and instrumentation the runner reads:
// every getUserMedia stream (are its tracks stopped?), every AudioContext (its
// state when made and now), and a guard that records any button / input / link
// under the composer or its panels that leaves the page while a pointer is down.
// The runner drives the page with real CDP pointer and key input; this page only
// sets up and answers questions (window.T).
import { createHub } from '../src/chat/hub.ts';
import type { ChatEnv, Conversation, Hub } from '../src/chat/types.ts';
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
const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async (constraints) => {
	const stream = await gum(constraints);
	streams.push(stream);
	return stream;
};
const contexts: { created: string; ctx: AudioContext }[] = [];
const NativeContext = window.AudioContext;
window.AudioContext = class extends NativeContext {
	constructor(options?: AudioContextOptions) {
		super(options);
		contexts.push({ created: this.state, ctx: this });
	}
} as typeof AudioContext;

let pointerDown = false;
const removed: string[] = [];
addEventListener('pointerdown', () => (pointerDown = true), true);
addEventListener('pointerup', () => (pointerDown = false), true);
const interactive = 'button, input, textarea, select, a[href]';
const describe = (el: Element) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}${el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''}`;
new MutationObserver((records) => {
	if (!pointerDown) return;
	for (const r of records) {
		for (const node of r.removedNodes) {
			if (!(node instanceof Element) || node.isConnected) continue;
			const hits = node.matches(interactive) ? [node] : [...node.querySelectorAll(interactive)];
			const where = r.target instanceof Element ? r.target.closest('.c-composer, .c-options, .c-sheet, .c-history') : null;
			if (where) for (const h of hits) removed.push(describe(h));
		}
	}
}).observe(document.body, { childList: true, subtree: true });

// ---- the app ----------------------------------------------------------------------------
const checked = validateConfig({ id: 'voice-browser', brand: { name: 'Voice test' }, chat: { greeting: 'Hello there' } });
if (!checked.ok) throw new Error(checked.errors.join('; '));
await loadLanguage(lang === 'zh' ? 'zh' : 'en');
const { s } = pickStrings(lang);
const world = await new World().local();
// A 0.6 device: it transcribes and speaks, so the voice conversation runs (WebACP 0.7+ has no speech).
const agent = chatAgent(world, { delay: 3, version: '0.6.0' });
// Twelve models, like a real agent offers.
const models = Array.from({ length: 12 }, (_, i) => ({ value: `m${i}`, name: `Model ${i + 1}`, description: `A model with a rather long description number ${i + 1} that does not fit on one line` }));
const model = agent.options.find((o: any) => o.category === 'model');
model.options = models;
model.currentValue = 'm0';
const kv = memoryBackend();
await world.paired(kv);
const blocks = blockMounter();
const hub: Hub = createHub({
	appId: 'voice-browser',
	appName: 'Voice test',
	relay: world.relay,
	e2e: false,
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
	appearance: signal(params.get('theme') === 'dark' ? 'dark' : 'light'),
	setAppearance() {},
	language: lang,
	setLanguage() {},
	prefs: (() => {
		const m = new Map<string, string>();
		return { getPref: (k: string) => m.get(k) ?? null, setPref: (k: string, v: string | null) => void (v === null ? m.delete(k) : m.set(k, v)) };
	})(),
	toast() {},
});
document.body.append(ui.el);
void hub.start().finally(() => started.set(true));

const c = (): Conversation => hub.current.peek();
const visible = (el: Element | null): el is HTMLElement => !!el && (el as HTMLElement).getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

(window as any).T = {
	s,
	agent,
	c,
	/** Centre of the first visible element matching `selector`, scrolled into view. */
	box(selector: string) {
		const el = [...document.querySelectorAll(selector)].find(visible);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
	},
	visible: (selector: string) => [...document.querySelectorAll(selector)].filter(visible).length,
	/** The bar's visible buttons, by class. */
	barButtons: () => [...document.querySelectorAll<HTMLElement>('.c-composer .c-bar button')].filter(visible).map((b) => b.className),
	/** Whether the node at `selector` stays the same object for `frames` animation frames. */
	async sameFor(selector: string, frames = 30) {
		const first = document.querySelector(selector);
		if (!first) return 'missing';
		for (let i = 0; i < frames; i++) {
			await new Promise((r) => requestAnimationFrame(r));
			const now = document.querySelector(selector);
			if (now !== first || !first.isConnected) return `replaced after ${i + 1} frames`;
		}
		return 'same';
	},
	removedWhilePressed: () => removed.splice(0),
	liveTracks: () => streams.flatMap((st) => st.getTracks()).filter((t) => t.readyState === 'live').length,
	streams: () => streams.length,
	contexts: () => contexts.map((x) => ({ created: x.created, now: x.ctx.state })),
	barHeights: () => [...document.querySelectorAll<HTMLElement>('.c-recording .c-wave i')].filter(visible).map((i) => parseFloat(i.style.height)),
	levels: () => c().voice.message.peek()?.levels ?? null,
	/** The last prompt's audio block, decoded: WAV sample rate, seconds, bytes. */
	lastAudio() {
		const prompt = agent.prompts.at(-1)?.prompt ?? [];
		const block = prompt.find((b: any) => b.type === 'audio');
		if (!block) return null;
		const raw = atob(block.data);
		const bytes = Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
		const view = new DataView(bytes.buffer);
		const riff = String.fromCharCode(...bytes.slice(0, 4)) + String.fromCharCode(...bytes.slice(8, 12));
		const rate = view.getUint32(24, true);
		const channels = view.getUint16(22, true);
		const dataBytes = view.getUint32(40, true);
		let peak = 0;
		for (let i = 44; i + 1 < bytes.length; i += 2) peak = Math.max(peak, Math.abs(view.getInt16(i, true)));
		return { mime: block.mimeType, riff, rate, channels, seconds: dataBytes / 2 / rate, peak };
	},
	prompts: () => agent.prompts.length,
	modelValue: () => c().configOptions.peek().find((o) => o.category === 'model')?.currentValue ?? null,
	mode: () => c().modes.peek()?.current ?? null,
	notices: () => [...document.querySelectorAll('.c-notice, [data-tone="error"]')].map((n) => n.textContent),
	/** Rectangles (CSS px) of a panel and its parts. */
	rect(selector: string) {
		const el = [...document.querySelectorAll<HTMLElement>(selector)].find(visible);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return { top: r.top, bottom: r.bottom, height: r.height, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, vh: innerHeight, vw: innerWidth };
	},
	/** The lowest bottom edge of any visible element inside `selector`. */
	lowest(selector: string) {
		const root = [...document.querySelectorAll<HTMLElement>(selector)].find(visible);
		if (!root) return null;
		// What can be seen: clipped by the scrolling containers it sits in.
		const clip = (el: Element) => {
			let bottom = el.getBoundingClientRect().bottom;
			for (let p = el.parentElement; p && p !== root.parentElement; p = p.parentElement) {
				if (getComputedStyle(p).overflowY !== 'visible') bottom = Math.min(bottom, p.getBoundingClientRect().bottom);
			}
			return bottom;
		};
		let max = root.getBoundingClientRect().bottom;
		for (const el of root.querySelectorAll<HTMLElement>('*')) if (visible(el)) max = Math.max(max, clip(el));
		return max;
	},
	/** The visible choices of the open options panel: name, checked. */
	choices: () => [...document.querySelectorAll<HTMLElement>('.c-opt-choice')].filter(visible).map((b) => ({ name: b.querySelector('.c-opt-name')?.textContent, checked: b.getAttribute('aria-checked') === 'true' })),
	rows: () => [...document.querySelectorAll<HTMLElement>('.c-opt-row')].filter(visible).map((b) => `${b.querySelector('.c-opt-label')?.textContent}=${b.querySelector('.c-opt-value')?.textContent}`),
	active: () => describe(document.activeElement ?? document.body),
	ready: () => c().status.peek() === 'online' && !!c().configOptions.peek().length && !!c().modes.peek(),
	idle: () => c().status.peek() === 'online' && !c().busy.peek(),
	/** Conversations in the list (h0…h{n-1}, h0 the newest). */
	seedHistory(n: number) {
		const now = Date.now();
		for (let i = 0; i < n; i++) agent.records.set(`h${i}`, [{ t: now, from: 'page', agent: 'claude', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: `Question ${i}` }] } } }]);
		(hub as any).commitHistory(Array.from({ length: n }, (_, i) => ({ sessionId: `h${i}`, agent: 'claude', agentName: 'Claude Code', cwd: '/home/u/projects', title: `Conversation ${i}`, updated: now - i * 1000, record: `h${i}.jsonl` })));
	},
	/** The list keeps changing (a title, the newest entry's time) every 40 ms, as while replies stream in several tabs. */
	churn(on: boolean) {
		clearInterval((window as any).__churn);
		if (!on) return;
		let n = 0;
		(window as any).__churn = setInterval(() => {
			const list = (hub as any).history.peek();
			const top = list.find((e: any) => e.sessionId === 'h0');
			const other = list.find((e: any) => e.sessionId === 'h3');
			const now = Date.now();
			(hub as any).commitHistory([...(top ? [{ ...top, updated: now + 60_000 }] : []), ...(other ? [{ ...other, title: `Conversation 3 (${++n})`, titleAt: now }] : [])]);
		}, 40);
	},
	listed: () => (hub as any).history.peek().map((e: any) => e.sessionId),
	fill(text: string) {
		const input = document.querySelector<HTMLTextAreaElement>('#c-composer-input')!;
		input.value = text;
		input.dispatchEvent(new Event('input', { bubbles: true }));
	},
};
