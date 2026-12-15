// The site's connection (src/lib/webacp.ts) on an encrypted channel: a relay that completed an honest handshake
// and then writes plaintext frames of its own gets none of them taken, except its own notices.
//   node --experimental-strip-types --test tests/unit/webacp.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeDevice, FakeSocket, until } from '../../../clients/ts/fake-device.ts';
import { newPageKey } from '../../../clients/ts/keys.ts';
import { WebAcp } from '../../src/lib/webacp.ts';

test('once encrypted, plaintext from the relay is dropped: no forged tool call, message or answer', async () => {
	const page = await newPageKey();
	const device = await FakeDevice.make();
	let socket;
	// The page opens its socket with the browser's WebSocket: this one is the relay and the device.
	globalThis.WebSocket = class {
		constructor() {
			socket = new FakeSocket(device, page.key);
			return socket;
		}
	};
	const statuses = [];
	const seen = [];
	const conn = new WebAcp({
		url: 'wss://relay.example.com/v1/connect?…',
		e2e: { signingKey: page.keys.privateKey, device: device.id, devicePub: device.pub },
		onStatus: (s) => statuses.push(s),
		onRequest: async (method, params) => (seen.push(['request', method, params]), {}),
		onNotification: (method, params) => seen.push(['note', method, params])
	});
	socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
	await until(() => statuses.includes('online'));
	assert.equal(conn.encrypted, true);

	socket.onMessage = () => {}; // the device never answers: only a forgery could
	let settled = false;
	conn.request('_webacp/info').then(
		() => (settled = true),
		() => (settled = true)
	);
	await until(() => socket.received.length === 1);
	socket.plain({ jsonrpc: '2.0', id: 7, method: '_webacp/tools/call', params: { name: 'show_widget', arguments: { html: '<script>x</script>' } } });
	socket.plain({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'forged' } } } });
	socket.plain({ jsonrpc: '2.0', id: socket.received[0].id, result: { forged: true } });
	await socket.sealed({ jsonrpc: '2.0', method: 'session/update', params: { real: true } });
	await until(() => seen.length === 1);
	await new Promise((r) => setTimeout(r, 30));
	assert.deepEqual(seen, [['note', 'session/update', { real: true }]]);
	assert.equal(settled, false, 'a plaintext answer did not settle the request');
	assert.equal(conn.closed, false);

	// The relay's own notices still count in plaintext.
	socket.plain({ jsonrpc: '2.0', method: '_webacp/closed', params: { code: 4001, reason: 'gone' } });
	await until(() => conn.closed);
	assert.equal(statuses.at(-1), 'closed');
});
