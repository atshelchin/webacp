// The Lumen Code sender on a <canvas>: device-pixel sized, a whole number of pixels per cell,
// the grid fitted to its box (senderGeometry), frames flipped on display refreshes at a rate
// that divides the refresh rate. Per frame only a 1-pixel-per-cell image changes; the GPU
// scales it up under a static mask (the reference sender's method), so the main thread does
// almost no per-frame work. Never plays by itself: the owner calls play().
import { BITS_PER_CELL, ECC_INDEX, type LumenEcc, type LumenMode, MODE_INDEX, QUIET, type Geometry, mmPerCssPx, senderGeometry } from './index.ts';
import { Renderer } from './render.js';
import { type Prepared, Sender, preparePayload } from './transfer.js';

export interface PlayerSettings {
	mode: LumenMode;
	ecc: LumenEcc;
	/** Requested frames per second (4–30); the player uses the largest rate ≤ this that divides the refresh rate. */
	fps: number;
}

export interface PlayerStats {
	X: number;
	Y: number;
	/** Payload bytes per frame. */
	perFrame: number;
	/** Frames per second actually used. */
	fps: number;
	/** Nominal payload rate, bytes per second (every frame received). */
	rate: number;
	/** Bytes on the link (after DEFLATE). */
	payload: number;
	bitsPerCell: number;
}

/** Largest rate ≤ `fps` that divides `hz` (frames held for a whole number of refreshes). */
export function pacedFps(fps: number, hz: number): number {
	return hz / Math.ceil(hz / Math.max(1, fps) - 1e-9);
}

export class LumenPlayer {
	readonly canvas: HTMLCanvasElement;
	#ctx: CanvasRenderingContext2D;
	#cell = document.createElement('canvas');
	#cellCtx: CanvasRenderingContext2D;
	#mask = document.createElement('canvas');
	#cellImage: ImageData | null = null;
	#prepared: Prepared | null = null;
	#sender: Sender | null = null;
	#renderer: Renderer | null = null;
	#settings: PlayerSettings;
	#geoKey = '';
	#playing = false;
	#raf = 0;
	#nextAt = 0;
	#lastTs = 0;
	#gaps: number[] = [];
	#hz = 60;
	#pending = false;
	#destroyed = false;
	/** Frames shown since load (tests). */
	shown = 0;
	onStats?: (s: PlayerStats) => void;

	constructor(canvas: HTMLCanvasElement, settings: PlayerSettings) {
		this.canvas = canvas;
		this.#ctx = canvas.getContext('2d', { alpha: false })!;
		this.#cellCtx = this.#cell.getContext('2d', { alpha: false })!;
		this.#settings = { ...settings };
	}

	get playing(): boolean {
		return this.#playing;
	}

