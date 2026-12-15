// The `zip` sandbox library (src/algo/zip.ts): archives made by the system `zip`
// (Info-ZIP: stored, deflated, zip64, nested dirs, empty files) and hand-built hostile
// archives (CRC mismatch, zip bombs, overlapping entries, path traversal, truncation).
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zip } from '../src/algo/zip.ts';

const enc = new TextEncoder();
const MiB = 1024 * 1024;

describe('streams', () => {
	test('deflateRaw/inflateRaw, deflate/inflate, gzip/gunzip round trips; CRC-32 check value', async () => {
		const data = enc.encode('GenUI '.repeat(10_000));
		for (const [c, d] of [
			[zip.deflateRaw, zip.inflateRaw],
			[zip.deflate, zip.inflate],
			[zip.gzip, zip.gunzip],
		] as const) {
			const packed = await c(data);
			expect(packed.length).toBeLessThan(data.length / 50);
			expect(await d(packed)).toEqual(data);
		}
		expect(zip.crc32(enc.encode('123456789'))).toBe(0xcbf43926);
		expect(zip.crc32(new Uint8Array())).toBe(0);
	});
	test('interoperates with the platform zlib (Bun.gzipSync / inflateSync)', async () => {
		const data = crypto.getRandomValues(new Uint8Array(50_000));
		expect(await zip.gunzip(Bun.gzipSync(data))).toEqual(data);
		expect(Bun.inflateSync(await zip.deflateRaw(data))).toEqual(data);
	});
	test('a bomb is stopped at maxSize, truncated and corrupt streams are rejected', async () => {
		const bomb = await zip.deflateRaw(new Uint8Array(80 * MiB)); // ~80 KB that inflate to 80 MiB
		expect(bomb.length).toBeLessThan(200_000);
		await expect(zip.inflateRaw(bomb, { maxSize: MiB })).rejects.toThrow(/exceeds 1048576/);
		await expect(zip.gunzip(Bun.gzipSync(new Uint8Array(80 * MiB)), { maxSize: MiB })).rejects.toBeInstanceOf(zip.ZipError);
		const gz = await zip.gzip(enc.encode('hello world'));
		await expect(zip.gunzip(gz.slice(0, gz.length - 4))).rejects.toBeInstanceOf(zip.ZipError);
		await expect(zip.inflate(enc.encode('not zlib at all'))).rejects.toBeInstanceOf(zip.ZipError);
		await expect(zip.inflateRaw(new Uint8Array(10), { maxSize: -1 })).rejects.toThrow(RangeError);
	});
});

// ---- Archives made by Info-ZIP ---------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), 'genui-algo-zip-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const hasZip = Bun.spawnSync(['zip', '-v'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;

function infoZip(flags: string[]): Uint8Array {
	const src = join(work, 'src');
	rmSync(src, { recursive: true, force: true });
	mkdirSync(join(src, 'dir', 'sub'), { recursive: true });
	writeFileSync(join(src, 'hello.txt'), 'hello\n');
	writeFileSync(join(src, 'empty.txt'), '');
	writeFileSync(join(src, 'dir', 'sub', 'big.txt'), 'zip me '.repeat(5000));
	writeFileSync(join(src, 'dir', '名字.txt'), 'unicode name');
	const out = join(work, `${flags.join('')}.zip`);
	rmSync(out, { force: true });
	const r = Bun.spawnSync(['zip', '-q', '-r', ...flags, out, '.'], { cwd: src });
	if (r.exitCode !== 0) throw new Error(`zip failed: ${r.stderr}`);
	return new Uint8Array(require('node:fs').readFileSync(out));
}

