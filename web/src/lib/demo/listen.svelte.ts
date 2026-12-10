// Speech recognition in this browser (static/asr/recognizer.worker.js: sherpa-onnx with SenseVoice, no threads, so
// the page needs no cross-origin isolation). The model (240 MB) is downloaded on first use and kept by the browser.
// Until it is ready, and wherever it cannot run, voice messages go to the computer as before (webacp DESIGN.md §13:
// speech belongs to the demo, the device path stays as the fallback until webacp drops it).
import { asset } from '$app/paths';
import type { Recording } from './voice.ts';

export type ListenState = 'idle' | 'loading' | 'ready' | 'failed';

export class BrowserListener {
	state = $state<ListenState>('idle');
	/** Download progress, 0–1, while loading. */
	progress = $state(0);
	error = $state('');
	#worker: Worker | null = null;
	#next = 1;
	#waiting = new Map<number, { resolve: (text: string) => void; reject: (error: Error) => void }>();
	#ready: Promise<void> | null = null;

	get supported(): boolean {
		return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined' && typeof caches !== 'undefined';
	}

	/** Start loading (idempotent); resolves when the recognizer is ready. */
	load(): Promise<void> {
		if (this.#ready) return this.#ready;
		if (!this.supported) return Promise.reject(new Error('This browser cannot recognize speech itself.'));
		this.state = 'loading';
		this.error = '';
		const worker = new Worker(asset('asr/recognizer.worker.js'));
		this.#worker = worker;
		this.#ready = new Promise((resolve, reject) => {
			worker.onmessage = ({ data }) => {
				if (data.type === 'progress') this.progress = data.total ? data.loaded / data.total : 0;
				else if (data.type === 'ready') {
					this.state = 'ready';
					this.progress = 1;
					resolve();
				} else if (data.type === 'text') {
					this.#waiting.get(data.id)?.resolve(data.text);
					this.#waiting.delete(data.id);
				} else if (data.type === 'error' && data.id) {
					this.#waiting.get(data.id)?.reject(new Error(data.message));
					this.#waiting.delete(data.id);
				} else if (data.type === 'error') {
					this.#fail(data.message);
					reject(new Error(data.message));
				}
			};
			worker.onerror = (event) => {
				const why = event.message || 'the speech recognizer stopped';
				this.#fail(why);
				reject(new Error(why));
			};
		});
		worker.postMessage({ type: 'load' });
		return this.#ready;
	}

	#fail(why: string) {
		this.state = 'failed';
		this.error = why;
		this.#worker?.terminate();
		this.#worker = null;
		this.#ready = null; // the next voice message may try again
		for (const w of this.#waiting.values()) w.reject(new Error(why));
		this.#waiting.clear();
	}

	/** The words of a recording (16 kHz mono 16-bit WAV, as voice.ts makes it). */
	async transcribe(recording: Recording): Promise<string> {
		await this.load();
		const samples = wavSamples(recording.data);
		const id = this.#next++;
		const text = new Promise<string>((resolve, reject) => this.#waiting.set(id, { resolve, reject }));
		this.#worker!.postMessage({ type: 'transcribe', id, samples }, [samples.buffer]);
		return text;
	}
}

/** The samples of voice.ts's WAV (base64): 16-bit PCM after the 44-byte header, as floats. */
export function wavSamples(data: string): Float32Array {
	const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
	const pcm = new Int16Array(bytes.buffer, 44, (bytes.length - 44) >> 1);
	return Float32Array.from(pcm, (v) => v / 32768);
}

/** One recognizer for the whole page (all its conversations). */
export const listener = new BrowserListener();
