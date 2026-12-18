// Voice: recording what the person says (as 16 kHz mono 16-bit WAV, which every
// whisper reads without conversion, §3.8), noticing when they stop talking,
// and reading replies aloud: with the computer's own voice (`_webacp/speak`),
// or the browser's when the computer has none, reporting the word being said
// (read-along).
import { loadOnce } from '../load-once.ts';
import { encodeWav, SentenceStream, speechText } from '../../../clients/ts/voice.ts';
import { alignUnits, decodeClip, readWords, timingsFromWords } from './align.ts';
import { type Span, type Timing, type UnitShape, estimateSeconds, languageFor, proportionalTimings, speechTimings, splitSentences, unitShapes, wordUnits } from './speech-text.ts';
import type { AudioOut, MicLike, MicOptions, Recording, RecorderLike } from './types.ts';
import { type RankedVoice, type VoiceLike, loadVoices, localFallback, pickVoice } from './voices.ts';
import { base64, RATE, VOICE_IN, sharedAudio, unbase64, unlockAudio } from './voice-base.ts';
import { decodeSileroWeights } from './vad/silero.ts';
import sileroWeightsUrl from './vad/silero-16k.bin' with { type: 'file' };
import vadWorkletUrl from './vad/worklet.gen.js' with { type: 'file' };

/** Silero VAD's weights (~0.5 MB, float16), fetched once; again after a failure. */
const loadSileroWeights = loadOnce(async () => {
	const response = await fetch(sileroWeightsUrl);
	if (!response.ok) throw new Error(`Silero VAD weights: HTTP ${response.status}`);
	return decodeSileroWeights(await response.arrayBuffer());
});

/**
 * Silero VAD on the audio thread for this microphone (docs/voice-interruption.md §4.1):
 * every 32 ms the chance it heard a person's voice. Started in the background: until it runs
 * (or if it cannot: no AudioWorklet, the weights not loading) `voicing` alone decides.
 */
function startVad(
	context: AudioContext,
	source: MediaStreamAudioSourceNode,
	sink: AudioNode,
	onchunk: (p: number) => void,
	closed: () => boolean,
	pcm?: (samples: Int16Array) => void,
	failed?: (error: unknown) => void,
): () => void {
	if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') {
		failed?.(new Error('This browser cannot process the microphone here (no AudioWorklet).'));
		return () => {};
	}
	let node: AudioWorkletNode | null = null;
	void (async () => {
		try {
			// A voice call: the 16 kHz samples go to the computer, which listens (no weights here).
			const [weights] = await Promise.all([pcm ? null : loadSileroWeights(), context.audioWorklet.addModule(vadWorkletUrl)]);
			if (closed()) return;
			node = new AudioWorkletNode(context, 'silero-vad', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: pcm ? { pcm: true } : { weights } });
			node.port.onmessage = (e) => {
				if (typeof e.data?.p === 'number') onchunk(e.data.p);
				else if (pcm && e.data?.pcm instanceof Int16Array) pcm(e.data.pcm);
			};
			source.connect(node);
			// Pulled through the silent gain: an unconnected node may not run.
			node.connect(sink);
		} catch (error) {
			// voicing alone (a call cannot go on without the samples)
			failed?.(error);
		}
	})();
	return () => {
		if (!node) return;
		node.port.onmessage = null;
		try {
			source.disconnect(node);
		} catch {
			// already disconnected
		}
		try {
			node.disconnect();
		} catch {
			// already disconnected
		}
		node = null;
	};
}

// The constants, the turn and barge-in detectors and the tap's audio unlock are in the page's
// entry (./voice-base.ts); this module is the voice chunk's (./voice-kit.ts).
export * from './voice-base.ts';
export { encodeWav, languageOf } from '../../../clients/ts/voice.ts';

// The microphone's own: in the voice chunk, not the page's entry.
/**
 * How much a stretch of mic samples sounds like a person's voice, 0–1: voiced
 * speech repeats with the pitch of the voice (80–400 Hz); keys, mouse clicks,
 * hiss, rumble and hum do not (YIN's normalized difference, on the samples
 * low-passed and taken down to ~8 kHz). Vowels score near 1, those sounds under
 * ~0.45 (tests/voice.test.ts). Needs ≥ 2 periods of 80 Hz: ~25 ms of samples.
 */
export function voicing(samples: ArrayLike<number>, rate: number): number {
	const step = Math.max(1, Math.round(rate / 8000));
	const n = Math.floor(samples.length / step);
	const r = rate / step;
	const minLag = Math.floor(r / 400);
	const maxLag = Math.ceil(r / 80);
	if (n < maxLag * 2) return 0;
	const x = new Float32Array(n);
	// Two one-pole low-passes at ~900 Hz: the pitch lives low, a key's ringing does not.
	const a = 1 - Math.exp((-2 * Math.PI * 900) / rate);
	let y1 = 0;
	let y2 = 0;
	let acc = 0;
	let k = 0;
	let j = 0;
	let mean = 0;
	for (let i = 0; i < samples.length && j < n; i++) {
		y1 += a * (samples[i]! - y1);
		y2 += a * (y1 - y2);
		acc += y2;
		if (++k === step) {
			x[j++] = acc / step;
			mean += acc / step;
			acc = 0;
			k = 0;
		}
	}
	mean /= n;
	for (let i = 0; i < n; i++) x[i] = x[i]! - mean;
	const w = n - maxLag;
	let cumulative = 0;
	let best = 1;
	for (let lag = 1; lag <= maxLag; lag++) {
		let d = 0;
		for (let i = 0; i < w; i++) {
			const v = x[i]! - x[i + lag]!;
			d += v * v;
		}
		cumulative += d;
		if (lag >= minLag && cumulative > 0) best = Math.min(best, (d * lag) / cumulative);
	}
	return Math.max(0, Math.min(1, 1 - best));
}