describe.if(hasZip)('Info-ZIP archives', () => {
	for (const [label, flags] of [
		['deflated', []],
		['stored', ['-0']],
		['zip64', ['-fz']],
	] as const) {
		test(`${label}: names, sizes, directories, contents`, async () => {
			const entries = zip.unzip(infoZip([...flags]));
			const byName = new Map(entries.map((e) => [e.name, e]));
			expect([...byName.keys()].sort()).toEqual(['dir/', 'dir/sub/', 'dir/sub/big.txt', 'dir/名字.txt', 'empty.txt', 'hello.txt']);
			expect(byName.get('dir/')!.directory).toBe(true);
			expect(await byName.get('hello.txt')!.text()).toBe('hello\n');
			expect((await byName.get('empty.txt')!.bytes()).length).toBe(0);
			const big = byName.get('dir/sub/big.txt')!;
			expect(big.size).toBe(35_000);
			expect(big.method).toBe(label === 'stored' ? 0 : 8);
			expect(await big.text()).toBe('zip me '.repeat(5000));
			expect(await byName.get('dir/名字.txt')!.text()).toBe('unicode name');
			expect(entries.every((e) => !e.unsafe && !e.encrypted)).toBe(true);
			expect(big.modified).toBeInstanceOf(Date);
		});
	}
});

// ---- Hand-built archives -----------------------------------------------------------------

interface Spec {
	name: string;
	data: Uint8Array;
	/** Compressed bytes to store instead of `data` (method 8). */
	deflated?: Uint8Array;
	crc?: number;
	size?: number;
}

/** A minimal zip writer (no data descriptors, no zip64) for crafting test archives. */
function build(specs: Spec[], o: { overlap?: boolean } = {}): Uint8Array {
	const parts: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let offset = 0;
	let first = 0;
	for (const [i, s] of specs.entries()) {
		const name = enc.encode(s.name);
		const body = s.deflated ?? s.data;
		const method = s.deflated ? 8 : 0;
		const crc = s.crc ?? zip.crc32(s.data);
		const size = s.size ?? s.data.length;
		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint16(4, 20, true);
		local.setUint16(6, 0x800, true);
		local.setUint16(8, method, true);
		local.setUint32(14, crc, true);
		local.setUint32(18, body.length, true);
		local.setUint32(22, size, true);
		local.setUint16(26, name.length, true);
		const at = o.overlap && i > 0 ? first : offset;
		if (i === 0) first = offset;
		if (!(o.overlap && i > 0)) {
			parts.push(new Uint8Array(local.buffer), name, body);
			offset += 30 + name.length + body.length;
		}
		const c = new DataView(new ArrayBuffer(46));
		c.setUint32(0, 0x02014b50, true);
		c.setUint16(4, 20, true);
		c.setUint16(6, 20, true);
		c.setUint16(8, 0x800, true);
		c.setUint16(10, method, true);
		c.setUint32(16, crc, true);
		c.setUint32(20, body.length, true);
		c.setUint32(24, size, true);
		c.setUint16(28, name.length, true);
		c.setUint32(42, at, true);
		central.push(new Uint8Array(c.buffer), name);
	}
	const cdSize = central.reduce((n, p) => n + p.length, 0);
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(8, specs.length, true);
	end.setUint16(10, specs.length, true);
	end.setUint32(12, cdSize, true);
	end.setUint32(16, offset, true);
	const all = [...parts, ...central, new Uint8Array(end.buffer)];
	const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
	let p = 0;
	for (const a of all) out.set(a, p), (p += a.length);
	return out;
}

