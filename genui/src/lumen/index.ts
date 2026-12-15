// Our side of the vendored Lumen Code core (see VENDORED.md): option names, the limits
// and checks a receiver of untrusted frames needs (PROTOCOL §11.4, §13), sender geometry.
// Imports only transfer.js, so the sender's chunk does not carry the scanner.
import { MAX_DIM, MIN_DIM } from './layout.js';
import { type Progress, Receiver } from './transfer.js';

export type LumenMode = 'c2' | 'c4' | 'c8';
export type LumenEcc = 'low' | 'medium' | 'high' | 'very-high';

/** Our names → the reference's numbers (layout.js MODES / ECC_PERCENT: 10, 16, 22, 30 % parity). */
export const MODE_INDEX: Record<LumenMode, number> = { c2: 0, c4: 1, c8: 2 };
export const ECC_INDEX: Record<LumenEcc, number> = { low: 0, medium: 1, high: 2, 'very-high': 3 };
export const BITS_PER_CELL: Record<LumenMode, number> = { c2: 1, c4: 2, c8: 3 };

/** A text travels as a UTF-8 file with this name (as in the reference apps). */
export const TEXT_NAME = 'message.txt';
/** Largest file we accept by default (the reference allows 256 MiB). */
export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
/** Received bytes are offered as `text` only up to this size. */
export const MAX_TEXT_BYTES = 1024 * 1024;
export const NAME_MAX = 120;

/** A received file name made safe to show and to suggest as a download name: the last path
 * component only, no control / bidi-override / reserved characters, never "." or "..",
 * at most 120 characters. It is never used as a path. */
export function sanitizeName(raw: unknown, fallback = 'file'): string {
	let s = typeof raw === 'string' ? raw : '';
	// eslint-disable-next-line no-control-regex
	s = s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, '');
	s = s.split(/[/\\]/).pop() ?? '';
	s = s.replace(/[<>:"|?*]/g, '_').replace(/[\s.]+$/, '').trim();
	s = Array.from(s).slice(0, NAME_MAX).join('');
	return s === '' || s === '.' || s === '..' ? fallback : s;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/** The bytes as text when they are valid UTF-8 of at most `max` bytes without control
 * characters other than tab, line feed, form feed and carriage return; else undefined. */
export function decodeText(bytes: Uint8Array, max = MAX_TEXT_BYTES): string | undefined {
	if (bytes.length > max) return undefined;
	let text: string;
	try {
		text = UTF8.decode(bytes);
	} catch {
		return undefined;
	}
	// eslint-disable-next-line no-control-regex
	return /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text) ? undefined : text;
}

export interface LumenFile {
	/** Sanitised (see sanitizeName). */
	name: string;
	bytes: Uint8Array;
}

export type FinishResult = LumenFile | { error: 'checksum' | 'limit' } | null;

/**
 * The reference Receiver with explicit limits and one guard of our own. The reference
 * already refuses a descriptor over `maxSize` before allocating anything, bounds DEFLATE by
 * the declared size and keeps at most `maxKept` packets per transfer before the descriptor.
 * A fountain decoder however keeps every distinct symbol it is given, so a hostile screen
 * could make it grow without end: once the packets accepted since the last reset exceed
 * twice the largest file plus slack, everything is dropped and reception starts over.
 */
export class SafeReceiver {
	readonly maxBytes: number;
	#rx: Receiver;
	#taken = 0;
	#budget: number;
	#resets = 0;

	constructor(options: { maxBytes?: number } = {}) {
		const max = Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES);
		if (!(max >= 1 && max <= 256 * 1024 * 1024)) throw new RangeError('maxBytes must be between 1 byte and 256 MiB');
		this.maxBytes = max;
		this.#budget = 2 * max + 4 * 1024 * 1024;
		this.#rx = this.#fresh();
	}

	#fresh(): Receiver {
		return new Receiver({ maxSize: this.maxBytes, maxKept: 4096, maxTransfers: 4 });
	}

	/** How often the guard dropped everything. */
	get resets(): number {
		return this.#resets;
	}

	async push(packet: Uint8Array): Promise<string> {
		const action = await this.#rx.push(packet);
		if (action === 'add' || action === 'keep') {
			this.#taken += packet.length;
			if (this.#taken > this.#budget) {
				this.#rx = this.#fresh();
				this.#taken = 0;
				this.#resets++;
				return 'reset';
			}
		}
		return action;
	}

	progress(): Progress | null {
		return this.#rx.progress();
	}

	async tryFinish(): Promise<FinishResult> {
		const out = await this.#rx.tryFinish();
		if (!out) return null;
		if ('error' in out) {
			this.#taken = 0;
			return { error: 'checksum' };
		}
		if (out.bytes.length > this.maxBytes) return { error: 'limit' }; // cannot happen: the descriptor was checked
		return { name: sanitizeName(out.name), bytes: out.bytes };
	}
}

/** Physical size of one CSS pixel (the reference sender's estimates). */
export function mmPerCssPx(coarsePointer: boolean, shortScreenSide: number): number {
	if (coarsePointer && shortScreenSide < 520) return 0.165; // phone
	if (coarsePointer) return 0.2; // tablet
	return 0.25; // laptop / desktop
}

export const QUIET = 2;
const MAX_ASPECT = 2.4;

export interface Geometry {
	/** Device pixels per cell (integer ≥ 3). */
	s: number;
	X: number;
	Y: number;
}

/**
 * Grid for an area of `cssW` × `cssH` CSS pixels (reference sender, docs/guide/03 §3.6): the code
 * fills the area with an aspect ratio ≤ 2.4, cells of about 0.75 mm (52–150 on the short side),
 * a whole number ≥ 3 of device pixels per cell and a quiet zone of 2 cells.
 */
export function senderGeometry(cssW: number, cssH: number, dpr: number, mmPerPx: number): Geometry {
	const boxW = Math.max(60, Math.min(cssW, cssH * MAX_ASPECT));
	const boxH = Math.max(60, Math.min(cssH, cssW * MAX_ASPECT));
	const devW = Math.floor(boxW * dpr);
	const devH = Math.floor(boxH * dpr);
	const shortMm = Math.min(boxW, boxH) * mmPerPx;
	const target = Math.max(52, Math.min(150, Math.round(shortMm / 0.75)));
	let s = Math.max(3, Math.round(Math.min(devW, devH) / (target + 2 * QUIET)));
	let X = 0;
	let Y = 0;
	const fit = () => {
		X = Math.floor(devW / s) - 2 * QUIET;
		Y = Math.floor(devH / s) - 2 * QUIET;
		if (X > Y * MAX_ASPECT) X = Math.floor(Y * MAX_ASPECT);
		if (Y > X * MAX_ASPECT) Y = Math.floor(X * MAX_ASPECT);
	};
	fit();
	while ((X > MAX_DIM || Y > MAX_DIM) && s < 64) s++, fit();
	while ((X < MIN_DIM || Y < MIN_DIM) && s > 3) s--, fit();
	return { s, X: Math.max(MIN_DIM, Math.min(MAX_DIM, X)), Y: Math.max(MIN_DIM, Math.min(MAX_DIM, Y)) };
}
