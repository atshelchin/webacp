// Files the person attaches (composer, paste, drop) or picks for a device card:
// images as images (smaller copies when large), text files as text, PDFs/media/binary
// files with bytes (up to MAX_BINARY_BYTES) and safe blob URLs for preview & upload.

export interface ExtractedSheet {
	name: string;
	totalRows: number;
	totalCols: number;
	rowStart: number;
	rowEnd: number;
	headers: string[];
	rows: string[][];
	truncatedRows: boolean;
	truncatedCols: boolean;
}

export interface ExtractedSlide {
	number: number;
	title?: string;
	markdown: string;
}

export interface ExtractedDoc {
	format: string;
	title?: string;
	pageCount?: number;
	shownPages?: number[];
	sheets?: ExtractedSheet[];
	slides?: ExtractedSlide[];
	markdown: string;
	truncated: boolean;
	emptyTextLayer: boolean;
	hint?: string;
}

export interface UploadExtractedInfo {
	format: string;
	pageCount?: number;
	sheets?: { name: string; totalRows: number; totalCols: number }[];
	mdPath?: string;
	markdown?: string;
	preview?: string;
	truncated?: boolean;
	emptyTextLayer?: boolean;
	hint?: string;
}

export type OfficeDocumentKind = 'word' | 'sheet' | 'slides';
/** A file in the composer (or a queued message). */
export interface Attachment {
	id: number;
	name: string;
	mime: string;
	size: number;
	kind: 'image' | 'text' | 'other';
	/** Images: a data URL (re-encoded as JPEG 0.86 when > 3.5 MB, > 2000 px or not png/jpeg/gif/webp). */
	dataUrl?: string;
	/** Text files: the text (cut at 200 000 characters, with a note). */
	text?: string;
	/** Long pasted text (> 1500 chars or > 20 lines): sent as part of the message. */
	pasted?: boolean;
	/** Non-text / non-image files (PDF, audio, video, docx, zip, ...): base64 up to MAX_BINARY_BYTES. */
	base64?: string;
	/** Browser-local object URL for instant preview/download before and after sending. */
	blobUrl?: string;
	/** Computer path when attached via `@` workspace picker (avoids redundant upload). */
	workspacePath?: string;
}

/** Pasted text this long becomes a card instead of filling the box. */
export const PASTE_CARD_CHARS = 1500;
export const PASTE_CARD_LINES = 20;
export const MAX_SIDE = 2000;
export const MAX_IMAGE_BYTES = 3_500_000;
export const MAX_TEXT = 200_000;
export const MAX_BINARY_BYTES = 16 * 1024 * 1024;
export const MAX_KEPT_BINARY_BYTES = 4 * 1024 * 1024;
export const JPEG_QUALITY = 0.86;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

const EXT_MIME: Record<string, string> = {
	pdf: 'application/pdf',
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	m4a: 'audio/mp4',
	aac: 'audio/aac',
	ogg: 'audio/ogg',
	oga: 'audio/ogg',
	opus: 'audio/ogg',
	flac: 'audio/flac',
	mp4: 'video/mp4',
	m4v: 'video/mp4',
	webm: 'video/webm',
	mov: 'video/quicktime',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	docm: 'application/vnd.ms-word.document.macroenabled.12',
	doc: 'application/msword',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12',
	xlsb: 'application/vnd.ms-excel.sheet.binary.macroenabled.12',
	xls: 'application/vnd.ms-excel',
	ods: 'application/vnd.oasis.opendocument.spreadsheet',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	pptm: 'application/vnd.ms-powerpoint.presentation.macroenabled.12',
	ppt: 'application/vnd.ms-powerpoint',
	zip: 'application/zip',
};

export function inferAttachmentMime(name: string, mime = ''): string {
	const clean = mime.split(';')[0]?.trim() ?? '';
	if (clean && clean !== 'application/octet-stream') return clean;
	const ext = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
	return EXT_MIME[ext] ?? (clean || 'application/octet-stream');
}

export type AttachmentPreviewKind = 'image' | 'pdf' | 'audio' | 'video' | 'text' | 'other';

export function attachmentPreviewKind(mime = '', name = '', hasText = false): AttachmentPreviewKind {
	if (hasText) return 'text';
	const m = inferAttachmentMime(name, mime).toLowerCase();
	if (m === 'application/pdf') return 'pdf';
	if (m.startsWith('image/') && m !== 'image/svg+xml') return 'image';
	if (m.startsWith('audio/')) return 'audio';
	if (m.startsWith('video/')) return 'video';
	return 'other';
}

