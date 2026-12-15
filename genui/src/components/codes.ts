// qrcode: an SVG built from our own encoder (src/scan/qr.ts). lumencode: the Lumen Code sender
// (src/lumen/player.ts). Strings come from i18n.ts in the page's language. The specs only:
// the DOM side (codes-impl.ts) loads on first use, the guide text (codes-guide.ts) when the
// agent asks for it.

import { registerGuide } from '../core/guides.ts';
import { type Strings, pickStrings } from '../i18n/i18n.ts';
import { P } from '../core/protocol.ts';
import type { ComponentDef } from '../core/registry.ts';

/** Shell strings in the page's language (main.ts sets <html lang>). */
export const strings = (): Strings => pickStrings('auto', document.documentElement.lang || navigator.language).s;

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
	return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

const impl = () => import('./codes-impl.ts');
/** qrcode widths by `size` (codes.css). */
const QR_SIZES: Record<string, number> = { sm: 128, md: 192, lg: 256, xl: 320 };

/** Largest `text` / `data` value (the protocol's long-string limit): ~146 KB of bytes as base64. */
export const LUMEN_PROP_MAX = 200_000;

const qrcode: ComponentDef = {
	type: 'qrcode',
	summary: 'QR code of a short text or URL, drawn dark on light with a quiet zone so any phone can scan it.',
	children: 'none',
	props: {
		value: P.string({ required: true, doc: 'the text or URL; at most 2953 UTF-8 bytes at ecc "L" (2331 M, 1663 Q, 1273 H); too long shows an error' }),
		ecc: P.enum(['L', 'M', 'Q', 'H'], { default: 'M', doc: 'error correction: about 7 / 15 / 25 / 30 % may be damaged' }),
		size: P.enum(['sm', 'md', 'lg', 'xl'], { default: 'md', doc: 'width 128 / 192 / 256 / 320 px (never wider than the container)' }),
		caption: P.string({ doc: 'text under the code; also its accessible name' }),
		download: P.boolean({ default: false, doc: 'offer SVG and PNG downloads' }),
	},
	load: async () => (await impl()).qrcode,
	skeleton: (p) => {
		const side = QR_SIZES[p.size as string] ?? 192;
		return { width: side, height: side, center: true };
	},
};

const lumencode: ComponentDef = {
	type: 'lumencode',
	summary:
		'Lumen Code sender: an animated colour code that moves a text or a file to another device through its camera, with no network. It plays only after the person presses Start, flashes rapidly, and anyone who can see the screen can read it.',
	children: 'none',
	props: {
		text: P.string({ maxLength: LUMEN_PROP_MAX, doc: 'text to send (received as message.txt unless name is set)' }),
		data: P.string({ maxLength: LUMEN_PROP_MAX, doc: 'file bytes as base64, ≤ 200 000 characters (~146 KB); wins over text' }),
		name: P.string({ maxLength: 120, doc: 'file name the receiver sees' }),
		mode: P.enum(['c2', 'c4', 'c8'], { default: 'c4', doc: '1 / 2 / 3 bits per cell; c8 is fastest but needs a sharp camera' }),
		fps: P.number({ min: 4, max: 30, default: 12, doc: 'frames per second (rounded down to divide the display rate)' }),
		ecc: P.enum(['low', 'medium', 'high', 'very-high'], { default: 'medium', doc: 'parity 10 / 16 / 22 / 30 %' }),
		caption: P.string({ doc: 'text under the code' }),
	},
	load: async () => (await impl()).lumencode,
	// The 4:3 stage and the control bar under it.
	skeleton: () => ({ ratio: 0.75, min: 220, max: 440 }),
};

export const codes: ComponentDef[] = [qrcode, lumencode];

registerGuide('codes', 'QR codes, Lumen Codes and scanning', async () => (await import('./codes-guide.ts')).CODES_GUIDE);
