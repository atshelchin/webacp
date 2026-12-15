// Reading a reply aloud with the word being said, for the whole page: which reply
// is read, what goes into the speaker (the sentences its view shows, or, with no
// view, sentences cut from the Markdown), the controls, and the person's voice and
// speed. DOM-free: a view registers a source for its reply (what it shows, as
// segments) and follows `progress`; src/chat-ui/read-along.ts is that view.
import { type Signal, signal } from '../signal.ts';
import type { PrefStore } from './types.ts';
import { readJson, writeJson, writeText } from './util.ts';
import { regionalTag } from './voices.ts';
import { Sentences, type SpeechProgress, type SpeechSegment, type Speaker, type SpeakerState } from './voice.ts';

/** What a reply's view shows, for reading it. */
export interface ReadSource {
	/** The item text the shown DOM was painted from. */
	painted(): string;
	/** What is shown, sentence by sentence in reading order; indexes stay stable while the reply grows. */
	segments(): SpeechSegment[];
}

export const RATES = [0.75, 1, 1.25, 1.5] as const;

/** How long a streaming reply waits for its view before it is read from the Markdown (no highlight). */
const VIEW_WAIT_MS = 300;

interface Feed {
	item: number;
	text: string;
	/** The item's text is complete. */
	final: boolean;
	/** No more items will follow (a tap's read; the end of a voice turn). */
	end: boolean;
	stream: boolean;
	mode: 'pending' | 'dom' | 'markdown';
	/** Segments of this item already in the playlist. */
	fed: number;
	/** A removed view's unread, visible text and how far it had rendered. */
	detached?: { unread: string; through: number };
	sentences: Sentences | null;
	timer: unknown;
}

export interface ReadAlongOptions {
	prefs: PrefStore;
	key: (name: string) => string;
	/** The hub's "item being read" (the speaker's onchange clears it). */
	speakingId: Signal<number>;
	/** The language of text that does not tell (the page's). */
	language: () => string;
	setTimeout?: (fn: () => void, ms: number) => unknown;
	clearTimeout?: (handle: unknown) => void;
}

export class ReadAlong {
	/** The latest unit / sentence event (null: nothing read). */
	readonly progress = signal<SpeechProgress | null>(null);
	readonly state: Signal<SpeakerState>;
	/** The person's browser voice per language (voiceURI by BCP 47 tag). */
	readonly voices: Signal<Record<string, string>>;
	readonly rate: Signal<number>;
	readonly language: () => string;
	#o: ReadAlongOptions;
	#sources = new Map<number, ReadSource>();
	// A tool can start another item before the previous item's final paint.
	// Only the head may add to the playlist, even if later views paint first.
	#feeds: Feed[] = [];
	/** What `say` reads now: called once when it ends or is stopped. */
	#said: (() => void) | null = null;
	/** Characters a voice turn may still read (its gist). */
	#budget = Infinity;

