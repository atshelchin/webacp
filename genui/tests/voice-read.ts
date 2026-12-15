// The chat page for tests/voice-read-run.ts: the whole app against the fake device
// of tests/fake-relay.ts, whose `_webacp/speak` returns a clip generated here (a
// tone burst per syllable of each word, pauses at punctuation) with the true onset
// of every word kept, so the runner can compare the highlighted word with the word
// the clip is "saying" at its current time. `!read <key>` streams a multi-paragraph
// reply at a chosen pace. With ?mocksynth: a stand-in speechSynthesis over the REAL
// voice list (local voices fire word boundaries, remote ones none), because the
// Mac's own voices would be heard through the speakers.
import { createHub } from '../src/chat/hub.ts';
import { type Span, languageFor, unitShapes, wordUnits } from '../src/chat/speech-text.ts';
import type { ChatEnv, Conversation, Hub } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { base64, encodeWav } from '../src/chat/voice.ts';
import { type VoiceLike, loadVoices, pickVoice } from '../src/chat/voices.ts';
import { blockMounter, createApp } from '../src/chat-ui/app.ts';
import { validateConfig } from '../src/app/config.ts';
import { loadLanguage, pickStrings } from '../src/i18n/i18n.ts';
import { signal } from '../src/signal.ts';
import { memoryBackend } from '../src/storage.ts';
import { World, chatAgent } from './fake-relay.ts';

(globalThis as any).Bun ??= { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };

const params = new URLSearchParams(location.search);
const lang = params.get('lang') === 'zh' ? 'zh' : 'en';

export const REPLIES: Record<string, string> = {
	en: '## Ordering coffee\n\nWhen you order coffee in English, start with a short greeting. Say hello, then ask politely for what you want.\n\n- Could I have a small latte, please?\n- I would like a cup of tea with milk.\n\n```text\nlatte = espresso + steamed milk\n```\n\nPractise these sentences slowly at first. Then read them again a little faster, and listen to your own rhythm.',
	zh: '## 点咖啡\n\n在咖啡店点咖啡的时候，先跟店员打个招呼。你可以说“你好”，然后礼貌地说出你想要什么。\n\n- 我要一杯小杯拿铁，谢谢。\n- 请给我一杯加奶的红茶。\n\n```text\n拿铁 = 浓缩咖啡 + 热牛奶\n```\n\n刚开始的时候慢慢地读这些句子。然后再读一遍，速度快一点，注意自己的节奏。',
};
REPLIES.long = Array.from({ length: 4 }, (_, i) => `### Part ${i + 1}\n\nWhen you order coffee in English, start with a short greeting. Say hello, then ask politely for what you want. Practise these sentences slowly at first, and listen to your own rhythm.`).join('\n\n');
REPLIES.stream = '你好！今天我们练习点咖啡。\n\n第一步，先跟店员打招呼，说“你好”。\n\n第二步，说出你想要的饮料，比如“我要一杯拿铁”。\n\n第三步，问价格：“多少钱？”最后说谢谢。\n\nThen we practise in English. Could I have a small latte, please? Thank you very much.';

