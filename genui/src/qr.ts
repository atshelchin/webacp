// QR Code Model 2 encoder (ISO/IEC 18004): versions 1–40, error correction L/M/Q/H,
// numeric / alphanumeric / byte (UTF-8) mode as one segment, Reed–Solomon over GF(256)
// (polynomial 0x11D), block interleaving, function patterns, BCH format and version
// information, and the eight masks chosen by the standard penalty score.
// Verified by round trips through jsQR (tests/qr.test.ts).

export type QrEcc = 'L' | 'M' | 'Q' | 'H';

export interface QrOptions {
	/** Error correction level (default 'M'). */
	ecc?: QrEcc;
	/** Smallest version to use (1–40, default 1). */
	minVersion?: number;
	/** Largest version to use (1–40, default 40). */
	maxVersion?: number;
}

export interface QrCode {
	/** Modules per side (17 + 4 × version), without a quiet zone. */
	size: number;
	/** size × size, row-major: 1 = dark, 0 = light. */
	modules: Uint8Array;
	version: number;
	ecc: QrEcc;
	mask: number;
	mode: 'numeric' | 'alphanumeric' | 'byte';
}

// Per level, indexed by version (index 0 unused): EC codewords per block, number of blocks.
const ECC_PER_BLOCK: Record<QrEcc, number[]> = {
	L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
	M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
	Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
	H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};
const BLOCKS: Record<QrEcc, number[]> = {
	L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
	M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
	Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
	H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};
/** Format-information bits of each level (not the order L, M, Q, H). */
const ECC_FORMAT: Record<QrEcc, number> = { L: 1, M: 0, Q: 3, H: 2 };

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

/** Modules available for data and EC codewords (everything but function patterns and format/version information). */
function rawDataModules(version: number): number {
	let n = (16 * version + 128) * version + 64;
	if (version >= 2) {
		const align = Math.floor(version / 7) + 2;
		n -= (25 * align - 10) * align - 55;
		if (version >= 7) n -= 36;
	}
	return n;
}

/** Data codewords of a version at a level. */
export function dataCodewords(version: number, ecc: QrEcc): number {
	return Math.floor(rawDataModules(version) / 8) - ECC_PER_BLOCK[ecc][version] * BLOCKS[ecc][version];
}

/** Centre coordinates of the alignment patterns along one axis. */
function alignmentPositions(version: number): number[] {
	if (version === 1) return [];
	const count = Math.floor(version / 7) + 2;
	const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
	const out = [6];
	for (let pos = version * 4 + 10; out.length < count; pos -= step) out.splice(1, 0, pos);
	return out;
}

// ---- Reed–Solomon over GF(256), polynomial 0x11D, generator roots α^0 … α^(n-1) ----

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
	EXP[i] = x;
	LOG[x] = i;
	x <<= 1;
	if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

const generators = new Map<number, Uint8Array>();
/** Generator polynomial of degree n, highest coefficient first, the leading 1 omitted. */
function generator(n: number): Uint8Array {
	let g = generators.get(n);
	if (g) return g;
	g = new Uint8Array(n);
	g[n - 1] = 1;
	for (let i = 0, root = 1; i < n; i++, root = mul(root, 2)) {
		// g(x) ← g(x) · (x − α^i)
		for (let j = 0; j < n; j++) g[j] = mul(g[j], root) ^ (j + 1 < n ? g[j + 1] : 0);
	}
	generators.set(n, g);
	return g;
}

/** The n EC codewords of `data` (the remainder of data(x) · x^n divided by the generator). */
export function reedSolomon(data: Uint8Array, n: number): Uint8Array {
	const g = generator(n);
	const rem = new Uint8Array(n);
	for (const b of data) {
		const factor = b ^ rem[0];
		rem.copyWithin(0, 1);
		rem[n - 1] = 0;
		for (let j = 0; j < n; j++) rem[j] ^= mul(g[j], factor);
	}
	return rem;
}

