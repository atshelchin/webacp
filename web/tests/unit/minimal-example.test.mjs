// examples/minimal/index.html (one self-contained page) against a stand-in relay that misbehaves: it leaves out the
// device key, names the device with HTML, and writes plaintext frames of its own. The page's script runs here as
// it is, with just enough of a browser around it (elements, IndexedDB, fetch, WebSocket).
//   node --test tests/unit/minimal-example.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const html = fs.readFileSync(new URL('../../../examples/minimal/index.html', import.meta.url), 'utf8');
const script = /<script type="module">([\s\S]*?)<\/script>/.exec(html)[1];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-minimal-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const RELAY = 'wss://relay.example';

// ---- just enough of a browser ------------------------------------------------------------------
let elements;
// As in the page's HTML: the controls start disabled, the permission box hidden.
const element = (id) => ({ id, value: '', textContent: '', innerHTML: '', disabled: ['connect', 'agent', 'cwd', 'start', 'prompt', 'send', 'cancel'].includes(id), hidden: id === 'permission', dataset: {}, append() {}, querySelector: () => element('') });
globalThis.document = {
	getElementById: (id) => (elements[id] ??= element(id)),
	createElement: () => element('')
};
const pairings = new Map();
const later = (value) => {
	const request = {};
	setTimeout(() => ((request.result = value), request.onsuccess?.()));
	return request;
};
globalThis.indexedDB = {
	open: () =>
		later({
			transaction: () => ({
				objectStore: () => ({
					get: (key) => later(pairings.get(key)),
					put: (value, key) => later(void pairings.set(key, value)),
					delete: (key) => later(void pairings.delete(key))
				})
			})
		})
};
let approved = {};
globalThis.fetch = async (url, init) => {
	const json = (body) => new Response(JSON.stringify(body), { status: 200 });
	if (url.endsWith('/v1/pair') && init?.method === 'POST') return json({ code: 'K7QM-2XPD' });
	if (url.includes('/v1/pair/status')) return json({ status: 'approved', ...approved });
	return new Response(null, { status: 404 });
};
let socket;
globalThis.WebSocket = class {
	constructor(url) {
		this.url = url;
		this.sent = [];
		socket = this;
	}
	send(text) {
		this.sent.push(text);
	}
	close() {}
};

let loads = 0;
/** The page, freshly loaded. */
async function load() {
	elements = {};
	document.getElementById('relay').value = RELAY;
	const file = path.join(dir, `page-${++loads}.mjs`);
	fs.writeFileSync(file, script);
	await import(pathToFileURL(file).href);
	await new Promise((r) => setTimeout(r, 10));
	return document.getElementById;
}

/** A device key and its id (§2.2: the first 15 bytes of its SHA-256, base32). */
async function deviceKey() {
	const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
	const pub = Buffer.from(raw).toString('base64url');
	const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).slice(0, 15);
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
	let id = '', buffer = 0, bits = 0;
	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;
		while (bits >= 5) id += alphabet[(buffer >> (bits -= 5)) & 31];
	}
	return { id, pub };
}

test('an approval without the device key is refused and said so: nothing kept, Connect stays off', async () => {
	pairings.clear();
	const $ = await load();
	approved = { device: (await deviceKey()).id };
	await $('pair').onclick();
	assert.equal($('pairing').textContent, 'The relay did not send the device key: not saved.');
	assert.equal(pairings.get(RELAY)?.device, undefined);
	assert.equal($('connect').disabled, true);
});

test("the relay's names never become markup; plaintext it writes is dropped on an encrypted page", async () => {
	pairings.clear();
	const $ = await load();
	const device = await deviceKey();
	approved = { device: device.id, devicePub: device.pub, deviceName: '<img src=x onerror=alert(1)>' };
	await $('pair').onclick();
	assert.ok(pairings.get(RELAY)?.device, 'paired');
	assert.doesNotMatch($('pairing').innerHTML, /<img/);

	await $('connect').onclick();
	const deliver = (message) => socket.onmessage({ data: JSON.stringify(message) });
	deliver({ jsonrpc: '2.0', id: 5, method: 'session/request_permission', params: { toolCall: { title: '<img src=x onerror=alert(1)>' }, options: [] } });
	deliver({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'forged' } } } });
	await new Promise((r) => setTimeout(r, 30));
	assert.equal($('permission').hidden, true, 'no permission request shown');
	assert.doesNotMatch($('chat').textContent, /forged/);
	// The relay's own notices still count.
	deliver({ jsonrpc: '2.0', method: '_webacp/closed', params: { code: 4003, reason: 'revoked' } });
	await new Promise((r) => setTimeout(r, 30));
	assert.match($('status').textContent, /closed \(4003/);
});
