// Synthetic pictures for the QR still-image reader (tests/qr-scan.test.ts, tests/browser-codes.ts):
// a QR code as a terminal prints it with half-block glyphs, and plain / degraded codes.
// Everything is generated from our own encoder: no stored screenshots.
import { type QrEcc, encodeQr } from '../src/scan/qr.ts';
import type { Pixels } from '../src/scan/qr-still.ts';

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A code of exactly `version` holding `text` (padded with spaces if the text is shorter). */
export function qrOf(text: string, version: number, ecc: QrEcc = 'M') {
	return encodeQr(text, { ecc, minVersion: version, maxVersion: version });
}

class Canvas {
	data: Uint8ClampedArray;
	constructor(
		public width: number,
		public height: number,
		bg: number,
	) {
		this.data = new Uint8ClampedArray(width * height * 4);
		this.fill(0, 0, width, height, bg);
	}
	fill(x0: number, y0: number, w: number, h: number, v: number): void {
		const x1 = Math.min(this.width, Math.round(x0 + w));
		const y1 = Math.min(this.height, Math.round(y0 + h));
		for (let y = Math.max(0, Math.round(y0)); y < y1; y++)
			for (let x = Math.max(0, Math.round(x0)); x < x1; x++) {
				const i = (y * this.width + x) * 4;
				this.data[i] = this.data[i + 1] = this.data[i + 2] = v;
				this.data[i + 3] = 255;
			}
	}
	pixels(): Pixels {
		return { data: this.data, width: this.width, height: this.height };
	}
}

export interface TerminalOptions {
	text?: string;
	version?: number;
	ecc?: QrEcc;
	/** Module (glyph cell) width and half the line height, in points (default 14 × 12). */
	mw?: number;
	mh?: number;
	/** Light seam at every glyph-row boundary below a half block (default 5 points). */
	seam?: number;
	/** Seam at every third glyph-column boundary (default 1 point). */
	colSeam?: number;
	/** Picture size in points (default 1390 × 884, the reported screenshot). */
	width?: number;
	height?: number;
	/** Light glyphs on a dark terminal (default dark on light). */
	dark?: boolean;
	/** Glyphs mark the LIGHT modules and the quiet zone (a printer made for dark terminals). */
	glyphsForLight?: boolean;
	/** Device pixels per point (2: a retina screenshot). */
	scale?: number;
	seed?: number;
}

/**
 * A terminal window showing a QR code drawn the way `webacp link` draws it in macOS Terminal:
 * one glyph per module column and per two module rows (█ both dark, ▀ top, ▄ bottom). Full
 * blocks fill their line box; half blocks do not: ▀ starts `seam` points below the top of the
 * line and ▄ ends at its bottom, so a light seam cuts every dark run that crosses into a ▀ line.
 * Every third column is `colSeam` points narrow. Lines of unrelated text strokes above, below
 * and to the right, as a shell prompt and the command's output.
 */
