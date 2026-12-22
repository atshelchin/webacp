// Back after a dropped connection (docs/PROTOCOL.md §3.7, §3.13): what was on its way when the network went is
// not sent again, so the conversation is completed from the computer's record.
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import { FakeDevice, FakeSocket, until } from '../../../clients/ts/fake-device.ts';
import { newPairing } from '../../../clients/ts/pairing.ts';
import { catchUp, gapped } from '../../src/lib/demo/chat/catch-up.ts';
import { pairingStore } from './pairing-store.mjs';

register('./svelte-hooks.mjs', import.meta.url);
const { Hub } = await import('../../src/lib/demo/chat/hub.svelte.ts');

// ---- The screen and the record -------------------------------------------------------------------
let ids = 0;
const row = (kind, fields) => ({ kind, id: ++ids, ...fields });
const user = (text, more) => row('user', { text, ...more });
const agent = (text) => row('agent', { text });
const tool = (callId, status = 'completed', content = []) => row('tool', { callId, title: callId, status, content });
const notice = (text) => row('notice', { text, tone: 'info' });
const plain = (items) => items.map((i) => `${i.kind}:${i.text ?? i.callId ?? i.title ?? ''}${i.status && i.status !== 'completed' ? `(${i.status})` : ''}`);

test('a text with one piece missing is that text; anything else is not', () => {
	const whole = 'The order is paid twice.';
	for (const text of ['The order is paid twice.', 'The order', 'paid twice.', 'The ordtwice.']) assert.equal(gapped(text, whole), true, text);
	for (const text of ['', 'The invoice', 'The order is paid twice. Yes', 'order is']) assert.equal(gapped(text, whole), false, text);
});

test('the missing piece, the missed tool and its result come back; rows keep who they are', () => {
	const shown = [user('Earlier'), agent('Done.'), user('Fix it'), agent('Looking at'), tool('t1', 'pending')];
	const record = [user('Fix it'), agent('Looking at the file.'), tool('t1'), tool('t2'), agent('Fixed.')];
	const out = catchUp(shown, record);
	assert.deepEqual(plain(out), ['user:Earlier', 'agent:Done.', 'user:Fix it', 'agent:Looking at the file.', 'tool:t1', 'tool:t2', 'agent:Fixed.']);
	assert.deepEqual(out.slice(0, 5).map((i) => i.id), shown.map((i) => i.id));
});

test('what only the page has stays after the row it stood after', () => {
	const card = row('permission', { title: 'Run tests', rpcId: 1, options: [], answer: 'Allow' });
	const chart = row('chart', { title: 'Sales', figure: 'fig-1' });
	const shown = [user('Go'), notice('first'), tool('t1', 'pending'), card, chart, agent('Resu')];
	const out = catchUp(shown, [user('Go'), agent('I will run them.'), tool('t1'), agent('Results: good.')]);
	assert.deepEqual(plain(out), ['user:Go', 'notice:first', 'agent:I will run them.', 'tool:t1', 'permission:Run tests', 'chart:Sales', 'agent:Results: good.']);
});

test('a recording and notes around a prompt: still the same message, and it still plays', () => {
	const said = user('what is new', { audio: { url: 'blob:1', seconds: 2 } });
	const out = catchUp([said], [user('(A voice message, as speech recognition in the browser heard it; a word may be misheard:)\nwhat is new'), agent('Nothing.')]);
	assert.equal(out[0], said);
	assert.deepEqual(plain(out.slice(1)), ['agent:Nothing.']);
	// Two messages that had waited went out as one prompt.
	const two = [user('One'), user('Two')];
	assert.deepEqual(catchUp(two, [user('One\n\nTwo'), agent('Both.')]).slice(0, 2), two);
});

test('a message that never reached the computer stays last, and gets no other answer', () => {
	const shown = [user('Continue'), agent('Part 1'), user('Continue')];
	const out = catchUp(shown, [user('Continue'), agent('Part 1 of it.')]);
	assert.deepEqual(plain(out), ['user:Continue', 'agent:Part 1 of it.', 'user:Continue']);
	// The same, both answered: the last goes with the last.
	assert.deepEqual(plain(catchUp([user('Continue'), agent('Part 1'), user('Continue')], [user('Continue'), agent('Part 1'), user('Continue'), agent('Part 2')])), ['user:Continue', 'agent:Part 1', 'user:Continue', 'agent:Part 2']);
});

