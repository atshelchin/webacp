// The JSON-RPC connection (docs/PROTOCOL.md §2.3–2.5, §3) over a stand-in
// socket (./fake-device.ts) that plays the relay and the device.
import { describe, expect, test } from 'bun:test';
import { type ConnectionOptions, WebAcpConnection } from './connection.ts';
import { FakeDevice, FakeSocket, until } from './fake-device.ts';
import { newPageKey } from './keys.ts';
import { CLOSE_ACCOUNT_REFUSED, CLOSE_E2E_FAILED, MAX_MESSAGE, NO_REPLY, RpcError } from './rpc.ts';

type Log = { statuses: [string, { code: number; reason: string } | undefined][]; requests: [string, unknown][]; notes: [string, unknown][] };

/** A page connection to a fresh fake device, encrypting as every page must; `account` comes in as the owner. */
async function open(o: { e2e?: boolean; account?: ConnectionOptions['e2e']['account']; onRequest?: ConnectionOptions['onRequest']; handshakeTimeout?: number; answerOffers?: boolean } = {}) {
	const page = await newPageKey();
	const device = await FakeDevice.make();
	const log: Log = { statuses: [], requests: [], notes: [] };
	let socket!: FakeSocket;
	const strays: unknown[] = [];
	const conn = new WebAcpConnection({
		url: 'wss://relay.example.com/v1/connect?…',
		e2e: { signingKey: page.keys.privateKey, device: device.id, devicePub: device.pub, ...(o.account ? { account: o.account } : {}) },
		socket: () => {
			socket = new FakeSocket(device, page.key);
			socket.answerOffers = o.answerOffers ?? true;
			return socket;
		},
		handshakeTimeout: o.handshakeTimeout ?? 2000,
		onStatus: (status, detail) => void log.statuses.push([status, detail]),
		onRequest: o.onRequest ?? (async (method, params) => (log.requests.push([method, params]), { ok: true })),
		onNotification: (method, params) => void log.notes.push([method, params]),
		onStrayResponse: (id, outcome) => void strays.push([id, outcome]),
	});
	const status = () => log.statuses.at(-1)?.[0];
	const online = async () => {
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
		await until(() => status() === 'online' || status() === 'closed');
	};
	/** The device answers every request it gets with `{echo: method}`. */
	const echo = () =>
		(socket.onMessage = async (m) => {
			if (m.id !== undefined && m.method) await socket.sealed({ jsonrpc: '2.0', id: m.id, result: { echo: m.method } });
		});
	return { conn, socket, device, page, log, status, online, echo, strays };
}

