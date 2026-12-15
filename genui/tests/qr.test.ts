// QR encoder: round trips through jsQR (an independent decoder) for every version and
// level at the capacity boundaries, random text / binary payloads, plus known vectors
// from the standard (codewords of its worked examples, format and version information).
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jsQR from 'jsqr';
import { QR_MAX_BYTES, type QrEcc, dataCodewords, encodeQr, formatBits, qrCodewords, reedSolomon, versionBits } from '../src/scan/qr.ts';
import { JSQR_V23_SHIPPED } from '../src/scan/jsqr-fix.ts';

const LEVELS: QrEcc[] = ['L', 'M', 'Q', 'H'];

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** RGBA raster with a 4-module quiet zone. */
function raster(q: { size: number; modules: Uint8Array }, scale: number) {
	const n = (q.size + 8) * scale;
	const px = new Uint8ClampedArray(n * n * 4).fill(255);
	for (let y = 0; y < q.size; y++)
		for (let x = 0; x < q.size; x++) {
			if (!q.modules[y * q.size + x]) continue;
			for (let dy = 0; dy < scale; dy++) {
				const row = ((y + 4) * scale + dy) * n;
				for (let dx = 0; dx < scale; dx++) {
					const i = (row + (x + 4) * scale + dx) * 4;
					px[i] = px[i + 1] = px[i + 2] = 0;
				}
			}
		}
	return { px, n };
}

// jsQR 1.4.0 lists the alignment patterns of version 23 at 6, 30, 54, 74, 102; ISO/IEC 18004
// Table E.1 has 6, 30, 54, 78, 102. Its reads of version-23 symbols then lose the modules
// around four alignment patterns (level L fails outright). `jsqr` here is corrected by
// src/scan/jsqr-fix.ts (tests/preload.ts), as in the app; the test below keeps the published
// one (a copy outside node_modules/jsqr, which the plugin leaves alone) to show it differs.
const shipped = readFileSync(Bun.resolveSync('jsqr', import.meta.dir), 'utf8');
const scratch = mkdtempSync(join(tmpdir(), 'genui-qr-test-'));
writeFileSync(join(scratch, 'jsqr.cjs'), shipped);
const jsQRAsShipped: typeof jsQR = require(join(scratch, 'jsqr.cjs'));
rmSync(scratch, { recursive: true, force: true });

function decode(q: { size: number; modules: Uint8Array }, decoder = jsQR) {
	const { px, n } = raster(q, q.size > 100 ? 3 : 4);
	const r = decoder(px, n, n, { inversionAttempts: 'dontInvert' });
	if (!r) throw new Error(`jsQR could not decode version ${(q.size - 17) / 4}`);
	return r;
}

/** Largest byte-mode payload of a version at a level. */
function byteCapacity(v: number, ecc: QrEcc) {
	return Math.floor((dataCodewords(v, ecc) * 8 - 4 - (v <= 9 ? 8 : 16)) / 8);
}

const randomBytes = (r: () => number, n: number) => Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.prototype.every.call(a, (x: number, i: number) => x === b[i]);

