// The composer and restored records use the same ids as other GenUI items.
import { pastedText as paste, readAttachment as read, type ImageCodec } from '../../../clients/ts/attachments.ts';
import { newId } from './util.ts';

export {
	PASTE_CARD_CHARS, PASTE_CARD_LINES, MAX_SIDE, MAX_IMAGE_BYTES, MAX_TEXT, JPEG_QUALITY,
	lineCount, isLongPaste, isText, cutText, keepImage, dataOf, formatSize, browserCodec, type ImageCodec
} from '../../../clients/ts/attachments.ts';

export const pastedText = (text: string) => paste(text, newId());
export const readAttachment = (file: File, codec: ImageCodec) => read(file, codec, newId());
