// Voice: recording what the person says (as 16 kHz mono 16-bit WAV, which every
// whisper reads without conversion, §3.8), noticing when they stop talking,
// and reading replies aloud: with the computer's own voice (`_webacp/speak`),
// or the browser's when the computer has none, reporting the word being said
// (read-along).
import { alignUnits, decodeClip, readWords, timingsFromWords } from './align.ts';
import { type Span, type Timing, type UnitShape, languageFor, proportionalTimings, speechTimings, unitShapes, wordUnits } from './speech-text.ts';
import type { AudioOut, MicLike, MicOptions, Recording, RecorderLike } from './types.ts';
import { type RankedVoice, type VoiceLike, loadVoices, localFallback, pickVoice } from './voices.ts';
import { base64, RATE, VOICE_IN, sharedAudio, unbase64, unlockAudio } from './voice-base.ts';
import { decodeSileroWeights } from './vad/silero.ts';
import sileroWeightsUrl from './vad/silero-16k.bin' with { type: 'file' };
import vadWorkletUrl from './vad/worklet.gen.js' with { type: 'file' };

let sileroWeights: Promise<Float32Array> | null = null;
/** Silero VAD's weights (~0.5 MB, float16), fetched once; again after a failure. */
function loadSileroWeights(): Promise<Float32Array> {
	sileroWeights ??= fetch(sileroWeightsUrl)
		.then((r) => {
			if (!r.ok) throw new Error(`Silero VAD weights: HTTP ${r.status}`);
			return r.arrayBuffer();
		})
		.then(decodeSileroWeights)
		.catch((error) => {
			sileroWeights = null;
			throw error;
		});
	return sileroWeights;
}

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
) {
	if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') return void failed?.(new Error('This browser cannot process the microphone here (no AudioWorklet).'));
	void (async () => {
		try {
			// A voice call: the 16 kHz samples go to the computer, which listens (no weights here).
			const [weights] = await Promise.all([pcm ? null : loadSileroWeights(), context.audioWorklet.addModule(vadWorkletUrl)]);
			if (closed()) return;
			const node = new AudioWorkletNode(context, 'silero-vad', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: pcm ? { pcm: true } : { weights } });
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
}

// The constants, the turn and barge-in detectors and the tap's audio unlock are in the page's
// entry (./voice-base.ts); this module is the voice chunk's (./voice-kit.ts).
export * from './voice-base.ts';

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

/** Samples (−1…1, already at `rate`) → a mono 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, rate = RATE): Uint8Array {
	const bytes = new ArrayBuffer(44 + samples.length * 2);
	const view = new DataView(bytes);
	const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
	text(0, 'RIFF');
	view.setUint32(4, 36 + samples.length * 2, true);
	text(8, 'WAVE');
	text(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, rate, true);
	view.setUint32(28, rate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	text(36, 'data');
	view.setUint32(40, samples.length * 2, true);
	for (let i = 0; i < samples.length; i++) {
		const s = Math.max(-1, Math.min(1, samples[i]!));
		view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
	}
	return new Uint8Array(bytes);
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
	let context: AudioContext;
	try {
		context = new AudioContext();
	} catch (error) {
		stopTracks();
		throw error;
	}
	// Kept referenced: a collected source node goes silent in some browsers.
	const source = context.createMediaStreamSource(stream);
	const analyser = context.createAnalyser();
	// ~43 ms at 48 kHz: two periods of a low voice for `voicing`; the level reads the latest 1024 samples.
	analyser.fftSize = 2048;
	source.connect(analyser);
	// WebKit runs an analyser only when it reaches the destination: through a silent gain.
	const mute = context.createGain();
	mute.gain.value = 0;
	analyser.connect(mute).connect(context.destination);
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
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		globalThis.removeEventListener?.('pointerdown', gesture, true);
		globalThis.removeEventListener?.('keydown', gesture, true);
		globalThis.removeEventListener?.('pagehide', close);
		context.removeEventListener('statechange', wake);
		stopTracks();
		context.close().catch(() => {});
	};
	// Leaving the page always releases the microphone (and the browser's recording indicator).
	globalThis.addEventListener?.('pagehide', close);
	const floats = typeof analyser.getFloatTimeDomainData === 'function' ? new Float32Array(analyser.fftSize) : null;
	const bytes = new Uint8Array(analyser.fftSize);
	const samples = floats ?? new Float32Array(analyser.fftSize);
	const LEVEL_SAMPLES = 1024;
	/** How voice-like the samples the last level() read are (docs/voice-interruption.md §4.1). */
	let voiced = 0;
	/** Silero VAD's latest answer (NaN until it runs), and who wants its 32 ms beat. */
	let speech = NaN;
	const beats = new Set<() => void>();
	startVad(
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
			// Quiet frames are not worth judging (and are not speech anyway).
			voiced = level > VOICE_IN / 2 ? voicing(samples, context.sampleRate) : 0;
			return level;
		},
		voicing: () => voiced,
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

/** The language of a text by its script, as a BCP 47 tag for the browser. */
export function languageOf(text: string): string | undefined {
	const kana = (text.match(/[぀-ヿ]/g) ?? []).length;
	const hangul = (text.match(/[가-힯]/g) ?? []).length;
	const han = (text.match(/[一-鿿]/g) ?? []).length;
	const latinWords = (text.match(/[a-z]/gi) ?? []).length / 5;
	if (kana && kana + han > latinWords) return 'ja-JP';
	if (hangul && hangul > latinWords) return 'ko-KR';
	if (han && han > latinWords) return 'zh-CN';
	return undefined;
}

/** Markdown as it should sound: no code, no rich blocks, no symbols, links as their text. */
export function speakable(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/`([^`]*)`/g, '$1')
		.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
		.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
		.replace(/^\s*\|.*\|\s*$/gm, ' ')
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
		.replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, '$2')
		.replace(/\$\$?[^$]*\$\$?/g, ' ')
		.replace(/https?:\/\/\S+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Cuts a reply that is still streaming into sentences to speak, as soon as each
 * is complete. Code and rich blocks are skipped: an open fence holds everything
 * after it back until it closes.
 */
export class Sentences {
	#taken = 0;
	/** Nothing said yet: the first piece may end at a comma, so the voice starts sooner. */
	#first = true;

	/** The new complete sentences in `full` (the whole reply so far). */
	take(full: string, final = false): string[] {
		let text = full.replace(/```[\s\S]*?```/g, (block) => ' '.repeat(block.length));
		const open = text.indexOf('```');
		if (open >= 0) text = text.slice(0, open);
		let end = text.length;
		if (!final) {
			// Up to the last sentence end (or line break) we have.
			const re = /[。！？!?；;\n]|[.:](?=\s)/g;
			let last = -1;
			for (const m of text.matchAll(re)) last = m.index! + m[0].length;
			end = last;
		}
		if (this.#first) {
			// The first clause, as soon as it is there.
			const comma = /[，,、：:](?=\s|[^\d])/g;
			comma.lastIndex = this.#taken;
			for (const m of text.matchAll(comma)) {
				const at = m.index! + m[0].length;
				if (m.index! < this.#taken || (end > this.#taken && at >= end)) break;
				if (speakable(text.slice(this.#taken, at)).length >= 8) {
					const first = speakable(text.slice(this.#taken, at));
					this.#taken = at;
					this.#first = false;
					return [first, ...this.take(full, final)];
				}
			}
		}
		if (end <= this.#taken) return [];
		const chunk = text.slice(this.#taken, end);
		this.#taken = end;
		this.#first = false;
		// Short pieces join the next one, so the voice does not stutter.
		const parts = chunk.split(/(?<=[。！？!?；;\n]|[.:](?=\s))/);
		const out: string[] = [];
		let carry = '';
		for (const part of parts) {
			carry += part;
			if (speakable(carry).length >= 24) {
				out.push(speakable(carry));
				carry = '';
			}
		}
		if (carry && speakable(carry)) out.push(speakable(carry));
		return out;
	}

	reset() {
		this.#taken = 0;
		this.#first = true;
	}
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
	bytes: Uint8Array;
	mime: string;
	timings: Timing[] | null;
	source: SpeechProgress['source'];
	/** The audio is being fitted (null: not started, or over). */
	aligning: Promise<void> | null;
	tried: boolean;
}

interface Entry {
	seg: SpeechSegment;
	lang: string;
	units: Span[];
	shapes: UnitShape[];
	clip?: Promise<Clip | null>;
	clipFor?: Synth;
}

/** The sentence being said now: how its time is known, and which unit is current. */
interface Run {
	gen: number;
	entry: Entry;
	unit: number;
	/** speech: offset of the spoken text in the sentence (resumed mid-sentence). */
	offset: number;
	clock: (() => number) | null;
	duration: number;
	clip: Clip | null;
	/** speech: when it started (ms), estimated unit timings (1×), whether boundary events came. */
	t0: number;
	estimate: Timing[] | null;
	boundary: boolean;
	/** The voice is known to fire word boundaries: the estimate only steps in when they do not come. */
	expect: boolean;
	stopTick: (() => void) | null;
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
		if (this.#status === 'waiting') this.#finish();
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
		if (this.#status !== 'playing' && this.#status !== 'loading') return;
		if (run?.clip && run.clock && this.out.pause) {
			this.out.pause();
			run.stopTick?.();
			run.stopTick = null;
			this.#set('paused');
			return;
		}
		// Speech cannot pause reliably (Chrome's remote voices, Android): stop, and later say it again from the current word.
		this.#halt();
		if (run) this.#resumeUnit = Math.max(0, run.unit);
		this.#set('paused');
	}

	#resumeUnit = 0;

	resume() {
		if (this.#status !== 'paused') return;
		const run = this.#run;
		if (run?.clip && run.clock && this.out.resume) {
			this.out.resume();
			this.#set('playing');
			this.#tick(run);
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
		if (run && this.#status === 'playing') {
			if (run.clip) this.out.setRate?.(rate);
			// Speech restarts at the current word in the new speed.
			else this.#begin(this.#at, Math.max(0, run.unit));
		}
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
		const lang = seg.lang ?? languageFor(seg.text, this.language());
		const units = wordUnits(seg.text, lang);
		return { seg, lang, units, shapes: unitShapes(seg.text, units, lang) };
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
		try {
			const r = await synth(text, lang);
			if (!r || typeof r.mimeType !== 'string' || !/^audio\/[\w.+-]+$/.test(r.mimeType) || typeof r.data !== 'string') return null;
			let bytes: Uint8Array;
			try {
				bytes = unbase64(r.data);
			} catch {
				bytes = new Uint8Array(0);
			}
			const words = e ? readWords(r.words) : null;
			const timings = e && words ? timingsFromWords(e.seg.text, e.units, words) : null;
			return { src: `data:${r.mimeType};base64,${r.data}`, bytes, mime: r.mimeType, timings, source: timings ? 'words' : 'estimate', aligning: null, tried: false };
		} catch (error: any) {
			this.onerror(String(error?.message ?? error));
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
		const run: Run = { gen, entry: e, unit: -1, offset: 0, clock: null, duration: NaN, clip: null, t0: 0, estimate: null, boundary: false, expect: false, stopTick: null };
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
		if (!clip.timings && !clip.tried && this.out.align && clip.bytes.length) {
			clip.tried = true;
			clip.aligning = this.out
				.align(clip.bytes, clip.mime, e.shapes)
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
				if (run.gen !== this.#gen) return;
				run.clock = clock;
				run.duration = duration;
				this.#tick(run);
			},
		});
	}

	async #speak(run: Run, fromUnit: number) {
		const e = run.entry;
		const from = e.units[fromUnit] ? fromUnit : 0;
		run.offset = from > 0 ? e.units[from]!.start : 0;
		const text = e.seg.text.slice(run.offset);
		const shifted = e.units.slice(from).map((u) => ({ start: u.start - run.offset, end: u.end - run.offset }));
		const pace = this.#pace.get(e.lang) ?? 1;
		run.estimate = speechTimings(text, shifted, e.lang).map((t) => ({ start: t.start * pace, end: t.end * pace }));
		const first = from;
		await this.out.speak(text, e.lang, {
			rate: this.rate,
			voice: this.voiceFor(e.lang),
			onstart: (voice) => {
				if (run.gen !== this.#gen) return;
				run.t0 = this.#now();
				run.expect = voice?.boundaries === true;
				this.#tick(run, first);
			},
			onboundary: (charIndex) => {
				if (run.gen !== this.#gen) return;
				run.boundary = true;
				const at = run.offset + charIndex;
				let unit = e.units.findIndex((u) => u.end > at);
				if (unit < 0) unit = e.units.length - 1;
				this.#setUnit(run, Math.max(unit, first), 'boundary');
			},
		});
		// Learn this voice's pace from a sentence said whole without word events.
		if (run.gen === this.#gen && run.t0 && !run.boundary && from === 0 && run.estimate.length > 2) {
			const said = ((this.#now() - run.t0) / 1000) * this.rate;
			const guessed = run.estimate.at(-1)!.end / pace;
			if (said > 0.3 && guessed > 0.3) this.#pace.set(e.lang, Math.min(2, Math.max(0.5, pace * 0.5 + (said / guessed) * 0.5)));
		}
	}

	/** Follows the clock every frame: the clip's position, or the time since speech started. */
	#tick(run: Run, first = 0) {
		run.stopTick?.();
		const step = () => {
			if (run.gen !== this.#gen || this.#status !== 'playing') return;
			const e = run.entry;
			if (run.clip && run.clock) {
				const t = run.clock();
				let timings = run.clip.timings;
				let source = run.clip.source;
				// Without an aligner (or when it gave up) the clip's length is still known.
				if (!timings && !run.clip.aligning && Number.isFinite(run.duration) && run.duration > 0) {
					timings = run.clip.timings = proportionalTimings(e.shapes, 0, run.duration);
					run.clip.source = source = 'estimate';
				}
				if (timings) this.#setUnit(run, unitAt(timings, t), source);
			} else if (!run.boundary && run.estimate && run.t0) {
				const elapsed = (this.#now() - run.t0) / 1000;
				const u = unitAt(run.estimate, elapsed * this.rate);
				if (u >= 0 && (!run.expect || elapsed > BOUNDARY_GRACE_S)) this.#setUnit(run, u + first, 'estimate');
			}
			run.stopTick = this.#frame(step);
		};
		step();
	}

	#setUnit(run: Run, unit: number, source: SpeechProgress['source']) {
		if (unit === run.unit || unit < 0 || unit >= run.entry.units.length) return;
		// Units passed within one frame still start and end, in order.
		const from = unit > run.unit ? Math.max(run.unit, -1) : -1;
		if (run.unit >= 0) this.#progress(run, run.unit, 'end', source);
		if (unit > run.unit) {
			for (let u = from + 1; u < unit; u++) {
				this.#progress(run, u, 'start', source);
				this.#progress(run, u, 'end', source);
			}
		}
		run.unit = unit;
		this.#progress(run, unit, 'start', source);
	}

	#progress(run: Run, unit: number, edge: 'start' | 'end', source: SpeechProgress['source']) {
		const u = run.entry.units[unit];
		this.onprogress({ at: this.#list.indexOf(run.entry), segment: run.entry.seg, unit: u ? unit : -1, start: u?.start ?? -1, end: u?.end ?? -1, edge, source });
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
			const list = voices.length ? voices : await loadAll();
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
			if (REMOTE_FAILED.has(why) && pick && !pick.voice.localService) await say(localFallback(list, tag));
		},
		stop() {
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
 * The computer's voice in a voice call (webacp docs/notes/voice-call.md): 16-bit PCM pieces
 * (`_webacp/speech/audio`), played back to back with Web Audio as they come; it lowers
 * its voice while someone may be talking over it, stops at once, and says which piece
 * is playing (the computer judges echo and what was heard by it).
 */
export class PcmPlayer {
	#context: AudioContext;
	#gain: GainNode;
	#next = 0;
	#queued: { node: AudioBufferSourceNode; stream: string; seq: number; start: number; end: number }[] = [];

	constructor() {
		this.#context = new AudioContext();
		this.#gain = this.#context.createGain();
		this.#gain.connect(this.#context.destination);
		// Made on a tap: it may start; a context that is still suspended starts on the next one.
		this.#context.resume().catch(() => {});
	}

	/** One piece (base64 16-bit little-endian mono at `rate`), after the ones before. */
	play(stream: string, seq: number, data: string, rate: number) {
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
		const piece = { node, stream, seq, start, end: this.#next };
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
		this.duck(1);
	}

	close() {
		this.flush();
		this.#context.close().catch(() => {});
	}
}