describe('messages', () => {
	test("no connection without encryption: every device refuses pages in the clear (§2.5)", () => {
		const opts = { url: 'wss://r/v1/connect', onStatus() {}, onRequest: async () => null, onNotification() {}, socket: () => new FakeSocket(new FakeDevice(), '') };
		expect(() => new WebAcpConnection({ ...opts, e2e: undefined } as unknown as ConnectionOptions)).toThrow("the computer's key is needed");
	});

	test('online, then requests and notifications both ways', async () => {
		const { conn, socket, log, status, online, echo } = await open();
		echo();
		expect(status()).toBeUndefined(); // nothing until the relay says
		await online();
		expect(conn.encrypted).toBe(true);
		expect(await conn.request('_webacp/info')).toEqual({ echo: '_webacp/info' });
		conn.notify('session/cancel', { sessionId: 's' });
		await until(() => socket.received.length === 2);
		expect(socket.received[1]).toEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } });
		await socket.sealed({ jsonrpc: '2.0', method: 'session/update', params: { u: 1 } });
		await until(() => log.notes.length === 1);
		expect(log.notes[0]).toEqual(['session/update', { u: 1 }]);
	});

	test("the page answers the agent's requests: a result (null for nothing), an error with its code, or later", async () => {
		const answers: Record<string, () => Promise<unknown>> = {
			'a/result': async () => ({ fine: 1 }),
			'a/nothing': async () => undefined,
			'a/error': async () => {
				throw new RpcError(-32601, 'not here');
			},
			'a/crash': async () => {
				throw new Error('boom');
			},
			'a/later': async () => NO_REPLY,
		};
		const { conn, socket, online } = await open({ onRequest: (method) => answers[method]!() });
		await online();
		for (const [i, method] of Object.keys(answers).entries()) await socket.sealed({ jsonrpc: '2.0', id: `r${i}`, method, params: {} });
		await until(() => socket.received.length === 4);
		conn.respond('r4', { late: true });
		await until(() => socket.received.length === 5);
		expect(socket.received).toEqual([
			{ jsonrpc: '2.0', id: 'r0', result: { fine: 1 } },
			{ jsonrpc: '2.0', id: 'r1', result: null },
			{ jsonrpc: '2.0', id: 'r2', error: { code: -32601, message: 'not here' } },
			{ jsonrpc: '2.0', id: 'r3', error: { code: -32603, message: 'boom' } },
			{ jsonrpc: '2.0', id: 'r4', result: { late: true } },
		]);
	});

	test('an error answer rejects with an RpcError; an answer to no request of this connection is a stray (§3.7)', async () => {
		const { conn, socket, online, strays } = await open();
		await online();
		socket.onMessage = (m) => socket.sealed({ jsonrpc: '2.0', id: m.id, error: { code: -32001, message: 'not in the shared folders', data: { x: 1 } } });
		const error = await conn.request('session/new').catch((e) => e);
		expect(error).toBeInstanceOf(RpcError);
		expect([error.code, error.message, error.data]).toEqual([-32001, 'not in the shared folders', { x: 1 }]);
		await socket.sealed({ jsonrpc: '2.0', id: 12, result: 'old' });
		await until(() => strays.length === 1);
		expect(strays[0]).toEqual([12, { result: 'old' }]);
	});

	test('the agent exiting, or a dropped answer, ends the requests waiting on it (§4)', async () => {
		const { conn, socket, online } = await open();
		await online();
		const ids: (string | number)[] = [];
		const a = conn.request('session/prompt', {}, (id) => ids.push(id)).catch((e) => e);
		const b = conn.request('session/prompt', {}, (id) => ids.push(id)).catch((e) => e);
		await socket.sealed({ jsonrpc: '2.0', method: '_webacp/message_dropped', params: { id: ids[0], bytes: 40_000_000 } });
		expect(await a).toMatchObject({ code: -32003, message: 'The answer was too large (40000000 bytes)' });
		await socket.sealed({ jsonrpc: '2.0', method: '_webacp/agent_exited', params: { agent: 'x', code: 1 } });
		expect(await b).toMatchObject({ code: -32002 });
	});

	test('a message too large to send is refused before it goes', async () => {
		const { conn, socket, online } = await open();
		await online();
		const sent = socket.frames.length; // the offer
		await expect(conn.request('big', { text: 'x'.repeat(MAX_MESSAGE) })).rejects.toThrow('too large to send');
		await expect(conn.request('big', { text: '字'.repeat(Math.ceil(MAX_MESSAGE / 3)) })).rejects.toThrow('too large to send');
		expect(socket.frames.length).toBe(sent);
		expect(conn.closed).toBe(false);
	});

	test('an unencodable request leaves the next encrypted frame intact; an unencodable notification closes the channel', async () => {
		const { conn, socket, device, log, online, echo } = await open();
		await online();
		echo();
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		await expect(conn.request('bad', cyclic)).rejects.toThrow();
		expect(await conn.request('good')).toEqual({ echo: 'good' });
		expect(device.recvN).toBe(1);
		const pending = conn.request('waiting').catch((e) => e);
		conn.notify('bad', cyclic);
		expect(await pending).toMatchObject({ code: -32000 });
		expect(log.statuses.at(-1)).toEqual(['closed', { code: 1009, reason: 'Cannot encode an outgoing message' }]);
		expect(conn.encrypted).toBe(false);
		expect(socket.received.map((m) => m.method)).toEqual(['good']);
	});

	test('workspace writes carry exact text and optional digest; a conflict reaches the caller once', async () => {
		const { conn, socket, online } = await open();
		await online();
		const method = '_webacp/workspace/write';
		const legacy = { path: 'notes.md', content: '  一\r\n' };
		const guarded = { ...legacy, ifSha256: 'ab'.repeat(32) };
		const changed = { path: legacy.path, written: false, reason: 'changed' };
		const saved = { path: legacy.path, bytes: 7 };
		socket.onMessage = (m) => socket.sealed({ jsonrpc: '2.0', id: m.id, result: m.params.ifSha256 ? changed : saved });
		expect(await conn.request(method, guarded)).toEqual(changed);
		expect(await conn.request(method, legacy)).toEqual(saved);
		expect(socket.received.map((m) => [m.method, m.params])).toEqual([[method, guarded], [method, legacy]]);
	});

	test('a write failure closes the channel and rejects every outstanding request', async () => {
		const { conn, socket, online } = await open();
		await online();
		socket.send = () => { throw new Error('transport stopped'); };
		const results = await Promise.allSettled([conn.request('a'), conn.request('b')]);
		expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
		expect(conn.closed).toBe(true);
	});
});

