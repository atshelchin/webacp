// Silero VAD v5 (MIT, github.com/snakers4/silero-vad), its 16 kHz branch, written out by hand:
// no ONNX runtime, no WebAssembly (the app's CSP allows neither). The weights come from
// tools/silero/export.py (silero-16k.bin, float16); tests/silero.test.ts checks this against the
// ONNX model's own output, chunk by chunk, and times it.
//
// One step takes 512 new samples at 16 kHz (32 ms) and the 64 before them:
//   reflect-pad 64 → STFT (periodic Hann, 256, hop 128: 4 frames × 129 magnitudes, by FFT)
//   → 4 convolutions (129→128 →64 /2 →64 /2 →128, k 3, ReLU) → LSTM cell (128)
//   → ReLU → 1×1 convolution → sigmoid: the chance the chunk is speech.
// ~0.4 M multiply-adds a step.

export const SILERO_RATE = 16_000;
export const SILERO_CHUNK = 512;
const CONTEXT = 64;
const N = 256;
const BINS = 129;
const FRAMES = 4;
const HIDDEN = 128;

/** The float16 weights file → float32 values (checks its header and length). */
export function decodeSileroWeights(buffer: ArrayBuffer): Float32Array {
	const view = new DataView(buffer);
	if (buffer.byteLength < 8 || view.getUint32(0, false) !== 0x53564144) throw new Error('not a Silero VAD weights file');
	const count = view.getUint32(4, true);
	if (buffer.byteLength !== 8 + count * 2) throw new Error('the Silero VAD weights file is cut short');
	const out = new Float32Array(count);
	for (let i = 0; i < count; i++) out[i] = half(view.getUint16(8 + i * 2, true));
	return out;
}