// ---- Data encoding ----

class Bits {
	bytes: number[] = [];
	length = 0;
	put(value: number, count: number): void {
		for (let i = count - 1; i >= 0; i--, this.length++) {
			if ((this.length & 7) === 0) this.bytes.push(0);
			if ((value >>> i) & 1) this.bytes[this.length >>> 3] |= 0x80 >>> (this.length & 7);
		}
	}
}

type Segment = { mode: QrCode['mode']; bits: number; count: number; write(b: Bits): void };

function segmentOf(input: string | Uint8Array): Segment {
	if (typeof input === 'string' && /^[0-9]*$/.test(input)) {
		const s = input;
		return {
			mode: 'numeric',
			bits: 0b0001,
			count: s.length,
			write(b) {
				for (let i = 0; i < s.length; i += 3) {
					const chunk = s.slice(i, i + 3);
					b.put(Number(chunk), chunk.length * 3 + 1);
				}
			},
		};
	}
	if (typeof input === 'string' && [...input].every((c) => ALNUM.includes(c))) {
		const s = input;
		return {
			mode: 'alphanumeric',
			bits: 0b0010,
			count: s.length,
			write(b) {
				for (let i = 0; i + 1 < s.length; i += 2) b.put(ALNUM.indexOf(s[i]) * 45 + ALNUM.indexOf(s[i + 1]), 11);
				if (s.length % 2) b.put(ALNUM.indexOf(s[s.length - 1]), 6);
			},
		};
	}
	const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
	return {
		mode: 'byte',
		bits: 0b0100,
		count: bytes.length,
		write(b) {
			for (const x of bytes) b.put(x, 8);
		},
	};
}

function countBits(mode: QrCode['mode'], version: number): number {
	const i = version <= 9 ? 0 : version <= 26 ? 1 : 2;
	return { numeric: [10, 12, 14], alphanumeric: [9, 11, 13], byte: [8, 16, 16] }[mode][i];
}

function dataBits(seg: Segment): number {
	const n = seg.count;
	if (seg.mode === 'numeric') return Math.floor(n / 3) * 10 + [0, 4, 7][n % 3];
	if (seg.mode === 'alphanumeric') return Math.floor(n / 2) * 11 + (n % 2) * 6;
	return n * 8;
}

/** The byte capacity of the largest QR code (version 40, level L). */
export const QR_MAX_BYTES = 2953;

/** Data and EC codewords of `input` at the given version, interleaved in placement order. */
export function qrCodewords(input: string | Uint8Array, version: number, ecc: QrEcc): Uint8Array {
	const seg = segmentOf(input);
	const capacity = dataCodewords(version, ecc) * 8;
	const b = new Bits();
	b.put(seg.bits, 4);
	b.put(seg.count, countBits(seg.mode, version));
	seg.write(b);
	if (b.length > capacity) throw new RangeError('data does not fit this version');
	b.put(0, Math.min(4, capacity - b.length));
	b.put(0, (8 - (b.length & 7)) & 7);
	for (let pad = 0xec; b.length < capacity; pad ^= 0xec ^ 0x11) b.put(pad, 8);
	const data = Uint8Array.from(b.bytes);

	const blocks = BLOCKS[ecc][version];
	const eccLen = ECC_PER_BLOCK[ecc][version];
	const raw = Math.floor(rawDataModules(version) / 8);
	const shortBlocks = blocks - (raw % blocks);
	const shortLen = Math.floor(raw / blocks) - eccLen; // data codewords of a short block
	const parts: { data: Uint8Array; ec: Uint8Array }[] = [];
	for (let i = 0, at = 0; i < blocks; i++) {
		const len = shortLen + (i < shortBlocks ? 0 : 1);
		const d = data.subarray(at, at + len);
		at += len;
		parts.push({ data: d, ec: reedSolomon(d, eccLen) });
	}
	const out = new Uint8Array(raw);
	let k = 0;
	for (let i = 0; i <= shortLen; i++) for (const p of parts) if (i < p.data.length) out[k++] = p.data[i];
	for (let i = 0; i < eccLen; i++) for (const p of parts) out[k++] = p.ec[i];
	return out;
}

