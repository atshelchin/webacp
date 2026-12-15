// The `zip` sandbox library: DEFLATE / zlib / gzip through the platform's
// (De)CompressionStream, and a strict zip reader (central directory; stored and
// deflated entries; zip64; CRC-32 checked). Zip bombs are the threat: every
// decompression has an output cap, an entry may never inflate past its declared size,
// declared totals are capped up front, and entries whose data overlap are refused.
// Entry names are reported (with `unsafe` for traversal/absolute paths), never used.

const MiB = 1024 * 1024;
/** Default output cap of one inflate/gunzip call and of one zip entry. */
const MAX_OUTPUT = 64 * MiB;
const MAX_TOTAL = 256 * MiB;
const MAX_ENTRIES = 10_000;
/** Input slice fed per write: bounds how far one chunk can overshoot a cap (DEFLATE
 * expands at most ~1032:1, so ≤ ~17 MiB). */
const SLICE = 16 * 1024;

export class ZipError extends Error {
	override name = 'ZipError';
}

type Format = 'deflate-raw' | 'deflate' | 'gzip';
export interface LimitOptions {
	/** Maximum output bytes (default 64 MiB); exceeding it rejects with ZipError. */
	maxSize?: number;
}

function bytesOf(input: unknown, what: string): Uint8Array {
	// Streams refuse views of a SharedArrayBuffer: copy those.
	if (input instanceof Uint8Array) return input.buffer instanceof ArrayBuffer ? input : input.slice();
	if (input instanceof ArrayBuffer) return new Uint8Array(input);
	if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	throw new TypeError(`${what}: expected Uint8Array or ArrayBuffer`);
}

function limitOf(o: LimitOptions | undefined, fallback: number): number {
	const n = o?.maxSize ?? fallback;
	if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('maxSize must be a non-negative integer');
	return n;
}

/** Pushes `input` through a transform in small slices and collects at most `max` bytes. */
async function pipe(stream: TransformStream<BufferSource, Uint8Array>, input: Uint8Array, max: number, what: string): Promise<Uint8Array> {
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();
	let stop = false;
	const feeding = (async () => {
		for (let i = 0; i < input.length && !stop; i += SLICE) await writer.write(input.subarray(i, i + SLICE) as Uint8Array<ArrayBuffer>);
		if (!stop) await writer.close();
	})();
	feeding.catch(() => {});
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.length;
			if (total > max) throw new ZipError(`${what}: output exceeds ${max} bytes`);
			chunks.push(value);
		}
		await feeding;
	} catch (e) {
		stop = true;
		reader.cancel().catch(() => {});
		writer.abort().catch(() => {});
		if (e instanceof ZipError) throw e;
		throw new ZipError(`${what}: ${e instanceof Error ? e.message : String(e)}`);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const c of chunks) out.set(c, at), (at += c.length);
	return out;
}

const decompress = (format: Format, what: string) => async (data: Uint8Array | ArrayBuffer, o?: LimitOptions) =>
	pipe(new DecompressionStream(format), bytesOf(data, what), limitOf(o, MAX_OUTPUT), what);
const compress = (format: Format, what: string) => async (data: Uint8Array | ArrayBuffer) =>
	pipe(new CompressionStream(format), bytesOf(data, what), Number.MAX_SAFE_INTEGER, what);

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

/** CRC-32 (IEEE, as zip/gzip/PNG use), unsigned. */
function crc32(data: Uint8Array | ArrayBuffer, seed = 0): number {
	const b = bytesOf(data, 'crc32');
	let c = ~seed >>> 0;
	for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
	return ~c >>> 0;
}

// ---- Zip reader ----------------------------------------------------------------------

export interface ZipEntry {
	name: string;
	/** Uncompressed size as declared by the archive (extraction refuses to exceed it). */
	size: number;
	compressedSize: number;
	/** 0 = stored, 8 = deflated; others are listed but cannot be extracted. */
	method: number;
	crc32: number;
	directory: boolean;
	encrypted: boolean;
	/** The name is absolute, climbs out with "..", has a drive letter, backslashes or control characters. */
	unsafe: boolean;
	/** Last-modified time from the DOS fields (local time, 2-second resolution), or null. */
	modified: Date | null;
	comment: string;
	/** The entry's content; checks the size and the CRC-32. */
	bytes(): Promise<Uint8Array>;
	/** The content decoded as UTF-8 (BOM stripped). */
	text(): Promise<string>;
}