test('nothing said here is in what was read: null, and "ok" is not found inside another sentence', () => {
	assert.equal(catchUp([user('ok'), agent('Hm')], [user('Is it ok to go on?'), agent('Yes')]), null);
	assert.equal(catchUp([], [user('Hi')]), null);
	// Turns of another page since then follow.
	assert.deepEqual(plain(catchUp([user('Hi'), agent('Hello')], [user('Hi'), agent('Hello'), user('From the phone'), agent('Yes')])).slice(2), ['user:From the phone', 'agent:Yes']);
});

// ---- The whole way: a real connection, a computer that keeps a record -------------------------------
async function demo(t, { features = ['terminals'], record: kept = true } = {}) {
	const storage = () => {
		const rows = new Map();
		return { getItem: (k) => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, v), removeItem: (k) => rows.delete(k) };
	};
	const page = await newPairing('wss://relay.example');
	const device = await FakeDevice.make();
	const sockets = [];
	const url = new URL('https://example.test/demo');
	const originals = new Map();
	const browser = {
		window: new EventTarget(), document: Object.assign(new EventTarget(), { hasFocus: () => true, visibilityState: 'visible' }), location: url,
		localStorage: storage(), sessionStorage: storage(), indexedDB: pairingStore(new Map()),
		WebSocket: class { constructor() { const s = new FakeSocket(device, page.key); sockets.push(s); s.onMessage = (m) => computer(s, m); return s; } }
	};
	for (const [name, value] of Object.entries(browser)) {
		originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	}
	localStorage.setItem('webacp.relay', 'wss://relay.example');
	const hub = new Hub(() => {});
	t.after(() => {
		hub.dispose();
		for (const [name, old] of originals) old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name];
	});
	const world = { record: [], calls: [], parked: [], following: [], turn: null, prompts: new Map(), refuse: null, session: 's1' };
	async function computer(socket, { id, method, params }) {
		if (method) world.calls.push([method, params]);
		if (id === undefined || !method) return;
		const answer = (result) => socket.sealed({ jsonrpc: '2.0', id, result });
		const refuse = (code, message) => socket.sealed({ jsonrpc: '2.0', id, error: { code, message } });
		if (method === '_webacp/info') return answer({ device: device.id, name: 'laptop', version: '0.11.0', features, roots: ['/project'], agents: [{ id: 'test', name: 'Test', available: true, deniedModes: [] }], parked: world.parked, running: null });
		if (method === 'initialize') return answer({ agentCapabilities: { loadSession: true } });
		if (method === 'session/new') return answer({ sessionId: world.session });
		if (method === 'session/prompt') {
			world.record.push({ from: 'page', msg: { method, params } });
			world.prompts.set(socket, id);
			return;
		}
		if (method === '_webacp/attach') {
			if (world.refuse) return refuse(...world.refuse);
			await answer({ run: { run: 1, agent: 'test' }, initialize: {}, session: {}, terminal: 2, turn: world.turn, queue: [], record: kept ? { sessionId: world.session, lines: world.record.length } : null, following: world.following.length });
			for (const m of world.following) await socket.sealed({ jsonrpc: '2.0', ...m });
			return;
		}
		if (method === '_webacp/resume') return answer({ run: { run: 1, sessions: [world.session] }, initialize: {}, buffered: 0 });
		if (method === '_webacp/conversations/read') return answer({ entries: world.record.slice(params.offset, params.limit ? params.offset + params.limit : undefined), next: null });
		return answer({});
	}
	const chat = hub.current;
	chat.pairing = { ...page, current: device.id, devices: [{ id: device.id, pub: device.pub, name: 'laptop' }] };
	chat.cwd = '/project';
	const socket = () => sockets.at(-1);
	const online = () => socket().plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
	const update = (u) => ({ method: 'session/update', params: { sessionId: world.session, update: u } });
	const text = (words) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } });
	/** The agent says it: into the record, and to the page unless it is lost on the way. */
	const says = async (m, lost = false) => {
		world.record.push({ from: 'agent', msg: m });
		if (!lost) await socket().sealed({ jsonrpc: '2.0', ...m });
	};
	const drop = async () => {
		const s = socket();
		s.readyState = 3;
		s.onclose({ code: 1006, reason: '' });
		await until(() => chat.reconnecting);
	};
	const back = async () => {
		const n = sockets.length;
		chat.reconnect();
		await until(() => sockets.length > n);
		online();
	};
	t.mock.method(console, 'warn', () => {}); // Node cannot load the optional Vite ?raw guides
	await chat.connect();
	await until(() => sockets.length === 1);
	online();
	await until(() => chat.phase === 'ready', 5000);
	return { chat, world, says, text, update, drop, back, socket, device };
}
const shownBy = (chat) => chat.items.map((i) => `${i.kind}:${i.text ?? i.title}`);
const reads = (world) => world.calls.filter(([m]) => m === '_webacp/conversations/read').map(([, p]) => [p.offset, p.limit]);