describe('the end', () => {
	test("the relay's `_webacp/closed` ends it at once (§2.4): its code, waiting requests rejected, nothing more sent", async () => {
		const { conn, socket, log, online } = await open();
		await online();
		const waiting = conn.request('session/prompt').catch((e) => e);
		socket.plain({ jsonrpc: '2.0', method: '_webacp/closed', params: { code: 4003, reason: 'The device revoked this pairing' } });
		expect(await waiting).toMatchObject({ code: -32000, message: 'Connection closed (4003: The device revoked this pairing)' });
		expect(log.statuses.at(-1)).toEqual(['closed', { code: 4003, reason: 'The device revoked this pairing' }]);
		expect(socket.closedWith).toBeUndefined();
		await expect(conn.request('again')).rejects.toThrow('Not connected');
		socket.onclose?.({ code: 1006, reason: '' });
		expect(log.statuses.filter(([s]) => s === 'closed').length).toBe(1);
	});

	test('the socket closing: what had arrived is read first, in order, then the end is told with its own code (§3.7)', async () => {
		const { conn, socket, device, log, online } = await open();
		await online();
		let id: string | number = 0;
		const answer = conn.request('session/prompt', {}, (n) => (id = n));
		await until(() => socket.received.length === 1);
		// The device has sent these and keeps no copy for a resume: nobody sends them again.
		const say = (text: string) => device.seal(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { text } }));
		const arrived = [await say('one'), await say('two'), await device.seal(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } }))];
		for (const frame of arrived) socket.deliver(frame);
		socket.readyState = 3;
		socket.onclose?.({ code: 4006, reason: 'upgrade_required' });
		// Sent meanwhile: it cannot go, and must not end the connection with a code of its own.
		const late = conn.request('late').catch((e) => e);
		expect(await answer).toEqual({ stopReason: 'end_turn' });
		await until(() => log.statuses.at(-1)?.[0] === 'closed');
		expect(log.notes).toEqual([['session/update', { text: 'one' }], ['session/update', { text: 'two' }]]);
		expect(log.statuses.at(-1)).toEqual(['closed', { code: 4006, reason: 'upgrade_required' }]);
		expect(await late).toMatchObject({ code: -32000 });
		expect(conn.closed).toBe(true);
		// Nothing after the end.
		socket.deliver(await say('three'));
		await Bun.sleep(10);
		expect(log.notes.length).toBe(2);
	});

	test('closed by the page: reported before close() returns, with 1000', async () => {
		const { conn, socket, log, online } = await open();
		await online();
		conn.close();
		expect(conn.closed).toBe(true);
		expect(log.statuses.at(-1)).toEqual(['closed', { code: 1000, reason: 'closed by the page' }]);
		expect(socket.closedWith).toBe(1000);
	});
});

