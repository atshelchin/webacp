// Files the person attaches (composer, paste, drop) or picks for a device card:
// images as images (smaller copies when large), text files as text, other
// files by name and size only.
import type { Attachment } from './types.ts';
import { newId } from './util.ts';

/** Pasted text this long becomes a card instead of filling the box. */
export const PASTE_CARD_CHARS = 1500;
export const PASTE_CARD_LINES = 20;
export const MAX_SIDE = 2000;
export const MAX_IMAGE_BYTES = 3_500_000;
export const MAX_TEXT = 200_000;
export const JPEG_QUALITY = 0.86;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export const lineCount = (text = '') => text.split('\n').length;
export const isLongPaste = (text: string) => text.length > PASTE_CARD_CHARS || lineCount(text) > PASTE_CARD_LINES;

export function pastedText(text: string): Attachment {
	const first = text.trim().split('\n')[0]!.trim();
	return {
		id: newId(),
		name: first.length > 60 ? `${first.slice(0, 60)}…` : first || 'Pasted text',
		mime: 'text/plain',
		size: new Blob([text]).size,
		kind: 'text',
		text,
		pasted: true,
	};
}

export function isText(file: { type: string; name: string }) {
	return (
		/^text\/|json|xml|csv|javascript|typescript|yaml|markdown|x-sh|x-python|x-rust|toml/.test(file.type) ||
		/\.(txt|md|markdown|csv|tsv|json|jsonl|ts|tsx|js|jsx|mjs|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|php|sh|zsh|html|css|scss|svelte|vue|yml|yaml|xml|toml|ini|env|log|sql|graphql)$/i.test(file.name)
	);
}

export const cutText = (body: string, max = MAX_TEXT) => (body.length > max ? `${body.slice(0, max)}\n[cut to ${max} of ${body.length} characters]` : body);

/** Decoding and re-encoding images: the browser's canvas by default, fakes in tests. */
export interface ImageCodec {
	/** The image's size, or null when it cannot be decoded. */
	decode(blob: Blob): Promise<{ width: number; height: number; source: CanvasImageSource } | null>;
	shrink(source: CanvasImageSource | Blob, maxSide: number, quality: number): Promise<string>;
	dataUrl(blob: Blob): Promise<string>;
}

/** Keep the file as it is when the model can take it (a common type, ≤ 3.5 MB, ≤ 2000 px); else a JPEG copy. */
export const keepImage = (type: string, size: number, width: number, height: number) => IMAGE_TYPES.includes(type) && size <= MAX_IMAGE_BYTES && Math.max(width, height) <= MAX_SIDE;

export async function readAttachment(file: File, codec: ImageCodec): Promise<Attachment> {
	const base = { id: newId(), name: file.name || 'pasted', mime: file.type, size: file.size };
	if (file.type.startsWith('image/')) {
		const image = await codec.decode(file).catch(() => null);
		if (!image) return { ...base, kind: 'other' };
		const keep = keepImage(file.type, file.size, image.width, image.height);
		const dataUrl = keep ? await codec.dataUrl(file) : await codec.shrink(image.source, MAX_SIDE, JPEG_QUALITY);
		return { ...base, kind: 'image', mime: keep ? file.type : 'image/jpeg', dataUrl };
	}
	if (isText(file)) return { ...base, kind: 'text', text: cutText(await file.text()) };
	return { ...base, kind: 'other' };
}

export const dataOf = (dataUrl: string) => dataUrl.slice(dataUrl.indexOf(',') + 1);

export function formatSize(bytes: number) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const readDataUrl = (blob: Blob) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});

/** The browser's codec: createImageBitmap + canvas. */
export const browserCodec: ImageCodec = {
	async decode(blob) {
		const bitmap = await createImageBitmap(blob);
		return { width: bitmap.width, height: bitmap.height, source: bitmap };
	},
	async shrink(source, maxSide, quality) {
		const image = source instanceof Blob ? await createImageBitmap(source) : source;
		const any = image as any;
		const width = any.videoWidth || any.naturalWidth || any.width;
		const height = any.videoHeight || any.naturalHeight || any.height;
		const scale = Math.min(1, maxSide / Math.max(width, height, 1));
		const canvas = document.createElement('canvas');
		canvas.width = Math.max(1, Math.round(width * scale));
		canvas.height = Math.max(1, Math.round(height * scale));
		canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
		return canvas.toDataURL('image/jpeg', quality);
	},
	dataUrl: readDataUrl,
};
