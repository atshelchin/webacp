// Voice: recording what the person says (as 16 kHz mono WAV, which every
// whisper reads without conversion), noticing when they stop talking, and
// reading replies aloud with this browser's voice (`speechSynthesis`).
import { encodeWav, languageOf, matchWakeWord, SentenceStream, speechText } from '../../../../../clients/ts/voice.ts';
import { b64, unb64 } from '../../../../../clients/ts/base64url.ts';

export { languageOf, matchWakeWord };
export type Recording = { data: string; mime: 'audio/wav'; seconds: number; url: string };
export type BargeInMode = 'natural' | 'wake' | 'tap';
export interface VoiceCallPrefs {
	bargeIn: BargeInMode;
	wakeWord: string;
	pause: number;
	chime: boolean;
}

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
	let decoded: AudioBuffer;
	try {
		decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
	} finally {
		await decoder.close().catch(() => {});
	}
	const length = Math.max(1, Math.ceil(decoded.duration * RATE));
	const offline = new OfflineAudioContext(1, length, RATE);
	const source = offline.createBufferSource();
	source.buffer = decoded;
	source.connect(offline.destination);
	source.start();
	const samples = (await offline.startRendering()).getChannelData(0);

	const wav = new Blob([encodeWav(samples, RATE)], { type: 'audio/wav' });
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

// Only the demo uses {{fig-N}} as a placeholder for a figure.
export const speakable = (text: string) => speechText(text, true);
export class Sentences extends SentenceStream {
	constructor() { super(speakable); }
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

export function voiceCallPrefs(defaultWakeWord = 'Antigravity'): VoiceCallPrefs {
	try {
		const raw = JSON.parse(localStorage.getItem('webacp.voiceCall') ?? '{}') ?? {};
		const bargeIn: BargeInMode = raw.bargeIn === 'wake' || raw.bargeIn === 'tap' || raw.bargeIn === 'natural' ? raw.bargeIn : 'natural';
		const pause = typeof raw.pause === 'number' && raw.pause >= 0.6 && raw.pause <= 5 ? raw.pause : 1.5;
		const wakeWord = typeof raw.wakeWord === 'string' && raw.wakeWord.trim() ? raw.wakeWord.trim() : defaultWakeWord;
		const chime = typeof raw.chime === 'boolean' ? raw.chime : true;
		return { bargeIn, wakeWord, pause, chime };
	} catch {
		return { bargeIn: 'natural', wakeWord: defaultWakeWord, pause: 1.5, chime: true };
	}
}

export function saveVoiceCallPrefs(next: Partial<VoiceCallPrefs>, defaultWakeWord = 'Antigravity'): VoiceCallPrefs {
	const merged = { ...voiceCallPrefs(defaultWakeWord), ...next };
	try {
		localStorage.setItem('webacp.voiceCall', JSON.stringify(merged));
	} catch {}
	return merged;
}

/** One context for every cue: iOS starts a context only from a tap, and allows few of them. */
let earconContext: AudioContext | null = null;
/** Until when (performance.now()) a cue is sounding, with its ring in the room. */
let cueUntil = 0;

/** A cue of ours is sounding: what the microphone hears now is it, not the person (a call sends silence). */
export function cueSounding(): boolean {
	return performance.now() < cueUntil;
}

/** Gentle, low-gain harmonic cues matching hardware smart speakers (skipped when muted/headless).
 * `thinking`: a soft swell while the agent is slow to answer. */
export function playEarcon(kind: 'open' | 'wake' | 'send' | 'end' | 'attention' | 'thinking') {
	if (!voiceCallPrefs().chime || typeof AudioContext === 'undefined') return;
	try {
		if (!earconContext || earconContext.state === 'closed') earconContext = new AudioContext();
		const ctx = earconContext;
		if (typeof ctx.createOscillator !== 'function' || typeof ctx.createGain !== 'function') return;
		if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
		const notes: Record<typeof kind, number[]> = {
			open: [523.25, 659.25],
			wake: [587.33, 880],
			send: [659.25],
			end: [523.25, 392],
			attention: [587.33, 783.99],
			thinking: [392, 493.88]
		};
		// A tap's cues are short; the thinking swell comes and goes slowly, and quieter.
		const slow = kind === 'thinking';
		const [step, attack, hold, peak] = slow ? [0.32, 0.22, 0.75, 0.018] : [0.065, 0.014, 0.085, 0.045];
		const now = ctx.currentTime + 0.01;
		cueUntil = Math.max(cueUntil, performance.now() + ((notes[kind].length - 1) * step + hold) * 1000 + 250);
		notes[kind].forEach((freq, idx) => {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = 'sine';
			osc.frequency.value = freq;
			const t0 = now + idx * step;
			gain.gain.setValueAtTime(0.0001, t0);
			gain.gain.exponentialRampToValueAtTime(peak, t0 + attack);
			gain.gain.exponentialRampToValueAtTime(0.0001, t0 + hold);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(t0);
			osc.stop(t0 + hold + 0.01);
		});
	} catch {}
}

/** Streams mono 16 kHz s16le PCM frames (~80 ms) from a MediaStream to `_webacp/voice/hear`. */
export class PcmStreamer {
	#context: AudioContext | null = null;
	#node: AudioNode | null = null;
	#source: MediaStreamAudioSourceNode | null = null;
	#sink: GainNode | null = null;
	#closed = false;

