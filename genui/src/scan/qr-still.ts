// Reading a QR code from a still picture (a photo or a screenshot), DOM-free: pixels in,
// validated text out. A short ladder of jsQR attempts, cheapest first, stops at the first
// valid result, within a hard cap on attempts and wall time.
//
// Why the closing steps: a terminal draws a QR code with block glyphs (█ ▀ ▄), and these do
// not tile: the half blocks sit a few pixels off the line box and some columns are a pixel
// short, so every dark area is cut by thin background-coloured seams (e.g. 5 px through a
// 14 px module). jsQR's finder search needs solid 1:1:3:1:1 runs in both directions and finds
// nothing. A morphological closing of the glyph colour (grow the glyphs by r, then shrink them
// back) fills every seam narrower than 2r while keeping modules wider than 2r + 1, so a few
// radii are tried. The glyph colour is the one that is NOT the background: dark on a light
// terminal, light on a dark one.
//
// jsQR 1.4.0 has a wrong alignment-pattern centre for version 23 (74 instead of 78), which made
// clean version-23 codes unreadable; every bundle and `bun test` load it corrected by
// src/scan/jsqr-fix.ts (tests/qr-scan.test.ts checks every level).

export interface Pixels {
	/** RGBA, row-major. */
	data: Uint8ClampedArray;
	width: number;
	height: number;
}

export interface Gray {
	data: Uint8Array;
	width: number;
	height: number;
}

export interface Point {
	x: number;
	y: number;
}

/** The part of jsQR's result read here. */
export interface JsQrResult {
	data: string;
	binaryData: number[];
	version: number;
	location: { topLeftCorner: Point; topRightCorner: Point; bottomRightCorner: Point; bottomLeftCorner: Point };
}
export type JsQr = (data: Uint8ClampedArray, width: number, height: number, options?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' }) => JsQrResult | null;

// ---- validation -------------------------------------------------------------------------

/** The text when it is worth reporting: not empty, not only whitespace / control / format characters. */
export function acceptText(text: unknown): string | null {
	if (typeof text !== 'string' || !text) return null;
	return /[^\s\p{Cc}\p{Cf}]/u.test(text) ? text : null;
}

/** Whether four corners (in order around the code) make a plausible quadrilateral: finite,
 * convex, not collapsed to a line or a point, and no side under a quarter of the longest. */
export function plausibleCorners(corners: readonly Point[]): boolean {
	if (corners.length !== 4 || !corners.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))) return false;
	let area = 0;
	let sign = 0;
	const sides: number[] = [];
	for (let i = 0; i < 4; i++) {
		const a = corners[i];
		const b = corners[(i + 1) % 4];
		const c = corners[(i + 2) % 4];
		area += a.x * b.y - b.x * a.y;
		sides.push(Math.hypot(b.x - a.x, b.y - a.y));
		const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
		if (cross === 0) return false;
		if (sign && Math.sign(cross) !== sign) return false;
		sign = Math.sign(cross);
	}
	const longest = Math.max(...sides);
	// 21 modules (version 1) at no less than about one pixel each
	return Math.abs(area) / 2 >= 21 * 21 && Math.min(...sides) >= longest / 4;
}

const utf8 = new TextDecoder();

/** The text of a jsQR result when it passes both checks, else null. */
export function jsqrText(r: JsQrResult | null): string | null {
	if (!r) return null;
	const l = r.location;
	if (!l || !plausibleCorners([l.topLeftCorner, l.topRightCorner, l.bottomRightCorner, l.bottomLeftCorner])) return null;
	return acceptText(r.data || (r.binaryData?.length ? utf8.decode(Uint8Array.from(r.binaryData)) : ''));
}

/** The text of a BarcodeDetector result when it passes both checks (corners when it has them). */
export function nativeText(r: { rawValue?: unknown; cornerPoints?: readonly Point[] } | undefined): string | null {
	if (!r) return null;
	if (r.cornerPoints?.length && !plausibleCorners(r.cornerPoints)) return null;
	return acceptText(r.rawValue);
}

// ---- pixels -------------------------------------------------------------------------------

