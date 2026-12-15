// The demo's pairing (src/lib/demo/chat/computers.svelte.ts) against a stand-in relay: a computer is kept only with
// its own key, and a join link's relay is for that one computer, asked about first, never the page's relay.
//   node --experimental-strip-types --test tests/unit/pairing.test.mjs
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import { FakeDevice } from '../../../clients/ts/fake-device.ts';
import { checkCode, commitment } from '../../../clients/ts/keys.ts';

register('./svelte-hooks.mjs', import.meta.url);

const DEFAULT = 'wss://relay.webacp.dev';
const EVIL = 'wss://evil.example';

// What the page reads of the browser: storage, its address, IndexedDB (the pairings), fetch (the relay).
const storage = new Map();
globalThis.localStorage = {
	getItem: (k) => (storage.has(k) ? storage.get(k) : null),
	setItem: (k, v) => void storage.set(k, String(v)),
	removeItem: (k) => void storage.delete(k)
};
globalThis.location = { hash: '', pathname: '/demo', search: '' };
globalThis.history = { replaceState: (_s, _t, url) => void (location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : '') };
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
					put: (value, key) => later(void pairings.set(key, structuredClone(value))),
					delete: (key) => later(void pairings.delete(key))
				})
			})
		})
};
/** The relay's answers: `approved` names the computer (its id, key and name). The first status says the computer
 * answered the check with `DEVICE_NONCE` (§2.2); the next ones, after the page revealed, that it approved; or
 * `rejected`, when set. */
let approved = {};
let rejected = null;
let polls = 0;
let commit = '';
let revealed = '';
const DEVICE_NONCE = Buffer.from(new Uint8Array(32).fill(2)).toString('base64url');
const asked = [];
globalThis.fetch = async (url, init) => {
	asked.push(url);
	const json = (body) => new Response(JSON.stringify(body), { status: 200 });
	if (url.endsWith('/v1/pair') && init?.method === 'POST') {
		commit = JSON.parse(init.body).commit;
		return json({ code: 'K7QM-2XPD', expires: Date.now() + 600_000 });
	}
	if (url.endsWith('/v1/pair/reveal')) {
		revealed = JSON.parse(init.body).nonce;
		return json({ ok: true });
	}
	if (url.includes('/v1/pair/status')) {
		if (rejected) return json(rejected);
		return json(++polls === 1 ? { status: 'check', ...approved, nonce: DEVICE_NONCE } : { status: 'approved', ...approved });
	}
	if (url.includes('/v1/presence')) return json({ online: true });
	return new Response(null, { status: 404 });
};

const { Computers } = await import('../../src/lib/demo/chat/computers.svelte.ts');

/** The part of a Chat the computers use, on `relay`. */
function chatOn(relay = DEFAULT) {
	const chat = {
		relay,
		s: { pairRun: 0 },
		connection: {},
		conversations: { loadHistory() {} },
		pairing: null,
		online: {},
		items: [],
		relayAsk: null,
		connects: 0,
		get device() {
			return this.pairing?.devices.find((d) => d.id === this.pairing.current);
		},
		async refreshAccount() {},
		async connect() {
			this.connects++;
		}
	};
	chat.computers = new Computers(chat);
	return chat;
}

function reset(hash = '') {
	storage.clear();
	storage.set('webacp.relay', DEFAULT);
	pairings.clear();
	asked.length = 0;
	location.hash = hash;
	polls = 0;
	rejected = null;
	revealed = '';
}

test('a join link naming another relay: the page asks first, sends nothing there, and keeps its own relay', async () => {
	reset(`#join=INVITE-1&relay=${encodeURIComponent(EVIL)}`);
	const chat = chatOn();
	await chat.computers.init();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(chat.relay, DEFAULT, 'the page relay is unchanged');
	assert.equal(localStorage.getItem('webacp.relay'), DEFAULT, 'and so is the stored one (the console reads it)');
	assert.deepEqual(chat.relayAsk, { invite: 'INVITE-1', relay: EVIL }, 'the person is asked, with the relay');
	assert.deepEqual(
		asked.filter((u) => u.includes('evil.example')),
		[],
		'nothing went to that relay yet'
	);
	chat.computers.cancelPairing();
	assert.equal(chat.relayAsk, null);
});

