/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
// webacp.dev's service worker, for the file viewer under /f/ only (webacp DESIGN.md §17). It serves
// `/f/raw/<token>/<name>` from a file on the person's computer: it asks the viewer page that made the token for the
// bytes, part by part, and the page reads them over its end-to-end encrypted connection. Nothing is cached or kept.
// Every answer is plain data to the browser: served as an image, audio, video, a PDF, plain text or a download, and
// (except PDFs, which the browser's own viewer shows) with a CSP sandbox, so nothing in a file runs on this site.
// Finding the page, ranges and parts are shared with preview.webacp.dev's worker (src/lib/files/sw-core.ts).
import { servedType, type WorkerAsk } from '#lib/files/link.ts';
import { plain, serveFile } from '#lib/files/sw-core.ts';

const sw = self as unknown as ServiceWorkerGlobalScope;

sw.addEventListener('install', () => sw.skipWaiting());
sw.addEventListener('activate', (event) => event.waitUntil(sw.clients.claim()));

sw.addEventListener('fetch', (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== sw.location.origin || !url.pathname.startsWith('/f/raw/')) return;
	event.respondWith(serve(event.request, url).catch((error) => plain(502, error instanceof Error ? error.message : String(error))));
});

function serve(request: Request, url: URL): Promise<Response> {
	const tok = url.pathname.split('/')[3] ?? '';
	return serveFile({
		request,
		clients: sw.clients,
		question: (offset, length) => ({ type: 'webacp/file', tok, offset, length }) satisfies WorkerAsk,
		missing: 'This file is open in no webacp page now: open its link again.',
		headers: ({ mime, name = '' }) => ({
			'content-type': servedType(mime),
			'content-disposition': `${url.searchParams.has('download') ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
			...(mime === 'application/pdf' ? {} : { 'content-security-policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'" })
		})
	});
}