/** Luma (BT.601 weights, integer). */
export function toGray(px: Pixels): Gray {
	const n = px.width * px.height;
	const out = new Uint8Array(n);
	const d = px.data;
	for (let i = 0, j = 0; i < n; i++, j += 4) out[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
	return { data: out, width: px.width, height: px.height };
}

/** Grey to RGBA (what jsQR reads), into `out` when it is the right size. */
export function toRgba(g: Gray, out?: Uint8ClampedArray): Uint8ClampedArray {
	const n = g.width * g.height;
	const o = out && out.length === n * 4 ? out : new Uint8ClampedArray(n * 4);
	const d = g.data;
	for (let i = 0, j = 0; i < n; i++, j += 4) {
		const v = d[i];
		o[j] = o[j + 1] = o[j + 2] = v;
		o[j + 3] = 255;
	}
	return o;
}

/** Area-average resampling of one axis to `m` samples (only ever shrinks). */
function shrinkAxis(src: Float32Array | Uint8Array, w: number, h: number, m: number, horizontal: boolean): Float32Array {
	const n = horizontal ? w : h;
	const lines = horizontal ? h : w;
	const step = horizontal ? 1 : w;
	const lineStep = horizontal ? w : 1;
	const outW = horizontal ? m : w;
	const out = new Float32Array(horizontal ? m * h : w * m);
	const k = n / m;
	for (let l = 0; l < lines; l++) {
		const base = l * lineStep;
		for (let i = 0; i < m; i++) {
			const a = i * k;
			const b = a + k;
			let s = 0;
			for (let p = Math.floor(a); p < b && p < n; p++) {
				const cover = Math.min(b, p + 1) - Math.max(a, p);
				s += src[base + p * step] * cover;
			}
			out[horizontal ? l * outW + i : i * outW + l] = s / k;
		}
	}
	return out;
}

/** The picture scaled down (area average) so its long side is at most `maxSide`. */
export function shrink(g: Gray, maxSide: number): Gray {
	const k = Math.min(1, maxSide / Math.max(g.width, g.height));
	if (k >= 1) return g;
	const w = Math.max(1, Math.round(g.width * k));
	const h = Math.max(1, Math.round(g.height * k));
	const rows = shrinkAxis(g.data, g.width, g.height, w, true);
	const both = shrinkAxis(rows, w, g.height, h, false);
	const out = new Uint8Array(w * h);
	for (let i = 0; i < out.length; i++) out[i] = both[i] + 0.5;
	return { data: out, width: w, height: h };
}

/** 1-D running min or max over a window of 2r + 1 along every row or column (van Herk /
 * Gil-Werman: about three comparisons per pixel whatever r is). Outside the picture counts
 * as neutral. */
function runFilter(src: Uint8Array, dst: Uint8Array, w: number, h: number, r: number, vertical: boolean, min: boolean): void {
	const n = vertical ? h : w;
	const lines = vertical ? w : h;
	const step = vertical ? w : 1;
	const lineStep = vertical ? 1 : w;
	const k = 2 * r + 1;
	const len = n + 2 * r;
	const padded = Math.ceil(len / k) * k;
	const line = new Uint8Array(padded);
	const g = new Uint8Array(padded);
	const hh = new Uint8Array(padded);
	const neutral = min ? 255 : 0;
	for (let l = 0; l < lines; l++) {
		const base = l * lineStep;
		line.fill(neutral);
		for (let i = 0; i < n; i++) line[i + r] = src[base + i * step];
		for (let b = 0; b < padded; b += k) {
			g[b] = line[b];
			for (let i = b + 1; i < b + k; i++) g[i] = min ? (line[i] < g[i - 1] ? line[i] : g[i - 1]) : line[i] > g[i - 1] ? line[i] : g[i - 1];
			const e = b + k - 1;
			hh[e] = line[e];
			for (let i = e - 1; i >= b; i--) hh[i] = min ? (line[i] < hh[i + 1] ? line[i] : hh[i + 1]) : line[i] > hh[i + 1] ? line[i] : hh[i + 1];
		}
		// output i covers line[i .. i + 2r] (= the input around i, as line is shifted by r)
		for (let i = 0; i < n; i++) {
			const a = hh[i];
			const b = g[i + 2 * r];
			dst[base + i * step] = min ? (a < b ? a : b) : a > b ? a : b;
		}
	}
}

/** Closing of the glyph colour in both directions with radius r (see the top of the file):
 * dark glyphs: min then max; light glyphs: max then min. */
export function closeGlyphs(g: Gray, r: number, darkGlyphs: boolean): Gray {
	const { width: w, height: h } = g;
	if (r < 1) return g;
	const a = new Uint8Array(w * h);
	const b = new Uint8Array(w * h);
	runFilter(g.data, a, w, h, r, true, darkGlyphs);
	runFilter(a, b, w, h, r, false, darkGlyphs);
	runFilter(b, a, w, h, r, true, !darkGlyphs);
	runFilter(a, b, w, h, r, false, !darkGlyphs);
	return { data: b, width: w, height: h };
}

/** Whether marks on this picture are darker than its background (the median luma is light). */
export function darkOnLight(g: Gray): boolean {
	const hist = new Uint32Array(256);
	const d = g.data;
	const stride = d.length > 1 << 20 ? 4 : 1;
	let n = 0;
	for (let i = 0; i < d.length; i += stride, n++) hist[d[i]]++;
	let acc = 0;
	for (let v = 0; v < 256; v++) if ((acc += hist[v]) * 2 >= n) return v >= 128;
	return true;
}

// ---- the ladder ---------------------------------------------------------------------------

/** Long side of the main working picture: a 12 MP photo shrinks to about 1600 × 1200 (2 MP);
 * a code a tenth of the photo wide keeps ~3 px per module up to version 10. Screenshots up
 * to this size are read at their own resolution (an 800 px cap left a small code in a
 * 1390 px screenshot with too few pixels per module once its seams were closed). */
export const STILL_MAX_SIDE = 1600;
/** Long side of the second, coarser picture: averaging makes a large blurred or noisy code
 * (a phone photo) cleaner, and every attempt there costs a quarter. Only made when the fine
 * picture is at least 1.25 times larger. */
export const STILL_COARSE_SIDE = 800;

export interface StillStep {
	scale: 'fine' | 'coarse';
	/** Closing radius in working pixels (0: the picture as it is). */
	r: number;
	/** Close the other colour than the one the background suggests. */
	flip?: boolean;
}

/**
 * The attempts, cheapest and most likely first. The coarse picture as it is comes first: a
 * quarter of the cost, and it reads most photos (on a noisy one, jsQR at the fine scale can
 * take seconds, which the budget would then refuse to every later step). Then the fine
 * picture (small codes). Seams of 3–6 px around 12–14 px modules (a 1× terminal screenshot)
 * need r = 3 at the fine scale (r = 2 at the coarse one); r = 2 also covers thin seams,
 * r = 4 / 6 wider ones (a close photo), r = 1 small modules. Each radius r fills seams up to
 * 2r and keeps light modules from 2r + 1, so too large a radius merges modules: hence
 * several. The other polarity last, for a terminal whose background the median misjudged.
 */
export const STILL_LADDER: readonly StillStep[] = [
	{ scale: 'coarse', r: 0 },
	{ scale: 'fine', r: 0 },
	{ scale: 'fine', r: 3 },
	{ scale: 'coarse', r: 2 },
	{ scale: 'fine', r: 2 },
	{ scale: 'fine', r: 4 },
	{ scale: 'coarse', r: 3 },
	{ scale: 'coarse', r: 1 },
	{ scale: 'fine', r: 6 },
	{ scale: 'fine', r: 3, flip: true },
	{ scale: 'fine', r: 1 },
];

export interface StillOptions {
	/** Hard cap on wall time (ms, default 1500): an attempt starts only when its estimated cost
	 * (from the ones before) still fits. jsQR itself cannot be interrupted. */
	budgetMs?: number;
	/** Hard cap on jsQR attempts (default 10). */
	maxAttempts?: number;
	/** Called between attempts (e.g. to yield to the page); its time counts. */
	pause?: () => Promise<void>;
	/** Stop early (e.g. the dialog closed). */
	signal?: AbortSignal;
}

export interface StillResult {
	text: string;
	/** Which attempt read it, e.g. "r0@1390" (as it is) or "r3@1390" (closed, radius 3). */
	step: string;
	attempts: number;
	ms: number;
}

const isRgba = (px: Pixels | Gray): px is Pixels => px.data instanceof Uint8ClampedArray;

/** Reads a QR code from a still picture: RGBA (e.g. ImageData) or grey. Null when none is
 * found within the caps. Pictures larger than STILL_MAX_SIDE are scaled down first. */
export async function readStill(px: Pixels | Gray, jsqr: JsQr, options: StillOptions = {}): Promise<StillResult | null> {
	const t0 = performance.now();
	const budget = options.budgetMs ?? 1500;
	const maxAttempts = options.maxAttempts ?? 10;
	if (!px.width || !px.height) return null;
	const native = Math.max(px.width, px.height) <= STILL_MAX_SIDE;
	let fine: Gray | null = null;
	let coarse: Gray | null = null;
	let glyphsDark: boolean | null = null;
	const getFine = () => (fine ??= shrink(isRgba(px) ? toGray(px) : px, STILL_MAX_SIDE));
	const getCoarse = () => (coarse ??= shrink(getFine(), STILL_COARSE_SIDE));
	const fineSize = native ? px : getFine();
	const longFine = Math.max(fineSize.width, fineSize.height);
	const hasCoarse = longFine >= STILL_COARSE_SIDE * 1.25;
	const coarseK = Math.min(1, STILL_COARSE_SIDE / longFine);
	const pixelsOf = (s: StillStep) => (s.scale === 'fine' ? fineSize.width * fineSize.height : fineSize.width * fineSize.height * coarseK * coarseK);
	// worst cost seen per pixel, for jsQR and for a closing
	let readPerPx = 0;
	let closePerPx = 0;
	let attempts = 0;
	let rgba: Uint8ClampedArray | undefined;
	for (const s of STILL_LADDER) {
		if (attempts >= maxAttempts || options.signal?.aborted) break;
		if (s.scale === 'coarse' && !hasCoarse) continue;
		const n = pixelsOf(s);
		const estimate = n * (readPerPx + (s.r ? closePerPx : 0));
		if (attempts && performance.now() - t0 + estimate > budget) continue;
		if (attempts && options.pause) {
			await options.pause();
			if (options.signal?.aborted) break;
			if (performance.now() - t0 + estimate > budget) continue;
		}
		let data: Uint8ClampedArray;
		let w: number;
		let h: number;
		if (s.scale === 'fine' && !s.r && native && isRgba(px)) ({ data, width: w, height: h } = px);
		else {
			let g = s.scale === 'fine' ? getFine() : getCoarse();
			if (s.r) {
				const tc = performance.now();
				glyphsDark ??= darkOnLight(getFine());
				g = closeGlyphs(g, s.r, s.flip ? !glyphsDark : glyphsDark);
				closePerPx = Math.max(closePerPx, (performance.now() - tc) / n);
			}
			rgba = toRgba(g, rgba);
			({ width: w, height: h } = g);
			data = rgba;
		}
		attempts++;
		const tr = performance.now();
		const text = jsqrText(jsqr(data, w, h, { inversionAttempts: 'attemptBoth' }));
		readPerPx = Math.max(readPerPx, (performance.now() - tr) / n);
		if (text !== null) return { text, step: `r${s.r}${s.flip ? ' flipped' : ''}@${Math.max(w, h)}`, attempts, ms: performance.now() - t0 };
	}
	return null;
}

/** Long side of the camera frame the occasional closed attempt starts from (a 720p camera:
 * as it is; the browser's own downscaling of a frame to 800 px leaves the seams in a state
 * no radius closes, so smaller sizes are made here, by area average). */
export const LIVE_CLOSED_SIDE = 1280;
/** The live camera's closed attempts in turn, as (long side, radius). A radius works only
 * between half the seam and half the module, and the distance to the screen is unknown, so
 * each attempt takes the next pair: about 25–50 ms each. */
export const LIVE_CLOSED: readonly { side: number; r: number }[] = [
	{ side: 800, r: 2 },
	{ side: 1280, r: 3 },
	{ side: 800, r: 1 },
	{ side: 1280, r: 2 },
	{ side: 800, r: 3 },
	{ side: 1280, r: 4 },
];

/** The live camera's occasional extra attempt number `turn`: the frame (RGBA, long side at
 * most LIVE_CLOSED_SIDE) scaled and closed per LIVE_CLOSED, in the glyph colour its
 * background suggests, as RGBA for jsQR. */
export function closedFrame(px: Pixels, turn: number): Pixels {
	const { side, r } = LIVE_CLOSED[turn % LIVE_CLOSED.length];
	const g = shrink(toGray(px), side);
	const c = closeGlyphs(g, r, darkOnLight(g));
	return { data: toRgba(c), width: c.width, height: c.height };
}
