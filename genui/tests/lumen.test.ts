// Lumen Code without a camera: preparePayload → Sender → Renderer.draw into RGBA → (degraded:
// non-integer scale, blur, noise, dropped and reordered frames) → Scanner.scan → SafeReceiver →
// the same bytes and name. Plus the repository's conformance vectors run against our vendored
// copy, the vendored files' hashes, and hostile input for our limits and sanitising.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_MAX_BYTES, ECC_INDEX, type LumenMode, MODE_INDEX, SafeReceiver, decodeText, sanitizeName, senderGeometry } from '../src/lumen/index.ts';
import { Renderer } from '../src/lumen/render.js';
import { Scanner } from '../src/lumen/scan.js';
import { Receiver, Sender, preparePayload } from '../src/lumen/transfer.js';
// @ts-ignore untyped vendored internals, used only to build hostile packets
import { encodeFrameCells, encodeMeta, parseDescriptor, readPacket, sealPacket, writePacketHeader } from '../src/lumen/frame.js';
// @ts-ignore
import { chooseCodeword, codewordsPerFrame, decodeHeader, makeLayout } from '../src/lumen/layout.js';
// @ts-ignore
import { crc32 } from '../src/lumen/util.js';

const DIR = join(import.meta.dir, '../src/lumen');

function rng(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const randomBytes = (r: () => number, n: number) => {
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) out[i] = (r() * 256) | 0;
	return out;
};
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
const hex = (u8: Uint8Array) => Buffer.from(u8).toString('hex');
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));

type Img = { width: number; height: number; data: Uint8ClampedArray };

/** Camera-ish damage: bilinear resample by `k`, a [1 2 1]² blur and ±`noise` per channel. */
function degrade(src: Img, k: number, noise: number, r: () => number): Img {
	const w = Math.round(src.width * k);
	const h = Math.round(src.height * k);
	const a = new Float32Array(w * h * 3);
	const s = src.data;
	const sw = src.width;
	for (let y = 0; y < h; y++) {
		const fy = Math.min(src.height - 1.001, Math.max(0, (y + 0.5) / k - 0.5));
		const iy = fy | 0;
		const ay = fy - iy;
		for (let x = 0; x < w; x++) {
			const fx = Math.min(sw - 1.001, Math.max(0, (x + 0.5) / k - 0.5));
			const ix = fx | 0;
			const ax = fx - ix;
			const p = (iy * sw + ix) * 4;
			const q = p + sw * 4;
			for (let c = 0; c < 3; c++) {
				const top = s[p + c] + (s[p + 4 + c] - s[p + c]) * ax;
				const bot = s[q + c] + (s[q + 4 + c] - s[q + c]) * ax;
				a[(y * w + x) * 3 + c] = top + (bot - top) * ay;
			}
		}
	}
	const out = new Uint8ClampedArray(w * h * 4);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++) {
			for (let c = 0; c < 3; c++) {
				let acc = 0;
				let wt = 0;
				for (let dy = -1; dy <= 1; dy++)
					for (let dx = -1; dx <= 1; dx++) {
						const yy = y + dy;
						const xx = x + dx;
						if (yy < 0 || xx < 0 || yy >= h || xx >= w) continue;
						const f = (dx ? 1 : 2) * (dy ? 1 : 2);
						acc += a[(yy * w + xx) * 3 + c] * f;
						wt += f;
					}
				out[(y * w + x) * 4 + c] = acc / wt + (r() * 2 - 1) * noise;
			}
			out[(y * w + x) * 4 + 3] = 255;
		}
	return { width: w, height: h, data: out };
}

interface LoopOptions {
	mode: LumenMode;
	ecc?: number;
	X: number;
	Y: number;
	s: number;
	/** Resample factor; 0 = the rendered pixels as they are. */
	scale?: number;
	noise?: number;
	drop?: number;
	reorder?: boolean;
	maxFrames?: number;
	seed?: number;
}