describe('capacities and known vectors', () => {
	test('byte capacities match the standard', () => {
		expect(LEVELS.map((l) => byteCapacity(1, l))).toEqual([17, 14, 11, 7]);
		expect(LEVELS.map((l) => byteCapacity(10, l))).toEqual([271, 213, 151, 119]);
		expect(LEVELS.map((l) => byteCapacity(40, l))).toEqual([2953, 2331, 1663, 1273]);
		expect(byteCapacity(40, 'L')).toBe(QR_MAX_BYTES);
		expect(LEVELS.map((l) => dataCodewords(40, l))).toEqual([2956, 2334, 1666, 1276]);
		expect(LEVELS.map((l) => dataCodewords(5, l))).toEqual([108, 86, 62, 46]);
	});

	test('ISO/IEC 18004 Annex I example: "01234567" at 1-M', () => {
		const cw = qrCodewords('01234567', 1, 'M');
		expect([...cw.subarray(0, 16)]).toEqual([0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11]);
		expect([...cw.subarray(16)]).toEqual([0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]);
		const q = encodeQr('01234567', { ecc: 'M' });
		expect(q.version).toBe(1);
		expect(q.mode).toBe('numeric');
		expect(decode(q).data).toBe('01234567');
	});

	test('"HELLO WORLD" at 1-M and 1-Q (alphanumeric)', () => {
		const m = qrCodewords('HELLO WORLD', 1, 'M');
		expect([...m.subarray(0, 16)]).toEqual([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]);
		expect([...m.subarray(16)]).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
		expect([...qrCodewords('HELLO WORLD', 1, 'Q').subarray(0, 13)]).toEqual([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236]);
		const q = encodeQr('HELLO WORLD', { ecc: 'Q' });
		expect(q.mode).toBe('alphanumeric');
		expect(decode(q).data).toBe('HELLO WORLD');
	});

	test('Reed-Solomon matches an independent implementation (the vendored Lumen rs.js, same field and roots)', async () => {
		const { rsEncode } = await import('../src/lumen/rs.js');
		const r = rng(5);
		for (let i = 0; i < 200; i++) {
			const k = 1 + Math.floor(r() * 120);
			const n = [7, 10, 13, 15, 16, 17, 18, 20, 22, 24, 26, 28, 30][i % 13];
			const msg = randomBytes(r, k);
			const out = rsEncode(msg, n, new Uint8Array(k + n));
			expect([...reedSolomon(msg, n)]).toEqual([...out.subarray(k)]);
		}
	});

	test('format information (BCH 15,5 with mask 0x5412)', () => {
		const s = (ecc: QrEcc, m: number) => formatBits(ecc, m).toString(2).padStart(15, '0');
		expect(s('L', 0)).toBe('111011111000100');
		expect(s('L', 7)).toBe('110100101110110');
		expect(s('M', 0)).toBe('101010000010010');
		expect(s('M', 4)).toBe('100010111111001');
		expect(s('Q', 0)).toBe('011010101011111');
		expect(s('H', 0)).toBe('001011010001001');
		expect(s('H', 7)).toBe('000100000111011');
	});

	test('version information (Golay 18,6)', () => {
		expect(versionBits(7)).toBe(0x07c94);
		expect(versionBits(8)).toBe(0x085bc);
		expect(versionBits(21)).toBe(0x15683);
		expect(versionBits(40)).toBe(0x28c69);
	});
});

test('jsQR 1.4.0 as published has the wrong version-23 alignment table (so the component avoids version 23 for other scanners); ours reads it', () => {
	expect(shipped.split(JSQR_V23_SHIPPED).length).toBe(2);
	const bytes = Uint8Array.from({ length: byteCapacity(23, 'L') }, (_, i) => (i * 37) & 255);
	const q = encodeQr(bytes, { ecc: 'L' });
	expect(q.version).toBe(23);
	expect(() => decode(q, jsQRAsShipped)).toThrow();
	expect(same(decode(q).binaryData, bytes)).toBe(true);
});

