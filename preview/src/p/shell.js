// preview.webacp.dev/p/: the shell around a web page or an SVG from the person's computer (webacp DESIGN.md §17.4).
// A page of webacp.dev frames it and hands it a port that reads files in the page's folder (that page decides what
// may be read, and the computer has the last word). The page itself shows in a frame below, served by this site's
// service worker (sw.js) with a policy that runs no script, sends no form and loads nothing from other sites; this
// shell gives the worker the bytes, after taking out of each page what that policy cannot stop: redirects (meta
// refresh), connections to other sites made in advance (preconnect, prefetch…), inline frames' own documents
// (srcdoc), and links that leave (they would open a new window, which the sandbox refuses).
(function () {
	var parents = self.WEBACP_PARENTS || [];
	var note = document.getElementById('note');
	var tok = crypto.randomUUID();
	var port = null;
	var asked = new Map();
	var nextId = 1;
	var pages = new Map(); // path → cleaned page: { name, mime, size, modified, bytes }
	var MAX_PAGE = 8 << 20;
	var PART = 1 << 20;

	function say(text) {
		note.textContent = text;
		note.hidden = !text;
	}
	if (parent === window) return say('This page shows files for webacp.dev, inside it.');
	if (!('serviceWorker' in navigator)) return say('This browser cannot show web pages here (no service worker, as in some private windows).');

	/** Ask the page of webacp.dev for a part of a file (a path in the folder, relative to it). */
	function read(path, offset, length) {
		return new Promise(function (resolve) {
			var id = nextId++;
			asked.set(id, resolve);
			port.postMessage({ id: id, path: path, offset: offset, length: length });
		});
	}

	function clean(text, mime) {
		var parser = new DOMParser();
		if (mime === 'image/svg+xml') {
			var svg = parser.parseFromString(text, 'image/svg+xml');
			if (svg.getElementsByTagName('parsererror').length) return text; // shown as the browser shows a broken SVG
			Array.prototype.forEach.call(svg.querySelectorAll('*'), function (el) {
				var name = el.localName.toLowerCase();
				if (name === 'meta' || name === 'link' || name === 'iframe') el.remove();
				else if (name === 'a') el.setAttribute('target', '_blank');
			});
			return new XMLSerializer().serializeToString(svg);
		}
		var doc = parser.parseFromString(text, 'text/html');
		doc.querySelectorAll('meta[http-equiv]').forEach(function (el) {
			el.remove();
		});
		doc.querySelectorAll('link').forEach(function (el) {
			if (/(^|\s)(dns-prefetch|preconnect|prefetch|prerender|preload|modulepreload|manifest)(\s|$)/i.test(el.rel)) el.remove();
		});
		doc.querySelectorAll('[srcdoc]').forEach(function (el) {
			el.removeAttribute('srcdoc');
		});
		doc.querySelectorAll('a[href], area[href]').forEach(function (el) {
			var to;
			try {
				to = new URL(el.getAttribute('href'), location.href);
			} catch (e) {
				return el.removeAttribute('href');
			}
			if (to.origin !== location.origin) el.setAttribute('target', '_blank');
		});
		var type = doc.doctype ? '<!DOCTYPE ' + doc.doctype.name + '>\n' : '';
		return type + doc.documentElement.outerHTML;
	}

	/** A page or an SVG, whole and cleaned (at most 8 MiB). */
	async function page(path, first) {
		var have = pages.get(path);
		if (have) return have;
		if (first.size > MAX_PAGE) return { error: first.name + ' is too large to show here' };
		var parts = [];
		for (var at = 0; at < first.size; ) {
			var part = await read(path, at, PART);
			if (part.error) return part;
			if (!part.bytes.byteLength) break;
			parts.push(new Uint8Array(part.bytes));
			at += part.bytes.byteLength;
		}
		var text = await new Blob(parts).text();
		var bytes = new TextEncoder().encode(clean(text, first.mime));
		have = { name: first.name, mime: first.mime, size: bytes.length, modified: first.modified, bytes: bytes };
		pages.set(path, have);
		return have;
	}

	/** What the service worker asks: a part of a file, by token and path. Web pages and SVG come cleaned. */
	async function answer(ask) {
		if (ask.tok !== tok || !port) return { unknown: true };
		var path = ask.path;
		var cleaned = pages.get(path);
		if (!cleaned) {
			var first = await read(path, 0, 0);
			if (first.error) return first;
			if (first.mime === 'text/html' || first.mime === 'image/svg+xml') cleaned = await page(path, first);
			else if (!ask.length) return first;
			else return read(path, ask.offset, Math.min(ask.length, PART));
			if (cleaned.error) return cleaned;
		}
		var bytes = cleaned.bytes.slice(ask.offset, ask.offset + Math.min(ask.length, PART));
		return { name: cleaned.name, mime: cleaned.mime, size: cleaned.size, modified: cleaned.modified, bytes: bytes.buffer };
	}

	navigator.serviceWorker.addEventListener('message', function (event) {
		var ask = event.data;
		var reply = event.ports[0];
		if (!ask || ask.type !== 'webacp/preview' || !reply) return;
		answer(ask).then(
			function (a) {
				reply.postMessage(a, a.bytes ? [a.bytes] : []);
			},
			function (e) {
				reply.postMessage({ error: String((e && e.message) || e) });
			}
		);
	});
	navigator.serviceWorker.startMessages();

	function ready() {
		return navigator.serviceWorker.register('/p/sw.js', { scope: '/p/' }).then(function () {
			if (navigator.serviceWorker.controller) return;
			return new Promise(function (resolve) {
				navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
			});
		});
	}

	// The page of webacp.dev that framed this one: it sends the port, once.
	addEventListener('message', function start(event) {
		var data = event.data;
		if (event.source !== parent || parents.indexOf(event.origin) < 0 || !data || data.type !== 'webacp/preview' || !event.ports[0]) return;
		if (typeof data.name !== 'string' || !data.name || /[\\/]/.test(data.name)) return;
		removeEventListener('message', start);
		port = event.ports[0];
		port.onmessage = function (e) {
			var done = asked.get(e.data && e.data.id);
			if (!done) return;
			asked.delete(e.data.id);
			done(e.data);
		};
		ready().then(
			function () {
				say('');
				var frame = document.createElement('iframe');
				frame.title = data.name;
				frame.src = '/p/raw/' + tok + '/' + encodeURIComponent(data.name);
				document.body.appendChild(frame);
			},
			function (e) {
				say('This browser cannot show web pages here: ' + ((e && e.message) || e));
			}
		);
	});
	parent.postMessage({ type: 'webacp/preview-ready' }, '*');
})();