async function loop(bytes: Uint8Array, name: string, o: LoopOptions) {
	const r = rng(o.seed ?? 1);
	const prepared = await preparePayload(bytes, name);
	const tx = new Sender(prepared, { mode: MODE_INDEX[o.mode], ecc: o.ecc ?? 1, X: o.X, Y: o.Y });
	const ren = new Renderer(tx.layout, tx.mode, o.s);
	const px = new Uint32Array(ren.width * ren.height);
	const scanner = new Scanner();
	const rx = new SafeReceiver();
	let sent = 0;
	let scanned = 0;
	let scanMs = 0;
	let held: Img | null = null;
	const maxFrames = o.maxFrames ?? 4000;
	while (sent < maxFrames) {
		const { cells } = tx.nextFrame();
		sent++;
		if (o.drop && r() < o.drop) continue;
		ren.draw(cells, px);
		let img: Img = { width: ren.width, height: ren.height, data: new Uint8ClampedArray(px.buffer.slice(0)) };
		if (o.scale) img = degrade(img, o.scale, o.noise ?? 0, r);
		// reordering: hold a frame back and show it after the next one
		const batch: Img[] = [];
		if (o.reorder && !held && r() < 0.3) held = img;
		else {
			batch.push(img);
			if (held) batch.push(held), (held = null);
		}
		for (const im of batch) {
			const t0 = performance.now();
			const res = scanner.scan(im);
			scanMs += performance.now() - t0;
			scanned++;
			if (!res.ok) continue;
			for (const cw of res.codewords) if (cw.ok && cw.bytes) await rx.push(cw.bytes);
			const out = await rx.tryFinish();
			if (out && 'bytes' in out) return { out, sent, scanned, msPerScan: scanMs / scanned, perFrame: tx.bytesPerFrame(), compressed: prepared.payload.length };
		}
	}
	throw new Error(`no file after ${sent} frames (${JSON.stringify(rx.progress())})`);
}

/** Rate if the sender played at 12 fps: original bytes per second of sender time. */
const rateAt12 = (bytes: number, frames: number) => (bytes / (frames / 12) / 1024).toFixed(1);

