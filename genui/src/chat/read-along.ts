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
	#feed: Feed | null = null;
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
		const f = this.#feed;
		if (f?.item === item && f.mode === 'pending') {
			this.#clearTimer(f);
			f.mode = 'dom';
			this.#pull();
		}
		return () => {
			if (this.#sources.get(item) === source) this.#sources.delete(item);
		};
	}

	/** A reply's view painted again (more text, or a block re-rendered). */
	changed(item: number) {
		if (this.#feed?.item === item) this.#pull();
	}

	/** Reads one reply from its start (a tap: unlock the speaker first). `final`: its text is complete. */
	start(item: number, text: string, final = true) {
		this.stop();
		this.#feed = { item, text, final, end: final, stream: false, mode: this.#sources.has(item) ? 'dom' : 'markdown', fed: 0, sentences: null, timer: null };
		this.speaker.load([], true);
		this.#o.speakingId.set(item);
		this.#pull();
		if (this.speaker.state.status === 'idle') this.speaker.play(0);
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
		let f = this.#feed;
		if (!f?.stream || f.item !== item) {
			if (!item || (!text.trim() && !end)) {
				if (end) this.#endTurn();
				return;
			}
			if (f?.stream) {
				// The previous text of this turn is complete (a tool call came between).
				f.final = true;
				this.#pull();
			} else {
				this.stop();
				this.#budget = budget;
				this.speaker.load([], true);
				this.speaker.play(0);
			}
			f = this.#feed = { item, text, final: false, end: false, stream: true, mode: this.#sources.has(item) ? 'dom' : 'pending', fed: 0, sentences: null, timer: null };
			this.#o.speakingId.set(item);
		}
		f.text = text;
		f.final = end;
		f.end = end;
		if (f.mode === 'pending') {
			if (end) f.mode = 'markdown';
			else if (!f.timer) {
				const feed = f;
				f.timer = (this.#o.setTimeout ?? setTimeout)(() => {
					feed.timer = null;
					if (this.#feed !== feed || feed.mode !== 'pending') return;
					feed.mode = 'markdown';
					this.#pull();
				}, VIEW_WAIT_MS);
			}
		}
		this.#pull();
	}

	#endTurn() {
		const f = this.#feed;
		if (f?.stream) {
			f.final = f.end = true;
			if (f.mode === 'pending') f.mode = 'markdown';
			this.#pull();
		}
	}

	#clearTimer(f: Feed) {
		if (f.timer) (this.#o.clearTimeout ?? clearTimeout)(f.timer as ReturnType<typeof setTimeout>);
		f.timer = null;
	}

	#pull() {
		const f = this.#feed;
		if (!f || f.mode === 'pending') return;
		let fresh: SpeechSegment[] = [];
		let complete = false;
		if (f.mode === 'dom') {
			const source = this.#sources.get(f.item);
			if (!source) return;
			const all = source.segments();
			// The view may paint later than the text arrives: only what it shows of the final text is final.
			complete = f.final && source.painted() === f.text;
			const ready = complete ? all.length : Math.max(f.fed, all.length - 1);
			fresh = all.slice(f.fed, ready);
			f.fed = Math.max(f.fed, ready);
		} else {
			f.sentences ??= new Sentences();
			fresh = f.sentences.take(f.text, f.final).map((text, i) => ({ text, item: f.item, index: f.fed + i }));
			f.fed += fresh.length;
			complete = f.final;
		}
		const take: SpeechSegment[] = [];
		for (const s of fresh) {
			if (this.#budget <= 0) break;
			this.#budget -= s.text.length;
			take.push(s);
		}
		const before = this.speaker.segments.length;
		if (take.length) this.speaker.append(take, true);
		if (complete && f.end) {
			this.#clearTimer(f);
			this.#feed = null;
			this.#budget = Infinity;
			this.speaker.close();
		}
		if (take.length && this.speaker.state.status === 'idle') this.speaker.play(before);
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
		const at = this.#at(item, index);
		if (at >= 0) this.speaker.play(at);
	}
	/** Says one word of reply `item` alone (a learner's tap); reading pauses there. */
	word(item: number, index: number, unit: number) {
		const at = this.#at(item, index);
		if (at >= 0) void this.speaker.word(at, unit);
	}
	#at(item: number, index: number) {
		return this.speaker.segments.findIndex((s) => s.item === item && s.index === index);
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
		const f = this.#feed;
		if (f) this.#clearTimer(f);
		this.#feed = null;
		this.#budget = Infinity;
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
