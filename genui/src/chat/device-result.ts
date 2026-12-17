// A device card's answer (a photo, files, a link opened, a code scanned, or declined) as the
// tool's result, and the outcome the card shows. A chunk of its own: loaded when a card is answered.
import { cutText, inferAttachmentMime, isText, MAX_BINARY_BYTES } from './attachments.ts';
import { type ToolResult, json, text, toolError } from './results.ts';
import { type ChatStrings, fill } from './strings.ts';
import type { ChatEnv, DeviceRequest, DeviceResponse } from './types.ts';
import { clip } from './util.ts';

const PHOTO_SIDE = 1280;
const PHOTO_QUALITY = 0.85;
const MAX_FILE_TEXT = 100_000;
const MAX_FILES = 10;

const imageContent = (dataUrl: string) => ({ type: 'image', mimeType: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1) });

/** The device card's answer as the tool's result, and the outcome shown on the card. */
export async function deviceResult(
	request: DeviceRequest,
	response: DeviceResponse,
	deps: { env: ChatEnv; s: ChatStrings; uploadFile?: (file: File) => Promise<{ path: string; mime: string; size: number } | null> },
): Promise<{ outcome: string; result: ToolResult }> {
	const { env, s } = deps;
	if ('decline' in response) {
		const why = response.why ? clip(response.why, 200) : s.declined;
		return { outcome: why === s.declined ? s.declined : `${s.declined}: ${why}`, result: text(`The person declined: ${why}.`, true) };
	}
	if (request.action === 'camera' && 'photo' in response) {
		const dataUrl = await env.shrinkImage(response.photo, PHOTO_SIDE, PHOTO_QUALITY);
		return { outcome: s.photoSent, result: { content: [imageContent(dataUrl), { type: 'text', text: 'A photo the person just took.' }] } };
	}
	if (request.action === 'files' && 'files' in response) {
		const files = Array.from(response.files).slice(0, request.multiple ? MAX_FILES : 1);
		const content: any[] = [];
		for (const file of files) {
			if (file.type.startsWith('image/')) {
				const shrunk = await env.shrinkImage(file, PHOTO_SIDE, PHOTO_QUALITY).catch(() => null);
				if (shrunk) {
					content.push({ type: 'text', text: `Image ${file.name} (${file.type}, ${file.size} bytes):` }, imageContent(shrunk));
					continue;
				}
			}
			if (isText(file)) content.push({ type: 'text', text: `File ${file.name}:\n\n${cutText(await file.text(), MAX_FILE_TEXT)}` });
			else {
				const mime = inferAttachmentMime(file.name, file.type);
				const saved = deps.uploadFile && file.size <= MAX_BINARY_BYTES ? await deps.uploadFile(file) : null;
				if (saved?.path) {
					content.push({ type: 'text', text: `File ${file.name} (${saved.mime || mime}, ${saved.size} bytes), saved on this computer at ${saved.path}` });
				} else {
					content.push({ type: 'text', text: `File ${file.name}: ${mime || 'unknown type'}, ${file.size} bytes (not readable as text or image).` });
				}
			}
		}
		if (!files.length) return { outcome: s.declined, result: text('The person chose no file.', true) };
		return { outcome: fill(s.filesSent, { n: files.length }), result: { content } };
	}
	if (request.action === 'open_url' && 'open' in response) {
		env.openUrl(request.url);
		return { outcome: s.opened, result: text('The person opened the link.') };
	}
	if (request.action === 'scan' && 'scan' in response) {
		const found = await env.scan.open({ kinds: request.kinds });
		if (!found) return { outcome: s.scanClosed, result: text('The person closed the scanner without a code.', true) };
		if (found.kind === 'qr') return { outcome: s.scanned, result: json({ kind: 'qr', text: clip(found.text, 100_000) }) };
		const size = found.bytes.length;
		const content: any[] = [{ type: 'text', text: JSON.stringify({ kind: 'lumen', name: found.name, size }) }];
		const mime = imageMime(found.bytes);
		if (found.text !== undefined) content.push({ type: 'text', text: `File ${found.name}:\n\n${cutText(found.text, MAX_FILE_TEXT)}` });
		else if (mime) content.push({ type: 'image', mimeType: mime, data: toBase64(found.bytes) });
		return { outcome: s.scanned, result: { content, structuredContent: { kind: 'lumen', name: found.name, size } } };
	}
	return { outcome: s.declined, result: toolError('That answer does not fit this request.') };
}

/** png / jpeg / gif / webp by their magic bytes. */
function imageMime(b: Uint8Array): string | null {
	if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
	if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
	if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
	return null;
}

function toBase64(bytes: Uint8Array): string {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}