describe('vendored files', () => {
	test('are byte-for-byte the pinned upstream release (see VENDORED.md)', () => {
		const want: Record<string, string> = {
			'util.js': '796b1481191a8acde2cfe5c2feb3b24457977cdfba698bacf8d2ea89c405ecc1',
			'rs.js': '5db2e6ea8397ed0ed44723bd7aed9f5527c61cc8467b2b8bf7a32e765d9b067d',
			'layout.js': '945139db38b1d6494ce33859a667c429760ece7852365f2be04eecdbb236903c',
			'frame.js': 'a061fc0436258e4bdd50e2ec9a8f98a3ff6d71715776db29430ae2d103280c29',
			'fountain.js': 'e0ff867714d6e49b8781a0668227c74bc8b7dd082a2b9030fa27a377a618a753',
			'inflate.js': '57cc0d047771346e7d2f16983ce0b45f09029a83839c1ef69eeebabcdc0f0fd0',
			'transfer.js': '94f654d78ce38aa5e0a70cc44cfd8d47e40234ebb0a260d38f32760bd09433a2',
			'render.js': '3cb424c23148043977bd30e895690440a960c86fc79bdae794d7302641a5c423',
			'scan.js': '6fe58031586d7cb124fa4a0ae965d3a224c786e3874722cc5c3bec2bac703315',
			'test-vectors.json': '5ac1e18b18a285b5bc843e1f8afce20237d7a86bb379658cc85632e83e70a49f',
			LICENSE: '6b7524b0ebc8174a65089e3f1491e21ce3b0b2e59d0fc532223a356b5b097907',
		};
		for (const [file, sha] of Object.entries(want)) expect(`${file} ${createHash('sha256').update(readFileSync(join(DIR, file))).digest('hex')}`).toBe(`${file} ${sha}`);
	});

	test('pass the repository conformance vectors (frames, headers, packets, descriptors, receiver streams, reference sender)', async () => {
		const V = JSON.parse(readFileSync(join(DIR, 'test-vectors.json'), 'utf8'));
		let checks = 0;
		for (const e of V.frames) {
			const cells = encodeFrameCells(makeLayout(e.X, e.Y), e, e.seq, e.packets.map(unhex));
			expect(crc32(cells)).toBe(e.cellsCrc32);
			checks++;
		}
		const bitsOf = (s: string) => Uint8Array.from(s, (c) => (c === '1' ? 1 : 0));
		for (const e of V.headers.decode) {
			const r = decodeHeader(bitsOf(e.bits), e.copy);
			if (e.error) expect(r.header).toBeUndefined();
			else expect(r.header).toEqual(e.header);
			checks++;
		}
		for (const e of V.descriptors.decode) {
			const r = parseDescriptor(unhex(e.bytes));
			if (e.error) expect(r.descriptor).toBeUndefined();
			else expect(JSON.stringify({ ...r.descriptor, records: r.descriptor.records.map((x: { type: number; value: Uint8Array }) => ({ type: x.type, value: hex(x.value) })) })).toBe(JSON.stringify(e.descriptor));
			checks++;
		}
		for (const st of V.streams) {
			const rx = new Receiver(st.limits);
			for (const s of st.steps) {
				if (s.push) expect(await rx.push(unhex(s.push))).toBe(s.result);
				else if ('finish' in s) {
					const got = await rx.tryFinish();
					expect(got && ('bytes' in got ? { file: hex(got.bytes), name: got.name } : { error: 'check' })).toEqual(s.finish);
				} else if (s.state) expect(rx.progress()?.state ?? 'new').toBe(s.state);
				checks++;
			}
		}
		for (const e of V.referenceSender.codewordChoice) {
			const L = makeLayout(e.X, e.Y);
			const c = chooseCodeword(L, e.mode, e.eccLevel);
			expect([c.n, c.nsym, codewordsPerFrame(L, e.mode, c.n)]).toEqual([e.n, e.nsym, e.codewordsPerFrame]);
		}
		const fv = V.referenceSender.frames;
		const file = unhex(fv.file);
		const tx = new Sender({ payload: file, meta: { name: fv.name, fileSize: file.length, crc: crc32(file), flags: 0, payloadLength: file.length } }, { mode: fv.mode, ecc: fv.eccLevel, X: fv.X, Y: fv.Y, tid: fv.tid });
		(tx as unknown as { seq: number }).seq = fv.frame0.seq;
		expect(crc32(tx.nextFrame().cells)).toBe(fv.frame0.cellsCrc32);
		expect(crc32(tx.nextFrame().cells)).toBe(fv.frame1.cellsCrc32);
		expect(checks).toBeGreaterThan(60);
	});

	test('src/scan/worker.gen.js is up to date (run `bun src/scan/build-worker.ts`)', async () => {
		const { WORKER_OUTPUT, bundleWorker } = await import('../src/scan/build-worker.ts');
		expect((await bundleWorker()) === readFileSync(WORKER_OUTPUT, 'utf8')).toBe(true);
	});

	test('option mapping matches the reference numbers', () => {
		expect(MODE_INDEX).toEqual({ c2: 0, c4: 1, c8: 2 });
		expect(ECC_INDEX).toEqual({ low: 0, medium: 1, high: 2, 'very-high': 3 });
		// ECC_PERCENT of layout.js: 10 / 16 / 22 / 30 % parity
		const L = makeLayout(120, 90);
		expect([0, 1, 2, 3].map((e) => Math.round((chooseCodeword(L, 1, e).nsym / chooseCodeword(L, 1, e).n) * 100))).toEqual([10, 16, 22, 30]);
	});
});