	async start(stream: MediaStream, onChunk: (data: string) => void) {
		// Use the hardware sample rate so browser AEC keeps phase alignment; pcm-worklet filters and resamples to 16 kHz.
		const ctx = new AudioContext();
		this.#context = ctx;
		await ctx.resume().catch(() => {});
		if (this.#closed) return this.close();
		const source = ctx.createMediaStreamSource(stream);
		this.#source = source;
		if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
			try {
				await ctx.audioWorklet.addModule('/pcm-worklet.js');
				if (this.#closed) return this.close();
				const worklet = new AudioWorkletNode(ctx, 'webacp-pcm');
				worklet.port.onmessage = (e) => {
					if (!this.#closed && e.data instanceof ArrayBuffer) onChunk(b64(new Uint8Array(e.data)));
				};
				const silent = ctx.createGain();
				silent.gain.value = 0;
				source.connect(worklet);
				worklet.connect(silent);
				silent.connect(ctx.destination);
				this.#node = worklet;
				this.#sink = silent;
				return;
			} catch {
				// Fall through to ScriptProcessor fallback (tests or restricted worklets).
			}
		}
		if (typeof ctx.createScriptProcessor === 'function') {
			const proc = ctx.createScriptProcessor(2048, 1, 1);
			const step = ctx.sampleRate / RATE;
			let pos = 0;
			let acc = 0;
			let count = 0;
			proc.onaudioprocess = (ev) => {
				if (this.#closed) return;
				const ch = ev.inputBuffer.getChannelData(0);
				const out: number[] = [];
				for (let i = 0; i < ch.length; i++) {
					acc += ch[i]!;
					count++;
					pos += 1;
					if (pos >= step) {
						pos -= step;
						const s = Math.max(-1, Math.min(1, acc / count));
						acc = 0;
						count = 0;
						out.push(s < 0 ? s * 0x8000 : s * 0x7fff);
					}
				}
				if (out.length) onChunk(b64(new Uint8Array(Int16Array.from(out).buffer)));
			};
			const silent = ctx.createGain();
			silent.gain.value = 0;
			source.connect(proc);
			proc.connect(silent);
			silent.connect(ctx.destination);
			this.#node = proc;
			this.#sink = silent;
		}
	}

	close() {
		this.#closed = true;
		try {
			this.#source?.disconnect();
			this.#node?.disconnect();
			this.#sink?.disconnect();
		} catch {}
		void this.#context?.close().catch(() => {});
		this.#source = null;
		this.#node = null;
		this.#sink = null;
		this.#context = null;
	}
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
	#gain: GainNode | null = null;
	#meter: AnalyserNode | null = null;
	#meterBuf: Float32Array<ArrayBuffer> | null = null;
	#at = 0;
	#sources = new Set<AudioBufferSourceNode>();
	#segments: { stream: string; seq?: number; start: number; end: number; source: AudioBufferSourceNode }[] = [];
	/** Where each sentence begins on the playback clock (its first piece carries its text). */
	#sentences: { start: number; text: string }[] = [];
	/** Streams the computer has not finished. */
	#open = new Set<string>();
	/** Call streams interrupted mid-flight so late chunks are dropped while newer `call-*` streams play. */
	#stoppedStreams = new Set<string>();
	#generation = 0;
	#paused = false;
	inCall = false;
	onchange: (busy: boolean) => void = () => {};

	request: DeviceRequest;
	constructor(request: DeviceRequest) {
		this.request = request;
	}

	/** Call from a tap (browsers start audio only after one). */
	unlock() {
		if (!this.#context) {
			this.#context = new AudioContext();
			if (typeof this.#context.createGain === 'function') {
				this.#gain = this.#context.createGain();
				this.#gain.connect(this.#context.destination);
				if (typeof this.#context.createAnalyser === 'function') {
					this.#meter = this.#context.createAnalyser();
					this.#meter.fftSize = 512;
					this.#gain.connect(this.#meter);
				}
			}
		}
		if (!this.#paused) this.#context.resume().catch(() => {});
	}

	get busy() {
		return this.#open.size > 0 || this.#sources.size > 0;
	}

	#lastSound = 0;
	/** When its voice was last heard in the room (now, while it plays; 0: never). */
	get soundedAt(): number {
		return this.#sources.size ? Date.now() : this.#lastSound;
	}

	/** How loud what plays is now, 0–1 (for the voice screen's picture of it). */
	level(): number {
		const meter = this.#meter;
		if (!meter || !this.#sources.size) return 0;
		const buf = (this.#meterBuf ??= new Float32Array(meter.fftSize));
		meter.getFloatTimeDomainData(buf);
		let sum = 0;
		for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
		return Math.min(1, Math.sqrt(sum / buf.length) * 4);
	}

	/** Pause or resume playback in place (via Web Audio clock suspend/resume) for two-phase smart barge-in. */
	pause(on: boolean) {
		this.#paused = on;
		if (!this.#context) return;
		if (on) {
			void this.#context.suspend?.().catch?.(() => {});
		} else {
			void this.#context.resume?.().catch?.(() => {});
		}
	}

	/** Lower or restore playback volume smoothly when the user may be talking over a reply. */
	duck(on: boolean) {
		if (!this.#gain || !this.#context) return;
		const target = on ? 0.22 : 1.0;
		const param = this.#gain.gain;
		if (typeof param.setTargetAtTime === 'function') {
			param.setTargetAtTime(target, this.#context.currentTime, 0.04);
		} else {
			param.value = target;
		}
	}

	/** Which `{ stream, seq }` chunk is currently playing, sent with `_webacp/voice/hear`. */
	playingNow(): { stream: string; seq?: number } | undefined {
		if (this.#paused || !this.#context || !this.#segments.length) return undefined;
		const now = this.#context.currentTime;
		const seg =
			this.#segments.find((s) => s.start <= now && now <= s.end) ??
			this.#segments.find((s) => s.end >= now);
		if (!seg) return undefined;
		return seg.seq !== undefined ? { stream: seg.stream, seq: seg.seq } : { stream: seg.stream };
	}

	/** Text for `stream` (more of it may follow unless `final`), in the voices the person chose; `extra`: more
	 * parameters (`lang`, `voice`). */
	async say(stream: string, text: string, final: boolean, extra: { lang?: string; voice?: string } = {}) {
		const generation = this.#generation;
		this.#stoppedStreams.delete(stream);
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
		this.#paused = false;
		for (const s of this.#open) {
			if (s.startsWith('call-')) this.#stoppedStreams.add(s);
		}
		this.#open.clear();
		// Its voice was in the room until now (its ended handlers are dropped below).
		if (this.#sources.size) this.#lastSound = Date.now();
		for (const s of this.#sources) {
			s.onended = null;
			try {
				s.stop();
			} catch {}
		}
		this.#sources.clear();
		this.#segments = [];
		this.#sentences = [];
		this.#at = 0;
		this.duck(false);
		void this.#context?.resume?.().catch?.(() => {});
		this.request('_webacp/speech/stop', {}).catch(() => {});
		this.onchange(false);
	}

	dispose() {
		this.inCall = false;
		this.stop();
		this.#context?.close().catch(() => {});
		this.#context = null;
		this.#gain = null;
		this.#meter = null;
	}

	/** `_webacp/speech/*` notifications from the computer. */
	notify(method: string, params: any) {
		if (method === '_webacp/speech/audio') {
			const stream = String(params.stream ?? '');
			if (this.inCall && stream.startsWith('call-') && !this.#open.has(stream) && !this.#stoppedStreams.has(stream)) {
				this.#open.add(stream);
				this.onchange(true);
			}
			this.#play(stream, params.data, params.rate, params.seq, typeof params.text === 'string' ? params.text : undefined);
		} else if (method === '_webacp/speech/done' || method === '_webacp/speech/error') {
			this.#finish(params.stream);
		}
	}

	/** The sentence being heard now, while something plays. */
	saying(): string {
		const context = this.#context;
		if (!context || !this.#sources.size) return '';
		const now = context.currentTime;
		return this.#sentences.findLast((s) => s.start <= now)?.text ?? '';
	}

	#play(stream: string, data: string, rate: number, seq?: number, text?: string) {
		if (!this.#open.has(stream)) return; // stopped
		if (typeof data !== 'string' || !Number.isFinite(rate) || rate < 3000 || rate > 192_000) return;
		this.unlock();
		const context = this.#context!;
		const bytes = unb64(data);
		const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
		if (pcm.length === 0) return;
		const buffer = context.createBuffer(1, pcm.length, rate);
		const channel = buffer.getChannelData(0);
		for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
		const source = context.createBufferSource();
		source.buffer = buffer;
		source.connect(this.#gain ?? context.destination);
		// Back to back; a little ahead of now when the line ran dry.
		const start = Math.max(this.#at, context.currentTime + 0.05);
		const end = start + buffer.duration;
		source.start(start);
		this.#at = end;
		if (text?.trim()) {
			this.#sentences.push({ start, text: text.trim() });
			if (this.#sentences.length > 64) this.#sentences.splice(0, this.#sentences.length - 64);
		}
		this.#sources.add(source);
		const segment = { stream, seq: typeof seq === 'number' ? seq : undefined, start, end, source };
		this.#segments.push(segment);
		source.onended = () => {
			this.#lastSound = Date.now();
			this.#sources.delete(source);
			this.#segments = this.#segments.filter((s) => s !== segment);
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
