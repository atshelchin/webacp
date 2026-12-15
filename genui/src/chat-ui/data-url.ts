// Images and files of the conversation as data: URLs (kept out of ./lumen.ts, a lazy chunk).

/** The bytes of a base64 data: URL, or null. */
export function dataUrlBytes(url: string): Uint8Array | null {
	const m = /^data:[^,]*;base64,(.*)$/s.exec(url);
	if (!m) return null;
	try {
		const raw = atob(m[1]!.replace(/\s+/g, ''));
		const out = new Uint8Array(raw.length);
		for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

/** A file name for an image data: URL ("image.png"). */
export function imageName(url: string, base = 'image'): string {
	const ext = /^data:image\/(png|jpeg|gif|webp)/.exec(url)?.[1]?.replace('jpeg', 'jpg') ?? 'bin';
	return `${base}.${ext}`;
}