// ---- instrumentation -----------------------------------------------------------------------
// ?nohighlight: a browser without the CSS Custom Highlight API.
if (params.has('nohighlight')) Object.defineProperty(CSS, 'highlights', { value: undefined, configurable: true });
let audioEl: HTMLMediaElement | null = null;
const play = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
	audioEl = this;
	this.muted = true; // never through the speakers (Chrome also runs with --mute-audio)
	return play.call(this);
};
const realSynth = typeof speechSynthesis !== 'undefined' ? speechSynthesis : null;
const realVoices: VoiceLike[] = realSynth ? (await loadVoices(realSynth, 3000)).map((v) => ({ name: v.name, lang: v.lang, localService: v.localService, default: v.default, voiceURI: v.voiceURI })) : [];
/** What the stand-in speechSynthesis did: each utterance and the boundaries it fired. */
const synthLog: { text: string; voice: string; local: boolean; boundaries: number[]; ended: boolean }[] = [];
let lastBoundary: { text: string; at: number } | null = null;
if (params.has('mocksynth')) {
	let current: any = null;
	let timers: ReturnType<typeof setTimeout>[] = [];
	const mock = {
		getVoices: () => realSynth?.getVoices() ?? [],
		addEventListener() {},
		removeEventListener() {},
		speak(u: any) {
			if (!u.text) return;
			const entry = { text: u.text, voice: u.voice?.name ?? '', local: !!u.voice?.localService, boundaries: [] as number[], ended: false };
			synthLog.push(entry);
			current = u;
			const rate = u.rate || 1;
			const marks = [...String(u.text).matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu)];
			const per = 280 / rate;
			timers.push(setTimeout(() => u.onstart?.({}), 30));
			marks.forEach((m, i) =>
				timers.push(
					setTimeout(() => {
						if (current !== u || !entry.local) return;
						entry.boundaries.push(m.index!);
						lastBoundary = { text: m[0], at: m.index! };
						u.onboundary?.({ name: 'word', charIndex: m.index!, charLength: m[0].length });
					}, 40 + i * per),
				),
			);
			timers.push(setTimeout(() => ((entry.ended = true), u.onend?.({})), 60 + marks.length * per));
		},
		cancel() {
			for (const t of timers) clearTimeout(t);
			timers = [];
			const u = current;
			current = null;
			u?.onerror?.({ error: 'interrupted' });
		},
		pause() {},
		resume() {},
	};
	Object.defineProperty(window, 'speechSynthesis', { value: mock, configurable: true });
}

// ---- the clips the computer "says" ------------------------------------------------------------
const RATE = 16_000;
const clips = new Map<string, { units: { text: string; onset: number }[]; seconds: number }>();
let speakCalls = 0;
function makeClip(text: string) {
	const tag = languageFor(text, lang === 'zh' ? 'zh-CN' : 'en-US');
	const units: Span[] = wordUnits(text, tag);
	const shapes = unitShapes(text, units, tag);
	const cjk = /^(zh|ja|ko)/.test(tag);
	const syl = cjk ? 0.19 : 0.15;
	const lead = 0.12;
	let t = lead;
	const bursts: { at: number; dur: number }[] = [];
	const onsets: number[] = [];
	shapes.forEach((u, i) => {
		const n = Math.max(1, Math.round(u.weight));
		onsets.push(t);
		for (let k = 0; k < n; k++) {
			const dur = syl * (0.85 + ((i * 7 + k * 3) % 5) * 0.08);
			bursts.push({ at: t, dur });
			t += dur + (k < n - 1 ? 0.03 : u.pause === 2 ? 0.38 : u.pause === 1 ? 0.24 : 0.05);
		}
	});
	const seconds = t + 0.2;
	const out = new Float32Array(Math.ceil(seconds * RATE));
	for (const b of bursts) {
		const n0 = Math.round(b.at * RATE);
		const f0 = 120 + (n0 % 60);
		for (let i = 0; i < b.dur * RATE; i++) {
			const x = i / RATE;
			const env = Math.min(1, x / 0.02) * Math.min(1, (b.dur - x) / 0.04);
			out[n0 + i] = 0.25 * env * (Math.sin(2 * Math.PI * f0 * x) + 0.5 * Math.sin(4 * Math.PI * f0 * x) + 0.3 * Math.sin(6 * Math.PI * f0 * x));
		}
	}
	clips.set(text, { units: units.map((u, i) => ({ text: text.slice(u.start, u.end), onset: onsets[i]! })), seconds });
	return base64(encodeWav(out, RATE));
}

