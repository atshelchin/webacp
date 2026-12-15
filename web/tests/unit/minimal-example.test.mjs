// examples/minimal/index.html (one self-contained page) against a stand-in relay that misbehaves: it leaves out the
// device key, names the device with HTML, and writes plaintext frames of its own. The page's script runs here as
// it is, with just enough of a browser around it (elements, IndexedDB, fetch, WebSocket).
//   node --test tests/unit/minimal-example.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pairingStore } from './pairing-store.mjs';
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
globalThis.indexedDB = pairingStore(pairings);
globalThis.location = { origin: 'http://localhost:5291' };
// The relay: the first status says the computer answered the check (§2.2), the next ones that it approved; or
// what `statuses` lists, in order.
let approved = {};
let statuses = null;
let polls = 0;
let commit = '';
let revealed = '';
const asked = [];
const DEVICE_NONCE = Buffer.from(new Uint8Array(32).fill(2)).toString('base64url');
globalThis.fetch = async (url, init) => {
	asked.push(url);
	const json = (body) => new Response(JSON.stringify(body), { status: 200 });
	if (url.endsWith('/v1/pair') && init?.method === 'POST') {
		commit = JSON.parse(init.body).commit;
		return json({ code: 'K7QM-2XPD' });
	}
	if (url.endsWith('/v1/pair/reveal')) {
		revealed = JSON.parse(init.body).nonce;
		return json({ ok: true });
	}
	if (url.includes('/v1/pair/status')) {
		polls++;
		if (statuses) return json(statuses[Math.min(polls, statuses.length) - 1]);
		return json(polls === 1 ? { status: 'check', ...approved, nonce: DEVICE_NONCE } : { status: 'approved', ...approved });
	}
	return new Response(null, { status: 404 });
};
const sha = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
/** What the computer shows (§2.2). */
async function deviceCode(key, devicePub, pageNonce) {
	const digest = await sha(`webacp/pair-check/v2\n${location.origin}\n${key}\n${devicePub}\n${pageNonce}\n${DEVICE_NONCE}`);
	const n = new DataView(digest.buffer).getUint32(0) % 1_000_000;
	return `${String(Math.floor(n / 1000)).padStart(3, '0')} ${String(n % 1000).padStart(3, '0')}`;
}
function fresh() {
	pairings.clear();
	polls = 0;
	statuses = null;
	revealed = '';
	asked.length = 0;
}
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
	close() { this.closed = true; }
};

