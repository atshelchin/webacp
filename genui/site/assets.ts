// Files the site emits besides pages: images copied from the app directory under
// content-hashed names (cacheable forever), their intrinsic sizes (read from the file
// header, so <img> gets width/height and the layout does not shift), and Lucide icons
// serialised to inline SVG.
import { readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve, sep } from 'node:path';
import { escape } from './html.ts';
import { lucideIcon } from './schema.ts';

export interface Asset {
	/** Root-relative URL, e.g. "/assets/hero-1a2b3c4d.svg". */
	url: string;
	width?: number;
	height?: number;
	type: string;
}

export const hash = (data: string | Uint8Array): string => new Bun.CryptoHasher('sha256').update(data).digest('hex').slice(0, 10);

const TYPES: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.svg': 'image/svg+xml',
	'.ico': 'image/x-icon',
};

/** Width and height from the file header (PNG, JPEG, GIF, WebP, SVG); undefined when unknown. */
export function imageSize(data: Uint8Array, ext: string): { width: number; height: number } | undefined {
	const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const ascii = (at: number, n: number) => String.fromCharCode(...data.subarray(at, at + n));
	try {
		if (ext === '.png' && ascii(1, 3) === 'PNG') return { width: dv.getUint32(16), height: dv.getUint32(20) };
		if (ext === '.gif' && ascii(0, 3) === 'GIF') return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
		if ((ext === '.jpg' || ext === '.jpeg') && dv.getUint16(0) === 0xffd8) {
			let at = 2;
			while (at + 9 < data.length) {
				if (data[at] !== 0xff) return undefined;
				const marker = data[at + 1];
				const len = dv.getUint16(at + 2);
				// SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
				if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
					return { height: dv.getUint16(at + 5), width: dv.getUint16(at + 7) };
				}
				at += 2 + len;
			}
			return undefined;
		}
		if (ext === '.webp' && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
			const chunk = ascii(12, 4);
			if (chunk === 'VP8X') return { width: 1 + (data[24] | (data[25] << 8) | (data[26] << 16)), height: 1 + (data[27] | (data[28] << 8) | (data[29] << 16)) };
			if (chunk === 'VP8 ') return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
			if (chunk === 'VP8L') {
				const b = dv.getUint32(21, true);
				return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
			}
			return undefined;
		}
		if (ext === '.svg') {
			const text = new TextDecoder().decode(data.subarray(0, 4096));
			const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
			if (!tag) return undefined;
			const attr = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1];
			const num = (v?: string) => (v && /^\s*[\d.]+\s*(?:px)?\s*$/.test(v) ? Math.round(parseFloat(v)) : undefined);
			const w = num(attr('width'));
			const h = num(attr('height'));
			if (w && h) return { width: w, height: h };
			const vb = attr('viewBox')?.trim().split(/[\s,]+/).map(Number);
			if (vb?.length === 4 && vb[2] > 0 && vb[3] > 0) return { width: Math.round(vb[2]), height: Math.round(vb[3]) };
		}
	} catch {
		// a truncated header: no size
	}
	return undefined;
}

/** Copies files of the app directory into `assets/` once each, under content-hashed names. */
export class Assets {
	readonly files = new Map<string, Uint8Array | string>();
	#byPath = new Map<string, Asset>();

	constructor(readonly appDir: string) {}

	/** A file in the app directory (path relative to `from`, default the app directory). Throws a readable error. */
	file(path: string, at: string, from = this.appDir): Asset {
		const abs = resolve(from, path);
		if (!(abs === this.appDir || abs.startsWith(this.appDir + sep))) throw new Error(`${at}: ${JSON.stringify(path)} is outside the app directory`);
		const cached = this.#byPath.get(abs);
		if (cached) return cached;
		let data: Uint8Array;
		try {
			if (!statSync(abs).isFile()) throw new Error();
			data = readFileSync(abs);
		} catch {
			throw new Error(`${at}: file ${JSON.stringify(path)} not found`);
		}
		const ext = extname(abs).toLowerCase();
		const name = basename(abs, extname(abs)).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'file';
		const out = `assets/${name}-${hash(data)}${ext}`;
		this.files.set(out, data);
		const asset: Asset = { url: `/${out}`, type: TYPES[ext] ?? 'application/octet-stream', ...imageSize(data, ext) };
		this.#byPath.set(abs, asset);
		return asset;
	}

	/** Generated content (the stylesheet), under a content-hashed name. */
	add(name: string, ext: string, body: string): string {
		const out = `assets/${name}-${hash(body)}${ext}`;
		this.files.set(out, body);
		return `/${out}`;
	}
}

/** A Lucide icon as inline SVG markup (decorative: aria-hidden). */
export function iconSvg(name: string, size = 24, className = 'icon'): string {
	const node = lucideIcon(name);
	if (!node) throw new Error(`unknown icon "${name}"`);
	const children = node
		.map(([tag, props]) => {
			const a = Object.entries(props)
				.filter(([, v]) => v !== undefined)
				.map(([k, v]) => ` ${k}="${escape(String(v))}"`)
				.join('');
			return `<${tag}${a}/>`;
		})
		.join('');
	return `<svg class="${className}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${children}</svg>`;
}

export const fileMtime = (path: string): number => {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
};