function half(h: number): number {
	const sign = h & 0x8000 ? -1 : 1;
	const exp = (h >> 10) & 0x1f;
	const frac = h & 0x3ff;
	if (exp === 0) return sign * frac * 2 ** -24;
	if (exp === 31) return frac ? NaN : sign * Infinity;
	return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

/** The shapes, in the file's order. */
const SHAPES = {
	w0: 128 * BINS * 3,
	b0: 128,
	w1: 64 * 128 * 3,
	b1: 64,
	w2: 64 * 64 * 3,
	b2: 64,
	w3: 128 * 64 * 3,
	b3: 128,
	wih: 4 * HIDDEN * HIDDEN,
	whh: 4 * HIDDEN * HIDDEN,
	bias: 4 * HIDDEN,
	wout: HIDDEN,
	bout: 1,
} as const;
export const SILERO_VALUES = Object.values(SHAPES).reduce((a, b) => a + b, 0);

type Weights = { -readonly [K in keyof typeof SHAPES]: Float32Array };

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** One stream of audio through the model (it carries state from chunk to chunk). */
export class Silero {
	#w: Weights;
	#context = new Float32Array(CONTEXT);
	#h = new Float32Array(HIDDEN);
	#c = new Float32Array(HIDDEN);
	// Scratch, made once.
	#x = new Float32Array(CONTEXT + SILERO_CHUNK + 64);
	#mag = new Float32Array(BINS * FRAMES); // [bin][frame]
	#e0 = new Float32Array(128 * FRAMES);
	#e1 = new Float32Array(64 * 2);
	#e2 = new Float32Array(64);
	#e3 = new Float32Array(128);
	#gates = new Float32Array(4 * HIDDEN);
	#re = new Float32Array(N);
	#im = new Float32Array(N);
	#window = new Float32Array(N);
	#cos = new Float32Array(N / 2);
	#sin = new Float32Array(N / 2);
	#rev = new Uint16Array(N);
	// enc3 sees one frame with zero padding around it: only its middle tap counts.
	#w3mid = new Float32Array(128 * 64);

	constructor(values: Float32Array) {
		if (values.length !== SILERO_VALUES) throw new Error(`Silero VAD: ${values.length} weights, expected ${SILERO_VALUES}`);
		const w = {} as Weights;
		let at = 0;
		for (const [name, size] of Object.entries(SHAPES) as [keyof typeof SHAPES, number][]) {
			w[name] = values.subarray(at, at + size);
			at += size;
		}
		this.#w = w;
		for (let o = 0; o < 128; o++) for (let c = 0; c < 64; c++) this.#w3mid[o * 64 + c] = w.w3[(o * 64 + c) * 3 + 1]!;
		for (let n = 0; n < N; n++) this.#window[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N);
		for (let k = 0; k < N / 2; k++) {
			this.#cos[k] = Math.cos((2 * Math.PI * k) / N);
			this.#sin[k] = -Math.sin((2 * Math.PI * k) / N);
		}
		for (let i = 0; i < N; i++) {
			let r = 0;
			for (let b = 0, v = i; b < 8; b++, v >>= 1) r = (r << 1) | (v & 1);
			this.#rev[i] = r;
		}
	}

	/** A new stream: no context, no memory. */
	reset() {
		this.#context.fill(0);
		this.#h.fill(0);
		this.#c.fill(0);
	}

	/** The next 512 samples at 16 kHz (−1…1) → the chance they are speech (0–1). */
	process(chunk: ArrayLike<number>): number {
		const x = this.#x;
		x.set(this.#context, 0);
		for (let i = 0; i < SILERO_CHUNK; i++) x[CONTEXT + i] = chunk[i]!;
		const n = CONTEXT + SILERO_CHUNK;
		for (let j = 0; j < 64; j++) x[n + j] = x[n - 2 - j]!; // reflect
		for (let i = 0; i < CONTEXT; i++) this.#context[i] = chunk[SILERO_CHUNK - CONTEXT + i]!;
		this.#stft(x);
		const w = this.#w;
		conv(this.#mag, BINS, FRAMES, w.w0, w.b0, 128, 1, this.#e0, FRAMES);
		conv(this.#e0, 128, FRAMES, w.w1, w.b1, 64, 2, this.#e1, 2);
		conv(this.#e1, 64, 2, w.w2, w.b2, 64, 2, this.#e2, 1);
		// enc3: one frame in, one out.
		const e2 = this.#e2;
		const e3 = this.#e3;
		const w3 = this.#w3mid;
		for (let o = 0; o < 128; o++) {
			let s = w.b3[o]!;
			const row = o * 64;
			for (let c = 0; c < 64; c++) s += w3[row + c]! * e2[c]!;
			e3[o] = s > 0 ? s : 0;
		}
		return this.#lstm(e3);
	}

	/** 4 frames of |FFT| of the Hann-windowed signal: [bin][frame]. */
	#stft(x: Float32Array) {
		const re = this.#re;
		const im = this.#im;
		const rev = this.#rev;
		const win = this.#window;
		const cos = this.#cos;
		const sin = this.#sin;
		for (let t = 0; t < FRAMES; t++) {
			const start = t * 128;
			for (let i = 0; i < N; i++) {
				const j = rev[i]!;
				re[j] = x[start + i]! * win[i]!;
				im[j] = 0;
			}
			for (let size = 2; size <= N; size <<= 1) {
				const halfSize = size >> 1;
				const step = N / size;
				for (let i = 0; i < N; i += size) {
					for (let k = 0; k < halfSize; k++) {
						const tw = k * step;
						const a = i + k;
						const b = a + halfSize;
						const tr = re[b]! * cos[tw]! - im[b]! * sin[tw]!;
						const ti = re[b]! * sin[tw]! + im[b]! * cos[tw]!;
						re[b] = re[a]! - tr;
						im[b] = im[a]! - ti;
						re[a] = re[a]! + tr;
						im[a] = im[a]! + ti;
					}
				}
			}
			for (let f = 0; f < BINS; f++) this.#mag[f * FRAMES + t] = Math.sqrt(re[f]! * re[f]! + im[f]! * im[f]!);
		}
	}

	#lstm(x: Float32Array): number {
		const w = this.#w;
		const g = this.#gates;
		const h = this.#h;
		const c = this.#c;
		const wih = w.wih;
		const whh = w.whh;
		for (let r = 0; r < 4 * HIDDEN; r++) {
			let s = w.bias[r]!;
			const row = r * HIDDEN;
			for (let j = 0; j < HIDDEN; j++) s += wih[row + j]! * x[j]! + whh[row + j]! * h[j]!;
			g[r] = s;
		}
		let out = w.bout[0]!;
		for (let j = 0; j < HIDDEN; j++) {
			const i = sigmoid(g[j]!);
			const f = sigmoid(g[HIDDEN + j]!);
			const cand = Math.tanh(g[2 * HIDDEN + j]!);
			const o = sigmoid(g[3 * HIDDEN + j]!);
			const cell = f * c[j]! + i * cand;
			c[j] = cell;
			const hj = o * Math.tanh(cell);
			h[j] = hj;
			if (hj > 0) out += w.wout[j]! * hj;
		}
		return sigmoid(out);
	}
}

/**
 * A 1-D convolution, kernel 3, padding 1, then ReLU: input [cin][tin] → output [cout][tout].
 * Weights [cout][cin][3].
 */
function conv(input: Float32Array, cin: number, tin: number, w: Float32Array, b: Float32Array, cout: number, stride: number, out: Float32Array, tout: number) {
	for (let o = 0; o < cout; o++) {
		for (let t = 0; t < tout; t++) {
			let s = b[o]!;
			const centre = t * stride;
			for (let c = 0; c < cin; c++) {
				const wi = (o * cin + c) * 3;
				const ii = c * tin;
				if (centre - 1 >= 0) s += w[wi]! * input[ii + centre - 1]!;
				s += w[wi + 1]! * input[ii + centre]!;
				if (centre + 1 < tin) s += w[wi + 2]! * input[ii + centre + 1]!;
			}
			out[o * tout + t] = s > 0 ? s : 0;
		}
	}
}
