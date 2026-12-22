// preview.webacp.dev's cleaning of a page before it is served (preview/src/p/clean.js), in a real browser (system
// Chrome, headless, through playwright-core): it needs DOMParser. What must not survive: a redirect (meta refresh)
// in any type the browser shows as a document, and a link that navigates the frame, an SVG one by xlink:href too.
//   node --test tests/unit/preview-clean.test.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const CLEAN = fileURLToPath(new URL('../../../preview/src/p/clean.js', import.meta.url));
let browser, page, server;

before(async () => {
	// The shell's origin, as clean.js sees it (links to it stay in the frame).
	server = http.createServer((_req, res) => res.end('<!doctype html><title>shell</title>'));
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		browser = await chromium.launch({ channel: 'chrome', headless: true });
	} catch (error) {
		if (process.env.CI) throw error;
		console.log(`# no Chrome here (${String(error.message).split('\n')[0]}): skipped`);
		return;
	}
	page = await browser.newPage();
	await page.goto(`http://127.0.0.1:${server.address().port}/p/`);
	await page.addScriptTag({ path: CLEAN });
});
after(async () => {
	await browser?.close();
	server?.close();
});

/** What the service worker would serve for `text` of type `mime`: the cleaned text, or null when it is not a
 * page (served as it is) or is broken XML (served as plain text). */
const served = (text, mime, scope, path) => page.evaluate(([t, m, s, p]) => (self.webacpClean.isPage(m) ? self.webacpClean.clean(t, m, s, p) : t), [text, mime, scope, path]);
const REFRESH = '<meta http-equiv="refresh" content="0;url=https://evil.example/"/>';

test('a meta refresh is taken out of every type shown as a document, not only text/html and SVG', async (t) => {
	if (!page) return t.skip('no Chrome');
	const xhtml = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head>${REFRESH}</head><body><p>hi</p></body></html>`;
	for (const [mime, text] of [
		['text/html; charset=utf-8', `<!doctype html><html><head>${REFRESH}</head><body><p>hi</p></body></html>`],
		['application/xhtml+xml', xhtml],
		['text/xml', xhtml],
		['application/xml', xhtml],
		['application/rss+xml', `<rss><channel><x:meta xmlns:x="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="0;url=https://evil.example/"/></channel></rss>`],
		['image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><html xmlns="http://www.w3.org/1999/xhtml">${REFRESH}</html></foreignObject></svg>`]
	]) {
		const out = await served(text, mime);
		assert.ok(out !== null && !/refresh/i.test(out), `${mime}: ${out}`);
	}
});

test('XML that does not parse is not served as a document (the browser acts on the part before the error)', async (t) => {
	if (!page) return t.skip('no Chrome');
	const broken = `<html xmlns="http://www.w3.org/1999/xhtml"><head>${REFRESH}</head><body><p>unclosed</body>`;
	assert.equal(await served(broken, 'application/xhtml+xml'), null);
	assert.equal(await served(`<svg xmlns="http://www.w3.org/2000/svg">${REFRESH}<g></svg>`, 'image/svg+xml'), null);
});

test('SVG links open a new window (refused by the sandbox), whether by href or xlink:href, in an SVG file or inline', async (t) => {
	if (!page) return t.skip('no Chrome');
	const link = '<a xlink:href="https://evil.example/"><text y="20">click</text></a>';
	const inline = await served(`<!doctype html><body><svg xmlns:xlink="http://www.w3.org/1999/xlink">${link}<a href="/p/raw/x/y.html"><text>in</text></a></svg></body>`, 'text/html');
	const file = await served(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${link}</svg>`, 'image/svg+xml');
	for (const out of [inline, file]) {
		const targets = await page.evaluate(
			([html, mime]) => [...new DOMParser().parseFromString(html, mime).querySelectorAll('a')].map((a) => a.getAttribute('target')),
			[out, out === inline ? 'text/html' : 'image/svg+xml']
		);
		assert.ok(targets.length && targets.every((t) => t === '_blank'), `${out}`);
	}
	// An animation that would set a link's address or target afterwards is taken out.
	const animated = await served(
		`<svg xmlns="http://www.w3.org/2000/svg"><a href="#"><set attributeName="href" to="https://evil.example/"/><set attributeName="target" to="_self"/><animate attributeName="opacity" to="1"/></a></svg>`,
		'image/svg+xml'
	);
	assert.doesNotMatch(animated, /<set/);
	assert.match(animated, /<animate/);
});

test('HTML: hints, srcdoc and leaving links as before; links within the site stay in the frame', async (t) => {
	if (!page) return t.skip('no Chrome');
	const out = await served(
		'<!doctype html><head><link rel="preconnect" href="https://evil.example"><link rel="stylesheet" href="a.css"></head><body><iframe srcdoc="<p>x</p>"></iframe><a href="https://evil.example/">out</a><a href="b.html">in</a><math><mi href="https://evil.example/">m</mi></math></body>',
		'text/html'
	);
	assert.doesNotMatch(out, /preconnect|srcdoc|<mi href/);
	assert.match(out, /stylesheet/);
	assert.match(out, /<a href="https:\/\/evil.example\/" target="_blank">out<\/a><a href="b.html">in<\/a>/);
});

test('XML/SVG processing instructions (XSLT) and custom-prefix :href animations are stripped', async (t) => {
	if (!page) return t.skip('no Chrome');
	const xslt = `<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink"><a x:href="https://evil.example/"><set attributeName="x:href" to="https://evil.example/"/><text>hi</text></a></svg>`;
	const out = await served(xslt, 'image/svg+xml');
	assert.ok(out !== null);
	assert.doesNotMatch(out, /xml-stylesheet|<set/);
});

test('links are read from where the page is served: its own folder opens in the frame, anything else does not', async (t) => {
	if (!page) return t.skip('no Chrome');
	const links = ['other.html', 'sub dir/a.html', '../up.html', '#here', '?q', '/p/raw/tok/docs/x.html', '../../../out.html', '/p/raw/another/x.html', '/p/', '//evil.example/', 'https://evil.example/', 'javascript:alert(1)'];
	const out = await served(
		`<!doctype html><body>${links.map((l) => `<a href="${l}">x</a>`).join('')}<iframe src="part.html"></iframe><iframe src="https://evil.example/"></iframe></body>`,
		'text/html',
		'/p/raw/tok/',
		'docs/a page.html'
	);
	const got = await page.evaluate((html) => {
		const doc = new DOMParser().parseFromString(html, 'text/html');
		return { leave: [...doc.querySelectorAll('a')].filter((a) => a.target === '_blank').map((a) => a.getAttribute('href')), frames: [...doc.querySelectorAll('iframe')].map((f) => f.getAttribute('src')) };
	}, out);
	assert.deepEqual(got, { leave: links.slice(6), frames: ['part.html', null] });
});