describe('hostile archives', () => {
	test('the hand-built writer produces readable archives (sanity)', async () => {
		const data = enc.encode('payload');
		const [e] = zip.unzip(build([{ name: 'a.txt', data }, { name: 'b.bin', data: new Uint8Array(3), deflated: await zip.deflateRaw(new Uint8Array(3)) }]));
		expect(await e.text()).toBe('payload');
	});

	test('CRC-32 mismatch is detected', async () => {
		const [e] = zip.unzip(build([{ name: 'a.txt', data: enc.encode('payload'), crc: 0x12345678 }]));
		await expect(e.bytes()).rejects.toThrow(/CRC-32 mismatch/);
	});

	test('zip bomb: declared 1 KB, inflates to 80 MiB → stopped at the declared size', async () => {
		const deflated = await zip.deflateRaw(new Uint8Array(80 * MiB));
		const [e] = zip.unzip(build([{ name: 'bomb.bin', data: new Uint8Array(0), deflated, size: 1024, crc: 0 }]));
		expect(e.size).toBe(1024);
		await expect(e.bytes()).rejects.toThrow(/exceeds 1024 bytes/);
	});

	test('zip bomb: honest but huge declared sizes are refused before inflating', async () => {
		const deflated = await zip.deflateRaw(new Uint8Array(4 * MiB));
		const archive = build([{ name: 'big.bin', data: new Uint8Array(0), deflated, size: 4 * MiB, crc: zip.crc32(new Uint8Array(4 * MiB)) }]);
		const [e] = zip.unzip(archive, { maxEntrySize: MiB });
		await expect(e.bytes()).rejects.toThrow(/larger than/);
		expect(() => zip.unzip(archive, { maxTotalSize: MiB })).toThrow(/declared total/);
		expect((await zip.unzip(archive)[0].bytes()).length).toBe(4 * MiB);
	});

	test('overlapping entries (non-recursive zip bomb) are refused', () => {
		const data = enc.encode('shared kernel');
		expect(() => zip.unzip(build([{ name: 'a', data }, { name: 'b', data }, { name: 'c', data }], { overlap: true }))).toThrow(/overlap/);
	});

	test('dangerous names are reported, never used', async () => {
		const names = ['../evil.txt', '/etc/passwd', 'C:\\windows\\x', 'a/../../b', 'ok/../fine?', 'nul\u0000byte', 'safe/dir/file.txt', '..hidden'];
		const entries = zip.unzip(build(names.map((name) => ({ name, data: enc.encode(name) }))));
		expect(Object.fromEntries(entries.map((e) => [e.name, e.unsafe]))).toEqual({
			'../evil.txt': true,
			'/etc/passwd': true,
			'C:\\windows\\x': true,
			'a/../../b': true,
			'ok/../fine?': true,
			'nul\u0000byte': true,
			'safe/dir/file.txt': false,
			'..hidden': false,
		});
		expect(await entries[0].text()).toBe('../evil.txt');
	});

	test('truncated, garbage and over-limit archives throw ZipError', () => {
		const good = build([{ name: 'a.txt', data: enc.encode('x'.repeat(100)) }, { name: 'b.txt', data: enc.encode('y') }]);
		expect(() => zip.unzip(good.slice(0, good.length - 1))).toThrow(zip.ZipError);
		expect(() => zip.unzip(good.slice(0, 40))).toThrow(zip.ZipError);
		expect(() => zip.unzip(new Uint8Array(10))).toThrow(/too short/);
		expect(() => zip.unzip(enc.encode('PK'.repeat(100)))).toThrow(zip.ZipError);
		expect(() => zip.unzip(good, { maxEntries: 1 })).toThrow(/2 entries/);
		const lying = good.slice();
		new DataView(lying.buffer).setUint32(lying.length - 6, 5, true); // central directory offset → inside the data
		expect(() => zip.unzip(lying)).toThrow(zip.ZipError);
		expect(() => zip.unzip('nope' as any)).toThrow(TypeError);
	});

	test('unsupported methods and encrypted entries are listed but not extracted', async () => {
		const archive = build([{ name: 'x', data: enc.encode('abc') }]);
		const dv = new DataView(archive.buffer);
		const cd = archive.length - 22 - 46 - 1;
		dv.setUint16(cd + 10, 12, true); // bzip2
		dv.setUint16(cd + 8, 0x801, true); // + encrypted
		const [e] = zip.unzip(archive);
		expect(e.method).toBe(12);
		expect(e.encrypted).toBe(true);
		await expect(e.bytes()).rejects.toThrow(/encrypted/);
	});
});