let api, loads = 0;
/** The page, freshly loaded. */
async function load() {
	elements = {};
	document.getElementById('relay').value = RELAY;
	const file = path.join(dir, `page-${++loads}.mjs`);
	// Poll on the next turn. Keep the real handshake deadline and expiration checks.
	const timers = 'const setTimeout = (fn, ms) => globalThis.setTimeout(fn, ms === 2000 ? 0 : ms);\n';
	fs.writeFileSync(file, timers + script + '\nexport { b64url, askPermission, closePermission };');
	api = await import(pathToFileURL(file).href);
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

test('an answer without the device key is refused and said so: nothing kept, Connect stays off', async () => {
	fresh();
	const $ = await load();
	approved = { device: (await deviceKey()).id };
	await $('pair').onclick();
	assert.equal($('pairing').textContent, 'The device key does not match its id: not paired.');
	assert.equal(pairings.get(RELAY)?.device, undefined);
	assert.equal($('connect').disabled, true);
	assert.equal(revealed, '', 'the nonce never went out');
});

test('commit, then reveal: the page shows the code the computer computes, revealing its nonce only after the answer', async () => {
	fresh();
	const $ = await load();
	const device = await deviceKey();
	approved = { device: device.id, devicePub: device.pub, deviceName: 'mac' };
	await $('pair').onclick();
	const key = pairings.get(RELAY).key;
	const opened = Buffer.from(await sha(`webacp/pair-commit/v2\n${key}\n${revealed}`)).toString('base64url');
	assert.equal(opened, commit, 'the revealed nonce opens the commitment sent with the code');
	assert.ok(asked.findIndex((u) => u.endsWith('/v1/pair/reveal')) > asked.findIndex((u) => u.includes('/v1/pair/status')));
	assert.match($('pairing').innerHTML, new RegExp(await deviceCode(key, device.pub, revealed)));
	assert.equal(pairings.get(RELAY).device, device.id);
});

test('a relay that changes the computer after the check, or an approval without one: nothing kept', async () => {
	const device = await deviceKey();
	const other = await deviceKey();
	for (const [list, said] of [
		[[{ status: 'check', device: device.id, devicePub: device.pub, nonce: DEVICE_NONCE }, { status: 'approved', device: other.id, devicePub: other.pub }], /another computer/],
		[[{ status: 'check', device: device.id, devicePub: device.pub, nonce: DEVICE_NONCE }, { status: 'check', device: other.id, devicePub: other.pub, nonce: DEVICE_NONCE }], /changed the computer/],
		[[{ status: 'approved', device: device.id, devicePub: device.pub }], /without the pairing check/],
		[[{ status: 'rejected', reason: 'device_outdated' }], /webacp update/]
	]) {
		fresh();
		statuses = list;
		const $ = await load();
		await $('pair').onclick();
		assert.match($('pairing').textContent, said);
		assert.equal(pairings.get(RELAY)?.device, undefined);
	}
});

test("the relay's names never become markup; plaintext it writes is dropped on an encrypted page", async () => {
	fresh();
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

test('large messages, overlapping permissions and Forget while connected', async () => {
	fresh();
	const $ = await load();
	const input = Buffer.alloc(160000, 120);
	assert.equal(api.b64url(input), input.toString('base64url'));
	const device = await deviceKey();
	approved = { device: device.id, devicePub: device.pub };
	await $('pair').onclick();
	await $('connect').onclick();
	for (const id of [1, 2]) api.askPermission(id, { options: [] });
	assert.equal($('permission').dataset.id, '1');
	api.closePermission(1);
	assert.equal($('permission').dataset.id, '2');
	await $('forget').onclick();
	assert.ok(socket.closed);
	assert.equal(pairings.has(RELAY), false);
	assert.ok($('permission').hidden && $('send').disabled && $('connect').disabled);
	socket.onclose({ code: 1000 });
	assert.ok($('connect').disabled);
});

test('invalid relay input is refused before contacting it', async () => {
	fresh();
	const $ = await load();
	$('relay').value = 'wss://invalid.example/ bad';
	await $('pair').onclick();
	assert.equal(asked.length, 0);
	assert.match($('pairing').textContent, /wss/);
});

test('an invalid code is rejected without rendering any commands', async () => {
	fresh();
	const $ = await load();
	const original = fetch;
	globalThis.fetch = async () => Response.json({ code: 'ABCD-EFGU' });
	try {
		await $('pair').onclick();
		assert.match($('pairing').textContent, /Invalid pairing code/);
		assert.equal(polls, 0);
		assert.ok($('connect').disabled);
		assert.equal($('pair').disabled, false);
	} finally {
		globalThis.fetch = original;
	}
});

test('an aborted pairing commit never enables Connect', async (t) => {
	fresh();
	const $ = await load();
	const device = await deviceKey();
	approved = { device: device.id, devicePub: device.pub };
	const original = indexedDB;
	t.after(() => { globalThis.indexedDB = original; });
	globalThis.indexedDB = pairingStore(pairings, new Error('quota exceeded'));
	await $('pair').onclick();
	assert.match($('pairing').textContent, /quota exceeded/);
	assert.ok($('connect').disabled);
	assert.equal(pairings.size, 0);
	assert.equal(indexedDB.closed, 2, 'close both the initial read and the aborted write');
});

test('an aborted Forget leaves the saved device intact and says so', async (t) => {
	fresh();
	pairings.set(RELAY, { device: 'saved' });
	const $ = await load();
	assert.ok(!$('connect').disabled);
	const original = indexedDB;
	t.after(() => { globalThis.indexedDB = original; });
	globalThis.indexedDB = pairingStore(pairings, new Error('write failed'));
	await $('forget').onclick();
	assert.match($('pairing').textContent, /Could not forget.*write failed/);
	assert.equal(pairings.get(RELAY).device, 'saved');
	assert.equal(indexedDB.closed, 1);
	globalThis.indexedDB = { open() { throw new Error('storage blocked'); } };
	await $('relay').onchange();
	assert.match($('pairing').textContent, /Could not read.*storage blocked/);
	assert.ok($('connect').disabled);
});

test('switching relay during approval discards the late response and aborts the poll', async (t) => {
	fresh();
	const $ = await load();
	const device = await deviceKey();
	approved = { device: device.id, devicePub: device.pub };
	const polled = Promise.withResolvers();
	const reply = Promise.withResolvers();
	const original = fetch;
	t.after(() => { globalThis.fetch = original; });
	globalThis.fetch = (url, init) => {
		if (!url.includes('/pair/status') || !revealed) return original(url, init);
		polled.resolve(init.signal);
		return reply.promise;
	};
	const pairing = $('pair').onclick();
	const signal = await polled.promise;
	$('relay').value = 'wss://second.example';
	await $('relay').onchange();
	assert.ok(signal.aborted);
	reply.resolve(Response.json({ status: 'approved', ...approved }));
	await pairing;
	assert.equal(pairings.size, 0);
	assert.equal($('pairing').textContent, '');
	assert.ok($('connect').disabled);
	assert.ok(!$('pair').disabled);
});
