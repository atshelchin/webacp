// QR detection. Camera frames: the browser's BarcodeDetector when it reads qr_code, otherwise
// jsQR (loaded on demand) on a frame scaled down to at most 800 px; every few failed frames
// one extra jsQR attempt on the frame with its glyph seams closed (a code on a terminal, see
// qr-still.ts), whichever detector reads the frames. Photos: the native detector, then the still-picture ladder of qr-still.ts.
// Every result is validated (non-empty text, a plausible outline) before it counts.
import { type JsQr, LIVE_CLOSED_SIDE, closedFrame, jsqrText, nativeText, readStill } from './qr-still.ts';

export type QrSource = HTMLVideoElement | HTMLCanvasElement | ImageBitmap;

export interface QrDetector {
	readonly native: boolean;
	/** A camera frame: the decoded text, or null. `w`/`h`: the source's pixel size. */
	detect(source: QrSource, w: number, h: number, maxSide?: number): Promise<string | null>;
	/** A still picture (a photo, a screenshot): the decoded text, or null. Takes up to about
	 * 1.5 s and yields to the page between attempts. */
	readPhoto(source: ImageBitmap, options?: { signal?: AbortSignal }): Promise<string | null>;
}

interface NativeDetector {
	detect(source: unknown): Promise<{ rawValue: string; cornerPoints?: { x: number; y: number }[] }[]>;
}
type NativeDetectorClass = { new (o: { formats: string[] }): NativeDetector; getSupportedFormats(): Promise<string[]> };

async function nativeDetector(): Promise<NativeDetector | null> {
	const BD = (globalThis as unknown as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
	if (!BD) return null;
	try {
		if (!(await BD.getSupportedFormats()).includes('qr_code')) return null;
		return new BD({ formats: ['qr_code'] });
	} catch {
		return null;
	}
}

/** One failed camera frame in this many also gets a seam-closed attempt (see LIVE_CLOSED:
 * 25–50 ms, so at most one extra pass a second). */
export const CLOSED_EVERY = 4;
/** Total time for a photo (the native detector included). */
const PHOTO_BUDGET_MS = 1500;
/** Long side a photo is drawn at for the ladder (see STILL_MAX_SIDE). */
const PHOTO_SIDE = 1600;

const pause = () => new Promise<void>((r) => setTimeout(r, 0));

let jsqrModule: Promise<JsQr> | null = null;
const loadJsqr = () => (jsqrModule ??= import('jsqr').then((m) => m.default as unknown as JsQr));

function pixelsOf(source: CanvasImageSource, w: number, h: number, maxSide: number, reuse?: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D }) {
	const k = Math.min(1, maxSide / Math.max(w, h));
	const dw = Math.max(1, Math.round(w * k));
	const dh = Math.max(1, Math.round(h * k));
	const canvas = reuse?.canvas ?? document.createElement('canvas');
	const ctx = reuse?.ctx ?? canvas.getContext('2d', { willReadFrequently: true });
	if (!ctx) return null;
	if (canvas.width !== dw || canvas.height !== dh) (canvas.width = dw), (canvas.height = dh);
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(source, 0, 0, dw, dh);
	return ctx.getImageData(0, 0, dw, dh);
}

/** `native: false` forces jsQR (tests). */
export async function createQrDetector(options: { native?: boolean } = {}): Promise<QrDetector> {
	const bd = options.native === false ? null : await nativeDetector();
	const jsqr = bd ? null : await loadJsqr();
	type Reuse = { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D };
	const canvases: { frame?: Reuse; closed?: Reuse } = {};
	let failures = 0;
	let closedTurn = 0;

	function frame(source: QrSource, w: number, h: number, maxSide: number, which: 'frame' | 'closed' = 'frame') {
		let reuse = canvases[which];
		if (!reuse) {
			const canvas = document.createElement('canvas');
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			if (!ctx) return null;
			reuse = canvases[which] = { canvas, ctx };
		}
		return pixelsOf(source, w, h, maxSide, reuse);
	}

	async function nativeRead(source: unknown): Promise<string | null> {
		try {
			for (const r of await bd!.detect(source)) {
				const text = nativeText(r);
				if (text !== null) return text;
			}
		} catch {
			// unreadable source: no result
		}
		return null;
	}

	/** After a failed frame: every CLOSED_EVERY-th time, the frame with its seams closed. */
	async function closedAttempt(source: QrSource, w: number, h: number): Promise<string | null> {
		if (++failures % CLOSED_EVERY) return null;
		const decode = jsqr ?? (await loadJsqr().catch(() => null));
		const img = frame(source, w, h, LIVE_CLOSED_SIDE, 'closed');
		if (!decode || !img) return null;
		const c = closedFrame(img, closedTurn++);
		return jsqrText(decode(c.data, c.width, c.height, { inversionAttempts: 'attemptBoth' }));
	}

	return {
		native: !!bd,
		async detect(source, w, h, maxSide = 800) {
			if (!w || !h) return null;
			let text: string | null;
			if (bd) text = await nativeRead(source);
			else {
				const img = frame(source, w, h, maxSide);
				if (!img) return null;
				text = jsqrText(jsqr!(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' }));
			}
			if (text !== null) return (failures = 0), text;
			return closedAttempt(source, w, h);
		},
		async readPhoto(source, { signal } = {}) {
			const t0 = performance.now();
			if (bd) {
				const text = await nativeRead(source);
				if (text !== null || signal?.aborted) return text;
			}
			const decode = jsqr ?? (await loadJsqr());
			await pause();
			const img = pixelsOf(source, source.width, source.height, PHOTO_SIDE);
			if (!img || signal?.aborted) return null;
			const budgetMs = Math.max(300, PHOTO_BUDGET_MS - (performance.now() - t0));
			const r = await readStill(img, decode, { budgetMs, pause, signal });
			return r?.text ?? null;
		},
	};
}
