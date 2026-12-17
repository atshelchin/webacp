// The composer and restored records use the same ids as other GenUI items.
import { pastedText as paste, readAttachment as read, type ImageCodec } from '../../../clients/ts/attachments.ts';
import { newId } from './util.ts';

export {
	PASTE_CARD_CHARS,
	PASTE_CARD_LINES,
	MAX_SIDE,
	MAX_IMAGE_BYTES,
	MAX_TEXT,
	MAX_BINARY_BYTES,
	MAX_KEPT_BINARY_BYTES,
	JPEG_QUALITY,
	lineCount,
	isLongPaste,
	isText,
	cutText,
	keepImage,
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
	browserCodec,
	type AttachmentPreviewKind,
	type OfficeDocumentKind,
	type ExtractedSheet,
	type ExtractedSlide,
	type ExtractedDoc,
	type UploadExtractedInfo,
	type ImageCodec,
} from '../../../clients/ts/attachments.ts';

export const pastedText = (text: string) => paste(text, newId());
export const readAttachment = (file: File, codec: ImageCodec) => read(file, codec, newId());
