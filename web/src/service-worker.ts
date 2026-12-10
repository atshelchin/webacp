/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
// webacp.dev's service worker, for the file viewer under /f/ only (webacp DESIGN.md §17). It serves
// `/f/raw/<token>/<name>` from a file on the person's computer: it asks the viewer page that made the token for the
// bytes, part by part, and the page reads them over its end-to-end encrypted connection. Nothing is cached or kept.
// Every answer is plain data to the browser: served as an image, audio, video, a PDF, plain text or a download, and
// (except PDFs, which the browser's own viewer shows) with a CSP sandbox, so nothing in a file runs on this site.
import { PART, servedType, type PageAnswer, type WorkerAsk } from '#lib/files/link.ts';

const sw = self as unknown as ServiceWorkerGlobalScope;

sw.addEventListener('install', () => sw.skipWaiting());
sw.addEventListener('activate', (event) => event.waitUntil(sw.clients.claim()));

sw.addEventListener('fetch', (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== sw.location.origin || !url.pathname.startsWith('/f/raw/')) return;
	event.respondWith(serve(event, url).catch((error) => plain(502, error instanceof Error ? error.message : String(error))));
});

const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
	new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers } });

/** Ask one page; it answers once. */
function ask(client: Client, question: WorkerAsk, wait = 60_000): Promise<PageAnswer> {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		const timer = setTimeout(() => resolve({ error: 'The page holding the connection did not answer' }), wait);
		channel.port1.onmessage = (event) => {
			clearTimeout(timer);
			resolve(event.data as PageAnswer);
		};
		client.postMessage(question, [channel.port2]);
	});
}

/** The page that made the token: the one asking first, then any other window of this site (a PDF in a frame, a
 * file opened in its own tab while the viewer is open). */
async function owner(tok: string, clientId: string) {
	const first = clientId ? await sw.clients.get(clientId) : undefined;
	const all = await sw.clients.matchAll({ type: 'window' });
	for (const client of [first, ...all.filter((c) => c.id !== clientId)]) {
		if (!client) continue;
		const answer = await ask(client, { type: 'webacp/file', tok, offset: 0, length: 0 }, 20_000);
		if (!('unknown' in answer)) return { client, answer };
	}
	return null;
}

async function serve(event: FetchEvent, url: URL): Promise<Response> {
	if (event.request.method !== 'GET' && event.request.method !== 'HEAD') return plain(405, 'Only GET');
	const tok = url.pathname.split('/')[3] ?? '';
	const found = await owner(tok, event.clientId);
	if (!found) return plain(404, 'This file is open in no webacp page now: open its link again.');
	if ('error' in found.answer) return plain(403, found.answer.error);
	const { client } = found;
	const { size, mime, name } = found.answer;

	let start = 0;
	let end = size - 1;
	const range = event.request.headers.get('range');
	const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
	if (range && m && (m[1] || m[2])) {
		if (m[1]) {
			start = Number(m[1]);
			if (m[2]) end = Math.min(Number(m[2]), size - 1);
		} else start = Math.max(0, size - Number(m[2]));
		if (start > end || start >= size) return plain(416, 'Range not satisfiable', { 'content-range': `bytes */${size}` });
	}
	const partial = !!(range && m && (m[1] || m[2]));
	const headers: Record<string, string> = {
		'content-type': servedType(mime),
		'content-length': String(size === 0 ? 0 : end - start + 1),
		'accept-ranges': 'bytes',
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
		'referrer-policy': 'no-referrer',
		'content-disposition': `${url.searchParams.has('download') ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`
	};
	if (mime !== 'application/pdf') headers['content-security-policy'] = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
	if (partial) headers['content-range'] = `bytes ${start}-${end}/${size}`;
	if (event.request.method === 'HEAD' || size === 0) return new Response(null, { status: partial ? 206 : 200, headers });

	let at = start;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (at > end) return controller.close();
			const answer = await ask(client, { type: 'webacp/file', tok, offset: at, length: Math.min(PART, end - at + 1) });
			if ('error' in answer || 'unknown' in answer) return controller.error(new Error('error' in answer ? answer.error : 'The file was closed'));
			const bytes = new Uint8Array(answer.bytes);
			if (!bytes.length) return controller.close(); // it got shorter meanwhile
			at += bytes.length;
			controller.enqueue(bytes);
		}
	});
	return new Response(body, { status: partial ? 206 : 200, headers });
}