/** Joins are faded over this long (no click where a pause was cut). */
const SPLICE_FADE_SECONDS = 0.005;

/**
 * The samples from second `from` to `to`, leaving out the spans in `cuts` (seconds, in order;
 * clipped to the range), each join faded out and in over 5 ms.
 */
export function keepSamples(all: Float32Array, rate: number, from = 0, to = Infinity, cuts: readonly (readonly [number, number])[] = []): Float32Array {
	const start = Math.min(Math.max(0, all.length - 1), Math.max(0, Math.floor(from * rate)));
	const end = Number.isFinite(to) ? Math.max(start + 1, Math.min(all.length, Math.ceil(to * rate))) : all.length;
	const kept: [number, number][] = [];
	let at = start;
	for (const [a, b] of cuts) {
		const cutFrom = Math.max(at, Math.floor(a * rate));
		const cutTo = Math.min(end, Math.ceil(b * rate));
		if (cutTo <= cutFrom) continue;
		kept.push([at, cutFrom]);
		at = cutTo;
	}
	kept.push([at, end]);
	if (kept.length === 1) return all.subarray(start, end);
	const out = new Float32Array(kept.reduce((n, [a, b]) => n + b - a, 0));
	const fade = Math.max(1, Math.round(SPLICE_FADE_SECONDS * rate));
	let o = 0;
	kept.forEach(([a, b], k) => {
		const n = b - a;
		out.set(all.subarray(a, b), o);
		const f = Math.min(fade, Math.floor(n / 2));
		for (let i = 0; i < f; i++) {
			const g = i / f;
			if (k > 0) out[o + i]! *= g;
			if (k < kept.length - 1) out[o + n - 1 - i]! *= g;
		}
		o += n;
	});
	return out;
}

/** Any recording the browser can decode → 16 kHz mono 16-bit WAV: from second `from` to `to`, without `cuts`. */
export async function toWav(blob: Blob, from = 0, to = Infinity, cuts: readonly (readonly [number, number])[] = []): Promise<Recording> {
	// Decoded straight at 16 kHz by an offline context: no audio device, no autoplay policy.
	const decoded = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await blob.arrayBuffer());
	const length = Math.max(1, Math.ceil(decoded.duration * RATE));
	const offline = new OfflineAudioContext(1, length, RATE);
	const source = offline.createBufferSource();
	source.buffer = decoded;
	source.connect(offline.destination);
	source.start();
	const samples = keepSamples((await offline.startRendering()).getChannelData(0), RATE, from, to, cuts);
	const wav = encodeWav(samples);
	return { data: base64(wav), mime: 'audio/wav', seconds: samples.length / RATE, url: URL.createObjectURL(new Blob([wav as Uint8Array<ArrayBuffer>], { type: 'audio/wav' })) };
}

/**
 * The microphone with a live level (RMS, scaled for speech). The level is
 * exactly 0 only for digital silence (a suspended audio context, a muted or
 * wrong input device), never for a quiet room.
 */
export async function openBrowserMic(options: MicOptions = {}): Promise<MicLike> {
	if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot use the microphone here (it needs HTTPS).');
	const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
	const stopTracks = () => stream.getTracks().forEach((t) => t.stop());
	let context: AudioContext | undefined;
	let source: MediaStreamAudioSourceNode;
	let analyser: AnalyserNode;
	let mute: GainNode;
	try {
		context = new AudioContext();
		// Kept referenced: a collected source node goes silent in some browsers.
		source = context.createMediaStreamSource(stream);
		analyser = context.createAnalyser();
		// ~43 ms at 48 kHz: two periods of a low voice for `voicing`; the level reads the latest 1024 samples.
		analyser.fftSize = 2048;
		source.connect(analyser);
		// WebKit runs an analyser only when it reaches the destination: through a silent gain.
		mute = context.createGain();
		mute.gain.value = 0;
		analyser.connect(mute).connect(context.destination);
	} catch (error) {
		stopTracks();
		context?.close().catch(() => {});
		throw error;
	}
	// Made after the permission prompt, the context may start suspended (autoplay
	// policy): it would hear nothing. resume() may wait for a gesture: never block on it.
	let woken = 0;
	const wake = () => {
		if (context.state !== 'suspended') return;
		woken = performance.now();
		context.resume().catch(() => {});
	};
	await Promise.race([context.state === 'suspended' ? context.resume().catch(() => {}) : null, new Promise((r) => setTimeout(r, 300))]);
	context.addEventListener('statechange', wake);
	// Any later tap or key lets a context that is still suspended start.
	const gesture = () => wake();
	globalThis.addEventListener?.('pointerdown', gesture, true);
	globalThis.addEventListener?.('keydown', gesture, true);
	let stopVad = () => {};
	let unlistenDevices = () => {};
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		stopVad();
		unlistenDevices();
		globalThis.removeEventListener?.('pointerdown', gesture, true);
		globalThis.removeEventListener?.('keydown', gesture, true);
		globalThis.removeEventListener?.('pagehide', close);
		context.removeEventListener('statechange', wake);
		stopTracks();
		context.close().catch(() => {});
	};
	// Leaving the page always releases the microphone (and the browser's recording indicator).
	globalThis.addEventListener?.('pagehide', close);
	// The system took it away (a phone locked or rang, another app): say so once, closed.
	const track = stream.getAudioTracks()[0];
	track?.addEventListener('ended', () => {
		if (closed) return;
		close();
		options.lost?.();
	});
	// Headphones put on mid-call: Chrome keeps the microphone it opened on the system's
	// default, so when the default changes, a call is lost the same way and opens the new one.
	// (Only Chromium lists a "default" input; Safari and Firefox move the call themselves or not at all.)
	const media = navigator.mediaDevices;
	if (options.lost && track?.getSettings?.().deviceId === 'default' && typeof media.enumerateDevices === 'function') {
		const defaultGroup = () =>
			media
				.enumerateDevices()
				.then((list) => list.find((d) => d.kind === 'audioinput' && d.deviceId === 'default')?.groupId ?? '')
				.catch(() => '');
		const opened = defaultGroup();
		const changed = () =>
			void Promise.all([opened, defaultGroup()]).then(([before, now]) => {
				if (closed || !before || !now || before === now) return;
				close();
				options.lost?.();
			});
		media.addEventListener?.('devicechange', changed);
		unlistenDevices = () => media.removeEventListener?.('devicechange', changed);
	}
	const floats = typeof analyser.getFloatTimeDomainData === 'function' ? new Float32Array(analyser.fftSize) : null;
	const bytes = new Uint8Array(analyser.fftSize);
	const samples = floats ?? new Float32Array(analyser.fftSize);
	const LEVEL_SAMPLES = 1024;
	/** Computed lazily only when a caller actually asks `voicing()` (e.g. before Silero VAD starts). */
	let lastLevel = 0;
	let voiced = 0;
	let voicedFresh = true;
	/** Silero VAD's latest answer (NaN until it runs), and who wants its 32 ms beat. */
	let speech = NaN;
	const beats = new Set<() => void>();
	stopVad = startVad(
		context,
		source,
		mute,
		(p) => {
			speech = p;
			for (const fn of [...beats]) fn();
		},
		() => closed,
		options.pcm,
		options.failed,
	);
	return {
		level() {
			if (context.state === 'suspended' && performance.now() - woken > 1000) wake();
			if (floats) analyser.getFloatTimeDomainData(floats);
			else {
				analyser.getByteTimeDomainData(bytes);
				for (let i = 0; i < bytes.length; i++) samples[i] = (bytes[i]! - 128) / 128;
			}
			let sum = 0;
			for (let i = samples.length - LEVEL_SAMPLES; i < samples.length; i++) sum += samples[i]! * samples[i]!;
			const level = Math.min(1, Math.sqrt(sum / LEVEL_SAMPLES) * 4);
			lastLevel = level;
			voicedFresh = false;
			return level;
		},
		voicing() {
			if (!voicedFresh) {
				voiced = lastLevel > VOICE_IN / 2 ? voicing(samples, context.sampleRate) : 0;
				voicedFresh = true;
			}
			return voiced;
		},
		speech: () => speech,
		tick(fn) {
			beats.add(fn);
			return () => void beats.delete(fn);
		},
		record: () => browserRecorder(stream),
		close,
	};
}