export function terminalShot(o: TerminalOptions = {}): Pixels & { version: number; text: string } {
	const k = o.scale ?? 1;
	const mw = (o.mw ?? 14) * k;
	const mh = (o.mh ?? 12) * k;
	const seam = (o.seam ?? 5) * k;
	const colSeam = (o.colSeam ?? 1) * k;
	const text = o.text ?? 'webacp:join?invite=A762epXSIqvTdVB4auDSAg';
	const q = o.version ? qrOf(text, o.version, o.ecc ?? 'L') : encodeQr(text, { ecc: o.ecc ?? 'L' });
	const bg = o.dark ? 30 : 255;
	const ink = o.dark ? 225 : 0;
	const grey = o.dark ? 140 : 150;
	const c = new Canvas(Math.round((o.width ?? 1390) * k), Math.round((o.height ?? 884) * k), bg);
	const random = rng(o.seed ?? 7);
	const lineH = 2 * mh;

	// text: a cell is one module wide and one line high, strokes like a monospace font's
	const textLine = (row: number, col0: number, cols: number, v: number) => {
		for (let i = 0; i < cols; i++) {
			if (random() < 0.15) continue; // a space
			const x = (col0 + i) * mw;
			const y = row * lineH;
			const sw = Math.max(1, Math.round(mw / 7));
			const top = y + lineH * 0.25;
			const bottom = y + lineH * 0.75;
			if (random() < 0.7) c.fill(x + mw * (random() < 0.5 ? 0.25 : 0.6), top, sw, bottom - top, v);
			if (random() < 0.6) c.fill(x + mw * 0.2, top + (bottom - top) * (random() < 0.5 ? 0 : 0.5), mw * 0.6, sw, v);
			if (random() < 0.5) c.fill(x + mw * 0.2, bottom - sw, mw * 0.6, sw, v);
			if (random() < 0.3) c.fill(x + mw * 0.7, top + (bottom - top) * 0.5, sw, (bottom - top) * 0.5, v);
		}
	};
	const cols = Math.floor(c.width / mw);
	textLine(0, 0, 43, ink);
	textLine(1, 0, 19, ink);
	textLine(2, 0, 12, ink);
	textLine(2, cols - 18, 18, ink);
	c.fill(12 * mw, 2 * lineH + lineH * 0.15, mw, lineH * 0.7, ink); // the cursor

	// the code: 5 columns in, 5 lines down (like the screenshot), quiet zone of spaces
	const x0 = 5 * mw;
	const lineY0 = 5;
	const quiet = 2;
	const n = q.size + 2 * quiet;
	const dark = (r: number, cl: number) => {
		const inside = r >= quiet && cl >= quiet && r < q.size + quiet && cl < q.size + quiet;
		const d = inside ? q.modules[(r - quiet) * q.size + (cl - quiet)] === 1 : false;
		return o.glyphsForLight ? !d && r >= 0 && r < n && cl >= 0 && cl < n : d;
	};
	const lines = Math.ceil(n / 2);
	for (let l = 0; l < lines; l++) {
		const y = (lineY0 + l) * lineH;
		for (let cl = 0; cl < n; cl++) {
			const top = dark(2 * l, cl);
			const bottom = dark(2 * l + 1, cl);
			if (!top && !bottom) continue;
			const x = x0 + cl * mw;
			const w = cl % 3 === 2 ? mw - colSeam : mw;
			if (top && bottom) c.fill(x, y, w, lineH, ink);
			else if (top) c.fill(x, y + seam, w, mh + Math.floor(seam / 2) - seam, ink);
			else c.fill(x, y + mh + Math.floor(seam / 2), w, mh - Math.floor(seam / 2), ink);
		}
	}

	// the command's output below and the next prompt
	const below = lineY0 + lines + 3;
	textLine(below, 2, 38, ink);
	textLine(below + 1, 2, 86, grey);
	textLine(below + 3, 2, 51, grey);
	textLine(below + 5, 2, 44, grey);
	return { ...c.pixels(), version: q.version, text };
}

export interface CleanOptions {
	text: string;
	version?: number;
	ecc?: QrEcc;
	/** Pixels per module. */
	module: number;
	width: number;
	height: number;
	/** Centre of the code (default: the picture's centre). */
	cx?: number;
	cy?: number;
	/** Rotation in degrees. */
	rotate?: number;
	/** Box blur radius in pixels (two passes). */
	blur?: number;
	/** Grey levels of dark and light modules and of the surroundings. */
	darkLevel?: number;
	lightLevel?: number;
	surround?: number;
	/** Gaussian-ish noise amplitude and a gradient of lighting across the picture. */
	noise?: number;
	gradient?: number;
	seed?: number;
}

/** A plain code (4-module quiet zone) in a picture, optionally rotated, blurred, dim and noisy:
 * sampled per pixel so rotation needs no canvas. */
export function cleanShot(o: CleanOptions): Pixels & { text: string } {
	const q = o.version ? qrOf(o.text, o.version, o.ecc ?? 'M') : encodeQr(o.text, { ecc: o.ecc ?? 'M' });
	const { width: w, height: h, module: m } = o;
	const cx = o.cx ?? w / 2;
	const cy = o.cy ?? h / 2;
	const a = ((o.rotate ?? 0) * Math.PI) / 180;
	const cos = Math.cos(a);
	const sin = Math.sin(a);
	const half = ((q.size + 8) * m) / 2;
	const dk = o.darkLevel ?? 0;
	const lt = o.lightLevel ?? 255;
	const sur = o.surround ?? 128;
	let g: Float32Array = new Float32Array(w * h);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			// supersample 2×2 for smooth edges
			let s = 0;
			for (const [dx, dy] of [
				[0.25, 0.25],
				[0.75, 0.25],
				[0.25, 0.75],
				[0.75, 0.75],
			]) {
				const px = x + dx - cx;
				const py = y + dy - cy;
				const u = (px * cos + py * sin + half) / m;
				const v = (-px * sin + py * cos + half) / m;
				if (u < 0 || v < 0 || u >= q.size + 8 || v >= q.size + 8) {
					s += sur;
					continue;
				}
				const mx = Math.floor(u) - 4;
				const my = Math.floor(v) - 4;
				const d = mx >= 0 && my >= 0 && mx < q.size && my < q.size && q.modules[my * q.size + mx] === 1;
				s += d ? dk : lt;
			}
			g[y * w + x] = s / 4;
		}
	if (o.blur) {
		for (let pass = 0; pass < 2; pass++) g = boxBlur(g, w, h, o.blur);
	}
	const random = rng(o.seed ?? 3);
	const data = new Uint8ClampedArray(w * h * 4);
	for (let i = 0; i < w * h; i++) {
		const x = i % w;
		const light = o.gradient ? 1 - o.gradient * (x / w) : 1;
		const noise = o.noise ? (random() + random() + random() - 1.5) * o.noise : 0;
		const v = g[i] * light + noise;
		data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v;
		data[i * 4 + 3] = 255;
	}
	return { data, width: w, height: h, text: o.text };
}

