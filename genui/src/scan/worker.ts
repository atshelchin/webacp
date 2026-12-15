// Lumen Code receiver in a dedicated Worker: camera frames → Scanner → SafeReceiver.
// Not imported by the app: src/scan/build-worker.ts bundles it (with the vendored core)
// into worker.gen.js, a self-contained classic script the app loads as a same-origin asset.
//
// in:  { type: 'frame', id, bitmap?: ImageBitmap, image?: { width, height, data: ArrayBuffer },
//        region: { x, y, kx, ky } }                       a crop of the camera frame, scaled by kx/ky
//      { type: 'reset', maxBytes }                         a fresh reception with this limit
// out: { type: 'result', id, ok, reason?, ms, cellPx?, corners?, cwOk, cwTotal, added, seq?,
//        progress?: { state, name, size, received, needed }, failed?: 'checksum',
//        file?: { name, bytes, text? } }
import { SafeReceiver, decodeText, sanitizeName } from '../lumen/index.ts';
import { Scanner } from '../lumen/scan.js';

interface Scope {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	onmessage: ((e: MessageEvent) => void) | null;
}
const scope = self as unknown as Scope;

/** How long a frame key (seq, X, Y, mode, n, nsym) names one frame (PROTOCOL §11.5). */
const FRAME_KEY_MS = 1000;

let scanner = new Scanner();
let rx = new SafeReceiver();
let done = false;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
/** Codewords already decoded per recent frame key: the scanner skips them on a repeat capture. */
const decoded = new Map<string, { first: number; idx: Set<number> }>();

function pixels(msg: { bitmap?: ImageBitmap; image?: { width: number; height: number; data: ArrayBuffer } }) {
	if (msg.image) return { width: msg.image.width, height: msg.image.height, data: new Uint8ClampedArray(msg.image.data) };
	const bmp = msg.bitmap!;
	const { width, height } = bmp;
	if (!canvas || canvas.width < width || canvas.height < height) {
		canvas = new OffscreenCanvas(Math.max(width, canvas?.width ?? 0), Math.max(height, canvas?.height ?? 0));
		ctx = canvas.getContext('2d', { willReadFrequently: true });
	}
	ctx!.drawImage(bmp, 0, 0);
	bmp.close();
	return ctx!.getImageData(0, 0, width, height);
}

async function frame(msg: { id: number; bitmap?: ImageBitmap; image?: { width: number; height: number; data: ArrayBuffer }; region: { x: number; y: number; kx: number; ky: number } }) {
	const img = pixels(msg);
	const now = performance.now();
	for (const [k, e] of decoded) if (now - e.first > FRAME_KEY_MS) decoded.delete(k);
	const skip: Record<string, number[]> = {};
	for (const [k, e] of decoded) skip[k] = [...e.idx];
	const t0 = performance.now();
	const res = scanner.scan(img, { skip });
	const ms = performance.now() - t0;
	const out: Record<string, unknown> = { type: 'result', id: msg.id, ok: res.ok, ms, cwOk: 0, cwTotal: 0, added: 0 };
	if (!res.ok) {
		out.reason = res.reason;
		return scope.postMessage(out);
	}
	const { x, y, kx, ky } = msg.region;
	out.cellPx = res.stats.cellPx / ((kx + ky) / 2);
	out.corners = res.stats.corners.map(([cx, cy]) => [cx / kx + x, cy / ky + y]);
	out.cwOk = res.stats.cwOk;
	out.cwTotal = res.stats.cwTotal;
	out.skipped = !!res.skipped;
	if (!res.headerReused) out.seq = res.header.seq;
	let entry = res.frameKey ? decoded.get(res.frameKey) : undefined;
	if (res.frameKey && !entry) decoded.set(res.frameKey, (entry = { first: now, idx: new Set() }));
	let added = 0;
	for (const cw of res.codewords) {
		if (!cw.ok || !cw.bytes) continue;
		entry?.idx.add(cw.index);
		const action = await rx.push(cw.bytes);
		if (action === 'add' || action === 'accept' || action === 'keep') added++;
	}
	out.added = added;
	const p = rx.progress();
	if (p) out.progress = { state: p.state, name: p.name === null ? null : sanitizeName(p.name), size: p.size, received: p.received, needed: p.needed };
	if (added && !done) {
		const fin = await rx.tryFinish();
		if (fin && 'bytes' in fin) {
			done = true;
			out.file = { name: fin.name, bytes: fin.bytes, text: decodeText(fin.bytes) };
			return scope.postMessage(out, [fin.bytes.buffer as ArrayBuffer]);
		}
		if (fin && 'error' in fin) out.failed = fin.error;
	}
	scope.postMessage(out);
}

scope.onmessage = (e: MessageEvent) => {
	const msg = e.data;
	if (msg?.type === 'reset') {
		scanner = new Scanner();
		rx = new SafeReceiver({ maxBytes: msg.maxBytes });
		decoded.clear();
		done = false;
		return;
	}
	if (msg?.type !== 'frame') return;
	frame(msg).catch((err) => {
		msg.bitmap?.close?.();
		scope.postMessage({ type: 'result', id: msg.id, ok: false, reason: 'error', error: String(err), ms: 0, cwOk: 0, cwTotal: 0, added: 0 });
	});
};
