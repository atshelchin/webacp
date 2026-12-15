// Scanning QR codes and receiving Lumen Codes with the camera. The scanner UI, the camera
// and the receiver worker load on first use (src/scan/). Results are DATA from an unknown
// source: nothing here opens, follows or runs them.
import type { Capability } from '../core/actions.ts';
import { type JsonObject, LIMITS, checkPath } from '../core/protocol.ts';

export type ScanResult = { kind: 'qr'; text: string } | { kind: 'lumen'; name: string; bytes: Uint8Array; text?: string };

export interface ScanOptions {
	/** What to look for (default: both). */
	kinds?: ('qr' | 'lumen')[];
	/** Shown in the scanner's header. */
	title?: string;
	/** Aborting closes the scanner (resolves null). */
	signal?: AbortSignal;
	/** Largest Lumen Code file accepted, in bytes (default 32 MiB, at most 256 MiB). */
	maxBytes?: number;
}

/** Whether this build can scan at all (check before offering a scan button): a camera in a
 * secure context, or at least a photo to read a QR code from. */
export function scannerAvailable(): boolean {
	if (typeof document === 'undefined' || typeof HTMLDialogElement !== 'function') return false;
	const camera = globalThis.isSecureContext === true && typeof navigator.mediaDevices?.getUserMedia === 'function';
	return camera || typeof createImageBitmap === 'function';
}

/** Opens the camera scanner; resolves with what was read, or null when dismissed. */
export async function openScanner(options: ScanOptions): Promise<ScanResult | null> {
	const { runScanner } = await import('./dialog.ts');
	return runScanner(options ?? {});
}

export interface ScannedFile {
	/** Sanitised: a base name, no control or path characters, ≤ 120 characters. Never a path. */
	name: string;
	bytes: Uint8Array;
	/** The content as text when it is valid UTF-8 (≤ 1 MiB) without control characters. */
	text?: string;
}

export interface ScanCapabilityOptions {
	/** Receives every Lumen Code file (e.g. to attach it to the conversation). Untrusted data. */
	onFile?(file: ScannedFile): void;
	/** Largest Lumen Code file accepted (default 32 MiB). */
	maxBytes?: number;
}

function kindsOf(v: unknown): ('qr' | 'lumen')[] | undefined {
	const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
	const out = new Set<'qr' | 'lumen'>();
	for (const k of list) {
		if (k === 'qr' || k === 'lumen') out.add(k);
		else if (k === 'both') out.add('qr').add('lumen');
	}
	return out.size ? [...out] : undefined;
}

/**
 * The scanner as a capability for `call` actions, so documents can scan without code:
 * `{"type":"call","capability":"scan","params":{"kinds":"qr","into":"form.code"}}`.
 * params: `kinds` ("qr" | "lumen" | "both" or a list; default both), `into` (a state path),
 * `title` (a subtitle under the scanner's own heading, ≤ 80 characters).
 * Result: a QR code puts its text at `into`; a Lumen Code file goes to `onFile` and
 * `{name, size, text?}` goes to `into` (`text` when it is text of at most 200 000 characters).
 * Without `into`, a toast tells what was read. Dismissed: nothing changes.
 */
export function createScanCapability(options: ScanCapabilityOptions = {}): Capability {
	return {
		description:
			'Opens the camera scanner (QR codes and Lumen Codes). params: {"kinds"?: "qr"|"lumen"|"both", "into"?: state path, "title"?: string}. QR: its text is written to "into". Lumen Code: {"name","size","text"?} is written to "into" and the file is handed to the app. Dismissed: nothing changes.',
		async handler(params: JsonObject) {
			const into = params.into;
			if (into !== undefined && into !== null) {
				const e = checkPath(into, true);
				if (e) throw new Error(`"into": ${e}`);
			}
			const title = typeof params.title === 'string' ? params.title : undefined;
			const r = await openScanner({ kinds: kindsOf(params.kinds), title, maxBytes: options.maxBytes });
			if (!r) return {};
			const path = typeof into === 'string' ? into : null;
			if (r.kind === 'qr') {
				const text = r.text.slice(0, LIMITS.longString);
				return path ? { state: { [path]: text } } : { toast: text };
			}
			const file: ScannedFile = { name: r.name, bytes: r.bytes };
			if (r.text !== undefined) file.text = r.text;
			options.onFile?.(file);
			const info: JsonObject = { name: r.name, size: r.bytes.length };
			if (r.text !== undefined && r.text.length <= LIMITS.longString) info.text = r.text;
			return path ? { state: { [path]: info } } : { toast: `${r.name} (${r.bytes.length} bytes)` };
		},
	};
}

/** Ready to register as `scan` (Lumen files go nowhere but into state). */
export const scanCapability: Capability = createScanCapability();