describe('send → render → scan → receive, without a camera', () => {
	const r = rng(2026);
	const results: string[] = [];

	for (const mode of ['c2', 'c4', 'c8'] as const) {
		test(`${mode}: text and binary 1 KB / 100 KB, clean pixels`, async () => {
			const text = new TextEncoder().encode('Lumen Code 二维码 🙂 — '.repeat(40));
			for (const [name, bytes] of [
				['message.txt', text],
				['one-kb.bin', randomBytes(r, 1024)],
				['hundred-kb.bin', randomBytes(r, 100 * 1024)],
			] as const) {
				const res = await loop(bytes, name, { mode, X: 120, Y: 90, s: 4 });
				expect(res.out.name).toBe(name);
				expect(sameBytes(res.out.bytes, bytes)).toBe(true);
				results.push(`${mode} ${name} ${bytes.length} B: ${res.sent} frames, ${res.perFrame} B/frame, ~${rateAt12(bytes.length, res.sent)} KB/s at 12 fps, scan ${res.msPerScan.toFixed(1)} ms`);
			}
		}, 120_000);
	}

	test('c4, 1 MB binary through a degraded channel (×1.37 resample, blur, noise, 15% dropped, reordered)', async () => {
		const bytes = randomBytes(r, 1024 * 1024);
		const res = await loop(bytes, 'big.bin', { mode: 'c4', X: 200, Y: 140, s: 4, scale: 1.37, noise: 6, drop: 0.15, reorder: true, seed: 3 });
		expect(sameBytes(res.out.bytes, bytes)).toBe(true);
		results.push(`c4 1 MiB degraded: ${res.sent} frames sent (${res.scanned} scanned), ${res.perFrame} B/frame, ~${rateAt12(bytes.length, res.sent)} KB/s at 12 fps, scan ${res.msPerScan.toFixed(1)} ms`);
	}, 300_000);

	for (const mode of ['c2', 'c8'] as const) {
		test(`${mode}: 20 KB through the degraded channel`, async () => {
			const bytes = randomBytes(r, 20 * 1024);
			const res = await loop(bytes, 'x.bin', { mode, X: 110, Y: 80, s: 5, scale: 1.23, noise: 5, drop: 0.2, reorder: true, seed: 4 });
			expect(sameBytes(res.out.bytes, bytes)).toBe(true);
			results.push(`${mode} 20 KB degraded: ${res.sent} frames, ~${rateAt12(bytes.length, res.sent)} KB/s at 12 fps`);
		}, 120_000);
	}

	test('compressible text is DEFLATEd and arrives intact', async () => {
		const text = new TextEncoder().encode('{"log":"line","n":1}\n'.repeat(5000));
		const res = await loop(text, 'log.jsonl', { mode: 'c4', X: 120, Y: 90, s: 4 });
		expect(res.compressed).toBeLessThan(text.length / 10);
		expect(sameBytes(res.out.bytes, text)).toBe(true);
		expect(decodeText(res.out.bytes)).toBe('{"log":"line","n":1}\n'.repeat(5000));
		results.push(`c4 text ${text.length} B (DEFLATE ${res.compressed} B): ${res.sent} frames, ~${rateAt12(text.length, res.sent)} KB/s at 12 fps`);
	}, 60_000);

	test('JS scan speed on 1920×1080 camera-sized frames', async () => {
		const prepared = await preparePayload(randomBytes(r, 200 * 1024), 'speed.bin');
		const tx = new Sender(prepared, { mode: 1, ecc: 1, X: 220, Y: 124, s: 4 } as never);
		const ren = new Renderer(tx.layout, 1, 4);
		const px = new Uint32Array(ren.width * ren.height);
		const scanner = new Scanner();
		const W = 1920;
		const H = 1080;
		let ms = 0;
		let ok = 0;
		const N = 12;
		for (let i = 0; i < N; i++) {
			ren.draw(tx.nextFrame().cells, px);
			const code = degrade({ width: ren.width, height: ren.height, data: new Uint8ClampedArray(px.buffer.slice(0)) }, 1.83, 4, r);
			const img = new Uint8ClampedArray(W * H * 4).fill(96);
			const ox = (W - code.width) >> 1;
			const oy = (H - code.height) >> 1;
			for (let y = 0; y < code.height; y++) img.set(code.data.subarray(y * code.width * 4, (y + 1) * code.width * 4), ((oy + y) * W + ox) * 4);
			const t0 = performance.now();
			const res = scanner.scan({ width: W, height: H, data: img });
			ms += performance.now() - t0;
			if (res.ok) ok += res.stats.cwOk / res.stats.cwTotal;
		}
		expect(ok / N).toBeGreaterThan(0.9);
		results.push(`JS (Bun/JSC) full scan of a 1920×1080 frame, 220×124 C4 code at ~7.3 px/cell: ${(ms / N).toFixed(1)} ms = ${(1000 / (ms / N)).toFixed(0)} frames/s; codewords decoded ${((ok / N) * 100).toFixed(0)} %`);
		console.log(`\n${results.join('\n')}`);
	}, 120_000);
});