test('agreed: the computer is paired through that relay and kept with it; the page relay stays', async () => {
	reset(`#join=INVITE-1&relay=${encodeURIComponent(EVIL)}`);
	const device = await FakeDevice.make();
	approved = { device: device.id, devicePub: device.pub, deviceName: 'mac' };
	const chat = chatOn();
	await chat.computers.init();
	await chat.computers.pairThroughRelay();
	assert.ok(asked.includes('https://evil.example/v1/pair'), 'paired at that relay');
	assert.equal(chat.relay, DEFAULT);
	assert.equal(localStorage.getItem('webacp.relay'), DEFAULT);
	const kept = pairings.get(DEFAULT);
	assert.deepEqual(kept.devices, [{ id: device.id, name: 'mac', pub: device.pub, relay: EVIL }], 'the relay belongs to that device');
	assert.equal(pairings.has(EVIL), false, 'no pairing of the page is made for that relay');
	assert.equal(chat.connects, 1);
});

test('the check code: shown once the computer answered, the nonce revealed only then, the same digits as the computer', async () => {
	reset();
	const device = await FakeDevice.make();
	approved = { device: device.id, devicePub: device.pub, deviceName: 'mac' };
	const chat = chatOn();
	const shown = [];
	let check = '';
	Object.defineProperty(chat, 'pairCheck', { get: () => check, set: (v) => (v && shown.push(v), (check = v)) });
	await chat.computers.beginPairing(false);
	const reveal = asked.findIndex((u) => u.endsWith('/v1/pair/reveal'));
	const firstStatus = asked.findIndex((u) => u.includes('/v1/pair/status'));
	assert.ok(firstStatus >= 0 && reveal > firstStatus, 'revealed after the computer answered');
	// What the computer computes: over the origin the relay saw, both keys and both nonces.
	const key = pairings.get(DEFAULT).key;
	assert.equal(await commitment(key, revealed), commit, 'the revealed nonce opens the commitment');
	const expected = await checkCode('', key, device.pub, revealed, DEVICE_NONCE);
	assert.deepEqual(shown, [expected], 'shown while waiting for the person');
	assert.match(chat.checkNotice, new RegExp(expected));
	assert.equal(chat.pairState, 'idle');
	assert.equal(chat.connects, 1);
});

test('a computer whose webacp is older than the check: said so, nothing kept', async () => {
	reset();
	rejected = { status: 'rejected', reason: 'device_outdated' };
	const chat = chatOn();
	await chat.computers.beginPairing(false);
	assert.equal(chat.pairState, 'ended');
	assert.match(chat.pairNote, /webacp update/);
	assert.equal(chat.connects, 0);
});

for (const [what, answer] of [
	['without the computer key', (d) => ({ device: d.id, deviceName: 'mac' })],
	["with another computer's key", (_d, other) => ({ device: _d.id, devicePub: other.pub, deviceName: 'mac' })]
]) {
	test(`an approval ${what}: refused and said so, nothing kept, no unencrypted connection`, async () => {
		reset();
		const [device, other] = [await FakeDevice.make(), await FakeDevice.make()];
		approved = answer(device, other);
		const chat = chatOn();
		await chat.computers.beginPairing(false);
		assert.equal(chat.pairState, 'ended');
		assert.match(chat.pairNote, /key/);
		assert.equal(pairings.get(DEFAULT)?.devices?.length ?? 0, 0, 'not kept');
		assert.equal(chat.connects, 0, 'not connected');
		assert.equal(chat.checkNotice, undefined, 'no "paired" notice');
	});
}
