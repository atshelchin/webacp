// preview.webacp.dev's service worker (webacp DESIGN.md §17.4). It serves `/p/raw/<token>/<path>`: a file in the
// folder of a web page the person opened, asked of the shell (/p/, shell.js) that made the token, part by part.
// Nothing is kept. Every answer carries a policy that runs no script and loads nothing from other sites (a sandbox
// that keeps this origin only so the browser sends the page's pictures and styles here too), and only webacp.dev
// may frame it.
importScripts('/config.js');

var PART = 1 << 20;
var POLICY = [
	'sandbox allow-same-origin',
	"default-src 'none'",
	"script-src 'none'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"media-src 'self' data: blob:",
	"font-src 'self' data:",
	"frame-src 'self'",
	"form-action 'none'",
	"base-uri 'none'",
	"object-src 'none'",
	"frame-ancestors 'self' " + (self.WEBACP_PARENTS || []).join(' ')
].join('; ');

// Types the computer does not name (it says "bytes"), for what a page loads.
var BY_EXTENSION = { woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf', ico: 'image/x-icon', bmp: 'image/bmp' };

self.addEventListener('install', function () {
	self.skipWaiting();
});
self.addEventListener('activate', function (event) {
	event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', function (event) {
	var url = new URL(event.request.url);
	if (url.origin !== self.location.origin || url.pathname.indexOf('/p/raw/') !== 0) return;
	event.respondWith(
		serve(event, url).catch(function (error) {
			return plain(502, String((error && error.message) || error));
		})
	);
});

function plain(status, text, extra) {
	var headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': POLICY };
	Object.assign(headers, extra || {});
	return new Response(text, { status: status, headers: headers });
}

/** Ask one shell; it answers once (or never: a page in a frame has no script). */
function ask(client, question, wait) {
	return new Promise(function (resolve) {
		var channel = new MessageChannel();
		var timer = setTimeout(function () {
			resolve({ unknown: true, late: true });
		}, wait);
		channel.port1.onmessage = function (event) {
			clearTimeout(timer);
			resolve(event.data);
		};
		client.postMessage(question, [channel.port2]);
	});
}

/** The shell that made the token: all windows of this site are asked at once, the one that knows it answers. */
async function owner(question) {
	var all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
	return new Promise(function (resolve) {
		var left = all.length;
		if (!left) return resolve(null);
		all.forEach(function (client) {
			ask(client, question, 15000).then(function (answer) {
				if (!answer.unknown) resolve({ client: client, answer: answer });
				else if (--left === 0) resolve(null);
			});
		});
	});
}

/** `/p/raw/<token>/a/b.png` → token and `a/b.png`; a folder means its index.html. */
function parse(url) {
	var segments = url.pathname.slice('/p/raw/'.length).split('/');
	var tok = segments.shift();
	var path = [];
	for (var i = 0; i < segments.length; i++) {
		var s = decodeURIComponent(segments[i]);
		if (i === segments.length - 1 && s === '') s = 'index.html';
		if (!s || s === '.' || s === '..' || /[\\/\0]/.test(s)) return null;
		path.push(s);
	}
	return path.length ? { tok: tok, path: path.join('/') } : null;
}

function typeOf(mime, path) {
	if (mime === 'application/octet-stream') {
		var ext = path.split('.').pop().toLowerCase();
		if (BY_EXTENSION[ext]) return BY_EXTENSION[ext];
	}
	return mime.indexOf('text/') === 0 ? mime + '; charset=utf-8' : mime;
}

async function serve(event, url) {
	var method = event.request.method;
	if (method !== 'GET' && method !== 'HEAD') return plain(405, 'Only GET');
	var where;
	try {
		where = parse(url);
	} catch (e) {
		where = null;
	}
	if (!where) return plain(404, 'Not a file in this folder');
	var found = await owner({ type: 'webacp/preview', tok: where.tok, path: where.path, offset: 0, length: 0 });
	if (!found) return plain(404, 'This page is open nowhere now: open it again from webacp.dev.');
	if (found.answer.error) return plain(403, found.answer.error);
	var client = found.client;
	var size = found.answer.size;

	var start = 0;
	var end = size - 1;
	var range = event.request.headers.get('range');
	var m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
	var partial = !!(range && m && (m[1] || m[2]));
	if (partial) {
		if (m[1]) {
			start = Number(m[1]);
			if (m[2]) end = Math.min(Number(m[2]), size - 1);
		} else start = Math.max(0, size - Number(m[2]));
		if (start > end || start >= size) return plain(416, 'Range not satisfiable', { 'content-range': 'bytes */' + size });
	}
	var headers = {
		'content-type': typeOf(found.answer.mime, where.path),
		'content-length': String(size === 0 ? 0 : end - start + 1),
		'accept-ranges': 'bytes',
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
		'referrer-policy': 'no-referrer',
		'content-security-policy': POLICY
	};
	if (partial) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size;
	if (method === 'HEAD' || size === 0) return new Response(null, { status: partial ? 206 : 200, headers: headers });

	var at = start;
	var body = new ReadableStream({
		pull: async function (controller) {
			if (at > end) return controller.close();
			var answer = await ask(client, { type: 'webacp/preview', tok: where.tok, path: where.path, offset: at, length: Math.min(PART, end - at + 1) }, 60000);
			if (answer.error || answer.unknown) return controller.error(new Error(answer.error || 'The page was closed'));
			var bytes = new Uint8Array(answer.bytes);
			if (!bytes.length) return controller.close();
			at += bytes.length;
			controller.enqueue(bytes);
		}
	});
	return new Response(body, { status: partial ? 206 : 200, headers: headers });
}