export interface UnzipOptions {
	/** Most entries accepted (default 10 000). */
	maxEntries?: number;
	/** Largest single entry, uncompressed (default 64 MiB). */
	maxEntrySize?: number;
	/** Most bytes the archive may declare and extraction may produce in total (default 256 MiB). */
	maxTotalSize?: number;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const latin1 = new TextDecoder('latin1');

/** Names are UTF-8 when flagged, and in practice usually even when not (macOS, 7-Zip);
 * what is not valid UTF-8 is read as Latin-1 (close to the CP437 of old DOS archives). */
function decodeName(b: Uint8Array): string {
	try {
		return utf8.decode(b);
	} catch {
		return latin1.decode(b);
	}
}

function unsafeName(name: string): boolean {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this looks for
	if (/[\u0000-\u001f\\]/.test(name) || /^[a-zA-Z]:/.test(name) || name.startsWith('/')) return true;
	return name.split('/').some((s) => s === '..');
}

function dosDate(date: number, time: number): Date | null {
	if (!date) return null;
	const d = new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
	return Number.isNaN(d.getTime()) ? null : d;
}

/** Reads the central directory of a zip archive. Throws ZipError when the structure is
 * invalid or over the limits; entry contents are read lazily with `entry.bytes()`. */
function unzip(data: Uint8Array | ArrayBuffer, options: UnzipOptions = {}): ZipEntry[] {
	const buf = bytesOf(data, 'unzip');
	const maxEntries = options.maxEntries ?? MAX_ENTRIES;
	const maxEntrySize = options.maxEntrySize ?? MAX_OUTPUT;
	const maxTotal = options.maxTotalSize ?? MAX_TOTAL;
	const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const len = buf.length;
	const fail = (m: string): never => {
		throw new ZipError(`unzip: ${m}`);
	};
	const need = (at: number, n: number, what: string) => {
		if (at < 0 || n < 0 || at + n > len) fail(`${what} is out of bounds`);
	};
	const u16 = (at: number) => dv.getUint16(at, true);
	const u32 = (at: number) => dv.getUint32(at, true);
	const u64 = (at: number) => {
		const v = dv.getBigUint64(at, true);
		if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail('a zip64 value is too large');
		return Number(v);
	};

	// End of central directory: the last signature whose comment reaches the end exactly.
	if (len < 22) fail('not a zip archive (too short)');
	let eocd = -1;
	for (let i = len - 22; i >= Math.max(0, len - 22 - 0xffff); i--) {
		if (u32(i) === 0x06054b50 && i + 22 + u16(i + 20) === len) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) fail('not a zip archive (no end of central directory)');
	if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) fail('multi-disk archives are not supported');
	let count = u16(eocd + 10);
	let cdSize = u32(eocd + 12);
	let cdOffset = u32(eocd + 16);
	if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		const loc = eocd - 20;
		if (loc < 0 || u32(loc) !== 0x07064b50) fail('zip64 locator missing');
		const z = u64(loc + 8);
		need(z, 56, 'zip64 end of central directory');
		if (u32(z) !== 0x06064b50) fail('zip64 end of central directory missing');
		count = u64(z + 32);
		cdSize = u64(z + 40);
		cdOffset = u64(z + 48);
	}
	if (count > maxEntries) fail(`${count} entries (limit ${maxEntries})`);
	need(cdOffset, cdSize, 'central directory');

	const entries: ZipEntry[] = [];
	const ranges: [number, number, string][] = [];
	let declared = 0;
	let produced = 0;
	let at = cdOffset;
	for (let n = 0; n < count; n++) {
		need(at, 46, 'central directory entry');
		if (u32(at) !== 0x02014b50) fail('bad central directory entry signature');
		const flags = u16(at + 8);
		const method = u16(at + 10);
		const [time, date] = [u16(at + 12), u16(at + 14)];
		const crc = u32(at + 16);
		let csize = u32(at + 20);
		let usize = u32(at + 24);
		const [nameLen, extraLen, commentLen] = [u16(at + 28), u16(at + 30), u16(at + 32)];
		let offset = u32(at + 42);
		need(at + 46, nameLen + extraLen + commentLen, 'entry name/extra/comment');
		if (at + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) fail('central directory entry runs past the directory');
		const rawName = buf.subarray(at + 46, at + 46 + nameLen);
		let name = decodeName(rawName);
		for (let x = at + 46 + nameLen, end = x + extraLen; x + 4 <= end; ) {
			const [id, size] = [u16(x), u16(x + 2)];
			if (x + 4 + size > end) fail(`extra field of "${name}" runs past its entry`);
			// Info-ZIP Unicode Path: the UTF-8 name, valid while the CRC of the plain name matches.
			if (id === 0x7075 && size > 5 && buf[x + 4] === 1 && u32(x + 5) === crc32(rawName)) name = decodeName(buf.subarray(x + 9, x + 4 + size));
			// zip64 extended information: the 0xFFFFFFFF fields follow, in this order.
			if (id === 0x0001) {
				let p = x + 4;
				const take = () => (p + 8 > x + 4 + size ? fail(`zip64 field of "${name}" is short`) : ((p += 8), u64(p - 8)));
				if (usize === 0xffffffff) usize = take();
				if (csize === 0xffffffff) csize = take();
				if (offset === 0xffffffff) offset = take();
			}
			x += 4 + size;
		}
		const comment = decodeName(buf.subarray(at + 46 + nameLen + extraLen, at + 46 + nameLen + extraLen + commentLen));
		at += 46 + nameLen + extraLen + commentLen;

		need(offset, 30, `local header of "${name}"`);
		if (u32(offset) !== 0x04034b50) fail(`bad local header signature for "${name}"`);
		const start = offset + 30 + u16(offset + 26) + u16(offset + 28);
		need(start, csize, `data of "${name}"`);
		if (start + csize > cdOffset) fail(`data of "${name}" overlaps the central directory`);
		ranges.push([offset, start + csize, name]);
		if (method === 0 && csize !== usize) fail(`stored entry "${name}" has different sizes`);
		declared += usize;
		if (declared > maxTotal) fail(`declared total size exceeds ${maxTotal} bytes`);

		const encrypted = (flags & 1) !== 0;
		const raw = buf.subarray(start, start + csize);
		const bytes = async (): Promise<Uint8Array> => {
			if (encrypted) throw new ZipError(`unzip: "${name}" is encrypted`);
			if (usize > maxEntrySize) throw new ZipError(`unzip: "${name}" is larger than ${maxEntrySize} bytes`);
			if (produced + usize > maxTotal) throw new ZipError(`unzip: total extracted size exceeds ${maxTotal} bytes`);
			let out: Uint8Array;
			if (method === 0) out = raw.slice();
			else if (method === 8) out = await pipe(new DecompressionStream('deflate-raw'), raw, usize, `unzip "${name}"`);
			else throw new ZipError(`unzip: "${name}" uses unsupported compression method ${method}`);
			if (out.length !== usize) throw new ZipError(`unzip: "${name}" is ${out.length} bytes, declared ${usize}`);
			if (crc32(out) !== crc) throw new ZipError(`unzip: CRC-32 mismatch in "${name}"`);
			produced += out.length;
			return out;
		};
		entries.push({
			name,
			size: usize,
			compressedSize: csize,
			method,
			crc32: crc,
			directory: name.endsWith('/'),
			encrypted,
			unsafe: unsafeName(name),
			modified: dosDate(date, time),
			comment,
			bytes,
			text: async () => new TextDecoder().decode(await bytes()),
		});
	}
	ranges.sort((a, b) => a[0] - b[0]);
	for (let i = 1; i < ranges.length; i++) if (ranges[i][0] < ranges[i - 1][1]) fail(`entries "${ranges[i - 1][2]}" and "${ranges[i][2]}" overlap`);
	return entries;
}

export const zip = {
	/** Raw DEFLATE (RFC 1951), as in zip entries and miniz_oxide. */
	inflateRaw: decompress('deflate-raw', 'inflateRaw'),
	deflateRaw: compress('deflate-raw', 'deflateRaw'),
	/** zlib-wrapped DEFLATE (RFC 1950). */
	inflate: decompress('deflate', 'inflate'),
	deflate: compress('deflate', 'deflate'),
	/** gzip (RFC 1952). */
	gunzip: decompress('gzip', 'gunzip'),
	gzip: compress('gzip', 'gzip'),
	unzip,
	crc32,
	ZipError,
};