function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
	const t = new Float32Array(src.length);
	const out = new Float32Array(src.length);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			let s = 0;
			let n = 0;
			for (let d = -r; d <= r; d++) {
				const xx = x + d;
				if (xx >= 0 && xx < w) (s += src[y * w + xx]), n++;
			}
			t[y * w + x] = s / n;
		}
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			let s = 0;
			let n = 0;
			for (let d = -r; d <= r; d++) {
				const yy = y + d;
				if (yy >= 0 && yy < h) (s += t[yy * w + x]), n++;
			}
			out[y * w + x] = s / n;
		}
	return out;
}

/** Pictures with no QR code in them. */
export function negatives(): { name: string; px: Pixels }[] {
	const out: { name: string; px: Pixels }[] = [];
	// a terminal full of text
	{
		const c = new Canvas(1390, 884, 255);
		const random = rng(11);
		for (let row = 0; row < 31; row++)
			for (let col = 0; col < 99; col++) {
				if (random() < 0.2) continue;
				const x = col * 14;
				const y = row * 28;
				if (random() < 0.7) c.fill(x + (random() < 0.5 ? 3 : 8), y + 7, 2, 14, 0);
				if (random() < 0.6) c.fill(x + 3, y + (random() < 0.5 ? 7 : 14), 8, 2, 0);
				if (random() < 0.5) c.fill(x + 3, y + 19, 8, 2, 0);
				if (random() < 0.15) c.fill(x, y, 14, 28, 0); // block characters too
			}
		out.push({ name: 'text screenshot', px: c.pixels() });
	}
	// noise
	{
		const random = rng(12);
		const c = new Canvas(800, 600, 0);
		for (let i = 0; i < c.data.length; i += 4) c.data[i] = c.data[i + 1] = c.data[i + 2] = random() < 0.5 ? 0 : 255;
		out.push({ name: 'binary noise', px: c.pixels() });
		const d = new Canvas(1024, 768, 0);
		for (let i = 0; i < d.data.length; i += 4) d.data[i] = d.data[i + 1] = d.data[i + 2] = random() * 256;
		out.push({ name: 'grey noise', px: d.pixels() });
		// blocky noise: module-sized random squares (looks like a QR code's data area)
		const e = new Canvas(900, 700, 255);
		for (let y = 100; y < 600; y += 10) for (let x = 200; x < 700; x += 10) if (random() < 0.5) e.fill(x, y, 10, 10, 0);
		out.push({ name: 'random modules', px: e.pixels() });
	}
	// stripes
	{
		const c = new Canvas(1000, 700, 255);
		for (let x = 0; x < 1000; x += 24) c.fill(x, 0, 12, 700, 0);
		out.push({ name: 'vertical stripes', px: c.pixels() });
		const d = new Canvas(1000, 700, 255);
		for (let y = 0; y < 700; y += 14) for (let x = 0; x < 1000; x += 14) if (((x + y) / 14) % 2 === 0) d.fill(x, y, 14, 14, 0);
		out.push({ name: 'checkerboard', px: d.pixels() });
	}
	// a logo of three finder-like squares (but no data), and one alone
	{
		const c = new Canvas(1000, 800, 255);
		const finder = (x: number, y: number, m: number) => {
			c.fill(x, y, 7 * m, 7 * m, 0);
			c.fill(x + m, y + m, 5 * m, 5 * m, 255);
			c.fill(x + 2 * m, y + 2 * m, 3 * m, 3 * m, 0);
		};
		finder(300, 200, 12);
		finder(300 + 22 * 12, 200, 12);
		finder(300, 200 + 22 * 12, 12);
		out.push({ name: 'three finder patterns, no data', px: c.pixels() });
		const d = new Canvas(800, 600, 255);
		for (let i = 0; i < 4; i++) {
			const m = 6 + i * 4;
			const x = 50 + i * 180;
			d.fill(x, 200, 7 * m, 7 * m, 0);
			d.fill(x + m, 200 + m, 5 * m, 5 * m, 255);
			d.fill(x + 2 * m, 200 + 2 * m, 3 * m, 3 * m, 0);
		}
		out.push({ name: 'finder-like logos in a row', px: d.pixels() });
	}
	// blank
	out.push({ name: 'blank white', px: new Canvas(640, 480, 255).pixels() });
	out.push({ name: 'blank black', px: new Canvas(640, 480, 0).pixels() });
	return out;
}