/** How long MediaRecorder may take to hand over the recording after stop(). */
const STOP_MS = 5000;

function browserRecorder(stream: MediaStream): RecorderLike {
	const recorder = new MediaRecorder(stream);
	const chunks: Blob[] = [];
	const started = Date.now();
	const done = new Promise<Blob>((resolve, reject) => {
		recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
		recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
		recorder.onerror = (e) => reject(new Error(`The recording failed${(e as ErrorEvent).error?.message ? `: ${(e as ErrorEvent).error.message}` : ''}`));
	});
	done.catch(() => {});
	recorder.start(250);
	const stop = () => {
		if (recorder.state !== 'inactive') recorder.stop();
	};
	return {
		get seconds() {
			return (Date.now() - started) / 1000;
		},
		async finish(from = 0, to = Infinity, cuts: readonly (readonly [number, number])[] = []) {
			let guard: ReturnType<typeof setTimeout> | undefined;
			try {
				stop();
				const late = new Promise<never>((_, reject) => (guard = setTimeout(() => reject(new Error('The browser did not finish the recording')), STOP_MS)));
				const blob = await Promise.race([done, late]);
				if (!blob.size) throw new Error('The recording is empty');
				return await toWav(blob, from, to, cuts);
			} finally {
				clearTimeout(guard);
			}
		},
		cancel() {
			try {
				stop();
			} catch {
				// already stopped by the browser
			}
		},
	};
}

export const speakable = (text: string) => speechText(text, false);
export class Sentences extends SentenceStream {
	constructor() { super(speakable); }
}

/**
 * What the computer's voice returns for one sentence (`lang`: its BCP 47 tag): `_webacp/speak`
 * before 0.7, `_webacp/speech/say` from 0.10; `words` when the engine knows its word timings.
 * null: no clip (the browser's voice says it).
 */
export type Synth = (text: string, lang?: string) => Promise<{ mimeType: string; data: string; words?: unknown } | null>;

/** One sentence to read: its text and language, and (read-along) the reply and position it came from. */
export interface SpeechSegment {
	text: string;
	/** BCP 47; chosen per sentence (languageFor) when absent. */
	lang?: string;
	/** The agent item it was read from, and its index among that item's segments. */
	item?: number;
	index?: number;
}

/** Where reading is: emitted when a unit (word / CJK word) starts or ends, and when a sentence starts (unit -1). */
export interface SpeechProgress {
	/** Position in the playlist. */
	at: number;
	segment: SpeechSegment;
	/** The unit being said; -1: only the sentence is known (yet). */
	unit: number;
	/** The unit's [start, end) in segment.text; -1 with unit -1. */
	start: number;
	end: number;
	edge: 'start' | 'end';
	/** boundary: the browser's word events; words: the engine's timings; audio: fitted to the clip; estimate: by length and pace; sentence: no word timing. */
	source: 'boundary' | 'words' | 'audio' | 'estimate' | 'sentence';
}

/** loading: waiting for the computer's clip; waiting: all said, more may come (a reply still streaming). */
export type SpeakerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'waiting';

export interface SpeakerState {
	status: SpeakerStatus;
	/** The current sentence (playlist position). */
	at: number;
	count: number;
	rate: number;
	loop: boolean;
}