	constructor(
		readonly speaker: Speaker,
		o: ReadAlongOptions,
	) {
		this.#o = o;
		this.language = o.language;
		const rate = Number(o.prefs.getItem(o.key('speechRate')));
		this.rate = signal((RATES as readonly number[]).includes(rate) ? rate : 1);
		this.voices = signal(readJson<Record<string, string>>(o.prefs, o.key('voices'), {}, (v) => !!v && typeof v === 'object' && !Array.isArray(v)));
		speaker.rate = this.rate.peek();
		speaker.language = o.language;
		speaker.voiceFor = (lang) => {
			const v = this.voices.peek();
			return v[lang] ?? null;
		};
		this.state = signal(speaker.state);
		speaker.onstate = (s) => {
			const was = this.state.peek().status;
			this.state.set(s);
			// Reading ended (or was stopped): not on a list being refilled while idle.
			if (s.status === 'idle' && was !== 'idle') {
				// The hub can stop the speaker directly while the reply still awaits its view.
				for (const f of this.#feeds) this.#clearTimer(f);
				this.#feeds.length = 0;
				this.progress.set(null);
				o.speakingId.set(0);
				const said = this.#said;
				this.#said = null;
				said?.();
			}
		};
		speaker.onprogress = (p) => {
			if (p.segment.item && o.speakingId.peek() !== p.segment.item && this.state.peek().status !== 'idle') o.speakingId.set(p.segment.item);
			this.progress.set(p);
		};
	}

	/** A reply's view: called when it is made; the returned function when it goes. */
	register(item: number, source: ReadSource): () => void {
		this.#sources.set(item, source);
		const f = this.#feeds.find((feed) => feed.item === item);
		if (f?.mode === 'pending') {
			this.#clearTimer(f);
			f.mode = 'dom';
			this.changed(item);
		}
		return () => {
			if (this.#sources.get(item) !== source) return;
			this.#sources.delete(item);
			const feed = this.#feeds.find((pending) => pending.item === item);
			if (feed?.mode !== 'dom') return;
			// No further paint will arrive. Preserve what the view considered
			// readable, never the raw Markdown behind a skipped block.
			if (this.#budget > 0) {
				const painted = source.painted();
				const unread = source.segments().slice(feed.fed).map((s) => s.text).join('\n');
				feed.detached = { unread: unread + (/\s$/.test(painted) ? ' ' : ''), through: painted.length };
			}
			feed.mode = 'markdown';
			this.changed(item);
		};
	}

	/** A reply's view painted again (more text, or a block re-rendered). */
	changed(item: number) {
		if (this.#feeds[0]?.item === item) this.#pull();
	}

	/** Wait before feeding: even an empty list (only code or figures) can then end. */
	#open(budget = Infinity) {
		this.speaker.load([], true);
		this.#budget = budget;
		this.speaker.play(0);
	}

	/** Reads one reply from its start (a tap: unlock the speaker first). `final`: its text is complete. */
	start(item: number, text: string, final = true) {
		this.#open();
		this.#feeds.push({ item, text, final, end: final, stream: false, mode: this.#sources.has(item) ? 'dom' : 'markdown', fed: 0, sentences: null, timer: null });
		this.#o.speakingId.set(item);
		this.#pull();
	}

	/**
	 * Reads `text` alone (a block's `speak` action): the person's voice and speed, the same
	 * speaker as replies (so it stops whatever was read, and reading a reply stops it), no reply,
	 * so no player and no highlight. `done` runs once, when it ends by itself or is stopped.
	 * Returns what stops it (a no-op once something else is read).
	 */
	say(text: string, lang: string | undefined, done: () => void): () => void {
		this.stop();
		const seg: SpeechSegment = { text };
		if (lang) seg.lang = regionalTag(lang, [this.language()]);
		this.#said = done;
		// Once through (a reply's sentence may have been set to loop).
		this.speaker.loop = false;
		this.speaker.load([seg]);
		this.speaker.play(0);
		// Nothing to play (blank text): over at once.
		if (this.speaker.state.status === 'idle' && this.#said === done) {
			this.#said = null;
			done();
		}
		return () => {
			if (this.#said === done) this.stop();
		};
	}

	/** The voice conversation: the reply `item` as it streams (`end`: the turn is over), at most `budget` characters per turn. */
	stream(item: number, text: string, end: boolean, budget = Infinity) {
		let f = this.#feeds.at(-1);
		if (!f?.stream || f.item !== item) {
			if (!end && (!item || !text.trim())) return;
			if (f?.stream) {
				// A tool call between items completes the previous text. Item zero ends the turn.
				f.final = true;
				f.end = !item;
				this.#pull();
			}
			if (!item) return;
			if (!f?.stream) this.#open(budget);
			f = { item, text, final: false, end: false, stream: true, mode: this.#sources.has(item) ? 'dom' : 'pending', fed: 0, sentences: null, timer: null };
			this.#feeds.push(f);
			// A tool may split an answer while the first item is still playing or paused.
			// Move the player with the next sentence's progress, not with incoming text.
			if (!this.progress.peek()) this.#o.speakingId.set(item);
		}
		f.text = text;
		f.final = end;
		f.end = end;
		if (f.mode === 'pending' && !end && !f.timer && this.#budget > 0) {
			const feed = f;
			f.timer = (this.#o.setTimeout ?? setTimeout)(() => {
				feed.timer = null;
				if (feed.mode !== 'pending') return;
				feed.mode = 'markdown';
				this.changed(feed.item);
			}, VIEW_WAIT_MS);
		}
		// Several chunks may arrive before the next paint. changed() will feed that view.
		if (f.mode !== 'dom' || this.#budget <= 0 || this.#sources.get(item)?.painted() === text) this.changed(item);
	}

	#clearTimer(f: Feed) {
		if (f.timer) (this.#o.clearTimeout ?? clearTimeout)(f.timer as ReturnType<typeof setTimeout>);
		f.timer = null;
	}

	#pull() {
		while (this.#feeds.length) {
			const f = this.#feeds[0]!;
			if (!this.#append(f) || this.#feeds[0] !== f) return;
			this.#feeds.shift();
			if (f.end) return this.speaker.close();
		}
	}

	#append(f: Feed) {
		if (f.mode === 'pending') {
			if (!f.final) return false;
			this.#clearTimer(f);
			f.mode = 'markdown';
		}
		let fresh: SpeechSegment[] = [];
		let complete = f.final;
		if (this.#budget > 0 && f.mode === 'dom') {
			const source = this.#sources.get(f.item);
			if (!source) return false;
			const all = source.segments();
			// The view may paint later than the text arrives: only what it shows of the final text is final.
			complete = f.final && source.painted() === f.text;
			const ready = complete ? all.length : Math.max(f.fed, all.length - 1);
			fresh = all.slice(f.fed, ready);
			f.fed = Math.max(f.fed, ready);
		} else if (this.#budget > 0) {
			f.sentences ??= new Sentences();
			let input = f.text;
			if (f.detached) {
				// Mask before slicing: a fence may straddle the view's last paint.
				const safe = input.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, (s) => ' '.repeat(s.length))
					.replace(/^(?: {4}|\t).*$/gm, (s) => ' '.repeat(s.length));
				input = f.detached.unread + safe.slice(f.detached.through);
			}
			fresh = f.sentences.take(input, f.final).map((text, i) => ({ text, item: f.item, index: f.fed + i }));
			f.fed += fresh.length;
		}
		if (this.#budget < Infinity) {
			let n = 0;
			while (n < fresh.length && this.#budget > 0) this.#budget -= fresh[n++]!.text.length;
			fresh.length = n;
		}
		if (fresh.length) this.speaker.append(fresh, true);
		return complete;
	}

	// ---- controls ------------------------------------------------------------------------
	toggle() {
		this.speaker.toggle();
	}
	pause() {
		this.speaker.pause();
	}
	next() {
		this.speaker.next();
	}
	prev() {
		this.speaker.prev();
	}
	replay() {
		this.speaker.replay();
	}
	setLoop(on: boolean) {
		this.speaker.setLoop(on);
	}
	setRate(rate: number) {
		if (!(RATES as readonly number[]).includes(rate)) return;
		this.rate.set(rate);
		writeText(this.#o.prefs, this.#o.key('speechRate'), String(rate));
		this.speaker.setRate(rate);
	}
	/** Plays sentence `index` of reply `item` (a tap on it). */
	playFrom(item: number, index: number) {
		const at = this.speaker.position(item, index);
		if (at >= 0) this.speaker.play(at);
	}
	/** Says one word of reply `item` alone (a learner's tap); reading pauses there. */
	word(item: number, index: number, unit: number) {
		const at = this.speaker.position(item, index);
		if (at >= 0) void this.speaker.word(at, unit);
	}
	/**
	 * What has been read aloud so far (docs/voice-interruption.md §4.2): the
	 * sentences before the current one, and the current one up to the word being
	 * said; '' before the first word.
	 */
	heard(): string {
		const p = this.progress.peek();
		if (!p || this.state.peek().status === 'idle') return '';
		const done = this.speaker.segments.slice(0, p.at).map((s) => s.text.trim());
		const now = p.unit >= 0 ? p.segment.text.slice(0, p.end).trim() : '';
		return [...done, now].filter(Boolean).join(' ');
	}

	stop() {
		this.speaker.stop();
	}

	// ---- the person's voice ----------------------------------------------------------------
	setVoice(lang: string, voiceURI: string | null) {
		const next = { ...this.voices.peek() };
		if (voiceURI) next[lang] = voiceURI;
		else delete next[lang];
		this.voices.set(next);
		writeJson(this.#o.prefs, this.#o.key('voices'), next);
	}
	/** Says a short sample in `lang` with one browser voice (settings: ▶). */
	sample(lang: string, voiceURI: string | null) {
		this.stop();
		return this.speaker.sample(sampleText(lang), lang, voiceURI);
	}
}

const SAMPLES: Record<string, string> = {
	en: 'Hello! This is how I sound when I read your lessons aloud.',
	'zh-CN': '你好！我会用这个声音为你朗读课文。',
	'zh-TW': '你好！我會用這個聲音為你朗讀課文。',
	'zh-HK': '你好！我會用呢把聲為你讀課文。',
	ja: 'こんにちは。この声でレッスンを読み上げます。',
	ko: '안녕하세요. 이 목소리로 수업 내용을 읽어 드릴게요.',
	de: 'Hallo! So klinge ich, wenn ich deine Lektionen vorlese.',
	fr: 'Bonjour ! Voici ma voix quand je lis tes leçons à voix haute.',
	es: '¡Hola! Así sueno cuando leo tus lecciones en voz alta.',
	it: 'Ciao! Ecco la mia voce quando leggo le tue lezioni.',
	pt: 'Olá! É assim que eu soo quando leio as suas lições.',
	ru: 'Привет! Так звучит мой голос, когда я читаю уроки вслух.',
};

/** A short sentence in `lang` to hear a voice by. */
export function sampleText(lang: string): string {
	const tag = lang.replace(/_/g, '-');
	const base = tag.split('-')[0]!.toLowerCase();
	if (base === 'zh' || base === 'yue') return SAMPLES[/HK|MO|yue/i.test(tag) ? 'zh-HK' : /TW|Hant/i.test(tag) ? 'zh-TW' : 'zh-CN']!;
	if (SAMPLES[base]) return SAMPLES[base]!;
	try {
		return new Intl.DisplayNames([tag], { type: 'language' }).of(tag) ?? SAMPLES.en!;
	} catch {
		return SAMPLES.en!;
	}
}

/** The page's language as a full tag: the UI language, in the browser's region when it speaks it (zh + zh-TW → zh-TW). */
export function pageLanguage(ui: string | undefined, browser = 'en-US'): string {
	const lang = ui ?? (/^zh\b/i.test(browser) ? 'zh' : browser.split(/[-_]/)[0] || 'en');
	return regionalTag(lang, [browser]);
}
