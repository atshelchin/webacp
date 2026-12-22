// preview.webacp.dev/p/: the shell around a web page or an SVG from the person's computer (webacp DESIGN.md §17.4).
// A page of webacp.dev frames it and hands it a port that reads files in the page's folder (that page decides what
// may be read, and the computer has the last word). The page itself shows in a frame below, served by this site's
// service worker (sw.js) with a policy that runs no script, sends no form and loads nothing from other sites; this
// shell gives the worker the bytes, after taking out of each page what that policy cannot stop (clean.js).
(function () {
	var parents = self.WEBACP_PARENTS || [];
	var note = document.getElementById('note');
	var tok = crypto.randomUUID();
	var port = null;
	var asked = new Map();
	var nextId = 1;
	var served = false; // the worker asked for something since the frame's last load
	var pages = new Map(); // path → cleaned page: { name, mime, size, modified, bytes }
	var MAX_PAGES = 32;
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

	var cleaner = self.webacpClean;

	/** A page (HTML or any XML), whole and cleaned (at most 8 MiB). */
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
		var cleaned = cleaner.clean(text, first.mime, '/p/raw/' + tok + '/', path);
		// XML that does not parse: its source, as text (the browser would act on the part before the error).
		var mime = cleaned === null ? 'text/plain' : first.mime;
		var bytes = new TextEncoder().encode(cleaned === null ? text : cleaned);
		have = { name: first.name, mime: mime, size: bytes.length, modified: first.modified, bytes: bytes };
		if (pages.size >= MAX_PAGES) {
			pages.delete(pages.keys().next().value);
		}
		pages.set(path, have);
		return have;
	}

	/** What the service worker asks: a part of a file, by token and path. Web pages, SVG and other XML come cleaned. */
	async function answer(ask) {
		if (ask.tok !== tok || !port) return { unknown: true };
		served = true;
		var path = ask.path;
		var cleaned = pages.get(path);
		if (!cleaned) {
			var first = await read(path, 0, 0);
			if (first.error) return first;
			if (cleaner.isPage(first.mime)) cleaned = await page(path, first);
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
		return navigator.serviceWorker.register('/p/sw.js', { scope: '/p/' }).then(function (reg) {
			if (navigator.serviceWorker.controller) return;
			// On a hard reload (Shift+Reload), controller stays null even when active;
			// bound the wait so the frame fails cleanly instead of hanging forever.
			return new Promise(function (resolve, reject) {
				var done = false;
				var onChange = function () {
					if (done) return;
					done = true;
					clearTimeout(timer);
					resolve();
				};
				var timer = setTimeout(function () {
					if (done) return;
					done = true;
					navigator.serviceWorker.removeEventListener('controllerchange', onChange);
					if (navigator.serviceWorker.controller) resolve();
					else if (reg.active) resolve();
					else reject(new Error('preview service worker did not activate; try a normal reload'));
				}, 5000);
				navigator.serviceWorker.addEventListener('controllerchange', onChange, { once: true });
			});
		});
	}

	/** The page in a frame. Safari does not ask the service worker for a frame that may run no scripts: the request
	 * goes to the network, and nothing shows. Then, and only then, the attribute allows them; they still do not run,
	 * since the worker serves every file with a policy that has the stricter sandbox and `script-src 'none'`. A link
	 * followed in such a page misses the worker too, and Safari does not tell which: the page comes back, and says so. */
	function show(name, strict) {
		var frame = document.createElement('iframe');
		var shown = false;
		frame.title = name;
		frame.setAttribute('sandbox', strict ? 'allow-same-origin' : 'allow-same-origin allow-scripts');
		frame.onload = function () {
			if (served) return (served = false), (shown = true);
			frame.remove();
			if (shown) say('This browser cannot follow a link from page to page here. Open the other page from its folder.');
			else if (!strict) return say('This browser cannot show web pages here.');
			show(name, false);
		};
		frame.src = '/p/raw/' + tok + '/' + encodeURIComponent(name);
		document.body.appendChild(frame);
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
				show(data.name, true);
			},
			function (e) {
				say('This browser cannot show web pages here: ' + ((e && e.message) || e));
			}
		);
	});
	parent.postMessage({ type: 'webacp/preview-ready' }, '*');
})();
