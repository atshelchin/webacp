// What both file-serving service workers share (src/lib/files/sw-core.ts: src/service-worker.ts and
// preview/src/p/sw.js), against fake windows.   node --experimental-strip-types --test tests/unit/sw-core.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PART } from '../../src/lib/files/link.ts';
import { OWNER_WAIT_MS, byteRange, owner, plain, serveFile } from '../../src/lib/files/sw-core.ts';

const FILE = new Uint8Array(PART * 2 + 10).map((_, i) => i % 251);

/** A window that knows `tok` (and serves FILE), or knows nothing (`unknown`), or never answers (`silent`). */
function page(kind, asked = []) {
	return {
		postMessage(question, [port]) {
			asked.push(question);
			if (kind === 'silent') return;
			if (kind === 'unknown' || question.tok !== 'tok') return port.postMessage({ unknown: true });
			if (kind === 'refuses') return port.postMessage({ error: 'Not shared' });
			const bytes = FILE.slice(question.offset, question.offset + question.length).buffer;
			port.postMessage({ size: FILE.length, mime: 'video/mp4', name: 'a b.mp4', modified: 0, bytes });
		}
	};
}
const clients = (...pages) => ({ async matchAll(options) {
	assert.deepEqual(options, { type: 'window', includeUncontrolled: true });
	return pages;
} });
const question = (offset, length) => ({ type: 'test', tok: 'tok', offset, length });
const serve = (pages, init = {}, extra = {}) =>
	serveFile({ request: new Request('https://x.example/f/raw/tok/a', init), clients: clients(...pages), question, missing: 'gone', headers: (f) => ({ 'content-type': f.mime }), ...extra });

test('ranges: one range, suffix, open end, clamped; others are the whole file; past the end is 416', () => {
	assert.deepEqual(byteRange(null, 100), { start: 0, end: 99, partial: false });
	assert.deepEqual(byteRange('bytes=10-19', 100), { start: 10, end: 19, partial: true });
	assert.deepEqual(byteRange('bytes=90-', 100), { start: 90, end: 99, partial: true });
	assert.deepEqual(byteRange('bytes=-30', 100), { start: 70, end: 99, partial: true });
	assert.deepEqual(byteRange('bytes=50-500', 100), { start: 50, end: 99, partial: true });
	assert.deepEqual(byteRange('bytes=0-1,5-6', 100), { start: 0, end: 99, partial: false });
	assert.deepEqual(byteRange('bytes=-', 100), { start: 0, end: 99, partial: false });
	assert.equal(byteRange('bytes=100-', 100), null);
	assert.equal(byteRange('bytes=20-10', 100), null);
	assert.equal(byteRange('bytes=0-', 0), null);
});

test('the owner: every window asked at once; the one that knows the token wins; a refusal counts', async () => {
	const asked = [];
	const found = await owner(clients(page('unknown', asked), page('knows', asked)), question(0, 0));
	assert.equal(asked.length, 2);
	assert.equal(found.answer.size, FILE.length);
	const refused = await owner(clients(page('unknown'), page('refuses')), question(0, 0));
	assert.deepEqual(refused.answer, { error: 'Not shared' });
	assert.equal(await owner(clients(), question(0, 0)), null);
	assert.equal(await owner(clients(page('unknown'), page('unknown')), question(0, 0)), null);
});

test('a window that never answers does not hold up the one that knows, and alone counts as not knowing it', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const found = await owner(clients(page('silent'), page('knows')), question(0, 0));
	assert.equal(found.answer.mime, 'video/mp4');
	const alone = owner(clients(page('silent')), question(0, 0));
	await new Promise((r) => setImmediate(r));
	t.mock.timers.tick(OWNER_WAIT_MS);
	assert.equal(await alone, null);
	t.mock.timers.runAll();
});

test('the whole file, in parts of PART bytes at most, with the shared headers', async () => {
	const asked = [];
	const r = await serve([page('knows', asked)]);
	assert.equal(r.status, 200);
	assert.equal(r.headers.get('content-length'), String(FILE.length));
	assert.equal(r.headers.get('content-type'), 'video/mp4');
	for (const [k, v] of [['accept-ranges', 'bytes'], ['cache-control', 'no-store'], ['x-content-type-options', 'nosniff'], ['referrer-policy', 'no-referrer']]) assert.equal(r.headers.get(k), v);
	assert.deepEqual(new Uint8Array(await r.arrayBuffer()), FILE);
	assert.deepEqual(asked.map((q) => [q.offset, q.length]), [[0, 0], [0, PART], [PART, PART], [PART * 2, 10]]);
});

test('a range is 206 with content-range; HEAD has no body; 416 and 405', async () => {
	const r = await serve([page('knows')], { headers: { range: 'bytes=5-9' } });
	assert.equal(r.status, 206);
	assert.equal(r.headers.get('content-range'), `bytes 5-9/${FILE.length}`);
	assert.deepEqual(new Uint8Array(await r.arrayBuffer()), FILE.slice(5, 10));
	const head = await serve([page('knows')], { method: 'HEAD' });
	assert.equal(head.status, 200);
	assert.equal(await head.text(), '');
	const past = await serve([page('knows')], { headers: { range: `bytes=${FILE.length}-` } });
	assert.equal(past.status, 416);
	assert.equal(past.headers.get('content-range'), `bytes */${FILE.length}`);
	assert.equal((await serve([page('knows')], { method: 'POST', body: 'x' })).status, 405);
});

test('nobody knows it: 404 with the worker\'s text; a refusal: 403; text answers carry the worker\'s policy', async () => {
	const policy = { 'content-security-policy': "default-src 'none'" };
	const missing = await serve([page('unknown')], {}, { plainHeaders: policy });
	assert.equal(missing.status, 404);
	assert.equal(await missing.text(), 'gone');
	assert.equal(missing.headers.get('content-security-policy'), "default-src 'none'");
	assert.equal(missing.headers.get('x-content-type-options'), 'nosniff');
	const refused = await serve([page('refuses')]);
	assert.equal(refused.status, 403);
	assert.equal(await refused.text(), 'Not shared');
	assert.equal(plain(502, 'x', { a: 'b' }).headers.get('a'), 'b');
});
