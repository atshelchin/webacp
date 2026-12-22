// What the shell (shell.js) takes out of a page from the person's computer before the service worker serves it,
// because the policy that page is served with cannot stop it: redirects (meta refresh), connections to other sites
// made in advance (preconnect, prefetch…), inline frames' own documents (srcdoc), and links that leave (they would
// open a new window, which the sandbox refuses). A file of its own so it can be tested in a browser
// (web/tests/unit/preview-clean.test.mjs).
//
// "A page" is any type a browser shows as a document: HTML, and every kind of XML (SVG, XHTML, plain XML), since
// an XML document may hold XHTML elements, a <meta http-equiv="refresh"> among them, and they act there too.
self.webacpClean = (function () {
	var SVG = 'http://www.w3.org/2000/svg';
	var MATHML = 'http://www.w3.org/1998/Math/MathML';
	var ALLOWED_LINK_RELS = /^(stylesheet|icon|shortcut|apple-touch-icon)$/i;

	/** The type without its parameters: "text/html; charset=utf-8" → "text/html". */
	function essence(mime) {
		return String(mime || '')
			.split(';')[0]
			.trim()
			.toLowerCase();
	}

	/** Whether the browser would show this type as a document (and so must get it cleaned). */
	function isPage(mime) {
		var type = essence(mime);
		return type === 'text/html' || type === 'text/xml' || type === 'application/xml' || /\+xml$/.test(type);
	}

	/** An SVG animation that would set a link's address or target after the cleaning (<set attributeName="href">). */
	function retargets(el) {
		var name = el.localName.toLowerCase();
		if (name !== 'set' && name !== 'animate') return false;
		var attribute = (el.getAttribute('attributeName') || '').trim().toLowerCase();
		return attribute === 'href' || attribute.slice(-5) === ':href' || attribute === 'target';
	}

	/** Remove XML processing instructions (e.g. `<?xml-stylesheet ...?>`) so XSLT cannot inject elements after cleaning. */
	function stripProcessingInstructions(root) {
		var node = root.firstChild;
		while (node) {
			var next = node.nextSibling;
			if (node.nodeType === 7) root.removeChild(node);
			else if (node.firstChild) stripProcessingInstructions(node);
			node = next;
		}
	}

	/** `text` cleaned; null when it is XML that does not parse (the browser would still show, and act on, the part
	 * before the error: the caller serves the source as plain text instead). `scope`: where the page's folder is
	 * served (`/p/raw/<token>/`), and `path`: the page in it. Its links are read from there, as the browser will. */
	function clean(text, mime, scope, path) {
		var inFolder = (scope || '/') + String(path || '').split('/').map(encodeURIComponent).join('/');
		/** Where a link of the page leads: null when nowhere, false when out of its folder. */
		function leads(address) {
			try {
				var to = new URL(address, new URL(inFolder, location.href));
				return to.origin === location.origin && to.pathname.indexOf(scope || '/') === 0;
			} catch (e) {
				return null;
			}
		}
		var type = essence(mime);
		var parser = new DOMParser();
		if (type !== 'text/html') {
			var xml = parser.parseFromString(text, type === 'image/svg+xml' || type === 'application/xhtml+xml' ? type : 'application/xml');
			if (xml.getElementsByTagName('parsererror').length) return null;
			stripProcessingInstructions(xml);
			Array.prototype.forEach.call(xml.querySelectorAll('*'), function (el) {
				var name = el.localName.toLowerCase();
				if (name === 'meta' || name === 'link' || name === 'iframe' || retargets(el)) return el.remove();
				el.removeAttribute('srcdoc');
				if (el.namespaceURI === MATHML) el.removeAttribute('href'); // a link in some browsers
				// Any link, in any namespace, by href or xlink:href: a new window, which the sandbox refuses.
				if (name === 'a' || name === 'area') el.setAttribute('target', '_blank');
			});
			return new XMLSerializer().serializeToString(xml);
		}
		var doc = parser.parseFromString(text, 'text/html');
		doc.querySelectorAll('meta[http-equiv]').forEach(function (el) {
			el.remove();
		});
		doc.querySelectorAll('link').forEach(function (el) {
			var rels = (el.rel || '').trim().split(/\s+/).filter(Boolean);
			if (!rels.length || !rels.every(function (r) { return ALLOWED_LINK_RELS.test(r); })) el.remove();
		});
		doc.querySelectorAll('[srcdoc]').forEach(function (el) {
			el.removeAttribute('srcdoc');
		});
		doc.querySelectorAll('set, animate').forEach(function (el) {
			if (retargets(el)) el.remove();
		});
		doc.querySelectorAll('[href]').forEach(function (el) {
			if (el.namespaceURI === MATHML) el.removeAttribute('href'); // a link in some browsers
		});
		doc.querySelectorAll('iframe[src]').forEach(function (el) {
			if (!leads(el.getAttribute('src'))) el.removeAttribute('src');
		});
		doc.querySelectorAll('a, area').forEach(function (el) {
			// An SVG link may take its address from xlink:href (which `a[href]` does not see) or from an animation:
			// it always opens a new window. An HTML link does when it leaves this site (or its preview folder).
			if (el.namespaceURI === SVG) return el.setAttribute('target', '_blank');
			if (!el.hasAttribute('href')) return;
			var stays = leads(el.getAttribute('href'));
			if (stays === null) el.removeAttribute('href');
			else if (!stays) el.setAttribute('target', '_blank');
		});
		var doctype = doc.doctype ? '<!DOCTYPE ' + doc.doctype.name + '>\n' : '';
		return doctype + doc.documentElement.outerHTML;
	}

	return { clean: clean, isPage: isPage, essence: essence };
})();