describe('end to end (§2.5)', () => {
	test('the offer goes first and alone; then everything is ciphertext', async () => {
		const { conn, socket, log, online, echo } = await open({ e2e: true });
		echo();
		const early = conn.request('_webacp/info'); // asked before the keys: held back
		await online();
		expect(conn.encrypted).toBe(true);
		expect(log.statuses.map(([s]) => s)).toEqual(['online']);
		expect(await early).toEqual({ echo: '_webacp/info' });
		expect(JSON.parse(socket.frames[0]!).method).toBe('_webacp/e2e/offer');
		expect(socket.frames.slice(1).every((f) => JSON.parse(f).method === '_webacp/e2e')).toBe(true);
		expect(socket.frames.some((f) => f.includes('_webacp/info'))).toBe(false);
	});

	test('plaintext from the relay is ignored once encrypting, except its own notices', async () => {
		const { conn, socket, log, online } = await open({ e2e: true });
		await online();
		socket.plain({ jsonrpc: '2.0', id: 'evil', method: '_webacp/tools/call', params: {} });
		socket.plain({ jsonrpc: '2.0', method: 'session/update', params: { injected: true } });
		await socket.sealed({ jsonrpc: '2.0', method: 'session/update', params: { real: true } });
		await until(() => log.notes.length === 1);
		expect(log.notes).toEqual([['session/update', { real: true }]]);
		expect(log.requests).toEqual([]);
		expect(conn.closed).toBe(false);
	});

	test('plaintext is never taken while encrypting: not before the keys, not as an answer, not after the device went offline', async () => {
		const { conn, socket, log, online } = await open({ e2e: true });
		// Before the device is online: no keys yet, still nothing in plaintext.
		socket.plain({ jsonrpc: '2.0', id: 'early', method: '_webacp/tools/call', params: {} });
		socket.plain({ jsonrpc: '2.0', method: 'session/update', params: { early: true } });
		await online();
		socket.onMessage = () => {}; // the device never answers: only a forgery could
		const asked = conn.request('_webacp/info');
		await until(() => socket.received.length === 1);
		socket.plain({ jsonrpc: '2.0', id: socket.received[0].id, result: { forged: true } });
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'offline' } });
		socket.plain({ jsonrpc: '2.0', method: 'session/update', params: { between: true } });
		let settled = false;
		void asked.then(() => (settled = true), () => (settled = true));
		await Bun.sleep(30);
		expect(settled).toBe(false);
		expect(log.notes).toEqual([]);
		expect(log.requests).toEqual([]);
		expect(conn.closed).toBe(false);
	});

	test('a frame out of order ends the connection', async () => {
		const { socket, log, status, online, device } = await open({ e2e: true });
		await online();
		socket.deliver(await device.seal('{"jsonrpc":"2.0","method":"x"}', 5));
		await until(() => status() === 'closed');
		expect(log.statuses.at(-1)![1]).toMatchObject({ code: CLOSE_E2E_FAILED, reason: 'End-to-end encryption failed: frame 5 out of order (expected 0)' });
	});

	test('the device going offline holds sends; back online, new keys are agreed', async () => {
		const { conn, socket, device, online, echo } = await open({ e2e: true });
		echo();
		await online();
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'offline' } });
		await until(() => !conn.encrypted);
		const held = conn.request('_webacp/info');
		await Bun.sleep(20);
		expect(socket.frames.length).toBe(1); // the first offer only
		await online();
		expect(await held).toEqual({ echo: '_webacp/info' });
		expect(device.offers.length).toBe(2);
	});

	test('after a short drop, what the device sealed with the old keys still opens, until its new accept', async () => {
		const { conn, socket, device, online } = await open();
		await online();
		socket.onMessage = () => {}; // the device answers later, below
		const asked = conn.request('_webacp/info');
		await until(() => socket.received.length === 1);
		// The device seals its answer, then its link to the relay drops; it sends the answer once back.
		const late = await device.seal(JSON.stringify({ jsonrpc: '2.0', id: socket.received[0].id, result: { late: true } }));
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'offline' } });
		socket.answerOffers = false;
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
		await until(() => device.offers.length === 1 && socket.frames.filter((f) => f.includes('_webacp/e2e/offer')).length === 2);
		socket.deliver(late);
		expect(await asked).toEqual({ late: true });
		// Then its answer to the new offer: new keys both ways.
		const offer = JSON.parse(socket.frames.filter((f) => f.includes('_webacp/e2e/offer')).at(-1)!).params;
		socket.plain({ jsonrpc: '2.0', method: '_webacp/e2e/accept', params: await device.accept(offer, socket.pageKey) });
		socket.onMessage = async (m) => void (m.id !== undefined && (await socket.sealed({ jsonrpc: '2.0', id: m.id, result: { fresh: true } })));
		expect(await conn.request('_webacp/info')).toEqual({ fresh: true });
	});

	test('after a new accept even an unread frame zero from the previous session is rejected', async () => {
		const { socket, device, online, status, log } = await open();
		await online();
		// Neither receive counter has advanced. Only the change of keys distinguishes this frame.
		const late = await device.seal(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { old: true } }));
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'offline' } });
		await until(() => status() === 'offline');
		await online();
		expect(device.offers).toHaveLength(2);
		expect(status()).toBe('online');
		socket.deliver(late);
		await until(() => status() === 'closed');
		expect(log.statuses.at(-1)![1]?.code).toBe(CLOSE_E2E_FAILED);
		expect(log.notes).toEqual([]);
	});

	test('no answer to the offer: a lost connection, to try again (the device may still be starting), never plaintext', async () => {
		const { socket, log, status, online } = await open({ e2e: true, handshakeTimeout: 30, answerOffers: false });
		await online();
		await until(() => status() === 'closed');
		expect(log.statuses.at(-1)![1]).toEqual({ code: 1006, reason: 'the device did not answer the encryption offer' });
		expect(socket.frames.length).toBe(1);
	});

	test('a paired page the device refuses: encryption failed, with its reason', async () => {
		const { socket, log, status } = await open({ e2e: true, answerOffers: false });
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
		await until(() => socket.frames.length === 1);
		socket.plain({ jsonrpc: '2.0', method: '_webacp/e2e/refused', params: { reason: 'unknown key' } });
		await until(() => status() === 'closed');
		expect(log.statuses.at(-1)![1]).toEqual({ code: CLOSE_E2E_FAILED, reason: 'The device refused end-to-end encryption: unknown key' });
	});
});

