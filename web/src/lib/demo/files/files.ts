// Files the person attaches (composer, paste, drop) or picks for the agent:
// images as images (smaller copies when large), text files as text, other
// files by name and size only.

import {
	browserCodec, jpeg, MAX_SIDE, JPEG_QUALITY, pastedText as paste, readAttachment as read
} from '../../../../../clients/ts/attachments.ts';

export {
	PASTE_CARD_CHARS,
	PASTE_CARD_LINES,
	MAX_BINARY_BYTES,
	MAX_KEPT_BINARY_BYTES,
	isLongPaste,
	lineCount,
	isText,
	dataOf,
	formatSize,
	inferAttachmentMime,
	attachmentPreviewKind,
	officeDocumentKind,
	isExtractableDocument,
	attachmentBadgeLabel,
	formatUploadedAttachmentPrompt,
	safeBlobMime,
	bytesToBase64,
	base64ToBytes,
	type Attachment,
	type AttachmentPreviewKind,
	type OfficeDocumentKind,
	type ExtractedSheet,
	type ExtractedSlide,
	type ExtractedDoc,
	type UploadExtractedInfo
} from '../../../../../clients/ts/attachments.ts';

let nextId = 1;
const codec = { ...browserCodec, shrink: shrinkImage };
export const pastedText = (text: string) => paste(text, nextId++);
export const readAttachment = (file: File) => read(file, codec, nextId++);

/** A JPEG data URL at most `maxSide` on its longer side. */
export async function shrinkImage(source: Blob | CanvasImageSource, maxSide = MAX_SIDE): Promise<string> {
	const bitmap = source instanceof Blob ? await createImageBitmap(source) : source;
	const width = (bitmap as any).videoWidth || (bitmap as any).width;
	const height = (bitmap as any).videoHeight || (bitmap as any).height;
	return jpeg(bitmap, width, height, maxSide, JPEG_QUALITY);
}
