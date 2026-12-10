// Files the person attaches (composer, paste, drop) or picks for the agent:
// images as images (smaller copies when large), text files as text, other
// files by name and size only.

export type Attachment = {
	id: number;
	name: string;
	mime: string;
	size: number;
	kind: 'image' | 'text' | 'other';
	/** Images: a data URL. */
	dataUrl?: string;
	/** Text files: the text (cut at MAX_TEXT). */
	text?: string;
	/** Long text pasted into the composer (sent as part of the message). */
	pasted?: boolean;
};

/** Pasted text this long becomes a card instead of filling the box. */
export const PASTE_CARD_CHARS = 1500;
export const PASTE_CARD_LINES = 20;

export function pastedText(text: string): Attachment {
	const first = text.trim().split('\n')[0].trim();
	return {
		id: nextId++,
		name: first.length > 60 ? `${first.slice(0, 60)}…` : first || 'Pasted text',
		mime: 'text/plain',
		size: new Blob([text]).size,
		kind: 'text',
		text,
		pasted: true
	};
}

export const lineCount = (text = '') => text.split('\n').length;

const MAX_SIDE = 2000;
const MAX_IMAGE_BYTES = 3_500_000;
const MAX_TEXT = 200_000;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
let nextId = 1;

export function isText(file: File) {
	return (
		/^text\/|json|xml|csv|javascript|typescript|yaml|markdown|x-sh|x-python|x-rust|toml/.test(file.type) ||
		/\.(txt|md|markdown|csv|tsv|json|jsonl|ts|tsx|js|jsx|mjs|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|php|sh|zsh|html|css|scss|svelte|vue|yml|yaml|xml|toml|ini|env|log|sql|graphql)$/i.test(file.name)
	);
}

const readDataUrl = (blob: Blob) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});

/** A JPEG data URL at most `maxSide` on its longer side. */
export async function shrinkImage(source: Blob | CanvasImageSource, maxSide = MAX_SIDE): Promise<string> {
	const bitmap = source instanceof Blob ? await createImageBitmap(source) : source;
	const width = (bitmap as any).videoWidth || (bitmap as any).width;
	const height = (bitmap as any).videoHeight || (bitmap as any).height;
	const scale = Math.min(1, maxSide / Math.max(width, height));
	const canvas = document.createElement('canvas');
	canvas.width = Math.round(width * scale);
	canvas.height = Math.round(height * scale);
	canvas.getContext('2d')!.drawImage(bitmap as CanvasImageSource, 0, 0, canvas.width, canvas.height);
	return canvas.toDataURL('image/jpeg', 0.86);
}

export async function readAttachment(file: File): Promise<Attachment> {
	const base = { id: nextId++, name: file.name || 'pasted', mime: file.type, size: file.size };
	if (file.type.startsWith('image/')) {
		const bitmap = await createImageBitmap(file).catch(() => null);
		if (!bitmap) return { ...base, kind: 'other' };
		const keep = IMAGE_TYPES.includes(file.type) && file.size <= MAX_IMAGE_BYTES && Math.max(bitmap.width, bitmap.height) <= MAX_SIDE;
		const dataUrl = keep ? await readDataUrl(file) : await shrinkImage(bitmap);
		return { ...base, kind: 'image', mime: keep ? file.type : 'image/jpeg', dataUrl };
	}
	if (isText(file)) {
		const body = await file.text();
		const text = body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT)}\n[cut to ${MAX_TEXT} of ${body.length} characters]` : body;
		return { ...base, kind: 'text', text };
	}
	return { ...base, kind: 'other' };
}

export const dataOf = (dataUrl: string) => dataUrl.slice(dataUrl.indexOf(',') + 1);

export function formatSize(bytes: number) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
