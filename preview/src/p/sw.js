// preview.webacp.dev's service worker (webacp DESIGN.md §17.4). It serves `/p/raw/<token>/<path>`: a file in the
// folder of a web page the person opened, asked of the shell (/p/, shell.js) that made the token, part by part.
// Nothing is kept. Every answer carries a policy that runs no script and loads nothing from other sites (a sandbox
// that keeps this origin only so the browser sends the page's pictures and styles here too), and only webacp.dev
// may frame it. Finding the shell, ranges and parts are shared with webacp.dev's own worker
// (web/src/lib/files/sw-core.ts): preview/build.mjs bundles them into one classic script.
import { plain, serveFile } from '../../../web/src/lib/files/sw-core.ts';

importScripts('/config.js');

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
		serve(event.request, url).catch(function (error) {
			return plain(502, String((error && error.message) || error), { 'content-security-policy': POLICY });
		})
	);
});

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
	return mime.indexOf('text/') === 0 && mime.indexOf(';') < 0 ? mime + '; charset=utf-8' : mime;
}

async function serve(request, url) {
	var where;
	try {
		where = parse(url);
	} catch (e) {
		where = null;
	}
	var policy = { 'content-security-policy': POLICY };
	if (!where) return plain(404, 'Not a file in this folder', policy);
	return serveFile({
		request: request,
		clients: self.clients,
		question: function (offset, length) {
			return { type: 'webacp/preview', tok: where.tok, path: where.path, offset: offset, length: length };
		},
		missing: 'This page is open nowhere now: open it again from webacp.dev.',
		plainHeaders: policy,
		headers: function (file) {
			return { 'content-type': typeOf(file.mime, where.path), 'content-security-policy': POLICY };
		}
	});
}