	get fps(): number {
		return pacedFps(Math.min(30, Math.max(4, this.#settings.fps)), this.#hz);
	}

	/** Prepares a new transfer (DEFLATE when it helps) and shows its first frame, still. */
	async load(bytes: Uint8Array, name: string): Promise<void> {
		this.pause();
		this.#sender = null;
		const prepared = await preparePayload(bytes, name);
		if (this.#destroyed) return;
		this.#prepared = prepared;
		this.#newSender();
	}

	/** Mode and ECC start a new transfer (receivers start over); fps only changes the pace. */
	configure(settings: PlayerSettings): void {
		const restart = settings.mode !== this.#settings.mode || settings.ecc !== this.#settings.ecc;
		this.#settings = { ...settings };
		if (restart && this.#prepared) this.#newSender();
		else this.#emitStats();
	}

	#geometry(): Geometry {
		const box = this.canvas.parentElement;
		const w = box?.clientWidth || 320;
		const h = box?.clientHeight || 240;
		const coarse = matchMedia('(pointer: coarse)').matches;
		return senderGeometry(w, h, window.devicePixelRatio || 1, mmPerCssPx(coarse, Math.min(screen.width, screen.height)));
	}

	#newSender(): void {
		const g = this.#geometry();
		const wasPlaying = this.#playing;
		this.pause();
		this.#sender = new Sender(this.#prepared!, { mode: MODE_INDEX[this.#settings.mode], ecc: ECC_INDEX[this.#settings.ecc], X: g.X, Y: g.Y });
		this.#geoKey = '';
		this.layout(g);
		if (wasPlaying) this.play();
	}

	/** Fits the grid to the canvas's box again (resize, full screen). The transfer goes on. */
	layout(g: Geometry = this.#geometry()): void {
		const sender = this.#sender;
		if (!sender) return;
		const dpr = window.devicePixelRatio || 1;
		const key = `${g.s} ${g.X} ${g.Y} ${dpr}`;
		if (key === this.#geoKey) return;
		try {
			sender.resize(g.X, g.Y);
		} catch {
			return; // the new area cannot hold a codeword of this transfer: keep the old grid
		}
		this.#geoKey = key;
		const r = (this.#renderer = new Renderer(sender.layout, sender.mode, g.s, QUIET));
		this.canvas.width = r.width;
		this.canvas.height = r.height;
		this.canvas.style.width = `${r.width / dpr}px`;
		this.canvas.style.height = `${r.height / dpr}px`;
		this.#mask.width = r.width;
		this.#mask.height = r.height;
		const mctx = this.#mask.getContext('2d')!;
		const mimg = mctx.createImageData(r.width, r.height);
		new Uint32Array(mimg.data.buffer).set(r.maskLayer());
		mctx.putImageData(mimg, 0, 0);
		this.#cell.width = sender.layout.X + 2 * QUIET;
		this.#cell.height = sender.layout.Y + 2 * QUIET;
		this.#cellImage = this.#cellCtx.createImageData(this.#cell.width, this.#cell.height);
		new Uint32Array(this.#cellImage.data.buffer).fill(r.ink);
		this.#pending = false;
		this.#prepare();
		this.#flip();
		this.#emitStats();
	}

	#prepare(): void {
		const { cells } = this.#sender!.nextFrame();
		this.#renderer!.cellPixels(cells, new Uint32Array(this.#cellImage!.data.buffer));
		this.#cellCtx.putImageData(this.#cellImage!, 0, 0);
		this.#pending = true;
	}

	#flip(): void {
		if (!this.#pending) return;
		const ctx = this.#ctx;
		ctx.imageSmoothingEnabled = false;
		ctx.drawImage(this.#cell, 0, 0, this.canvas.width, this.canvas.height);
		ctx.drawImage(this.#mask, 0, 0);
		this.#pending = false;
		this.shown++;
	}

	stats(): PlayerStats | null {
		const tx = this.#sender;
		if (!tx || !this.#prepared) return null;
		const fps = this.fps;
		return { X: tx.layout.X, Y: tx.layout.Y, perFrame: tx.bytesPerFrame(), fps, rate: tx.bytesPerFrame() * fps, payload: this.#prepared.payload.length, bitsPerCell: BITS_PER_CELL[this.#settings.mode] };
	}

	#emitStats(): void {
		const s = this.stats();
		if (s) this.onStats?.(s);
	}

	play(): void {
		if (this.#playing || !this.#sender || this.#destroyed) return;
		this.#playing = true;
		this.#nextAt = 0;
		this.#lastTs = 0;
		this.#raf = requestAnimationFrame(this.#tick);
	}

	pause(): void {
		this.#playing = false;
		cancelAnimationFrame(this.#raf);
		this.#raf = 0;
	}

	#tick = (ts: number): void => {
		if (!this.#playing) return;
		this.#raf = requestAnimationFrame(this.#tick);
		// the display's refresh rate: median of the first 30 gaps (a late frame does not count)
		if (this.#lastTs && this.#gaps.length < 30) {
			this.#gaps.push(ts - this.#lastTs);
			if (this.#gaps.length === 30) {
				const g = [...this.#gaps].sort((a, b) => a - b)[15];
				const hz = 1000 / Math.max(1, g);
				if (hz >= 40) {
					this.#hz = [48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240].find((r) => Math.abs(hz - r) <= 0.04 * r) ?? Math.round(hz);
					this.#emitStats();
				}
			}
		}
		this.#lastTs = ts;
		const refresh = 1000 / this.#hz;
		const period = 1000 / this.fps;
		if (!this.#nextAt || ts - this.#nextAt > 2 * period) this.#nextAt = ts;
		if (ts + refresh / 2 >= this.#nextAt) {
			this.#flip();
			this.#prepare();
			this.#nextAt += period;
		}
	};

	destroy(): void {
		this.#destroyed = true;
		this.pause();
		this.#sender = null;
		this.#renderer = null;
		this.#prepared = null;
		this.canvas.width = this.canvas.height = 0;
		this.#mask.width = this.#mask.height = 0;
	}
}