describe("the owner's page (§2.8)", () => {
	const grant = { message: 'webacp.dev wants you to sign in…', signature: '0xsig' };

	test('the grant and the label travel with the offer', async () => {
		const accepted: boolean[] = [];
		const { device, online } = await open({ account: { grant, label: 'Chrome on macOS', send: true, onAccepted: (g) => void accepted.push(g) } });
		await online();
		expect(device.offers[0]).toMatchObject({ grant, label: 'Chrome on macOS' });
		expect(accepted).toEqual([true]);
	});

	test('left out while the device remembers the key; refused, offered once more with it', async () => {
		const accepted: boolean[] = [];
		const { socket, device, status } = await open({ account: { grant, label: 'L', send: false, onAccepted: (g) => void accepted.push(g) }, answerOffers: false });
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
		await until(() => socket.frames.length === 1);
		expect(JSON.parse(socket.frames[0]!).params.grant).toBeUndefined();
		socket.answerOffers = true;
		socket.plain({ jsonrpc: '2.0', method: '_webacp/e2e/refused', params: { reason: 'grant needed' } });
		await until(() => status() === 'online');
		expect(device.offers.at(-1)).toMatchObject({ grant, label: 'L' });
		expect(accepted).toEqual([true]);
	});

	test('a grant the device refuses ends it with the account code and the device reason', async () => {
		const { socket, log, status } = await open({ account: { grant, label: 'L', send: true }, answerOffers: false });
		socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
		await until(() => socket.frames.length === 1);
		socket.plain({ jsonrpc: '2.0', method: '_webacp/e2e/refused', params: { reason: 'signed by another wallet' } });
		await until(() => status() === 'closed');
		expect(log.statuses.at(-1)![1]).toEqual({ code: CLOSE_ACCOUNT_REFUSED, reason: 'signed by another wallet' });
	});
});