test('the network goes in the middle of a reply: nothing is missing after, and the agent is shown at work until its turn ends', async (t) => {
	const { chat, world, says, text, update, drop, back, socket } = await demo(t);
	void chat.send('Fix it');
	await until(() => world.prompts.size === 1);
	await says(text('Looking at '));
	await says(update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', status: 'pending' }));
	await until(() => chat.items.length === 3);
	const before = chat.items.map((i) => i.id);
	await says(update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }), true);
	await drop();
	assert.equal(chat.busy, false);
	assert.deepEqual([chat.cut, chat.conversation], [true, 's1'], 'cut, not over; and still this conversation');
	world.record[1].msg = text('Looking at the file.');
	world.turn = { turn: 7, mine: false };
	world.following = [text('It pays'), text(' twice.')];
	await back();
	await until(() => chat.phase === 'ready' && chat.items.length === 4);
	assert.deepEqual(shownBy(chat), ['user:Fix it', 'agent:Looking at the file.', 'tool:Read', 'agent:It pays twice.']);
	assert.equal(chat.items[2].status, 'completed');
	assert.deepEqual(chat.items.slice(0, 3).map((i) => i.id), before, 'nothing on screen starts over');
	assert.equal(chat.sessionId, 's1');
	assert.deepEqual([chat.busy, chat.cut, chat.lost], [true, false, '']);
	assert.ok(!world.calls.some(([m]) => m === '_webacp/resume'));
	// A message written meanwhile waits for the end of that turn, then goes.
	await chat.send('Then test it');
	assert.equal(chat.queued.length, 1);
	await socket().sealed({ jsonrpc: '2.0', method: '_webacp/turn_ended', params: { turn: 6, mine: false, stopReason: 'end_turn' } });
	await socket().sealed({ jsonrpc: '2.0', ...text(' Done.') });
	await until(() => chat.items.at(-1).text === 'It pays twice. Done.');
	assert.equal(chat.busy, true, 'the end of another turn is not its end');
	await socket().sealed({ jsonrpc: '2.0', method: '_webacp/turn_ended', params: { turn: 7, mine: false, stopReason: 'end_turn' } });
	await until(() => world.prompts.has(socket()));
	assert.deepEqual([chat.queued.length, chat.items.at(-1).text, chat.busy], [0, 'Then test it', true]);
});

test('the turn ended while away: its reply is there, and the agent is free', async (t) => {
	const { chat, world, says, text, drop, back } = await demo(t);
	void chat.send('Hello');
	await until(() => world.prompts.size === 1);
	await drop();
	await says(text('Hello to you.'), true);
	await back();
	await until(() => chat.items.length === 2 && chat.phase === 'ready');
	assert.deepEqual(shownBy(chat), ['user:Hello', 'agent:Hello to you.']);
	assert.equal(chat.busy, false);
	assert.deepEqual(chat.items.filter((i) => i.kind === 'notice'), []);
});