// ---- Matrix ----

/** 15 format bits (BCH(15,5), masked with 0x5412) of a level and mask. */
export function formatBits(ecc: QrEcc, mask: number): number {
	const data = (ECC_FORMAT[ecc] << 3) | mask;
	let rem = data;
	for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
	return ((data << 10) | rem) ^ 0x5412;
}

/** 18 version bits (Golay(18,6)), versions 7–40. */
export function versionBits(version: number): number {
	let rem = version;
	for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
	return (version << 12) | rem;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
	(x, y) => (x + y) % 2 === 0,
	(_, y) => y % 2 === 0,
	(x) => x % 3 === 0,
	(x, y) => (x + y) % 3 === 0,
	(x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
	(x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
	(x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
	(x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

class Matrix {
	readonly size: number;
	readonly m: Uint8Array;
	/** 1 where a function pattern or format/version information sits. */
	readonly fn: Uint8Array;
	constructor(readonly version: number) {
		this.size = version * 4 + 17;
		this.m = new Uint8Array(this.size * this.size);
		this.fn = new Uint8Array(this.size * this.size);
	}
	set(x: number, y: number, dark: boolean): void {
		const i = y * this.size + x;
		this.m[i] = dark ? 1 : 0;
		this.fn[i] = 1;
	}

	functionPatterns(): void {
		const { size, version } = this;
		for (let i = 0; i < size; i++) {
			this.set(6, i, i % 2 === 0);
			this.set(i, 6, i % 2 === 0);
		}
		for (const [cx, cy] of [
			[3, 3],
			[size - 4, 3],
			[3, size - 4],
		]) {
			for (let dy = -4; dy <= 4; dy++)
				for (let dx = -4; dx <= 4; dx++) {
					const x = cx + dx;
					const y = cy + dy;
					if (x < 0 || y < 0 || x >= size || y >= size) continue;
					const d = Math.max(Math.abs(dx), Math.abs(dy));
					this.set(x, y, d !== 2 && d !== 4);
				}
		}
		const pos = alignmentPositions(version);
		const last = pos.length - 1;
		for (let i = 0; i <= last; i++)
			for (let j = 0; j <= last; j++) {
				if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
				for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) this.set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
			}
		this.format(0); // reserves the format areas; rewritten once the mask is known
		if (version >= 7) {
			const bits = versionBits(version);
			for (let i = 0; i < 18; i++) {
				const dark = ((bits >>> i) & 1) === 1;
				const a = size - 11 + (i % 3);
				const b = Math.floor(i / 3);
				this.set(a, b, dark);
				this.set(b, a, dark);
			}
		}
	}

	format(bits: number): void {
		const { size } = this;
		const bit = (i: number) => ((bits >>> i) & 1) === 1;
		for (let i = 0; i <= 5; i++) this.set(8, i, bit(i));
		this.set(8, 7, bit(6));
		this.set(8, 8, bit(7));
		this.set(7, 8, bit(8));
		for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(i));
		for (let i = 0; i < 8; i++) this.set(size - 1 - i, 8, bit(i));
		for (let i = 8; i < 15; i++) this.set(8, size - 15 + i, bit(i));
		this.set(8, size - 8, true); // the dark module
	}

	codewords(data: Uint8Array): void {
		const { size, m, fn } = this;
		let i = 0;
		const total = data.length * 8;
		for (let right = size - 1; right >= 1; right -= 2) {
			if (right === 6) right = 5;
			const upward = ((right + 1) & 2) === 0;
			for (let v = 0; v < size; v++) {
				const y = upward ? size - 1 - v : v;
				for (let j = 0; j < 2; j++) {
					const k = y * size + right - j;
					if (fn[k]) continue;
					// remainder bits stay light
					if (i < total) m[k] = (data[i >>> 3] >>> (7 - (i & 7))) & 1;
					i++;
				}
			}
		}
	}

	mask(n: number): void {
		const { size, m, fn } = this;
		const f = MASKS[n];
		for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y * size + x] && f(x, y)) m[y * size + x] ^= 1;
	}
}

/** The standard penalty score: runs of 5+, 2 × 2 blocks, finder-like patterns, dark ratio. */
export function penalty(m: Uint8Array, size: number): number {
	let score = 0;
	const at = (x: number, y: number, horizontal: boolean) => (horizontal ? m[y * size + x] : m[x * size + y]);
	for (const horizontal of [true, false]) {
		for (let y = 0; y < size; y++) {
			let run = 1;
			for (let x = 1; x <= size; x++) {
				if (x < size && at(x, y, horizontal) === at(x - 1, y, horizontal)) run++;
				else {
					if (run >= 5) score += run - 2;
					run = 1;
				}
			}
			// 1:1:3:1:1 with four light modules on one side
			for (let x = 0; x + 10 < size; x++) {
				const p = (k: number) => at(x + k, y, horizontal);
				if (p(0) && !p(1) && p(2) && p(3) && p(4) && !p(5) && p(6) && !p(7) && !p(8) && !p(9) && !p(10)) score += 40;
				if (!p(0) && !p(1) && !p(2) && !p(3) && p(4) && !p(5) && p(6) && p(7) && p(8) && !p(9) && p(10)) score += 40;
			}
		}
	}
	let dark = 0;
	for (let y = 0; y < size; y++)
		for (let x = 0; x < size; x++) {
			const c = m[y * size + x];
			dark += c;
			if (x + 1 < size && y + 1 < size && c === m[y * size + x + 1] && c === m[(y + 1) * size + x] && c === m[(y + 1) * size + x + 1]) score += 3;
		}
	const total = size * size;
	score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
	return score;
}

/** Encodes `input` (text as UTF-8 unless it is all digits or all QR-alphanumeric; bytes as they are)
 * in the smallest version that fits. Throws a RangeError when it does not fit version `maxVersion`. */
export function encodeQr(input: string | Uint8Array, options: QrOptions = {}): QrCode {
	const ecc: QrEcc = options.ecc ?? 'M';
	if (!Object.hasOwn(BLOCKS, ecc)) throw new TypeError(`unknown error correction level ${JSON.stringify(ecc)}`);
	const minVersion = Math.max(1, Math.min(40, Math.floor(options.minVersion ?? 1)));
	const maxVersion = Math.max(minVersion, Math.min(40, Math.floor(options.maxVersion ?? 40)));
	const seg = segmentOf(input);
	let version = 0;
	for (let v = minVersion; v <= maxVersion; v++) {
		const cb = countBits(seg.mode, v);
		if (seg.count < 2 ** cb && 4 + cb + dataBits(seg) <= dataCodewords(v, ecc) * 8) {
			version = v;
			break;
		}
	}
	if (!version) {
		throw new RangeError(`too much data for a QR code: ${seg.count} ${seg.mode === 'byte' ? 'bytes' : 'characters'} do not fit version ${maxVersion} at level ${ecc}`);
	}
	const data = qrCodewords(input, version, ecc);
	const mx = new Matrix(version);
	mx.functionPatterns();
	mx.codewords(data);
	let best = -1;
	let bestScore = Infinity;
	for (let k = 0; k < 8; k++) {
		mx.mask(k);
		mx.format(formatBits(ecc, k));
		const s = penalty(mx.m, mx.size);
		if (s < bestScore) (bestScore = s), (best = k);
		mx.mask(k); // XOR again: undone
	}
	mx.mask(best);
	mx.format(formatBits(ecc, best));
	return { size: mx.size, modules: mx.m, version, ecc, mask: best, mode: seg.mode };
}