// ---- the app ----------------------------------------------------------------------------------
const checked = validateConfig({ id: 'voice-read', brand: { name: 'Read-along test' }, chat: { greeting: 'Hello there' } });
if (!checked.ok) throw new Error(checked.errors.join('; '));
await loadLanguage(lang === 'zh' ? 'zh' : 'en');
const { s } = pickStrings(lang);
const world = await new World().local();
// A 0.6 device: the computer's voice (`_webacp/speak`) exists only before WebACP 0.7.
const agent = chatAgent(world, { delay: 3, version: '0.6.0' });
world.handlers['_webacp/speak'] = (p: any) => {
	speakCalls++;
	return { mimeType: 'audio/wav', data: makeClip(String(p.text)), engine: 'say' };
};
const prompt = world.handlers['session/prompt']!;
let pace = { chars: 12, ms: 3 };
world.handlers['session/prompt'] = async (p: any, conn: any, message: any) => {
	const text = (p.prompt ?? []).map((b: any) => (b.type === 'text' ? String(b.text) : '')).join('\n');
	const m = /!read (\w+)/.exec(text);
	if (!m) return prompt(p, conn, message);
	const reply = REPLIES[m[1]!] ?? '';
	for (let i = 0; i < reply.length; i += pace.chars) {
		await conn.emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(i, i + pace.chars) } } } });
		await new Promise((r) => setTimeout(r, pace.ms));
	}
	return { stopReason: 'end_turn' };
};
const kv = memoryBackend();
await world.paired(kv);
const blocks = blockMounter();
const hub: Hub = createHub({
	appId: 'voice-read',
	appName: 'Read-along test',
	relay: world.relay,
	e2e: false,
	lang,
	mountUi: blocks.mountUi,
	// The computer's voice chosen (this browser's is the default now); the runner switches to the browser's where it tests that.
	env: { prefs: (() => { const p = memoryPrefs(); p.setItem('genui:voice-read:chat.voiceOut', 'computer'); return p; })(), session: memoryPrefs(), kv, fetch: world.fetch, socket: world.socket, location: { hash: () => '', replaceHash() {} } } as Partial<ChatEnv>,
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
const snaps = new Map<number, { html: string; nodes: Node[] }>();
const bodyOf = (id: number) => document.querySelector<HTMLElement>(`[data-item-id="${id}"] .c-agent-text`);
const allNodes = (root: Node) => {
	const out: Node[] = [];
	const walk = document.createTreeWalker(root, NodeFilter.SHOW_ALL);
	for (let n = walk.nextNode(); n; n = walk.nextNode()) out.push(n);
	return out;
};
const rangeOf = (name: string) => {
	const hl = (CSS as any).highlights?.get(name) as Highlight | undefined;
	return hl && hl.size ? ([...hl][0] as Range) : null;
};

(window as any).T = {
	s,
	hub,
	c,
	ui,
	box(selector: string) {
		const el = [...document.querySelectorAll(selector)].find(visible);
		if (!el) return null;
		const r = el.getBoundingClientRect();
		return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
	},
	/** The centre of `word` inside the first element matching `selector` (a point on the word itself). */
	wordBox(selector: string, word: string) {
		const el = document.querySelector(selector);
		const walk = el && document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		for (let n = walk?.nextNode(); n; n = walk!.nextNode()) {
			const at = (n as Text).data.indexOf(word);
			if (at < 0) continue;
			const r = document.createRange();
			r.setStart(n, at);
			r.setEnd(n, at + word.length);
			const b = r.getBoundingClientRect();
			return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
		}
		return null;
	},
	ready: () => c().status.peek() === 'online' && !c().busy.peek(),
	idle: () => c().status.peek() === 'online' && !c().busy.peek(),
	pace(chars: number, ms: number) {
		pace = { chars, ms };
	},
	read(key: string) {
		void c().send(`!read ${key}`);
	},
	lastAgent: () => c().items.peek().filter((i) => i.kind === 'agent').at(-1)?.id ?? 0,
	snap(id: number) {
		const body = bodyOf(id)!;
		snaps.set(id, { html: body.innerHTML, nodes: allNodes(body) });
		return snaps.get(id)!.nodes.length;
	},
	same(id: number) {
		const body = bodyOf(id)!;
		const before = snaps.get(id)!;
		const now = allNodes(body);
		return { html: body.innerHTML === before.html, nodes: now.length === before.nodes.length && now.every((n, i) => n === before.nodes[i]) };
	},
	/** The highlight and where the clip is, in one turn. */
	look() {
		const word = rangeOf('c-ra-word');
		const sentence = rangeOf('c-ra-sentence');
		const st = hub.readAlong.state.peek();
		const p = hub.readAlong.progress.peek();
		const t = audioEl?.currentTime ?? -1;
		const clip = p ? clips.get(p.segment.text) : undefined;
		const at = (time: number) => (clip ? (clip.units.filter((u) => u.onset <= time).at(-1)?.text ?? null) : null);
		return {
			word: word?.toString() ?? null,
			wordConnected: word ? word.startContainer.isConnected : null,
			sentence: sentence?.toString() ?? null,
			t,
			rate: audioEl?.playbackRate ?? null,
			paused: audioEl?.paused ?? null,
			at: st.at,
			count: st.count,
			status: st.status,
			loop: st.loop,
			unit: p?.unit ?? null,
			source: p?.source ?? null,
			segment: p?.segment.text ?? null,
			expected: at(t),
			early: at(t - 0.09),
			late: at(t + 0.09),
			speakingId: hub.speakingId.peek(),
		};
	},
	/** The word rect against the scroller (follow-along). */
	view() {
		const sc = document.querySelector<HTMLElement>('.c-scroller')!;
		const r = (rangeOf('c-ra-word') ?? rangeOf('c-ra-sentence'))?.getBoundingClientRect();
		const v = sc.getBoundingClientRect();
		return { top: sc.scrollTop, inView: !!r && r.top >= v.top && r.bottom <= v.bottom, wordTop: r?.top ?? null, viewTop: v.top, viewBottom: v.bottom, atBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight < 48 };
	},
	/** The gutter bar (no Highlight API): where it is against the sentence being read. */
	mark() {
		const m = document.querySelector<HTMLElement>('.c-ra-mark');
		const p = hub.readAlong.progress.peek();
		if (!m || m.hidden || !p) return null;
		const r = m.getBoundingClientRect();
		const body = document.querySelector(`[data-item-id="${p.segment.item}"] .c-agent-text`)!;
		// The block whose text holds the sentence.
		const block = [...body.querySelectorAll('h1, h2, h3, p, li')].find((b) => (b.textContent ?? '').replace(/\s+/g, ' ').includes(p.segment.text));
		const br = block?.getBoundingClientRect();
		return { top: r.top, bottom: r.bottom, left: r.left, blockTop: br?.top ?? null, blockBottom: br?.bottom ?? null, blockLeft: br?.left ?? null, segment: p.segment.text };
	},
	cv: (id: number) => getComputedStyle(document.querySelector(`[data-item-id="${id}"]`)!).contentVisibility,
	followShown: () => visible(document.querySelector('.c-ra-follow')),
	speakCalls: () => speakCalls,
	synthLog: () => synthLog,
	lastBoundary: () => lastBoundary,
	realVoices: () => realVoices.length,
	realPicks: () => Object.fromEntries(['en-US', 'en-GB', 'zh-CN', 'zh-TW', 'zh-HK', 'ja-JP', 'de-DE'].map((l) => [l, pickVoice(realVoices, l)?.voice.name ?? null])),
	voiceMode(on: boolean) {
		(hub as any).voiceActive.set(on ? c() : null);
		(c() as any).onVoiceMode(on);
	},
	firstBlock: (id: number) => bodyOf(id)?.firstElementChild ?? null,
	active: () => (document.activeElement as HTMLElement | null)?.getAttribute('aria-label') ?? document.activeElement?.className ?? '',
	settings() {
		ui.ctx.openSettings();
	},
};
