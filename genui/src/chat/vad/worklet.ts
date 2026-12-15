// The voice activity detector on the audio thread (an AudioWorklet): it hears every sample the
// microphone gives, even with the tab in the background, brings it to 16 kHz and runs Silero
// VAD on each 32 ms of it; the page gets { p, rms } per chunk. Bundled by ./build-worklet.ts
// into worklet.gen.js (the app loads that file: CSP script-src 'self').
import { SILERO_CHUNK, SILERO_RATE, Silero } from './silero.ts';

declare const sampleRate: number;
declare function registerProcessor(name: string, processor: unknown): void;
declare class AudioWorkletProcessor {
	readonly port: MessagePort;
	constructor(options?: unknown);
}

/** A biquad low-pass (RBJ). */
class LowPass {
	#b0: number;
	#b1: number;
	#b2: number;
	#a1: number;
	#a2: number;
	#x1 = 0;
	#x2 = 0;
	#y1 = 0;
	#y2 = 0;
	constructor(rate: number, cutoff: number, q: number) {
		const w = (2 * Math.PI * cutoff) / rate;
		const alpha = Math.sin(w) / (2 * q);
		const cos = Math.cos(w);
		const a0 = 1 + alpha;
		this.#b0 = (1 - cos) / 2 / a0;
		this.#b1 = (1 - cos) / a0;
		this.#b2 = (1 - cos) / 2 / a0;
		this.#a1 = (-2 * cos) / a0;
		this.#a2 = (1 - alpha) / a0;
	}
	next(x: number): number {
		const y = this.#b0 * x + this.#b1 * this.#x1 + this.#b2 * this.#x2 - this.#a1 * this.#y1 - this.#a2 * this.#y2;
		this.#x2 = this.#x1;
		this.#x1 = x;
		this.#y2 = this.#y1;
		this.#y1 = y;
		return y;
	}
}

/**
 * Any rate → 16 kHz chunks of 512: a 4th-order Butterworth low-pass under the new Nyquist
 * (two biquads), then linear interpolation at the 16 kHz instants.
 */
export class Downsampler {
	#step: number;
	#filters: LowPass[];
	#pos: number;
	#prev = 0;
	#chunk = new Float32Array(SILERO_CHUNK);
	#fill = 0;
	constructor(
		rate: number,
		readonly onchunk: (chunk: Float32Array) => void,
	) {
		this.#step = rate / SILERO_RATE;
		this.#pos = this.#step;
		this.#filters = rate > SILERO_RATE ? [new LowPass(rate, 7000, 0.5412), new LowPass(rate, 7000, 1.3066)] : [];
	}
	push(samples: Float32Array) {
		for (let i = 0; i < samples.length; i++) {
			let y = samples[i]!;
			for (const f of this.#filters) y = f.next(y);
			// #pos: where the next 16 kHz sample falls, in input samples after the previous one.
			while (this.#pos <= 1) {
				this.#chunk[this.#fill++] = this.#prev + (y - this.#prev) * this.#pos;
				if (this.#fill === SILERO_CHUNK) {
					this.onchunk(this.#chunk);
					this.#fill = 0;
				}
				this.#pos += this.#step;
			}
			this.#pos -= 1;
			this.#prev = y;
		}
	}
}

export class SileroVadProcessor extends AudioWorkletProcessor {
	#vad: Downsampler | null = null;
	/**
	 * `weights`: Silero's, to post { p, rms } per 32 ms chunk. `pcm`: post the chunk itself as
	 * 16-bit samples ({ pcm, rms }): a voice call sends it to the computer, which listens (no weights).
	 */
	constructor(options?: { processorOptions?: { weights?: Float32Array; pcm?: boolean } }) {
		super(options);
		try {
			const pcm = options?.processorOptions?.pcm === true;
			const model = pcm ? null : new Silero(options?.processorOptions?.weights ?? new Float32Array(0));
			this.#vad = new Downsampler(sampleRate, (chunk) => {
				let sum = 0;
				for (let i = 0; i < chunk.length; i++) sum += chunk[i]! * chunk[i]!;
				const rms = Math.sqrt(sum / chunk.length);
				if (!model) {
					const samples = new Int16Array(chunk.length);
					for (let i = 0; i < chunk.length; i++) samples[i] = Math.max(-32768, Math.min(32767, Math.round(chunk[i]! * 32768)));
					this.port.postMessage({ pcm: samples, rms }, [samples.buffer]);
				} else this.port.postMessage({ p: model.process(chunk), rms });
			});
		} catch (error) {
			this.port.postMessage({ error: String((error as Error)?.message ?? error) });
		}
	}
	process(inputs: Float32Array[][]): boolean {
		const channel = inputs[0]?.[0];
		if (channel && this.#vad) this.#vad.push(channel);
		return true;
	}
}

if (typeof registerProcessor === 'function') registerProcessor('silero-vad', SileroVadProcessor);