export function officeDocumentKind(mime = '', name = ''): OfficeDocumentKind | null {
	const m = inferAttachmentMime(name, mime).toLowerCase();
	const ext = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
	if (
		m.includes('wordprocessingml') ||
		m === 'application/msword' ||
		m.includes('ms-word') ||
		ext === 'docx' ||
		ext === 'docm' ||
		ext === 'doc'
	) {
		return 'word';
	}
	if (
		m.includes('spreadsheetml') ||
		m === 'application/vnd.ms-excel' ||
		m.includes('ms-excel') ||
		m.includes('opendocument.spreadsheet') ||
		ext === 'xlsx' ||
		ext === 'xlsm' ||
		ext === 'xlsb' ||
		ext === 'xls' ||
		ext === 'ods'
	) {
		return 'sheet';
	}
	if (
		m.includes('presentationml') ||
		m === 'application/vnd.ms-powerpoint' ||
		m.includes('ms-powerpoint') ||
		ext === 'pptx' ||
		ext === 'pptm' ||
		ext === 'ppt'
	) {
		return 'slides';
	}
	return null;
}

export function isExtractableDocument(mime = '', name = ''): boolean {
	return attachmentPreviewKind(mime, name) === 'pdf' || officeDocumentKind(mime, name) !== null;
}

export function attachmentBadgeLabel(
	mime = '',
	name = '',
	hasText = false,
): 'PDF' | 'DOC' | 'XLS' | 'PPT' | 'TXT' | 'AUD' | 'VID' | 'FILE' {
	const k = attachmentPreviewKind(mime, name, hasText);
	if (k === 'pdf') return 'PDF';
	if (k === 'text') return 'TXT';
	if (k === 'audio') return 'AUD';
	if (k === 'video') return 'VID';
	const office = officeDocumentKind(mime, name);
	if (office === 'word') return 'DOC';
	if (office === 'sheet') return 'XLS';
	if (office === 'slides') return 'PPT';
	return 'FILE';
}

export function formatUploadedAttachmentPrompt(
	name: string,
	mime: string,
	size: number,
	savedPath: string,
	extracted?: UploadExtractedInfo | null,
): string {
	const header = `[Attached file ${name} (${mime}, ${size} bytes), saved on this computer at ${savedPath}]`;
	if (!extracted) return header;
	const parts = [header];
	const safeName = name.replace(/"/g, "'");
	if (extracted.emptyTextLayer) {
		parts.push(
			`(${extracted.hint || 'This PDF appears to have no selectable text layer (likely scanned images).'})`,
		);
		return parts.join('\n');
	}
	if (extracted.markdown && !extracted.truncated) {
		const attrs = [
			`name="${safeName}"`,
			`format="${extracted.format}"`,
			extracted.pageCount !== undefined ? `pages="${extracted.pageCount}"` : '',
		]
			.filter(Boolean)
			.join(' ');
		parts.push(`<extracted-document ${attrs}>\n${extracted.markdown}\n</extracted-document>`);
		return parts.join('\n');
	}
	const details: string[] = [`format=${extracted.format}`];
	if (extracted.pageCount !== undefined) details.push(`pages=${extracted.pageCount}`);
	if (extracted.sheets?.length) {
		details.push(
			`sheets=[${extracted.sheets.map((s) => `${s.name} (${s.totalRows}x${s.totalCols})`).join(', ')}]`,
		);
	}
	if (extracted.mdPath) details.push(`extracted_md=${extracted.mdPath}`);
	parts.push(
		`[Document structure: ${details.join(' · ')}. Use MCP tool \`read_document\` on ${savedPath} (with \`pages\`, \`sheet\`, or \`rows\`) to inspect sections.]`,
	);
	if (extracted.preview) {
		parts.push(`<extracted-preview name="${safeName}">\n${extracted.preview}\n</extracted-preview>`);
	}
	return parts.join('\n');
}

/** MIME type safe for browser `blob:` URLs (never HTML/SVG/XML script containers). */
export function safeBlobMime(mime = '', name = ''): string {
	const k = attachmentPreviewKind(mime, name);
	const m = inferAttachmentMime(name, mime).toLowerCase();
	if (k === 'pdf') return 'application/pdf';
	if ((k === 'audio' || k === 'video') && /^(audio|video)\/[a-z0-9.+-]+$/.test(m)) return m;
	return 'application/octet-stream';
}

export function bytesToBase64(bytes: Uint8Array): string {
	let bin = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
	const raw = atob(b64.replace(/\s+/g, ''));
	const bytes = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
	return bytes;
}

// Pasting a log can mean many thousands of lines. Count the breaks
// without allocating one string per line just to show the attachment.
export function lineCount(text = '') {
	let count = 1;
	for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) count++;
	return count;
}
export const isLongPaste = (text: string) => text.length > PASTE_CARD_CHARS || lineCount(text) > PASTE_CARD_LINES;

