// Files on a person's computer, opened in the browser (webacp DESIGN.md §17): the viewer at /f/ and the service
// worker that plays them. A link names a computer and a path, nothing else: who may open it is decided by the
// computer, by this browser's pairing or wallet sign-in, every time. Bytes come through the end-to-end encrypted
// connection in parts (`_webacp/file/read` with `offset`), so audio and video seek and large files never load whole.
import type { ExtractedDoc } from '../../../../clients/ts/attachments.ts';
import { unb64 } from '../../../../clients/ts/base64url.ts';

export const PUBLIC_RELAY = 'wss://relay.webacp.dev';

/** What a link points at. */
export type FileLink = { device: string; path: string; relay: string };

/** `/f/#d=<device>&p=<path>`: shareable, and the path stays out of every server's logs (it is in the fragment). */
export function fileLink(link: FileLink, embed = false): string {
	const q = new URLSearchParams({ d: link.device, p: link.path });
	if (link.relay !== PUBLIC_RELAY) q.set('r', link.relay);
	if (embed) q.set('embed', '1');
	return `/f/#${q}`;
}

export function parseLink(hash: string, fallbackRelay: string): (FileLink & { embed: boolean }) | null {
	const q = new URLSearchParams(hash.replace(/^#/, ''));
	const device = q.get('d') ?? '';
	const path = q.get('p') ?? '';
	const relay = q.get('r') ?? fallbackRelay;
	if (!/^[A-Za-z0-9_-]{8,128}$/.test(device) || !path || !/^wss?:\/\//.test(relay)) return null;
	return { device, path, relay, embed: q.get('embed') === '1' };
}

export type Kind = 'image' | 'audio' | 'video' | 'pdf' | 'page' | 'text' | 'other';

/** How the viewer shows a type. Web pages and SVG are shown on the other origin, preview.webacp.dev, script-free
 * (preview.ts); on this site they are their text, never run. */
export function kindOf(mime: string): Kind {
	if (/^image\/(png|jpeg|gif|webp|avif)$/.test(mime)) return 'image';
	if (mime === 'text/html' || mime === 'image/svg+xml') return 'page';
	if (mime.startsWith('audio/')) return 'audio';
	if (mime.startsWith('video/')) return 'video';
	if (mime === 'application/pdf') return 'pdf';
	if (mime.startsWith('text/') || mime === 'application/json' || mime === 'image/svg+xml') return 'text';
	return 'other';
}

/** The type the service worker serves a file as: what the browser shows by itself, or plain text, or bytes to
 * save. Never a type that runs script on webacp.dev (HTML, SVG, XML). */
export function servedType(mime: string): string {
	const kind = kindOf(mime);
	if (kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'pdf') return mime;
	if (kind === 'text' || kind === 'page') return 'text/plain; charset=utf-8';
	return 'application/octet-stream';
}

/** A part of a file, as the computer sends it. */
export type Part = { size: number; mime: string; name: string; modified: number; bytes: Uint8Array };

/** Reads parts of files on one computer. */
export type Reader = {
	device: string;
	read(path: string, offset: number, length: number): Promise<Part>;
	extract?: (path: string) => Promise<ExtractedDoc>;
};

/** Reads through a connection to the computer (webacp.ts `WebAcp`). */
export function connectionReader(device: string, request: (method: string, params: unknown) => Promise<any>): Reader {
	return {
		device,
		async read(path, offset, length) {
			const r = await request('_webacp/file/read', { path, offset, length });
			// Before 0.9 a computer ignores `offset` and sends the whole file.
			if (r.offset === undefined) throw new Error('Update webacp on that computer to open files here (0.9 or later)');
			return { size: r.size, mime: r.mime, name: r.name, modified: r.modified ?? 0, bytes: unb64(r.base64 ?? '') };
		},
		extract(path) {
			return request('_webacp/file/extract', { path });
		}
	};
}

/** One part at most (what the computer sends in one message). */
export const PART = 1 << 20;

/** What the service worker asks a page, and the page answers (over a MessageChannel). */
export type WorkerAsk = { type: 'webacp/file'; tok: string; offset: number; length: number };
export type PageAnswer = { unknown: true } | { error: string } | (Omit<Part, 'bytes'> & { bytes: ArrayBuffer });

/** The address the page gives `<img>`, `<video>`, … for a file: `/f/raw/<token>/<name>`. Only this page knows
 * which file a token stands for; the worker asks it. */
export class Served {
	#paths = new Map<string, string>();
	#reader: () => Reader | null;

	constructor(reader: () => Reader | null) {
		this.#reader = reader;
		if (!('serviceWorker' in navigator)) return;
		navigator.serviceWorker.addEventListener('message', (event) => this.#answer(event));
		navigator.serviceWorker.startMessages();
	}

	url(path: string, name: string, download = false): string {
		let tok = [...this.#paths].find(([, p]) => p === path)?.[0];
		if (!tok) {
			tok = crypto.randomUUID();
			this.#paths.set(tok, path);
		}
		return `/f/raw/${tok}/${encodeURIComponent(name)}${download ? '?download' : ''}`;
	}

	async #answer(event: MessageEvent) {
		const ask = event.data as WorkerAsk;
		const port = event.ports[0];
		if (ask?.type !== 'webacp/file' || !port) return;
		const path = this.#paths.get(ask.tok);
		const reader = this.#reader();
		if (!path || !reader) return port.postMessage({ unknown: true } satisfies PageAnswer);
		try {
			const part = await reader.read(path, ask.offset, Math.min(ask.length, PART));
			const bytes = part.bytes.slice().buffer;
			port.postMessage({ ...part, bytes } satisfies PageAnswer, [bytes]);
		} catch (error) {
			port.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies PageAnswer);
		}
	}
}

/** The service worker that serves `/f/raw/…`, for pages under /f/ (the viewer). Resolves once it controls this
 * page; `false` when this browser has none (private windows in some browsers). */
export async function useWorker(dev: boolean): Promise<boolean> {
	if (!('serviceWorker' in navigator)) return false;
	try {
		await navigator.serviceWorker.register('/service-worker.js', { scope: '/f/', type: dev ? 'module' : 'classic' });
		if (navigator.serviceWorker.controller) return true;
		// The first visit: the worker claims this page when it starts.
		return await new Promise<boolean>((resolve) => {
			navigator.serviceWorker.addEventListener('controllerchange', () => resolve(true), { once: true });
			setTimeout(() => resolve(!!navigator.serviceWorker.controller), 10_000);
		});
	} catch {
		return false;
	}
}