test('a permission the agent still waits for comes back as a card that can be answered', async (t) => {
	const { chat, world, drop, back, socket } = await demo(t);
	void chat.send('Delete it');
	await until(() => world.prompts.size === 1);
	const ask = { id: 0, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't9', title: 'rm x' }, options: [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }] } };
	await socket().sealed({ jsonrpc: '2.0', ...ask });
	await until(() => chat.waitingPermissions.length === 1);
	const card = chat.waitingPermissions[0].id;
	await drop();
	// Nobody chose anything: the question stays, and a press meanwhile answers nothing.
	chat.permissions.answer(chat.waitingPermissions[0], 'y');
	assert.deepEqual(chat.waitingPermissions.map((i) => i.id), [card]);
	world.turn = { turn: 3, mine: false };
	world.following = [ask];
	await back();
	await until(() => chat.phase === 'ready' && !chat.lost);
	assert.deepEqual(chat.items.filter((i) => i.kind === 'permission').map((i) => [i.id, i.answer]), [[card, undefined]], 'the same card');
	chat.permissions.answer(chat.waitingPermissions[0], 'y');
	await until(() => socket().received.some((m) => m.id === 0 && m.result));
	assert.deepEqual(socket().received.find((m) => m.id === 0).result, { outcome: { outcome: 'selected', optionId: 'y' } });
});

test('a long conversation: only its end is read, further back when the last message is not in it', async (t) => {
	const { chat, world, text, drop, back } = await demo(t);
	void chat.send('Long one');
	await until(() => world.prompts.size === 1);
	await drop();
	const filler = Array.from({ length: 300 }, (_, i) => ({ from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: `Old ${i}` }] } } }));
	const answer = Array.from({ length: 250 }, (_, i) => ({ from: 'agent', msg: text(`${i} `) }));
	world.record = [...filler, ...world.record, ...answer];
	await back();
	await until(() => chat.items.length === 2 && chat.phase === 'ready');
	assert.equal(chat.items[1].text, Array.from({ length: 250 }, (_, i) => `${i} `).join(''));
	assert.deepEqual(reads(world), [[351, 200], [0, 351]]);
});

test('the agent ended meanwhile: said, with what it had written before', async (t) => {
	const { chat, world, says, text, drop, back } = await demo(t);
	void chat.send('Hello');
	await until(() => world.prompts.size === 1);
	await drop();
	await says(text('Bye.'), true);
	world.refuse = [-32002, 'No running agent holds it'];
	await back();
	await until(() => chat.items.at(-1).kind === 'notice');
	assert.deepEqual(chat.items.map((i) => i.kind), ['user', 'agent', 'notice']);
	assert.equal(chat.items[1].text, 'Bye.');
	assert.equal(chat.phase, 'idle');
});

test('the connection goes again before it is done: the next one takes the conversation back', async (t) => {
	const { chat, world, says, text, drop, back, socket } = await demo(t);
	void chat.send('Hello');
	await until(() => world.prompts.size === 1);
	await drop();
	await says(text('Still here.'), true);
	const attached = () => world.calls.filter(([m]) => m === '_webacp/attach').length;
	const answers = socket().constructor.prototype.sealed;
	await back();
	socket().sealed = async function (m) { if (attached()) return; return answers.call(this, m); }; // the answer is lost
	await until(() => attached() === 1);
	await drop();
	assert.deepEqual(chat.items.filter((i) => i.kind === 'notice'), []);
	await back();
	await until(() => chat.items.length === 2 && chat.phase === 'ready');
	assert.deepEqual([shownBy(chat), chat.sessionId], [['user:Hello', 'agent:Still here.'], 's1']);
});

test('a session without a record: the part being said comes whole, once', async (t) => {
	const { chat, world, says, text, drop, back } = await demo(t, { record: false });
	void chat.send('Hello');
	await until(() => world.prompts.size === 1);
	await says(text('Hel'));
	await until(() => chat.items.length === 2);
	await drop();
	world.turn = { turn: 1, mine: false };
	world.following = [text('Hello wor'), text('ld')];
	await back();
	await until(() => chat.items.at(-1).text?.endsWith('ld'));
	assert.deepEqual(shownBy(chat), ['user:Hello', 'agent:Hello world']);
	assert.deepEqual(reads(world), []);
});