export function pastedText(text: string, id: number): Attachment {
	const first = text.trim().split('\n', 1)[0]!.trim();
	return {
		id,
		name: first.length > 60 ? `${first.slice(0, 60)}…` : first || 'Pasted text',
		mime: 'text/plain',
		size: new Blob([text]).size,
		kind: 'text',
		text,
		pasted: true,
	};
}

export function isText(file: { type: string; name: string }) {
	if (isExtractableDocument(file.type, file.name)) return false;
	return (
		/(?:^text\/|[+/]xml(?:$|[+;])|^application\/xml(?:$|[+;])|json|csv|javascript|typescript|yaml|markdown|x-sh|x-python|x-rust|toml)/.test(file.type) ||
		/\.(txt|md|markdown|csv|tsv|json|jsonl|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|php|sh|zsh|html|css|scss|svelte|vue|astro|yml|yaml|xml|toml|ini|env|log|sql|graphql|tex|rst|prisma|proto)$/i.test(file.name)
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

export async function readAttachment(file: File, codec: ImageCodec, id: number): Promise<Attachment> {
	const mime = inferAttachmentMime(file.name, file.type);
	const base = { id, name: file.name || 'pasted', mime, size: file.size };
	if (file.type.startsWith('image/')) {
		const image = await codec.decode(file).catch(() => null);
		if (image) {
			const keep = keepImage(file.type, file.size, image.width, image.height);
			const dataUrl = keep ? await codec.dataUrl(file) : await codec.shrink(image.source, MAX_SIDE, JPEG_QUALITY);
			return { ...base, kind: 'image', mime: keep ? file.type : 'image/jpeg', dataUrl };
		}
	}
	if (isText(file)) return { ...base, kind: 'text', text: cutText(await file.text()) };
	const base64 = file.size <= MAX_BINARY_BYTES ? bytesToBase64(new Uint8Array(await file.arrayBuffer())) : undefined;
	const blobUrl =
		typeof document !== 'undefined' && typeof URL?.createObjectURL === 'function'
			? URL.createObjectURL(new Blob([file], { type: safeBlobMime(mime, file.name) }))
			: undefined;
	return {
		...base,
		kind: 'other',
		...(base64 !== undefined ? { base64 } : {}),
		...(blobUrl ? { blobUrl } : {}),
	};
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

// The demo accepts the rounded size directly. GenUI keeps a very thin
// image at least one pixel wide and tall.
export function jpeg(image: CanvasImageSource, width: number, height: number, maxSide: number, quality: number, minSide = 0): string {
	const scale = Math.min(1, maxSide / Math.max(width, height, minSide));
	const canvas = document.createElement('canvas');
	canvas.width = Math.max(minSide, Math.round(width * scale));
	canvas.height = Math.max(minSide, Math.round(height * scale));
	canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
	return canvas.toDataURL('image/jpeg', quality);
}

/** The browser's codec: createImageBitmap + canvas. */
export const browserCodec: ImageCodec = {
	async decode(blob) {
		const bitmap = await createImageBitmap(blob);
		return { width: bitmap.width, height: bitmap.height, source: bitmap };
	},
	async shrink(source, maxSide, quality) {
		const created = source instanceof Blob ? await createImageBitmap(source) : null;
		const image = created ?? (source as CanvasImageSource);
		try {
			const any = image as any;
			const width = any.videoWidth || any.naturalWidth || any.width;
			const height = any.videoHeight || any.naturalHeight || any.height;
			return jpeg(image, width, height, maxSide, quality, 1);
		} finally {
			created?.close();
		}
	},
	dataUrl: readDataUrl,
};