interface Clip {
	src: string;
	mime: string;
	timings: Timing[] | null;
	source: SpeechProgress['source'];
	/** The audio is being fitted (undefined: not started, null: over). */
	aligning?: Promise<void> | null;
}

/** A long reply can have thousands of sentences. Only split the ones played or aligned. */
class Entry {
	clip?: Promise<Clip | null>;
	clipFor?: Synth;
	#units?: Span[];
	#shapes?: UnitShape[];

	constructor(readonly seg: SpeechSegment, readonly lang: string) {}

	get units() {
		return (this.#units ??= wordUnits(this.seg.text, this.lang));
	}

	get shapes() {
		return (this.#shapes ??= unitShapes(this.seg.text, this.units, this.lang));
	}
}

/** The sentence being said now: how its time is known, and which unit is current. */
interface Run {
	entry: Entry;
	unit: number;
	clip: Clip | null;
	boundary: boolean;
	/** Only a clip can resume from the same clock. */
	clipTick?: () => void;
	stopTick?: () => void;
}

export interface SpeakerOptions {
	/** Next animation frame (the highlight follows the clip's clock). */
	frame?: (fn: () => void) => () => void;
	now?: () => number;
}

const defaultFrame = (fn: () => void) => {
	if (typeof requestAnimationFrame === 'function') {
		const id = requestAnimationFrame(fn);
		return () => cancelAnimationFrame(id);
	}
	const id = setTimeout(fn, 16);
	return () => clearTimeout(id);
};

/** A voice that should fire word boundaries but has not after this long: estimate instead. */
const BOUNDARY_GRACE_S = 0.6;
/** How many sentences the computer's voice makes ahead of the one playing. */
const AHEAD = 2;

/**
 * Plays a list of sentences and reports where it is. With `synth` (the computer)
 * each sentence is a clip made ahead while the one before plays (word timings: the
 * engine's, else fitted to the clip's audio); without, the browser's voice reads
 * it (word timings: its boundary events, else estimated). The list can grow while
 * it plays (`append`, a reply still streaming); the cursor moves with next / prev /
 * play(at); a sentence can loop.
 */
export class Speaker {
	#list: Entry[] = [];
	#at = 0;
	#status: SpeakerStatus = 'idle';
	#open = false;
	#gen = 0;
	#run: Run | null = null;
	#pace = new Map<string, number>();
	#frame: (fn: () => void) => () => void;
	#now: () => number;
	speaking = false;
	rate = 1;
	loop = false;
	synth: Synth | null = null;
	/** The person's voice for a language (a voiceURI), if they chose one. */
	voiceFor: (lang: string) => string | null = () => null;
	/** The language of text that does not tell (Latin script on a Chinese page …). */
	language: () => string = () => globalThis.navigator?.language ?? 'en-US';
	onchange: (speaking: boolean) => void = () => {};
	onerror: (error: string) => void = () => {};
	onprogress: (p: SpeechProgress) => void = () => {};
	onstate: (s: SpeakerState) => void = () => {};

	constructor(
		readonly out: AudioOut,
		o: SpeakerOptions = {},
	) {
		this.#frame = o.frame ?? defaultFrame;
		this.#now = o.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
	}

	unlock() {
		this.out.unlock();
	}

	/** The voice's loudness, 0–1, while someone may be talking over it (where the output can). */
	duck(level: number) {
		this.out.duck?.(level);
	}

	get state(): SpeakerState {
		return { status: this.#status, at: this.#at, count: this.#list.length, rate: this.rate, loop: this.loop };
	}

	get segments(): readonly SpeechSegment[] {
		return this.#list.map((e) => e.seg);
	}

	/** Playlist position of a sentence in a reply. */
	position(item: number, index: number) {
		return this.#list.findIndex(({ seg }) => seg.item === item && seg.index === index);
	}

	/** Queues one sentence and plays (the voice conversation's and the tests' simple path). */
	say(text: string) {
		if (!text.trim()) return;
		this.append([{ text }]);
		if (this.#status === 'idle') this.play(this.#list.length - 1);
	}

	/** Adds sentences; `open`: more may come (a stream). Continues when it was waiting for them. */
	append(segments: readonly SpeechSegment[], open = this.#open) {
		const before = this.#list.length;
		for (const seg of segments) if (seg.text.trim()) this.#list.push(this.#entry(seg));
		this.#open = open;
		if (this.#status === 'waiting' && this.#list.length > before) this.#begin(this.#at);
		else if (this.#list.length !== before) {
			if (this.#status === 'playing' || this.#status === 'loading') this.#prefetch(this.#at);
			this.#emitState();
		}
	}

	/** No more sentences will come: ends when the list is said. */
	close() {
		this.#open = false;
		if (this.#status === 'waiting' || (this.#status === 'paused' && this.#at === this.#list.length)) this.#finish();
	}

	/** Replaces the list (nothing plays until `play`). */
	load(segments: readonly SpeechSegment[], open = false) {
		this.#halt();
		this.#list = segments.filter((s) => s.text.trim()).map((s) => this.#entry(s));
		this.#open = open;
		this.#at = 0;
		this.#set('idle');
	}

	/** Plays from sentence `at` (default: the current one). */
	play(at = this.#at) {
		if (!this.#list.length) {
			if (this.#open) this.#set('waiting');
			return;
		}
		this.#begin(Math.max(0, Math.min(at, this.#list.length - 1)));
	}

	pause() {
		const run = this.#run;
		if (!this.busy) return;
		if (run?.clipTick && this.out.pause) {
			this.out.pause();
			run.stopTick?.();
			run.stopTick = undefined;
			this.#set('paused');
			return;
		}
		// Speech cannot pause reliably (Chrome's remote voices, Android): stop, and later say it again from the current word.
		this.#halt();
		this.#resumeUnit = Math.max(0, run?.unit ?? 0);
		this.#set('paused');
	}

	#resumeUnit = 0;

	resume() {
		if (this.#status !== 'paused') return;
		const run = this.#run;
		if (run?.clipTick && this.out.resume) {
			this.out.resume();
			this.#set('playing');
			this.#tick(run, run.clipTick);
			return;
		}
		this.#begin(this.#at, this.#resumeUnit);
	}

	toggle() {
		if (this.#status === 'paused') this.resume();
		else if (this.#status === 'idle') this.play();
		else this.pause();
	}

	next() {
		if (this.#at + 1 < this.#list.length) this.#begin(this.#at + 1);
	}

	prev() {
		// Well into a sentence: back to its start, else the one before.
		const run = this.#run;
		const into = run && run.unit > 1;
		this.#begin(into || this.#at === 0 ? this.#at : this.#at - 1);
	}

	/** The current sentence again from its start. */
	replay() {
		this.#begin(this.#at);
	}

	setLoop(on: boolean) {
		this.loop = on;
		this.#emitState();
	}

	setRate(rate: number) {
		if (!(rate > 0) || rate === this.rate) return;
		this.rate = rate;
		const run = this.#run;
		if (run?.clip) this.out.setRate?.(rate);
		// Speech restarts at the current word in the new speed.
		else if (run && this.#status === 'playing') this.#begin(this.#at, Math.max(0, run.unit));
		this.#emitState();
	}

	/** Says one unit of sentence `at` alone (a learner taps a word); reading stays paused there. */
	async word(at: number, unit: number) {
		const e = this.#list[at];
		const u = e?.units[unit];
		if (!e || !u) return;
		this.#halt();
		this.#at = at;
		this.#resumeUnit = unit;
		this.#set('paused');
		const gen = this.#gen;
		const text = e.seg.text.slice(u.start, u.end);
		const progress = (edge: 'start' | 'end') => this.onprogress({ at, segment: e.seg, unit, start: u.start, end: u.end, edge, source: 'boundary' });
		progress('start');
		const synth = this.synth;
		const clip = synth ? await this.#makeClip(synth, text, undefined, e.lang) : null;
		if (gen !== this.#gen) return;
		if (clip) await this.out.play(clip.src, { rate: Math.min(this.rate, 1) });
		else await this.out.speak(text, e.lang, { rate: Math.min(this.rate, 1), voice: this.voiceFor(e.lang) });
		if (gen === this.#gen) progress('end');
	}

	/** A sample in one voice (settings): stops reading. */
	sample(text: string, lang: string, voice: string | null) {
		this.stop();
		return this.out.speak(text, lang, { rate: this.rate, voice });
	}

	/** Whether anything is still to be said. */
	get busy() {
		return this.#status === 'playing' || this.#status === 'loading' || this.#status === 'waiting';
	}

	stop() {
		this.#halt();
		this.#list = [];
		this.#at = 0;
		this.#open = false;
		this.#set('idle');
	}

	// ---- inside ------------------------------------------------------------------------

	#entry(seg: SpeechSegment): Entry {
		return new Entry(seg, seg.lang ?? languageFor(seg.text, this.language()));
	}

	/** Ends what plays now (its promise settles; the old run is ignored from here on). */
	#halt() {
		this.#gen++;
		this.#run?.stopTick?.();
		this.#run = null;
		this.out.stop();
	}

	#finish() {
		this.#run = null;
		this.#list = [];
		this.#at = 0;
		this.#set('idle');
	}

	#begin(at: number, fromUnit = 0) {
		this.#halt();
		this.#at = at;
		void this.#play(this.#gen, fromUnit);
	}

	#prefetch(at: number) {
		const synth = this.synth;
		if (!synth) return;
		for (let i = at; i < Math.min(this.#list.length, at + 1 + AHEAD); i++) {
			const e = this.#list[i]!;
			if (e.clip && e.clipFor === synth) continue;
			e.clipFor = synth;
			e.clip = this.#makeClip(synth, e.seg.text, e, e.lang);
		}
	}

	async #makeClip(synth: Synth, text: string, e?: Entry, lang?: string): Promise<Clip | null> {
		const gen = this.#gen;
		try {
			const r = await synth(text, lang);
			if (!r || typeof r.mimeType !== 'string' || !/^audio\/[\w.+-]+$/.test(r.mimeType) || typeof r.data !== 'string') return null;
			const words = e ? readWords(r.words) : null;
			const timings = e && words ? timingsFromWords(e.seg.text, e.units, words) : null;
			return { src: `data:${r.mimeType};base64,${r.data}`, mime: r.mimeType, timings, source: timings ? 'words' : 'estimate' };
		} catch (error: any) {
			if (gen === this.#gen) this.onerror(String(error?.message ?? error));
			return null;
		}
	}

	async #play(gen: number, fromUnit: number) {
		const e = this.#list[this.#at];
		if (!e) {
			if (this.#open) this.#set('waiting');
			else this.#finish();
			return;
		}
		const run: Run = { entry: e, unit: -1, clip: null, boundary: false };
		this.#run = run;
		this.#emitState(); // a new current sentence
		this.#prefetch(this.#at);
		this.#progress(run, -1, 'start', 'sentence');
		let clip: Clip | null = null;
		if (this.synth && e.clip) {
			if (this.#status !== 'playing') this.#set('loading');
			clip = await e.clip;
			if (gen !== this.#gen) return;
		}
		this.#set('playing');
		if (clip) await this.#playClip(run, clip);
		else await this.#speak(run, fromUnit);
		if (gen !== this.#gen) return;
		run.stopTick?.();
		if (run.unit >= 0) this.#progress(run, run.unit, 'end', run.boundary ? 'boundary' : (run.clip?.source ?? 'estimate'));
		this.#run = null;
		if (!this.loop) this.#at++;
		void this.#play(gen, 0);
	}

	async #playClip(run: Run, clip: Clip) {
		run.clip = clip;
		const e = run.entry;
		// Decode for alignment only on first play. The playlist keeps no second, binary copy.
		if (!clip.timings && clip.aligning === undefined && this.out.align) {
			clip.aligning = Promise.resolve()
				.then(() => this.out.align!(unbase64(clip.src.slice(clip.src.indexOf(',') + 1)), clip.mime, e.shapes))
				.then((r) => {
					if (r && r.timings.length === e.units.length) {
						clip.timings = r.timings;
						clip.source = r.method === 'audio' ? 'audio' : 'estimate';
					}
				})
				.catch(() => {})
				.finally(() => (clip.aligning = null));
		}
		await this.out.play(clip.src, {
			rate: this.rate,
			onstart: (clock, duration) => {
				if (this.#run !== run) return;
				run.clipTick = () => {
					// Without an aligner (or when it gave up) the clip's length is still known.
					if (!clip.timings && !clip.aligning && Number.isFinite(duration) && duration > 0) {
						clip.timings = proportionalTimings(e.shapes, 0, duration);
						clip.source = 'estimate';
					}
					if (clip.timings) this.#setUnit(run, unitAt(clip.timings, clock()), clip.source);
				};
				this.#tick(run, run.clipTick);
			},
		});
	}

	async #speak(run: Run, fromUnit: number) {
		const e = run.entry;
		const first = e.units[fromUnit] ? fromUnit : 0;
		const offset = first ? e.units[first]!.start : 0;
		const text = e.seg.text.slice(offset);
		const pace = this.#pace.get(e.lang) ?? 1;
		let started = 0;
		let estimate: Timing[] = [];
		await this.out.speak(text, e.lang, {
			rate: this.rate,
			voice: this.voiceFor(e.lang),
			onstart: (voice) => {
				if (this.#run !== run) return;
				started = this.#now();
				this.#tick(run, () => {
					const elapsed = (this.#now() - started) / 1000;
					// Give a voice with word events time to send one before estimating.
					if (voice?.boundaries && elapsed <= BOUNDARY_GRACE_S) return;
					if (!estimate.length) {
						const units = first ? e.units.slice(first).map((u) => ({ start: u.start - offset, end: u.end - offset })) : e.units;
						estimate = speechTimings(text, units, e.lang);
					}
					const u = unitAt(estimate, elapsed * this.rate / pace);
					if (u >= 0) this.#setUnit(run, u + first, 'estimate', first);
				});
			},
			onboundary: (charIndex) => {
				if (this.#run !== run) return;
				if (!run.boundary) run.stopTick?.();
				run.boundary = true;
				const at = offset + charIndex;
				let unit = e.units.findIndex((u) => u.end > at);
				if (unit < 0) unit = e.units.length - 1;
				this.#setUnit(run, Math.max(unit, first), 'boundary', first);
			},
		});
		// Learn this voice's pace from a sentence said whole without word events.
		if (this.#run === run && !run.boundary && first === 0 && estimate.length > 2) {
			const said = ((this.#now() - started) / 1000) * this.rate;
			const guessed = estimate.at(-1)!.end;
			if (said > 0.3 && guessed > 0.3) this.#pace.set(e.lang, Math.min(2, Math.max(0.5, pace * 0.5 + (said / guessed) * 0.5)));
		}
	}

	/** Follows the clock every frame: the clip's position, or the time since speech started. */
	#tick(run: Run, advance: () => void) {
		run.stopTick?.();
		const step = () => {
			if (this.#run !== run || this.#status !== 'playing' || run.boundary) return;
			advance();
			run.stopTick = this.#frame(step);
		};
		step();
	}

	#setUnit(run: Run, unit: number, source: SpeechProgress['source'], first = 0) {
		if (unit === run.unit || unit < 0 || unit >= run.entry.units.length) return;
		if (run.unit >= 0) this.#progress(run, run.unit, 'end', source);
		// Units passed within one frame still start and end, excluding words before a resume.
		for (let u = Math.max(run.unit + 1, first); u < unit; u++) {
			this.#progress(run, u, 'start', source);
			this.#progress(run, u, 'end', source);
		}
		run.unit = unit;
		this.#progress(run, unit, 'start', source);
	}

	#progress(run: Run, unit: number, edge: 'start' | 'end', source: SpeechProgress['source']) {
		const u = run.entry.units[unit];
		this.onprogress({ at: this.#at, segment: run.entry.seg, unit: u ? unit : -1, start: u?.start ?? -1, end: u?.end ?? -1, edge, source });
	}

	#set(status: SpeakerStatus) {
		const changed = status !== this.#status || this.#at !== this.#shownAt;
		this.#status = status;
		if (changed || status === 'idle') this.#emitState();
		// Speaking: a voice is (about to be) heard; paused and waiting for more text are not.
		const speaking = status === 'playing' || status === 'loading';
		if (this.speaking !== speaking) {
			this.speaking = speaking;
			this.onchange(speaking);
		}
	}

	/** The cursor as last reported. */
	#shownAt = 0;

	#emitState() {
		this.#shownAt = this.#at;
		this.onstate(this.state);
	}
}

/** The unit being said at `t`: the last one started (held through the pause after it). */
export function unitAt(timings: readonly Timing[], t: number): number {
	let lo = 0;
	let hi = timings.length - 1;
	if (hi < 0 || t < timings[0]!.start) return -1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (timings[mid]!.start <= t) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** Speech errors after which a remote voice is retried with a local one. */
const REMOTE_FAILED = new Set(['network', 'synthesis-failed', 'synthesis-unavailable', 'audio-hardware', 'voice-unavailable', 'language-unavailable']);

/** The browser's audio element and speechSynthesis (voices ranked by voices.ts). */
export function browserAudioOut(language: () => string): AudioOut {
	let audio: HTMLAudioElement | null = null;
	/** Settles the clip that plays now. */
	let settle: (() => void) | null = null;
	let held = false;
	/** Ducked while someone may be talking over it; back to full at stop (iOS ignores it: volume is read-only there). */
	let gain = 1;
	let guard: ReturnType<typeof setTimeout> | undefined;
	let voices: VoiceLike[] = [];
	let loading: Promise<VoiceLike[]> | null = null;
	// cancel() only affects utterances the browser already knows about, not a pending voice lookup or retry.
	let speechRun = 0;
	// Chrome drops an utterance that nothing references before it ends (and never fires `end`).
	const alive = new Set<SpeechSynthesisUtterance>();
	const synth = () => (typeof speechSynthesis !== 'undefined' ? speechSynthesis : null);
	const loadAll = () => {
		const s = synth();
		if (!s) return Promise.resolve([]);
		if (!loading) {
			loading = loadVoices(s).then((list) => (voices = list));
			s.addEventListener?.('voiceschanged', () => (voices = s.getVoices()));
		}
		return loading;
	};
	const arm = (el: HTMLAudioElement) => {
		clearTimeout(guard);
		// Never hang on a clip that does not report its end.
		const left = Number.isFinite(el.duration) ? (el.duration - el.currentTime) / (el.playbackRate || 1) : 60;
		guard = setTimeout(() => settle?.(), left * 1000 + 2500);
	};
	return {
		unlock() {
			audio = unlockAudio();
			void loadAll();
		},
		async canSpeak() {
			return !!synth() && (voices.length ? voices : await loadAll()).length > 0;
		},
		play(src, o = {}) {
			settle?.();
			return new Promise<void>((resolve) => {
				audio ??= sharedAudio();
				const el = audio;
				// The app's CSP allows blob: media, not data: (src/app/csp.ts): play the clip from a blob URL.
				let blob = '';
				const m = /^data:([\w.+-]+\/[\w.+-]+);base64,(.*)$/.exec(src);
				if (m) {
					try {
						blob = URL.createObjectURL(new Blob([unbase64(m[2]!)], { type: m[1] }));
					} catch {
						blob = '';
					}
				}
				let started = false;
				held = false;
				const done = () => {
					if (settle !== done) return;
					settle = null;
					clearTimeout(guard);
					el.onended = el.onerror = el.onpause = el.onplaying = el.onloadedmetadata = null;
					if (blob) URL.revokeObjectURL(blob);
					resolve();
				};
				settle = done;
				guard = setTimeout(done, 60_000);
				el.onended = el.onerror = done;
				el.onpause = () => {
					if (!held) done();
				};
				el.onloadedmetadata = () => arm(el);
				el.onplaying = () => {
					arm(el);
					if (started) return;
					started = true;
					o.onstart?.(() => el.currentTime, el.duration);
				};
				el.src = blob || src;
				el.volume = gain;
				el.playbackRate = o.rate ?? 1;
				el.preservesPitch = true;
				el.play().catch(done);
			});
		},
		pause() {
			if (!audio || !settle) return;
			held = true;
			clearTimeout(guard);
			audio.pause();
		},
		resume() {
			if (!audio || !settle) return;
			held = false;
			const done = settle;
			audio.play().catch(() => done());
		},
		duck(level) {
			gain = Math.max(0, Math.min(1, level));
			if (audio) audio.volume = gain;
		},
		setRate(rate) {
			if (!audio) return;
			audio.playbackRate = rate;
			if (settle && !held) arm(audio);
		},
		async speak(text, lang, o = {}) {
			const s = synth();
			if (!s || !text.trim()) return;
			const run = speechRun;
			const list = voices.length ? voices : await loadAll();
			if (run !== speechRun) return;
			const tag = lang ?? language();
			const pick = pickVoice(list, tag, o.voice);
			const rate = o.rate ?? 1;
			const say = (voice: RankedVoice | null) =>
				new Promise<string>((resolve) => {
					const u = new SpeechSynthesisUtterance(text);
					u.lang = voice?.voice.lang ?? tag;
					if (voice) u.voice = voice.voice as SpeechSynthesisVoice;
					u.rate = rate;
					let over = false;
					const finish = (why: string) => {
						if (over) return;
						over = true;
						clearTimeout(timer);
						alive.delete(u);
						resolve(why);
					};
					// Chrome sometimes never fires `end` on long utterances: a guard by length.
					const timer = setTimeout(() => finish('timeout'), (4000 + text.length * 250) / Math.min(1, rate));
					u.onstart = () => o.onstart?.(voice ? { name: voice.voice.name, boundaries: voice.boundaries } : null);
					u.onboundary = (e) => {
						if (!e.name || e.name === 'word') o.onboundary?.(e.charIndex, e.charLength ?? 0);
					};
					u.onend = () => finish('end');
					u.onerror = (e) => finish(e.error || 'error');
					alive.add(u);
					s.speak(u);
				});
			const why = await say(pick);
			if (run === speechRun && REMOTE_FAILED.has(why) && pick && !pick.voice.localService) await say(localFallback(list, tag));
		},
		stop() {
			speechRun++;
			held = false;
			gain = 1;
			if (audio) audio.volume = 1;
			if (audio && settle) audio.pause();
			settle?.();
			synth()?.cancel();
		},
		async align(bytes, _mime, shapes) {
			const samples = await decodeClip(bytes);
			return samples ? alignUnits(samples, 16_000, shapes) : null;
		},
	};
}

/**
 * The sentence of `text` at `share` (0–1) of the time it takes to say, never before sentence `min`.
 * A text of one sentence is itself.
 */
export function sentenceAt(text: string, share: number, min = 0): { text: string; index: number } {
	const lang = languageFor(text, 'en');
	const spans = splitSentences(text, lang);
	if (spans.length < 2) return { text, index: 0 };
	const weights = spans.map((s) => Math.max(0.2, estimateSeconds(text.slice(s.start, s.end), lang)));
	const total = weights.reduce((a, b) => a + b, 0);
	let index = spans.length - 1;
	for (let i = 0, sum = 0; i < spans.length; i++) {
		sum += weights[i]!;
		if (share * total < sum) {
			index = i;
			break;
		}
	}
	index = Math.min(spans.length - 1, Math.max(index, min));
	const s = spans[index]!;
	return { text: text.slice(s.start, s.end).trim(), index };
}

/**
 * The computer's voice in a voice call (webacp docs/notes/voice-call.md): 16-bit PCM pieces
 * (`_webacp/speech/audio`), played back to back with Web Audio as they come; it lowers
 * its voice while someone may be talking over it, stops at once, and says which piece
 * is playing (the computer judges echo and what was heard by it).
 */
export class PcmPlayer {
	#context: AudioContext;
	#gain: GainNode;
	#next = 0;
	#queued: { node: AudioBufferSourceNode; stream: string; seq: number; start: number; end: number; text: string; from: number }[] = [];
	#analyser: AnalyserNode;
	#samples: Float32Array<ArrayBuffer>;
	/** The sentence each stream is saying, as its pieces come (a sentence's first piece carries its text). */
	#sentence = new Map<string, string>();
	/** When each stream's current text started playing. */
	#from = new Map<string, number>();
	/** The furthest sentence shown of a text (the estimate never steps back as more pieces come). */
	#shown = { from: -1, index: 0 };

	/** Its own context, closed with it; else one made in the tap that started the call (iOS lets only those play). */
	#own: boolean;

	constructor(context?: AudioContext) {
		this.#own = !context;
		this.#context = context ?? new AudioContext();
		this.#gain = this.#context.createGain();
		this.#analyser = this.#context.createAnalyser();
		this.#analyser.fftSize = 512;
		this.#samples = new Float32Array(this.#analyser.fftSize);
		this.#gain.connect(this.#analyser);
		this.#gain.connect(this.#context.destination);
		// Made on a tap: it may start; a context that is still suspended starts on the next one.
		this.#context.resume().catch(() => {});
	}

	/** One piece (base64 16-bit little-endian mono at `rate`), after the ones before. */
	play(stream: string, seq: number, data: string, rate: number, text?: string) {
		const fresh = typeof text === 'string' && !!text.trim();
		if (fresh) this.#sentence.set(stream, text.trim());
		const sentence = this.#sentence.get(stream) ?? '';
		const bytes = unbase64(data);
		const samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
		if (!samples.length) return;
		const buffer = this.#context.createBuffer(1, samples.length, rate);
		const channel = buffer.getChannelData(0);
		for (let i = 0; i < samples.length; i++) channel[i] = samples[i]! / 32768;
		const node = this.#context.createBufferSource();
		node.buffer = buffer;
		node.connect(this.#gain);
		const now = this.#context.currentTime;
		// Late (the first piece, or a gap): a moment from now, not in the past.
		const start = Math.max(now + 0.03, this.#next);
		node.start(start);
		this.#next = start + buffer.duration;
		if (fresh || !this.#from.has(stream)) this.#from.set(stream, start);
		const piece = { node, stream, seq, start, end: this.#next, text: sentence, from: this.#from.get(stream)! };
		this.#queued.push(piece);
		node.onended = () => {
			const at = this.#queued.indexOf(piece);
			if (at >= 0) this.#queued.splice(at, 1);
		};
	}

	/** The piece playing now, or null. */
	playing(): { stream: string; seq: number } | null {
		const now = this.#context.currentTime;
		const p = this.#queued.find((q) => q.start <= now && now < q.end);
		return p ? { stream: p.stream, seq: p.seq } : null;
	}

	/** How loud the voice is now (0–1, an RMS lifted so speech reads near the top). */
	level(): number {
		if (!this.#queued.length) return 0;
		this.#analyser.getFloatTimeDomainData(this.#samples);
		let sum = 0;
		for (const v of this.#samples) sum += v * v;
		return Math.min(1, Math.sqrt(sum / this.#samples.length) * 4);
	}

	/** The sentence being said now ('' between sentences). */
	saying(): string {
		const now = this.#context.currentTime;
		const p = this.#queued.find((q) => q.start <= now && now < q.end);
		if (!p) return '';
		// The computer may send several sentences as one text: the one at the share of its sound played so far.
		let end = p.end;
		for (const q of this.#queued) if (q.stream === p.stream && q.from === p.from) end = Math.max(end, q.end);
		const at = sentenceAt(p.text, (now - p.from) / Math.max(0.001, end - p.from), this.#shown.from === p.from ? this.#shown.index : 0);
		this.#shown = { from: p.from, index: at.index };
		return at.text;
	}

	/** Something is playing or waiting to. */
	get busy(): boolean {
		return this.#queued.length > 0;
	}

	/** Its loudness (1 normal; lower while someone may be talking over it), eased over ~30 ms. */
	duck(level: number) {
		this.#gain.gain.setTargetAtTime(level, this.#context.currentTime, 0.01);
	}

	/** Stops now: what plays and what waits. */
	flush() {
		for (const q of this.#queued.splice(0)) {
			q.node.onended = null;
			try {
				q.node.stop();
			} catch {
				// not started yet in some browsers: dropped with the list
			}
		}
		this.#next = 0;
		this.#sentence.clear();
		this.duck(1);
	}

	close() {
		this.flush();
		if (this.#own) this.#context.close().catch(() => {});
		else (this.#gain.disconnect(), this.#analyser.disconnect());
	}
}