describe('hostile input', () => {
	/** All packets of the first `frames` frames of a sender, without the visual layer. */
	function packets(tx: Sender, frames: number): Uint8Array[] {
		const out: Uint8Array[] = [];
		for (let i = 0; i < frames; i++) out.push(...(tx as unknown as { nextPackets(): Uint8Array[] }).nextPackets());
		return out;
	}

	test('a descriptor over the limit is refused before anything is allocated for it', async () => {
		const rx = new SafeReceiver({ maxBytes: 64 * 1024 });
		// a sender that claims a 1 GiB file
		const tx = new Sender({ payload: new Uint8Array(1000), meta: { name: 'huge.bin', fileSize: 1 << 30, crc: 0, flags: 1, payloadLength: 1000 } }, { mode: 1, ecc: 1, X: 60, Y: 60 });
		const actions = new Set<string>();
		for (const p of packets(tx, 6)) actions.add(await rx.push(p));
		expect(actions.has('refuse')).toBe(true);
		expect(rx.progress()?.state).toBe('refused');
		expect(await rx.tryFinish()).toBeNull();
	});

	test('the default limit is 32 MiB', async () => {
		expect(new SafeReceiver().maxBytes).toBe(DEFAULT_MAX_BYTES);
		expect(DEFAULT_MAX_BYTES).toBe(32 * 1024 * 1024);
		const rx = new SafeReceiver();
		const tx = new Sender({ payload: new Uint8Array(100), meta: { name: 'a', fileSize: DEFAULT_MAX_BYTES + 1, crc: 0, flags: 1, payloadLength: 100 } }, { mode: 1, ecc: 1, X: 60, Y: 60 });
		const actions = new Set<string>();
		for (const p of packets(tx, 4)) actions.add(await rx.push(p));
		expect(actions.has('refuse')).toBe(true);
		expect(() => new SafeReceiver({ maxBytes: 0 })).toThrow(RangeError);
		expect(() => new SafeReceiver({ maxBytes: 2 ** 40 })).toThrow(RangeError);
	});

	test('a DEFLATE bomb under a small declared size fails the check instead of inflating', async () => {
		const zeros = new Uint8Array(8 * 1024 * 1024);
		const prepared = await preparePayload(zeros, 'bomb.bin');
		expect(prepared.payload.length).toBeLessThan(20_000); // really compressed
		// lie about the size: the inflater is bounded by the declared 1000 bytes
		const tx = new Sender({ payload: prepared.payload, meta: { ...prepared.meta, fileSize: 1000, crc: 0 } }, { mode: 1, ecc: 1, X: 120, Y: 90 });
		const rx = new SafeReceiver({ maxBytes: 64 * 1024 });
		let out = null;
		for (const p of packets(tx, 60)) {
			await rx.push(p);
			out = (await rx.tryFinish()) ?? out;
			if (out) break;
		}
		expect(out).toEqual({ error: 'checksum' });
	});

	test('a fountain stream that never completes cannot grow memory without bound', async () => {
		const rx = new SafeReceiver({ maxBytes: 1024 }); // budget: 2 × 1 KiB + 4 MiB of accepted packets
		const tx = new Sender(await preparePayload(randomBytes(rng(1), 900), 'small.bin'), { mode: 1, ecc: 1, X: 60, Y: 60 });
		const all = packets(tx, 2);
		const desc = all.find((p) => readPacket(p).meta)!;
		const T = desc.length - 7;
		await rx.push(desc);
		// distinct symbols of block 0 that are never decoded (tryFinish is never called)
		let reset = false;
		const tid = readPacket(desc).tid;
		for (let esi = 0; esi < 65536 && !reset; esi++) {
			const msg = new Uint8Array(T + 7);
			writePacketHeader(msg, tid, 0, esi, false);
			reset = (await rx.push(sealPacket(msg))) === 'reset';
		}
		expect(reset).toBe(true);
		expect(rx.resets).toBe(1);
		expect(rx.progress()).toBeNull(); // everything dropped
	});

	test('a received name is sanitised (end to end)', async () => {
		const evil = '../../etc/\u202Epasswd\u0000\u001b[31m.txt';
		const res = await loop(new TextEncoder().encode('hello'), evil, { mode: 'c4', X: 60, Y: 60, s: 4 });
		expect(res.out.name).toBe('passwd[31m.txt');
		expect(decodeText(res.out.bytes)).toBe('hello');
	}, 30_000);

	test('sanitizeName', () => {
		expect(sanitizeName('report.pdf')).toBe('report.pdf');
		expect(sanitizeName('C:\\Users\\x\\evil.exe')).toBe('evil.exe');
		expect(sanitizeName('/abs/path/')).toBe('file');
		expect(sanitizeName('..')).toBe('file');
		expect(sanitizeName('.')).toBe('file');
		expect(sanitizeName('a/..')).toBe('file');
		expect(sanitizeName('')).toBe('file');
		expect(sanitizeName(undefined)).toBe('file');
		expect(sanitizeName('name. . ')).toBe('name');
		expect(sanitizeName('a<b>c:d"e|f?g*h')).toBe('a_b_c_d_e_f_g_h');
		expect(sanitizeName('\u202Egpj.exe')).toBe('gpj.exe');
		expect(sanitizeName('tab\there\nnew\u0085line')).toBe('tabherenewline');
		expect(sanitizeName('文件名.txt')).toBe('文件名.txt');
		const long = sanitizeName('😀'.repeat(300));
		expect(Array.from(long).length).toBe(120);
		expect(long).toBe('😀'.repeat(120));
	});

	test('decodeText', () => {
		const enc = (s: string) => new TextEncoder().encode(s);
		expect(decodeText(enc('hello\n\tworld\r\n'))).toBe('hello\n\tworld\r\n');
		expect(decodeText(enc('中文 🙂'))).toBe('中文 🙂');
		expect(decodeText(Uint8Array.from([0xff, 0xfe, 0x00]))).toBeUndefined(); // not UTF-8
		expect(decodeText(Uint8Array.from([0xe4, 0xb8]))).toBeUndefined(); // truncated sequence
		expect(decodeText(enc('a\u0000b'))).toBeUndefined(); // binary
		expect(decodeText(enc('\u001b[2J'))).toBeUndefined(); // terminal escapes
		expect(decodeText(enc('x'.repeat(11)), 10)).toBeUndefined(); // too long
		expect(decodeText(new Uint8Array(0))).toBe('');
	});

	test('sender geometry follows the integration guide', () => {
		// laptop, 640 × 480 CSS px at DPR 2: ~0.75 mm cells → about 150 on the short side
		// (the whole-pixel cell size rounds it, as in the reference sender)
		const g = senderGeometry(640, 480, 2, 0.25);
		expect(g.s).toBeGreaterThanOrEqual(3);
		expect(Math.min(g.X, g.Y)).toBeGreaterThanOrEqual(140);
		expect(Math.min(g.X, g.Y)).toBeLessThanOrEqual(160);
		expect((g.X + 4) * g.s).toBeLessThanOrEqual(1280);
		expect((g.Y + 4) * g.s).toBeLessThanOrEqual(960);
		// a wide strip keeps the aspect ratio ≤ 2.4
		const w = senderGeometry(1600, 300, 1, 0.25);
		expect(w.X / w.Y).toBeLessThanOrEqual(2.4);
		// a phone: 0.165 mm per CSS px
		const p = senderGeometry(360, 360, 3, 0.165);
		expect(Number.isInteger(p.s) && p.s >= 3).toBe(true);
		expect(Math.min(p.X, p.Y)).toBeGreaterThanOrEqual(52);
		// grids stay inside the format's limits
		const big = senderGeometry(5000, 3000, 2, 0.25);
		expect(Math.max(big.X, big.Y)).toBeLessThanOrEqual(511);
		void encodeMeta;
	});
});
