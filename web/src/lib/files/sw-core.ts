// What both service workers that serve files from a person's computer do (webacp DESIGN.md §17): webacp.dev's
// for the file viewer (src/service-worker.ts, `/f/raw/…`) and preview.webacp.dev's for web pages
// (preview/src/p/sw.js, `/p/raw/…`, bundled by preview/build.mjs). A request names a token only the page that made
// it knows; the worker asks every window of its site at once over a MessageChannel, the one that knows the token
// answers with the file's size and type, and the bytes follow part by part (PART at most), read by that page over
// its end-to-end encrypted connection. Nothing is cached or kept. Each worker adds its own types and policy.
// Bundled into a classic worker script too: it imports only ./link.ts, which imports nothing.
import { PART } from './link.ts';

/** How long a window may take to say whether a token is its own; a part may take longer (a slow connection). */
export const OWNER_WAIT_MS = 15_000;
export const PART_WAIT_MS = 60_000;

/** A page's answer: the file (its size, type and maybe name; `bytes` when a part was asked), an error the page
 * reports (the computer refused, the connection failed), or `unknown`: not its token. A page that does not
 * answer in time counts as `unknown` (a window that is not a viewer has no one listening). */
export type ServedAnswer = { unknown: true } | { error: string } | { size: number; mime: string; name?: string; bytes?: ArrayBuffer };
type FileAnswer = Extract<ServedAnswer, { size: number }>;

/** A window of the site, and the worker's `clients`, as far as they are used here (the worker's own types are
 * the webworker library's, which the pages' code is not checked with). */
export interface PageClient {
	postMessage(message: unknown, transfer: Transferable[]): void;
}
export interface PageClients {
	matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly PageClient[]>;
}

/** A short text answer, never cached or sniffed; `headers` add to (or replace) those. */
export const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
	new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers } });

/** Ask one window; it answers once, or not at all (`unknown` after `wait`). Returns a cancel handle so
 * sibling probes can close their MessageChannel ports and timers immediately when another window answers. */
function askCancellable(client: PageClient, question: unknown, wait: number): { promise: Promise<ServedAnswer>; cancel(): void } {
	let done: (answer: ServedAnswer) => void = () => {};
	const promise = new Promise<ServedAnswer>((resolve) => {
		const channel = new MessageChannel();
		let settled = false;
		done = (answer: ServedAnswer) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			channel.port1.onmessage = null;
			channel.port1.close();
			resolve(answer && typeof answer === 'object' ? answer : { unknown: true });
		};
		const timer = setTimeout(() => done({ unknown: true }), wait);
		channel.port1.onmessage = (event) => done(event.data as ServedAnswer);
		try {
			client.postMessage(question, [channel.port2]);
		} catch {
			done({ unknown: true });
		}
	});
	return { promise, cancel: () => done({ unknown: true }) };
}

/** Ask one window; it answers once, or not at all (`unknown` after `wait`). */
export function ask(client: PageClient, question: unknown, wait: number): Promise<ServedAnswer> {
	return askCancellable(client, question, wait).promise;
}

/** The window that made the token: every window of this site is asked at once (controlled or not: a page that
 * has just registered the worker is not yet), the first that knows it wins and cancels the rest. Null when none does. */
export async function owner(clients: PageClients, question: unknown): Promise<{ client: PageClient; answer: Exclude<ServedAnswer, { unknown: true }> } | null> {
	const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
	return new Promise((resolve) => {
		let left = all.length;
		if (!left) return resolve(null);
		let won = false;
		const probes = all.map((client) => ({ client, probe: askCancellable(client, question, OWNER_WAIT_MS) }));
		for (const { client, probe } of probes) {
			probe.promise.then((answer) => {
				if (won) return;
				if (!('unknown' in answer)) {
					won = true;
					for (const other of probes) {
						if (other.probe !== probe) other.probe.cancel();
					}
					resolve({ client, answer });
				} else if (--left === 0) {
					resolve(null);
				}
			});
		}
	});
}

/** A `Range: bytes=…` header for a file of `size` bytes: the first and last byte to send, and whether it is a
 * part; null when it cannot be satisfied (416). One range only; anything else is the whole file. */
export function byteRange(header: string | null, size: number): { start: number; end: number; partial: boolean } | null {
	const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
	if (!m || !(m[1] || m[2])) return { start: 0, end: size - 1, partial: false };
	let start = 0;
	let end = size - 1;
	if (m[1]) {
		start = Number(m[1]);
		if (m[2]) end = Math.min(Number(m[2]), size - 1);
	} else start = Math.max(0, size - Number(m[2]));
	return start > end || start >= size ? null : { start, end, partial: true };
}

export interface ServeOptions {
	request: Request;
	clients: PageClients;
	/** The message that asks for `length` bytes from `offset` (0, 0: only whether the token is known, and the file's size and type). */
	question(offset: number, length: number): unknown;
	/** The headers of this file's answer: its type, its policy, how it is shown. */
	headers(file: FileAnswer): Record<string, string>;
	/** Headers every text answer of this worker carries as well (an error page under the site's policy). */
	plainHeaders?: Record<string, string>;
	/** No window knows the token (404). */
	missing: string;
}

/** Answers one request for a file: its owner found, the range read, the bytes streamed part by part. */
export async function serveFile(o: ServeOptions): Promise<Response> {
	const text = (status: number, message: string, extra: Record<string, string> = {}) => plain(status, message, { ...o.plainHeaders, ...extra });
	const method = o.request.method;
	if (method !== 'GET' && method !== 'HEAD') return text(405, 'Only GET');
	const found = await owner(o.clients, o.question(0, 0));
	if (!found) return text(404, o.missing);
	if ('error' in found.answer) return text(403, found.answer.error);
	const { client, answer: file } = found;
	const size = file.size;
	const range = byteRange(o.request.headers.get('range'), size);
	if (!range) return text(416, 'Range not satisfiable', { 'content-range': `bytes */${size}` });
	const { start, end, partial } = range;
	const headers: Record<string, string> = {
		'content-length': String(size === 0 ? 0 : end - start + 1),
		'accept-ranges': 'bytes',
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
		'referrer-policy': 'no-referrer',
		...o.headers(file)
	};
	if (partial) headers['content-range'] = `bytes ${start}-${end}/${size}`;
	const status = partial ? 206 : 200;
	if (method === 'HEAD' || size === 0) return new Response(null, { status, headers });

	let at = start;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (at > end) return controller.close();
			const answer = await ask(client, o.question(at, Math.min(PART, end - at + 1)), PART_WAIT_MS);
			if ('error' in answer) return controller.error(new Error(answer.error));
			if ('unknown' in answer || !answer.bytes) return controller.error(new Error('The page was closed'));
			const bytes = new Uint8Array(answer.bytes);
			if (!bytes.length) return controller.close(); // it got shorter meanwhile
			at += bytes.length;
			controller.enqueue(bytes);
		}
	});
	return new Response(body, { status, headers });
}