describe('round trips through jsQR', () => {
	for (const ecc of LEVELS) {
		test(`every version at level ${ecc}: full capacity, and one byte more goes one version up`, () => {
			const r = rng(ecc.charCodeAt(0));
			for (let v = 1; v <= 40; v++) {
				const cap = byteCapacity(v, ecc);
				const bytes = randomBytes(r, cap);
				const q = encodeQr(bytes, { ecc });
				expect(q.version).toBe(v);
				expect(q.size).toBe(17 + 4 * v);
				const out = decode(q);
				expect(out.version).toBe(v);
				expect(same(out.binaryData, bytes)).toBe(true);
				if (v < 40) expect(encodeQr(randomBytes(r, cap + 1), { ecc }).version).toBe(v + 1);
				else expect(() => encodeQr(randomBytes(r, cap + 1), { ecc })).toThrow(RangeError);
			}
		}, 30_000);
	}

	test('every mask pattern decodes (forced through minVersion across many payloads)', () => {
		const seen = new Set<number>();
		const r = rng(7);
		for (let i = 0; i < 120 && seen.size < 8; i++) {
			const bytes = randomBytes(r, 1 + Math.floor(r() * 60));
			const q = encodeQr(bytes, { ecc: LEVELS[i % 4], minVersion: 1 + (i % 9) });
			seen.add(q.mask);
			expect(same(decode(q).binaryData, bytes)).toBe(true);
		}
		expect(seen.size).toBe(8);
	});

	describe('300 random UTF-8 texts (ASCII, CJK, emoji, mixed) at random levels', () => {
		const r = rng(42);
		const alphabets = [
			'abcdefghijklmnopqrstuvwxyz ABCXYZ0123456789-_/:.?=&%#',
			'二维码扫描生成测试中文字符串的内容与长度',
			'😀🎉🚀🌈🔥👍🏽❤️‍🔥',
			'aé漢字🙂 \n\t"\'<>{}',
		];
		// Keep the same seeded cases even when running only one batch.
		const encoder = new TextEncoder();
		const symbols = alphabets.map((alphabet) => [...alphabet].map((c) => ({ c, bytes: encoder.encode(c).length })));
		const cases = Array.from({ length: 300 }, (_, i) => {
			const abc = symbols[i % symbols.length]!;
			const len = Math.floor(r() ** 2 * (i % 10 === 0 ? 700 : 120));
			const ecc = LEVELS[Math.floor(r() * 4)];
			let text = '';
			let remaining = byteCapacity(40, ecc);
			for (let k = 0; k < len; k++) {
				const { c, bytes } = abc[Math.floor(r() * abc.length)]!;
				if (bytes > remaining) break;
				remaining -= bytes;
				text += c;
			}
			return { text, ecc };
		});
		for (let start = 0; start < cases.length; start += 100) {
			test(`cases ${start + 1}–${start + 100}`, () => {
				for (const { text, ecc } of cases.slice(start, start + 100)) {
					const q = encodeQr(text, { ecc });
					expect(q.ecc).toBe(ecc);
					expect(decode(q).data).toBe(text);
				}
			});
		}
	});

	test('numeric and alphanumeric payloads up to their largest versions', () => {
		const r = rng(9);
		for (let i = 0; i < 60; i++) {
			const ecc = LEVELS[i % 4];
			const numeric = i % 2 === 0;
			const abc = numeric ? '0123456789' : '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
			const len = 1 + Math.floor(r() ** 1.5 * (numeric ? 3000 : 1800));
			let s = '';
			for (let k = 0; k < len; k++) s += abc[Math.floor(r() * abc.length)];
			const q = encodeQr(s, { ecc });
			expect(q.mode).toBe(numeric ? 'numeric' : 'alphanumeric');
			expect(decode(q).data).toBe(s);
		}
		expect(encodeQr('1'.repeat(7089), { ecc: 'L' }).version).toBe(40);
		expect(() => encodeQr('1'.repeat(7090), { ecc: 'L' })).toThrow(RangeError);
		expect(encodeQr('A'.repeat(4296), { ecc: 'L' }).version).toBe(40);
		expect(() => encodeQr('A'.repeat(4297), { ecc: 'L' })).toThrow(RangeError);
	});

	test('empty input, binary edge bytes, version bounds', () => {
		expect(decode(encodeQr('')).data).toBe('');
		const edge = Uint8Array.from([0, 255, 0, 0xec, 0x11, 10, 13, 0x80]);
		expect(same(decode(encodeQr(edge, { ecc: 'H' })).binaryData, edge)).toBe(true);
		expect(encodeQr('x', { minVersion: 12 }).version).toBe(12);
		expect(() => encodeQr('x'.repeat(100), { maxVersion: 3, ecc: 'H' })).toThrow(/do not fit version 3/);
		expect(() => encodeQr('x', { ecc: 'X' as QrEcc })).toThrow(TypeError);
	});
});
