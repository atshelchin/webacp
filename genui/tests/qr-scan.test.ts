// The still-picture QR reader (src/scan/qr-still.ts), DOM-free: its filters against naive
// references, result validation, a synthetic terminal screenshot that plain jsQR cannot read
// (block glyphs with seams: the reported bug) across versions, levels, seams, module sizes,
// dark terminals and a retina scale, the common cases it must still read without extra work,
// and pictures without a code that must never produce a "result".
import { describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jsQR from 'jsqr';
import type { QrEcc } from '../src/scan/qr.ts';
import { JSQR_V23_FIXED, JSQR_V23_SHIPPED, jsqrFix, patchJsqr } from '../src/scan/jsqr-fix.ts';
import { type Gray, type JsQr, LIVE_CLOSED, type Pixels, STILL_LADDER, acceptText, closeGlyphs, closedFrame, darkOnLight, jsqrText, nativeText, plausibleCorners, readStill, shrink, toGray, toRgba } from '../src/scan/qr-still.ts';
import { type TerminalOptions, cleanShot, negatives, rng, terminalShot } from './qr-scan-fixture.ts';

const decode = jsQR as unknown as JsQr;
const plainRead = (g: Gray) => jsqrText(decode(toRgba(g), g.width, g.height, { inversionAttempts: 'attemptBoth' }));

/** What the photo path did before: jsQR on the picture scaled to ≤ 1600 px, then ≤ 800 px. */
function oldPhotoPath(px: Pixels): string | null {
	const g = toGray(px);
	return plainRead(shrink(g, 1600)) ?? plainRead(shrink(g, 800));
}

const ms = (t: number) => `${(performance.now() - t).toFixed(0)} ms`;

describe('filters', () => {
	const naive = (g: Gray, r: number, vertical: boolean, min: boolean) => {
		const out = new Uint8Array(g.data.length);
		for (let y = 0; y < g.height; y++)
			for (let x = 0; x < g.width; x++) {
				let v = min ? 255 : 0;
				for (let d = -r; d <= r; d++) {
					const xx = vertical ? x : x + d;
					const yy = vertical ? y + d : y;
					if (xx < 0 || yy < 0 || xx >= g.width || yy >= g.height) continue;
					const s = g.data[yy * g.width + xx];
					v = min ? Math.min(v, s) : Math.max(v, s);
				}
				out[y * g.width + x] = v;
			}
		return { data: out, width: g.width, height: g.height };
	};
	const naiveClose = (g: Gray, r: number, dark: boolean) => naive(naive(naive(naive(g, r, true, dark), r, false, dark), r, true, !dark), r, false, !dark);

	test('closing matches a naive min/max reference (sizes, radii, both colours)', () => {
		const random = rng(1);
		for (const [w, h] of [
			[1, 1],
			[7, 3],
			[31, 17],
			[64, 40],
		])
			for (const r of [1, 2, 3, 6]) {
				const g = { data: Uint8Array.from({ length: w * h }, () => random() * 256), width: w, height: h };
				expect(closeGlyphs(g, r, true).data).toEqual(naiveClose(g, r, true).data);
				expect(closeGlyphs(g, r, false).data).toEqual(naiveClose(g, r, false).data);
			}
	});

	test('closing fills seams up to 2r and keeps light gaps of 2r + 1', () => {
		// one row: dark, a light gap of `gap` px, dark
		for (const r of [1, 2, 3, 4]) {
			for (const gap of [2 * r, 2 * r + 1]) {
				const w = 40;
				const g = { data: new Uint8Array(w * 3).fill(0), width: w, height: 3 };
				for (let y = 0; y < 3; y++) for (let x = 10; x < 10 + gap; x++) g.data[y * w + x] = 255;
				const c = closeGlyphs(g, r, true);
				expect(c.data[w + 10 + (gap >> 1)]).toBe(gap <= 2 * r ? 0 : 255);
			}
		}
	});

	test('shrink averages areas and keeps flat pictures flat', () => {
		const flat = { data: new Uint8Array(1000 * 700).fill(77), width: 1000, height: 700 };
		const s = shrink(flat, 333);
		expect([s.width, s.height]).toEqual([333, 233]);
		expect(s.data.every((v) => v === 77)).toBe(true);
		const tiles = { data: Uint8Array.from([0, 100, 200, 40]), width: 2, height: 2 };
		expect([...shrink(tiles, 1).data]).toEqual([85]);
		expect(shrink(flat, 2000)).toBe(flat);
	});

	test('the background decides which colour is the glyphs', () => {
		expect(darkOnLight(toGray(terminalShot({ version: 3 })))).toBe(true);
		expect(darkOnLight(toGray(terminalShot({ version: 3, dark: true })))).toBe(false);
	});
});

describe('validation', () => {
	const square = [
		{ x: 10, y: 10 },
		{ x: 110, y: 10 },
		{ x: 110, y: 110 },
		{ x: 10, y: 110 },
	];
	const result = (data: string, corners = square) => ({
		data,
		binaryData: [...new TextEncoder().encode(data)],
		version: 1,
		location: { topLeftCorner: corners[0], topRightCorner: corners[1], bottomRightCorner: corners[2], bottomLeftCorner: corners[3] },
	});

	test('text must have something visible in it', () => {
		for (const bad of ['', ' ', '\n\t \r', '\u0000\u0001', '​‎', '﻿ ', null, undefined, 42]) expect(acceptText(bad)).toBeNull();
		for (const good of ['a', ' x ', 'webacp:join?invite=A762epXSIqvTdVB4auDSAg', '二维码', '0']) expect(acceptText(good)).toBe(good);
	});

	test('the outline must be a plausible quadrilateral', () => {
		expect(plausibleCorners(square)).toBe(true);
		// perspective (a photo at an angle) is fine
		expect(
			plausibleCorners([
				{ x: 0, y: 0 },
				{ x: 300, y: 40 },
				{ x: 280, y: 260 },
				{ x: 20, y: 300 },
			]),
		).toBe(true);
		const degenerate = [
			[
				{ x: 0, y: 0 },
				{ x: 50, y: 0 },
				{ x: 100, y: 0 },
				{ x: 150, y: 0 },
			], // a line
			[
				{ x: 5, y: 5 },
				{ x: 5, y: 5 },
				{ x: 5, y: 5 },
				{ x: 5, y: 5 },
			], // a point
			[
				{ x: 0, y: 0 },
				{ x: 10, y: 0 },
				{ x: 10, y: 10 },
				{ x: 0, y: 10 },
			], // smaller than 21 × 21 px
			[
				{ x: 0, y: 0 },
				{ x: 100, y: 100 },
				{ x: 100, y: 0 },
				{ x: 0, y: 100 },
			], // self-crossing
			[
				{ x: 0, y: 0 },
				{ x: 400, y: 0 },
				{ x: 400, y: 30 },
				{ x: 0, y: 30 },
			], // a sliver
			[
				{ x: 0, y: 0 },
				{ x: Number.NaN, y: 0 },
				{ x: 10, y: 10 },
				{ x: 0, y: 10 },
			],
		];
		for (const c of degenerate) expect(plausibleCorners(c)).toBe(false);
		expect(plausibleCorners(square.slice(0, 3))).toBe(false);
	});

	test('jsQR and native results: empty or degenerate ones are not results', () => {
		expect(jsqrText(result('hello'))).toBe('hello');
		expect(jsqrText(result(''))).toBeNull(); // what jsQR returned on a blurred terminal screenshot
		expect(jsqrText({ ...result(''), binaryData: [0, 0] })).toBeNull();
		expect(jsqrText({ ...result(''), binaryData: [...new TextEncoder().encode('bytes')] })).toBe('bytes');
		expect(jsqrText(result('hello', [square[0], square[0], square[0], square[0]]))).toBeNull();
		expect(jsqrText(null)).toBeNull();
		expect(nativeText({ rawValue: 'x', cornerPoints: square })).toBe('x');
		expect(nativeText({ rawValue: 'x' })).toBe('x');
		expect(nativeText({ rawValue: '', cornerPoints: square })).toBeNull();
		expect(nativeText({ rawValue: ' \u0000', cornerPoints: square })).toBeNull();
		expect(nativeText({ rawValue: 'x', cornerPoints: [square[0], square[0], square[0], square[0]] })).toBeNull();
	});

	test('the ladder skips a garbage "success" and goes on', async () => {
		const shot = cleanShot({ text: 'AFTER-GARBAGE', module: 6, width: 640, height: 480, surround: 255 });
		let calls = 0;
		const liar: JsQr = (d, w, h, o) => (++calls === 1 ? result('') : decode(d, w, h, o));
		const r = await readStill(shot, liar);
		expect(r?.text).toBe('AFTER-GARBAGE');
		expect(r?.attempts).toBeGreaterThan(1);
		expect(await readStill(shot, () => result(' '))).toBeNull();
	});
});

describe('a QR code drawn by a terminal', () => {
	const cases: [string, TerminalOptions & { plainFails?: boolean }][] = [
		['version 2-L, 14×12, seam 5', { version: 2, ecc: 'L', text: 'webacp:join?v2' }],
		['version 3-L, 14×12, seam 5 (as reported)', { version: 3, ecc: 'L' }],
		['version 3-M, 14×12, seam 4, column seams 2', { version: 3, ecc: 'M', seam: 4, colSeam: 2 }],
		['version 5-Q, 14×12, seam 6', { version: 5, ecc: 'Q', seam: 6 }],
		['version 10-H, 14×12, seam 3', { version: 10, ecc: 'H', seam: 3 }],
		['version 10-L, 14×12, seam 6, column seams 2', { version: 10, ecc: 'L', seam: 6, colSeam: 2 }],
		['version 3-L, 14×14 (square), seam 5', { version: 3, mh: 14 }],
		['version 3-L, 14×14, seam 6, column seams 2 (closest to the report)', { version: 3, mh: 14, seam: 6, colSeam: 2 }],
		['version 5-M, 10×8, seam 3', { version: 5, ecc: 'M', mw: 10, mh: 8, seam: 3 }],
		['version 3-M, 12×10, seam 4', { version: 3, ecc: 'M', mw: 12, mh: 10, seam: 4 }],
		['dark terminal: version 3-L', { version: 3, dark: true }],
		['dark terminal: version 5-M, seam 6', { version: 5, ecc: 'M', dark: true, seam: 6 }],
		['dark terminal: version 10-Q, seam 4', { version: 10, ecc: 'Q', dark: true, seam: 4 }],
		['dark terminal, glyphs for the light modules', { version: 3, dark: true, glyphsForLight: true, plainFails: false }],
		['retina (2×): version 3-L', { version: 3, scale: 2 }],
		['retina (2×), dark terminal: version 5-M', { version: 5, ecc: 'M', scale: 2, dark: true }],
	];
	const times: string[] = [];

	for (const [name, o] of cases) {
		test(name, async () => {
			const shot = terminalShot(o);
			if (o.version) expect(shot.version).toBe(o.version);
			// the bug: neither plain jsQR at full size nor the old photo path reads it
			if (o.plainFails !== false) {
				expect(plainRead(toGray(shot))).toBeNull();
				expect(oldPhotoPath(shot)).toBeNull();
			}
			const t = performance.now();
			const r = await readStill(shot, decode);
			times.push(`${name}: ${ms(t)} (${r?.step}, ${r?.attempts} attempts)`);
			expect(r?.text).toBe(shot.text);
		}, 30_000);
	}

	test('non-square modules (14 × 12) read after closing at the full scale', async () => {
		const shot = terminalShot({ version: 3, mw: 14, mh: 12 });
		const closed = closeGlyphs(toGray(shot), 3, true);
		expect(plainRead(closed)).toBe(shot.text);
	});

	test('the live camera path: one cycle of closed attempts reads a terminal filling a 720p frame', () => {
		const cases: TerminalOptions[] = [{ version: 3 }, { version: 3, mh: 14, seam: 6, colSeam: 2 }, { version: 5, ecc: 'M', dark: true, seam: 6 }, { version: 3, scale: 2 }];
		for (const o of cases) {
			const shot = terminalShot(o);
			// the window 1100 px wide in a 1280 × 720 frame of the room's colour
			const win = shrink(toGray(shot), 1100);
			const frame = { data: new Uint8Array(1280 * 720).fill(o.dark ? 20 : 235), width: 1280, height: 720 };
			for (let y = 0; y < win.height && y + 10 < 720; y++) frame.data.set(win.data.subarray(y * win.width, (y + 1) * win.width), (y + 10) * 1280 + 40);
			expect(plainRead(frame)).toBeNull();
			expect(plainRead(shrink(frame, 800))).toBeNull();
			const px = { data: toRgba(frame), width: 1280, height: 720 };
			const turns = LIVE_CLOSED.map((_, turn) => {
				const c = closedFrame(px, turn);
				return jsqrText(decode(c.data, c.width, c.height, { inversionAttempts: 'attemptBoth' }));
			});
			expect(turns.filter((t) => t !== null).length).toBeGreaterThan(0);
			for (const t of turns) if (t !== null) expect(t).toBe(shot.text);
		}
	});

	test('timings', () => {
		console.log(`[qr-scan] terminal fixtures:\n  ${times.join('\n  ')}`);
	});
});

describe('ordinary pictures still read, without extra work', () => {
	const cases: [string, Parameters<typeof cleanShot>[0], number?][] = [
		['clean 1080p frame, mid-size code', { text: 'https://example.com/clean', module: 8, width: 1920, height: 1080, surround: 255 }, 1],
		['small code in a 1080p frame (3 px modules)', { text: 'SMALL', module: 3, width: 1920, height: 1080, cx: 1500, cy: 300, surround: 230 }],
		['large code filling a 1080p frame', { text: 'LARGE CODE', version: 2, module: 30, width: 1920, height: 1080, surround: 255 }],
		['blurred', { text: 'blurred one', module: 7, width: 1280, height: 720, blur: 3 }],
		['rotated 7°', { text: 'rotated', module: 6, width: 1280, height: 720, rotate: 7 }],
		['rotated 20°, inverted', { text: 'turned', module: 6, width: 1280, height: 720, rotate: 20, darkLevel: 255, lightLevel: 0, surround: 40 }],
		['photo-like: dim, low contrast, noisy, uneven light', { text: 'low contrast photo', module: 7, width: 1600, height: 1200, darkLevel: 70, lightLevel: 150, surround: 110, noise: 18, gradient: 0.35, blur: 1 }],
		['version 10 photo-like', { text: 'v10 '.repeat(40), module: 5, width: 1280, height: 960, darkLevel: 40, lightLevel: 200, noise: 12, blur: 1 }],
		['big 4000×3000 photo, code a quarter of the width', { text: '12 megapixels', module: 30, width: 4000, height: 3000, darkLevel: 30, lightLevel: 210, noise: 10, blur: 2 }],
	];
	for (const [name, o, attempts] of cases) {
		test(name, async () => {
			const shot = cleanShot(o);
			const r = await readStill(shot, decode);
			expect(r?.text).toBe(o.text);
			if (attempts) expect(r?.attempts).toBe(attempts);
		}, 30_000);
	}

	test('timing: clean 1080p frame, old photo path vs the ladder (first attempt only)', async () => {
		const shot = cleanShot({ text: 'https://example.com/clean', module: 8, width: 1920, height: 1080, surround: 255 });
		const runs = (f: () => unknown) => {
			const all: number[] = [];
			for (let i = 0; i < 5; i++) {
				const t = performance.now();
				f();
				all.push(performance.now() - t);
			}
			return all.sort((a, b) => a - b)[2];
		};
		// as the browser hands them over: the picture already drawn at ≤ 1600 px
		const drawn = shrink(toGray(shot), 1600);
		const rgba = { data: toRgba(drawn), width: drawn.width, height: drawn.height };
		const before = runs(() => decode(rgba.data, rgba.width, rgba.height, { inversionAttempts: 'attemptBoth' }));
		const after: number[] = [];
		for (let i = 0; i < 5; i++) {
			const t = performance.now();
			expect((await readStill(rgba, decode))?.attempts).toBe(1);
			after.push(performance.now() - t);
		}
		console.log(`[qr-scan] clean 1080p (read at ${drawn.width}×${drawn.height}): old path ${before.toFixed(1)} ms, ladder ${after.sort((a, b) => a - b)[2].toFixed(1)} ms (median of 5)`);
	});
});

describe('jsQR and version 23 (its alignment table corrected by src/scan/jsqr-fix.ts)', () => {
	// jsQR 1.4.0 has 74 instead of 78 for version 23's alignment patterns: unpatched, it reads the
	// modules around 78 as data and skips data around 74, and a clean code at level L does not decode.
	const shippedFile = readFileSync(Bun.resolveSync('jsqr', import.meta.dir), 'utf8');
	/** jsQR as published (a copy outside node_modules/jsqr, so the plugin leaves it alone). */
	const shipped = (() => {
		const dir = mkdtempSync(join(tmpdir(), 'genui-jsqr-shipped-'));
		try {
			writeFileSync(join(dir, 'jsqr.cjs'), shippedFile);
			return require(join(dir, 'jsqr.cjs')) as JsQr;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	})();
	const shot = (ecc: QrEcc, version = 23) => toGray(cleanShot({ text: `v${version}-${ecc} `.padEnd(ecc === 'L' ? 300 : 150, 'x'), version, ecc, module: 4, width: 600, height: 600, surround: 255 }));

	test('the scanner reads a clean version-23 code at every level through jsQR (the still-picture ladder and plain jsQR)', async () => {
		// The scanner loads jsQR with import('jsqr') (qr-detect.ts): the same, corrected module as here.
		expect((await import('jsqr')).default as unknown).toBe(jsQR);
		for (const ecc of ['L', 'M', 'Q', 'H'] as const) {
			const g = shot(ecc);
			const text = `v23-${ecc} `.padEnd(ecc === 'L' ? 300 : 150, 'x');
			expect(plainRead(g)).toBe(text);
			expect((await readStill({ data: toRgba(g), width: g.width, height: g.height }, decode))?.text).toBe(text);
		}
	});

	test('it is the corrected table that reads it: jsQR as published fails at level L, versions 22 and 24 read either way', () => {
		const read = (d: JsQr, g: Gray) => jsqrText(d(toRgba(g), g.width, g.height, { inversionAttempts: 'attemptBoth' }));
		expect(read(shipped, shot('L'))).toBeNull();
		expect(read(decode, shot('L'))).not.toBeNull();
		for (const v of [22, 24]) expect([read(shipped, shot('L', v)), read(decode, shot('L', v))]).toEqual([`v${v}-L `.padEnd(300, 'x'), `v${v}-L `.padEnd(300, 'x')]);
	});

	test('the plugin replaces exactly the one entry, and refuses a jsQR without it (or with it twice)', () => {
		expect(shippedFile.split(JSQR_V23_SHIPPED).length).toBe(2);
		const patched = patchJsqr(shippedFile);
		expect(patched.length).toBe(shippedFile.length);
		expect(patched.split(JSQR_V23_FIXED).length).toBe(2);
		expect(patched.includes(JSQR_V23_SHIPPED)).toBe(false);
		expect(patched.replace(JSQR_V23_FIXED, JSQR_V23_SHIPPED)).toBe(shippedFile);
		expect(() => patchJsqr(shippedFile.replace(JSQR_V23_SHIPPED, JSQR_V23_FIXED))).toThrow(/jsqr-fix: expected .* exactly once .* found it 0 times/);
		expect(() => patchJsqr(shippedFile + shippedFile)).toThrow(/found it 2 times/);
	});

	test('bundling: the scanner’s jsQR chunk carries the corrected table; a jsQR without the expected text fails the build', async () => {
		const out = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/scan/qr-detect.ts')], target: 'browser', plugins: [jsqrFix] });
		const code = (await Promise.all(out.outputs.map((o) => o.text()))).join('\n');
		expect(code).toContain('[6, 30, 54, 78, 102]');
		expect(code).not.toContain('[6, 30, 54, 74, 102]');
		// a future jsQR whose table moved or changed
		const dir = mkdtempSync(join(tmpdir(), 'genui-jsqr-fix-'));
		try {
			mkdirSync(join(dir, 'node_modules/jsqr/dist'), { recursive: true });
			writeFileSync(join(dir, 'node_modules/jsqr/package.json'), '{"name":"jsqr","version":"9.9.9","main":"./dist/jsQR.js"}');
			writeFileSync(join(dir, 'node_modules/jsqr/dist/jsQR.js'), 'module.exports = function jsQR() { return null; };\n');
			writeFileSync(join(dir, 'entry.js'), "import jsQR from 'jsqr';\nconsole.log(jsQR);\n");
			const failed = await Bun.build({ entrypoints: [join(dir, 'entry.js')], target: 'browser', plugins: [jsqrFix], throw: false }).then(
				(r) => (r.success ? '' : r.logs.join('\n')),
				(e: unknown) => String(e instanceof AggregateError ? e.errors.join('\n') : e),
			);
			expect(failed).toContain('jsqr-fix: expected');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('no code: never a result', () => {
	for (const { name, px } of negatives()) {
		test(name, async () => {
			const t = performance.now();
			expect(await readStill(px, decode)).toBeNull();
			expect(performance.now() - t).toBeLessThan(4000);
		}, 30_000);
	}

	test('caps: attempts, budget, abort', async () => {
		// Keep attempt caps independent of machine speed. Real decoding of
		// the full-size negative fixtures is covered immediately above.
		const px = { width: 32, height: 32, data: new Uint8Array(32 * 32) };
		let calls = 0;
		const counting: JsQr = () => (calls++, null);
		expect(await readStill(px, counting, { maxAttempts: 3, budgetMs: Infinity })).toBeNull();
		expect(calls).toBe(3);
		calls = 0;
		const ac = new AbortController();
		const stopper: JsQr = () => (calls++, ac.abort(), null);
		expect(await readStill(px, stopper, { signal: ac.signal })).toBeNull();
		expect(calls).toBe(1);
		expect(STILL_LADDER.length).toBeGreaterThan(5);
	});

	test('a decode must still fit the budget after yielding to the page', async () => {
		const px = { width: 32, height: 32, data: new Uint8Array(32 * 32) };
		let now = 0;
		const clock = spyOn(performance, 'now').mockImplementation(() => now);
		try {
			const slow: JsQr = () => ((now += 120), null);
			await readStill(px, slow, { budgetMs: 400 });
			expect(now).toBe(360);
			now = 0;
			await readStill(px, slow, { budgetMs: 400, pause: async () => { now += 200; } });
			expect(now).toBe(320);
		} finally {
			clock.mockRestore();
		}
	});
});
