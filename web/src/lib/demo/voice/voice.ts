// Voice: recording what the person says (as 16 kHz mono WAV, which every
// whisper reads without conversion), noticing when they stop talking, and
// reading replies aloud with this browser's voice (`speechSynthesis`).
import { unb64 } from '../../../../../clients/ts/base64url.ts';

export type Recording = { data: string; mime: 'audio/wav'; seconds: number; url: string };

const RATE = 16_000;
export const MAX_SECONDS = 300;

/** The microphone, with a live level (0–1) for the waveform / orb. */
export class Mic {
	stream: MediaStream | null = null;
	#context: AudioContext | null = null;
	#analyser: AnalyserNode | null = null;
	#buffer = new Uint8Array(1024);

	#attempt = 0;

	async open(): Promise<boolean> {
		if (this.stream) return true;
		if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot use the microphone here (it needs HTTPS).');
		const attempt = ++this.#attempt;
		const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
		// Permission may arrive after the person closed the recorder or left the page.
		if (attempt !== this.#attempt) {
			for (const track of stream.getTracks()) track.stop();
			return false;
		}
		this.stream = stream;
		try {
			this.#context = new AudioContext();
			const source = this.#context.createMediaStreamSource(stream);
			this.#analyser = this.#context.createAnalyser();
			this.#analyser.fftSize = 1024;
			source.connect(this.#analyser);
			return true;
		} catch (error) {
			this.close();
			throw error;
		}
	}

	/** The loudness now, 0–1 (RMS, scaled for speech). */
	level(): number {
		if (!this.#analyser) return 0;
		this.#analyser.getByteTimeDomainData(this.#buffer);
		let sum = 0;
		for (const v of this.#buffer) sum += ((v - 128) / 128) ** 2;
		return Math.min(1, Math.sqrt(sum / this.#buffer.length) * 4);
	}

	close() {
		this.#attempt++;
		this.stream?.getTracks().forEach((t) => t.stop());
		this.#context?.close().catch(() => {});
		this.stream = null;
		this.#context = null;
		this.#analyser = null;
	}
}

/** One recording from an open microphone. */
export class Recorder {
	#recorder: MediaRecorder;
	#chunks: Blob[] = [];
	#done: Promise<Blob>;
	started = Date.now();

	constructor(stream: MediaStream) {
		this.#recorder = new MediaRecorder(stream);
		this.#done = new Promise((resolve) => {
			this.#recorder.ondataavailable = (e) => e.data.size && this.#chunks.push(e.data);
			this.#recorder.onstop = () => resolve(new Blob(this.#chunks, { type: this.#recorder.mimeType }));
		});
		this.#recorder.start(250);
	}

	get seconds() {
		return (Date.now() - this.started) / 1000;
	}

	/** Stop and turn the recording into WAV. */
	async finish(): Promise<Recording> {
		if (this.#recorder.state !== 'inactive') this.#recorder.stop();
		return toWav(await this.#done);
	}

	cancel() {
		if (this.#recorder.state !== 'inactive') this.#recorder.stop();
	}
}

/** Any recording the browser can decode → 16 kHz mono 16-bit WAV. */
export async function toWav(blob: Blob): Promise<Recording> {
	const decoder = new AudioContext();
	const decoded = await decoder.decodeAudioData(await blob.arrayBuffer()).finally(() => decoder.close());
	const length = Math.max(1, Math.ceil(decoded.duration * RATE));
	const offline = new OfflineAudioContext(1, length, RATE);
	const source = offline.createBufferSource();
	source.buffer = decoded;
	source.connect(offline.destination);
	source.start();
	const samples = (await offline.startRendering()).getChannelData(0);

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
	view.setUint32(24, RATE, true);
	view.setUint32(28, RATE * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	text(36, 'data');
	view.setUint32(40, samples.length * 2, true);
	for (let i = 0; i < samples.length; i++) {
		const s = Math.max(-1, Math.min(1, samples[i]));
		view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
	}
	const wav = new Blob([bytes], { type: 'audio/wav' });
	return { data: await base64(wav), mime: 'audio/wav', seconds: decoded.duration, url: URL.createObjectURL(wav) };
}

async function base64(blob: Blob): Promise<string> {
	const url = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
	return url.slice(url.indexOf(',') + 1);
}

/** Notices when someone starts and then stops talking, from mic levels. */
export class Turns {
	#speaking = 0;
	#quietSince = 0;
	heard = false;
	readonly threshold: number;
	// A pause this long ends the turn (people pause ~0.3–0.6 s mid-sentence).
	readonly silenceMs: number;

	constructor(threshold = 0.08, silenceMs = 800) {
		this.threshold = threshold;
		this.silenceMs = silenceMs;
	}

	/** Feed a level; true when they have finished a turn. */
	feed(level: number, now = Date.now()): boolean {
		if (level > this.threshold) {
			this.#speaking += 1;
			this.#quietSince = 0;
			if (this.#speaking >= 4) this.heard = true; // ~4 frames of voice, not a click
			return false;
		}
		this.#speaking = 0;
		if (!this.heard) return false;
		if (!this.#quietSince) this.#quietSince = now;
		return now - this.#quietSince > this.silenceMs;
	}
}

export const formatSeconds = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// ---- Speaking ---------------------------------------------------------------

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

/** Markdown as it should sound: no code, no symbols, links as their text. */
export function speakable(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, ' ')
		.replace(/\{\{fig-\d+\}\}/g, ' ')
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
 * Cuts a reply that is still streaming into sentences to speak, as soon as
 * each is complete. Code blocks are skipped: an open one holds everything
 * after it back until it closes.
 */
export class Sentences {
	#taken = 0;
	/** Nothing said yet: the first piece may end at a comma, so the voice
	 * starts sooner (a first sentence can be long). */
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

type Synth = (text: string) => Promise<{ mimeType: string; data: string }>;

/** The voice the person chose for each language (`model:voice`), kept in this browser. */
export function voicePrefs(): Record<string, string> {
	try {
		return JSON.parse(localStorage.getItem('webacp.voices') ?? '{}') ?? {};
	} catch {
		return {};
	}
}

export function setVoicePref(lang: string, voice: string | null) {
	const prefs = voicePrefs();
	if (voice) prefs[lang] = voice;
	else delete prefs[lang];
	localStorage.setItem('webacp.voices', JSON.stringify(prefs));
}

/** Asks the computer (a connection's `request`). */
export type DeviceRequest = (method: string, params?: object) => Promise<any>;

/**
 * Speech made on the computer (webacp DESIGN.md §18): text goes to it as it
 * arrives (`_webacp/speech/say`), it cuts sentences and speaks them, and the
 * pieces of audio (`_webacp/speech/audio`, 16-bit PCM) are played back to
 * back with Web Audio as they come, so the next sentence is ready while this
 * one plays.
 */
export class DeviceVoice {
	#context: AudioContext | null = null;
	#at = 0;
	#sources = new Set<AudioBufferSourceNode>();
	/** Streams the computer has not finished. */
	#open = new Set<string>();
	#generation = 0;
	onchange: (busy: boolean) => void = () => {};

	request: DeviceRequest;
	constructor(request: DeviceRequest) {
		this.request = request;
	}

	/** Call from a tap (browsers start audio only after one). */
	unlock() {
		this.#context ??= new AudioContext();
		this.#context.resume().catch(() => {});
	}

	get busy() {
		return this.#open.size > 0 || this.#sources.size > 0;
	}

	/** Text for `stream` (more of it may follow unless `final`), in the voices the person chose; `extra`: more
	 * parameters (`lang`, `voice`). */
	async say(stream: string, text: string, final: boolean, extra: { lang?: string; voice?: string } = {}) {
		const generation = this.#generation;
		this.#open.add(stream);
		this.onchange(true);
		try {
			await this.request('_webacp/speech/say', { stream, text, more: !final, voices: voicePrefs(), ...extra });
		} catch (error) {
			if (generation === this.#generation) this.#finish(stream);
			throw error;
		}
	}

	stop() {
		this.#generation++;
		this.#open.clear();
		for (const s of this.#sources) {
			s.onended = null;
			try {
				s.stop();
			} catch {}
		}
		this.#sources.clear();
		this.#at = 0;
		this.request('_webacp/speech/stop', {}).catch(() => {});
		this.onchange(false);
	}

	dispose() {
		this.stop();
		this.#context?.close().catch(() => {});
		this.#context = null;
	}

	/** `_webacp/speech/*` notifications from the computer. */
	notify(method: string, params: any) {
		if (method === '_webacp/speech/audio') this.#play(params.stream, params.data, params.rate);
		else if (method === '_webacp/speech/done' || method === '_webacp/speech/error') this.#finish(params.stream);
	}

	#play(stream: string, data: string, rate: number) {
		if (!this.#open.has(stream)) return; // stopped
		this.unlock();
		const context = this.#context!;
		const bytes = unb64(data);
		const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
		const buffer = context.createBuffer(1, pcm.length, rate);
		const channel = buffer.getChannelData(0);
		for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
		const source = context.createBufferSource();
		source.buffer = buffer;
		source.connect(context.destination);
		// Back to back; a little ahead of now when the line ran dry.
		const start = Math.max(this.#at, context.currentTime + 0.05);
		source.start(start);
		this.#at = start + buffer.duration;
		this.#sources.add(source);
		source.onended = () => {
			this.#sources.delete(source);
			if (!this.busy) this.onchange(false);
		};
	}

	#finish(stream: string) {
		this.#open.delete(stream);
		if (!this.busy) this.onchange(false);
	}
}

/**
 * Plays sentences in order. With `synth` (the device), each is made ahead
 * while the one before plays; without, the browser's own voice reads them.
 */
export class Speaker {
	#audio: HTMLAudioElement | null = null;
	#queue: { text: string; audio?: Promise<string | null> }[] = [];
	#playing = false;
	#generation = 0;
	speaking = false;
	onchange: (speaking: boolean) => void = () => {};
	onerror: (error: string) => void = () => {};

	/** When the computer has speech: it reads instead of the browser. */
	device: DeviceVoice | null = null;

	synth: Synth | null;
	constructor(synth: Synth | null) {
		this.synth = synth;
	}

	/** Text of a reply as it arrives, for the computer to cut and speak
	 * (`final`: the reply is complete). Only with `device`. */
	stream(id: string, text: string, final: boolean, extra: { lang?: string } = {}) {
		const device = this.device;
		if (!device) return;
		device.onchange = (busy) => this.#set(busy);
		device.say(id, text, final, extra).catch((e) => this.onerror(String(e?.message ?? e)));
	}

	/** Call from a tap (iOS plays sound only after one). */
	unlock() {
		this.device?.unlock();
		this.#audio ??= new Audio();
		this.#audio.src = SILENCE;
		this.#audio.play().catch(() => {});
		if ('speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
	}

	say(text: string) {
		if (!text.trim()) return;
		const synth = this.synth;
		this.#queue.push({ text, audio: synth ? synth(text).then((r) => `data:${r.mimeType};base64,${r.data}`).catch((e) => (this.onerror(String(e?.message ?? e)), null)) : undefined });
		if (!this.#playing) this.#next(this.#generation);
	}

	/** Whether anything is still to be said. */
	get busy() {
		return this.#playing || this.#queue.length > 0 || !!this.device?.busy;
	}

	stop() {
		this.device?.stop();
		this.#generation++;
		this.#queue = [];
		this.#audio?.pause();
		if ('speechSynthesis' in window) speechSynthesis.cancel();
		this.#playing = false;
		this.#set(false);
	}

	async #next(generation: number) {
		const item = this.#queue.shift();
		if (!item || generation !== this.#generation) {
			this.#playing = false;
			this.#set(false);
			return;
		}
		this.#playing = true;
		this.#set(true);
		if (item.audio) {
			const src = await item.audio;
			if (generation !== this.#generation) return;
			if (src) await this.#play(src);
			else await this.#browser(item.text); // the device failed: still say it
		} else {
			await this.#browser(item.text);
		}
		if (generation === this.#generation) this.#next(generation);
	}

	#play(src: string) {
		return new Promise<void>((resolve) => {
			this.#audio ??= new Audio();
			const audio = this.#audio;
			let guard = setTimeout(done, 60_000);
			function done() {
				clearTimeout(guard);
				resolve();
			}
			audio.onended = audio.onerror = audio.onpause = done;
			// Never hang on a clip that does not report its end.
			audio.onloadedmetadata = () => {
				clearTimeout(guard);
				if (Number.isFinite(audio.duration)) guard = setTimeout(done, audio.duration * 1000 + 2500);
			};
			audio.src = src;
			audio.play().catch(done);
		});
	}

	#browser(text: string) {
		return new Promise<void>((resolve) => {
			if (!('speechSynthesis' in window)) return resolve();
			const utterance = new SpeechSynthesisUtterance(text);
			const lang = languageOf(text) ?? navigator.language;
			utterance.lang = lang;
			const voice = speechSynthesis.getVoices().find((v) => v.lang.replace('_', '-').startsWith(lang.slice(0, 2)) && v.localService);
			if (voice) utterance.voice = voice;
			// Chrome sometimes never fires `end` on long utterances: a guard by length.
			const guard = setTimeout(() => resolve(), 4000 + text.length * 250);
			utterance.onend = utterance.onerror = () => (clearTimeout(guard), resolve());
			speechSynthesis.speak(utterance);
		});
	}

	#set(speaking: boolean) {
		if (this.speaking === speaking) return;
		this.speaking = speaking;
		this.onchange(speaking);
	}
}

// 0.05 s of silence (WAV), to unlock audio on iOS.
const SILENCE =
	'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
