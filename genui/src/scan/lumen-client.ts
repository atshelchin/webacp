// Main-thread side of the Lumen receiver: owns the worker, cuts the region of interest out
// of the camera frame on the GPU (createImageBitmap crop + resize to about 6 pixels per cell,
// as the reference receiver does) and hands it over as a transferable ImageBitmap.
import workerUrl from './worker.gen.js' with { type: 'file' };

export interface LumenProgress {
	state: 'collecting' | 'receiving' | 'refused' | 'complete';
	name: string | null;
	size: number | null;
	received: number;
	needed: number | null;
}

export interface LumenResult {
	ok: boolean;
	reason?: string;
	error?: string;
	/** The worker itself failed (e.g. its script was refused): no more results will come. */
	fatal?: boolean;
	ms: number;
	cellPx?: number;
	corners?: [number, number][];
	cwOk: number;
	cwTotal: number;
	added: number;
	seq?: number;
	progress?: LumenProgress;
	failed?: 'checksum';
	file?: { name: string; bytes: Uint8Array; text?: string };
}

type Source = HTMLVideoElement | HTMLCanvasElement | ImageBitmap;

export class LumenClient {
	#worker: Worker;
	#onResult: (r: LumenResult) => void;
	#busy = false;
	#id = 0;
	#useBitmap = typeof createImageBitmap === 'function';
	#errors = 0;
	#seen: { at: number; corners: [number, number][]; cellPx: number } | null = null;
	#misses = 0;
	#canvas: HTMLCanvasElement | null = null;
	#destroyed = false;
	/** Scans finished, for the speed readout. */
	scans = 0;

	constructor(maxBytes: number, onResult: (r: LumenResult) => void) {
		this.#onResult = onResult;
		this.#worker = new Worker(workerUrl, { name: 'lumen-scan' });
		this.#worker.onmessage = (e) => this.#result(e.data as LumenResult);
		this.#worker.onerror = (e) => {
			e.preventDefault?.();
			this.#busy = false;
			this.#onResult({ ok: false, reason: 'error', fatal: true, error: e.message || 'worker failed', ms: 0, cwOk: 0, cwTotal: 0, added: 0 });
		};
		this.#worker.postMessage({ type: 'reset', maxBytes });
	}

	get busy(): boolean {
		return this.#busy;
	}

	#result(r: LumenResult): void {
		this.#busy = false;
		if (this.#destroyed) return;
		this.scans++;
		if (r.reason === 'error') {
			// no OffscreenCanvas 2D in this browser's workers: send pixels instead
			if (this.#useBitmap && ++this.#errors >= 2) this.#useBitmap = false;
		} else this.#errors = 0;
		if (r.ok && r.corners && r.cellPx) {
			this.#seen = { at: performance.now(), corners: r.corners, cellPx: r.cellPx };
			this.#misses = 0;
		} else if (++this.#misses >= 2) this.#seen = null;
		this.#onResult(r);
	}

	/** Crop (source pixels) and scale for the next scan: around the code last seen, else everything. */
	#region(sw: number, sh: number) {
		const s = this.#seen;
		if (s && performance.now() - s.at < 600) {
			const xs = s.corners.map((c) => c[0]);
			const ys = s.corners.map((c) => c[1]);
			const margin = 0.12 * Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) + 8 * s.cellPx;
			const x0 = Math.max(0, Math.floor(Math.min(...xs) - margin));
			const y0 = Math.max(0, Math.floor(Math.min(...ys) - margin));
			const x1 = Math.min(sw, Math.ceil(Math.max(...xs) + margin));
			const y1 = Math.min(sh, Math.ceil(Math.max(...ys) + margin));
			if (x1 - x0 >= 64 && y1 - y0 >= 64) return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, k: Math.min(1, Math.max(0.3, 6 / s.cellPx)) };
		}
		return { x: 0, y: 0, w: sw, h: sh, k: 1 };
	}

	/** Sends one frame of `source` (`sw` × `sh` pixels) to the worker unless it is still busy. */
	async grab(source: Source, sw: number, sh: number): Promise<void> {
		if (this.#busy || this.#destroyed || !sw || !sh) return;
		this.#busy = true;
		const r = this.#region(sw, sh);
		const dw = Math.max(32, Math.round(r.w * r.k));
		const dh = Math.max(32, Math.round(r.h * r.k));
		const region = { x: r.x, y: r.y, kx: dw / r.w, ky: dh / r.h };
		const id = ++this.#id;
		try {
			if (this.#useBitmap) {
				const bitmap = await createImageBitmap(source, r.x, r.y, r.w, r.h, dw < r.w ? { resizeWidth: dw, resizeHeight: dh, resizeQuality: 'medium' } : undefined);
				if (this.#destroyed) return bitmap.close();
				this.#worker.postMessage({ type: 'frame', id, bitmap, region }, [bitmap]);
				return;
			}
			const c = (this.#canvas ??= document.createElement('canvas'));
			if (c.width !== dw || c.height !== dh) (c.width = dw), (c.height = dh);
			const g = c.getContext('2d', { willReadFrequently: true })!;
			g.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, dw, dh);
			const data = g.getImageData(0, 0, dw, dh).data.buffer;
			this.#worker.postMessage({ type: 'frame', id, image: { width: dw, height: dh, data }, region }, [data]);
		} catch {
			this.#busy = false;
			if (this.#useBitmap) this.#useBitmap = false;
		}
	}

	destroy(): void {
		this.#destroyed = true;
		this.#worker.terminate();
	}
}