test('a permission that is not asked again (answered elsewhere, or too late) says so, not that the person chose', async (t) => {
	const { chat, world, drop, back, socket } = await demo(t);
	void chat.send('Delete it');
	await until(() => world.prompts.size === 1);
	await socket().sealed({ jsonrpc: '2.0', id: 0, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't9', title: 'rm x' }, options: [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }] } });
	await until(() => chat.waitingPermissions.length === 1);
	await drop();
	await back();
	await until(() => chat.phase === 'ready' && !chat.lost);
	assert.deepEqual(chat.items.filter((i) => i.kind === 'permission').map((i) => i.answer), ['webacp:closed']);
});

for (const [ends, features] of [['joined', ['terminals']], ['gone', ['terminals']], ['resumed', []]]) {
	test(`a message sent while the agent is being taken back waits for that, and goes once (${ends})`, async (t) => {
		const { chat, world, drop, back } = await demo(t, { features });
		void chat.send('Hello');
		await until(() => world.prompts.size === 1);
		await drop();
		if (ends === 'gone') world.refuse = [-32002, 'No running agent holds it'];
		if (ends === 'resumed') world.parked = [{ run: 1, agent: 'test', sessions: ['s1'], parkedSeconds: 1 }];
		const before = world.calls.filter(([m]) => m === 'session/new').length;
		await back();
		await until(() => chat.status === 'online');
		await chat.send('And now?');
		assert.deepEqual([chat.queued.length, !!chat.lost], [1, true]);
		await until(() => world.record.filter((e) => e.msg.method === 'session/prompt').length === 2, 5000);
		assert.equal(world.calls.filter(([m]) => m === 'session/new').length - before, ends === 'gone' ? 1 : 0);
		assert.deepEqual([chat.queued.length, chat.items.filter((i) => i.kind === 'user').map((i) => i.text)], [0, ['Hello', 'And now?']]);
	});
}

test('the same conversation in the list, pressed while the connection is away: this one, not a second one', async (t) => {
	const { chat, world, drop } = await demo(t);
	void chat.send('Hello');
	await until(() => world.prompts.size === 1);
	await drop();
	chat.reconnect(); // under way, not there yet
	await until(() => chat.lost === 's1');
	await chat.hub.openHistory({ sessionId: 's1', cwd: '/project', agent: 'test', agentName: 'Test', title: 'Hello', updated: 1 });
	assert.deepEqual([chat.hub.chats.length, chat.hub.current === chat], [1, true]);
	// A new one in its place: nothing is taken back into it.
	await chat.lifecycle.reset();
	assert.deepEqual([chat.lost, chat.cut, chat.conversation], ['', false, '']);
});

test('a computer from before 0.11 is resumed as before; what it still asks can be answered', async (t) => {
	const { chat, world, drop, back, socket } = await demo(t, { features: [] });
	void chat.send('Hello');
	await until(() => world.prompts.size === 1);
	await socket().sealed({ jsonrpc: '2.0', id: 5, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't9', title: 'rm x' }, options: [{ optionId: 'y', name: 'Allow', kind: 'allow_once' }] } });
	await until(() => chat.waitingPermissions.length === 1);
	await drop();
	world.parked = [{ run: 1, agent: 'test', sessions: ['s1'], parkedSeconds: 1 }];
	await back();
	await until(() => chat.phase === 'ready' && !chat.lost);
	chat.permissions.answer(chat.waitingPermissions[0], 'y');
	await until(() => socket().received.some((m) => m.id === 5));
	assert.deepEqual(socket().received.find((m) => m.id === 5).result, { outcome: { outcome: 'selected', optionId: 'y' } });
	assert.deepEqual(world.calls.filter(([m]) => /attach|resume/.test(m)).map(([m]) => m), ['_webacp/resume']);
});
