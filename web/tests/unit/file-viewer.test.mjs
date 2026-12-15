import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeDevice, FakeSocket } from '../../../clients/ts/fake-device.ts';
import { newPairing } from '../../../clients/ts/pairing.ts';
import { open, reach } from '../../src/lib/files/connect.ts';
import { fileLink, parseLink, servedType } from '../../src/lib/files/link.ts';
import { pairingStore } from './pairing-store.mjs';

test('file links keep paths in the fragment and active documents inert on the viewer origin', () => {
	const link = { device: 'computer1', relay: 'wss://page.example', path: '/docs/笔记 #1 & 2.html' };
	const url = new URL(fileLink(link, true), 'https://webacp.dev/');
	assert.equal(url.pathname + url.search, '/f/');
	assert.deepEqual(parseLink(url.hash, 'wss://fallback.example'), { ...link, embed: true });
	for (const type of ['text/html', 'text/html; charset=utf-8', 'image/svg+xml', 'text/xml', 'application/xhtml+xml', 'application/xml']) {
		assert.ok(['text/plain; charset=utf-8', 'application/octet-stream'].includes(servedType(type)), type);
	}
	assert.equal(servedType('image/png'), 'image/png');
});

test('the viewer opens an invited computer through its own relay without the page wallet', { timeout: 4000 }, async (t) => {
	const page = await newPairing('wss://page.example');
	const device = await FakeDevice.make();
	page.devices.push({ id: device.id, pub: device.pub, relay: 'wss://invited.example' });
	const wallet = { key: page.key, token: 'page-only', expiresAt: 1e10, keyExpiresAt: 1e10 };
	const original = { indexedDB: globalThis.indexedDB, localStorage: globalThis.localStorage, WebSocket: globalThis.WebSocket };
	t.after(() => Object.assign(globalThis, original));
	globalThis.indexedDB = pairingStore(new Map([[page.relay, page]]));
	globalThis.localStorage = { getItem: () => JSON.stringify(wallet) };
	const sockets = [];
	globalThis.WebSocket = class {
		constructor(url) {
			const socket = new FakeSocket(device, page.key);
			sockets.push({ url: new URL(url), socket });
			queueMicrotask(() => socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } }));
			return socket;
		}
	};
	const found = await reach(page.relay, device.id);
	assert.equal(found.state, 'found');
	const hooks = { onWaiting: assert.fail, onClosed: assert.fail };
	const viewer = await open(page.relay, found, hooks);
	assert.equal(viewer.reader.device, device.id);
	viewer.close();
	const [{ url, socket }] = sockets;
	assert.equal(url.origin, 'wss://invited.example');
	assert.equal(url.searchParams.get('device'), device.id);
	assert.equal(url.searchParams.has('token'), false);
	assert.equal(JSON.parse(socket.frames[0]).method, '_webacp/e2e/offer');
	assert.equal(found.pairing.relay, page.relay);
	delete found.device.pub;
	await assert.rejects(open(page.relay, found, hooks), /pair it again/i);
	assert.equal(sockets.length, 1, 'a pairing missing the computer key cannot open another socket');
});
