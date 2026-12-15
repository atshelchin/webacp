import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import { FakeDevice, FakeSocket, until } from '../../../clients/ts/fake-device.ts';
import { newPairing } from '../../../clients/ts/pairing.ts';
import { RpcError } from '../../../clients/ts/rpc.ts';
import { saveTranscript } from '../../src/lib/demo/chat/transcripts.ts';
import { installGuide } from '../../src/lib/demo/devices/agent-install.ts';
import { pairingStore } from './pairing-store.mjs';

register('./svelte-hooks.mjs', import.meta.url);
const { Hub } = await import('../../src/lib/demo/chat/hub.svelte.ts');
const { said } = await import('../../src/lib/demo/chat/util.ts');

test('the demo still offers Cursor and custom agents can have Object prototype names', () => {
	assert.equal(installGuide('cursor').site, 'https://cursor.com/cli');
	assert.match(installGuide('constructor', 'custom').note, /`custom`/);
});

// Compile the actual Hub, Shared and Chat runes. Keep the browser and transport local.
function fixture(t, indexedDB = pairingStore(new Map()), replaceUrl) {
	const storage = () => {
		const rows = new Map();
		return { getItem: (k) => rows.get(k) ?? null, setItem: (k, v) => rows.set(k, v), removeItem: (k) => rows.delete(k) };
	};
	const url = new URL('https://example.test/demo');
	const browser = {
		window: new EventTarget(),
		document: Object.assign(new EventTarget(), { hasFocus: () => true }),
		location: url,
		localStorage: storage(), sessionStorage: storage(), indexedDB
	};
	const originals = new Map();
	for (const [name, value] of Object.entries(browser)) {
		originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, { value, configurable: true });
	}
	localStorage.setItem('webacp.relay', 'wss://relay.example');
	const hub = new Hub(replaceUrl ?? ((target) => { url.href = new URL(target, url).href; }));
	t.after(() => {
		hub.dispose();
		for (const [name, old] of originals) {
			if (old) Object.defineProperty(globalThis, name, old);
			else delete globalThis[name];
		}
	});
	return hub;
}

test('conversation links preserve the query and the last change before the router updates location', (t) => {
	const urls = [];
	const hub = fixture(t, undefined, (url) => urls.push(url));
	location.search = '?lang=zh';
	hub.link('a & b');
	hub.link('a & b');
	hub.link('');
	assert.deepEqual(urls, ['/demo?lang=zh#c=a%20%26%20b', '/demo?lang=zh']);
});

const entry = { sessionId: 'previous', cwd: '/project', agent: 'test', agentName: 'Test', title: 'Earlier', updated: 1 };

test('a transcript write warns when the transaction aborts after request success', async (t) => {
	const failure = new Error('quota exceeded');
	fixture(t, pairingStore(new Map(), failure));
	const warn = t.mock.method(console, 'warn', () => {});
	await saveTranscript('laptop', 'session', { items: [], figures: 0, saved: 1 });
	assert.deepEqual(warn.mock.calls.map((c) => c.arguments), [['could not keep the conversation', failure]]);
	assert.equal(indexedDB.closed, 1);
});

function onlineChat(t, reply) {
	const chat = fixture(t).current;
	chat.status = 'online';
	chat.agentId = entry.agent;
	chat.cwd = entry.cwd;
	chat.info = { agents: [{ id: entry.agent, available: true }] };
	const calls = [];
	chat.conn = {
		close() {},
		async request(method, params) {
			calls.push({ method, params });
			return reply(method, params);
		}
	};
	return { chat, calls };
}

for (const [tab, expected] of [['refreshed', entry.sessionId], ['new', 'other']]) {
	test(`a ${tab} tab restores the right transcript without taking a parked agent`, async (t) => {
		const { chat, calls } = onlineChat(t, () => ({}));
		chat.pairing = { current: 'device', devices: [{ id: 'device' }] };
		if (tab === 'refreshed') sessionStorage.setItem('webacp.current.device', JSON.stringify(entry));
		localStorage.setItem('webacp.last.device', JSON.stringify({ ...entry, sessionId: 'other' }));
		await saveTranscript('device', expected, { items: [{ kind: 'user', text: expected }], figures: 0, saved: 1 });
		await chat.keeping.restoreLast({ ...chat.info, parked: [{ sessions: [expected] }] });
		assert.equal(chat.restored?.sessionId, expected);
		assert.equal(chat.items[0].text, expected);
		assert.equal(JSON.parse(sessionStorage.getItem('webacp.current.device')).sessionId, expected);
		assert.deepEqual(calls, []);
	});
}

test('background starts report the device agent limit at most once in ten seconds', async (t) => {
	const error = new RpcError(-32002, 'This device is at its limit of 4 running agent(s)');
	const { chat, calls } = onlineChat(t, (method) => {
		if (method === 'initialize') throw error;
	});
	let now;
	t.mock.method(Date, 'now', () => now);
	for (const [time, show] of [[20_000, true], [29_999, false], [30_001, true]]) {
		now = time;
		chat.items = []; // Prepare only runs on an empty conversation.
		chat.prepare();
		await chat.lifecycle.exclusive(async () => {});
		assert.equal(chat.warming, false);
		assert.deepEqual(chat.items.map((i) => [i.tone, i.text]), show ? [['info', error.message]] : []);
	}
	assert.equal(calls.filter((c) => c.method === 'initialize').length, 3);
});

for (const failures of [1, 2]) {
	const outcome = failures === 1 ? 'retry succeeds' : 'retry fails';
	test(`No agent is running reopens the same session and retries the prompt once (${outcome})`, async (t) => {
		let prompts = 0;
		const { chat, calls } = onlineChat(t, (method) => {
			if (method === 'session/prompt' && ++prompts <= failures) throw new Error('No agent is running');
			if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
			if (method === 'session/load') chat.turns.onUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Replayed' } });
			return { stopReason: 'end_turn' };
		});
		chat.phase = 'ready';
		chat.sessionId = entry.sessionId;
		chat.updating = failures === 1;
		const sending = chat.send('Continue');
		if (chat.updating) {
			await new Promise(setImmediate);
			assert.deepEqual(calls, [], 'the device is still updating');
			chat.updating = false;
		}
		await sending;
		assert.deepEqual(calls.map((c) => c.method), ['session/prompt', '_webacp/tools/register', 'initialize', 'session/load', 'session/prompt']);
		assert.deepEqual(calls[3].params, { sessionId: entry.sessionId, cwd: entry.cwd, mcpServers: [] });
		assert.deepEqual(calls[0].params, { sessionId: entry.sessionId, prompt: [{ type: 'text', text: 'Continue' }] });
		assert.deepEqual(calls[4].params, calls[0].params);
		assert.deepEqual(chat.items.filter((i) => i.kind === 'user').map((i) => i.text), ['Continue']);
		assert.deepEqual(chat.items.filter((i) => i.kind === 'notice').map((i) => i.text), failures === 1 ? [] : ['No agent is running']);
		assert.equal(chat.busy, false);
	});

	test(`a channel already running an agent stops and retries initialize once (${outcome})`, async (t) => {
		let starts = 0;
		const { chat, calls } = onlineChat(t, (method) => {
			if (method === 'initialize' && ++starts <= failures) throw new Error('This channel already runs an agent');
			if (method === 'session/new') return { sessionId: 'fresh' };
			return { stopReason: 'end_turn' };
		});
		if (failures === 1) {
			chat.prepare();
			assert.equal(chat.warming, true, 'the first send overlaps the background start');
		}
		await chat.send('Hello');
		const start = ['_webacp/tools/register', 'initialize', '_webacp/stop', 'initialize'];
		assert.deepEqual(calls.map((c) => c.method), failures === 1 ? [...start, 'session/new', 'session/prompt'] : start);
		assert.deepEqual(calls[1].params._meta.webacp, { agent: entry.agent, cwd: entry.cwd });
		assert.deepEqual(calls[3].params, calls[1].params);
		assert.equal(chat.phase, failures === 1 ? 'ready' : 'idle');
		assert.deepEqual(chat.items.filter((i) => i.kind === 'notice').map((i) => i.text), failures === 1 ? [] : ['This channel already runs an agent']);
		assert.equal(chat.busy, false);
	});
}

test('a failed background update is quiet but a requested update reports the device error', async (t) => {
	const chat = fixture(t).current;
	const device = await FakeDevice.make();
	const page = await newPairing(chat.relay);
	chat.pairing = { ...page, current: device.id, devices: [{ id: device.id, pub: device.pub }] };
	const socket = new FakeSocket(device, page.key);
	t.mock.method(globalThis, 'WebSocket', class { constructor() { return socket; } });
	const log = t.mock.method(console, 'info', () => {});
	t.mock.method(console, 'warn', () => {}); // Node cannot load the optional Vite ?raw guides
	const info = { name: 'Office', version: '0.1.2', agents: [], roots: [] };
	socket.onMessage = ({ id, method }) => socket.sealed({
		jsonrpc: '2.0', id, ...(method === '_webacp/info' ? { result: info } : { error: { code: -32000, message: 'Update unavailable' } })
	});
	await chat.connect();
	socket.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: 'online' } });
	await until(() => log.mock.calls.some((call) => call.arguments.includes('Update unavailable')) && !chat.updating);
	assert.deepEqual(socket.received.map((r) => r.method), ['_webacp/info', '_webacp/update']);
	assert.deepEqual(chat.items, []);
	assert.equal(await chat.ensureDevice('0.3.6', 'App folders'), false);
	assert.deepEqual(socket.received.map((r) => r.method), ['_webacp/info', '_webacp/update', '_webacp/update']);
	assert.equal(chat.updating, false);
	assert.deepEqual(chat.items.map((i) => [i.kind, i.tone, i.text]), [['notice', 'error', 'Could not update webacp on Office: Update unavailable']]);
});

test('opening history without a kept transcript replays the agent session through the reactive Chat', async (t) => {
	const chat = fixture(t).current;
	chat.pairing = { current: 'device', devices: [{ id: 'device' }] };
	chat.status = 'online';
	const calls = [];
	chat.conn = {
		close() {},
		async request(method, params) {
			calls.push({ method, params });
			if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
			if (method === 'session/load') {
				chat.turns.onUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Earlier prompt' } });
			}
			return {};
		}
	};
	await chat.openHistory(entry);
	assert.deepEqual(calls.map((c) => c.method), ['_webacp/tools/register', 'initialize', 'session/load']);
	assert.equal(calls[1].params._meta.webacp.agent, entry.agent);
	assert.deepEqual(calls[2].params, { sessionId: entry.sessionId, cwd: entry.cwd, mcpServers: [] });
	assert.equal(chat.items[0].text, 'Earlier prompt');
	assert.equal(chat.restored, null);
	assert.equal(chat.sessionId, entry.sessionId);
	assert.equal(chat.phase, 'ready');
});

test('reused tool ids stay separate across recorded sessions and a live continuation, but not across pages', async (t) => {
	const call = (title) => ({ sessionUpdate: 'tool_call', toolCallId: '1', title });
	const { chat, calls } = onlineChat(t, (method, params) => {
		if (method === 'initialize') return {};
		if (method === 'session/new') return { sessionId: 'live' };
		const update = params.offset ? { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed' } : call(params.sessionId);
		return { entries: [{ from: 'agent', msg: { method: 'session/update', params: { update } } }], next: params.offset ? null : 7 };
	});
	await chat.openHistory({ ...entry, segments: ['first', entry.sessionId], record: 'previous.jsonl' });
	assert.deepEqual(calls.map((c) => [c.params.sessionId, c.params.offset]), [['first', 0], ['first', 7], ['previous', 0], ['previous', 7]]);
	chat.continues = entry.sessionId;
	await chat.lifecycle.startSession();
	chat.turns.onUpdate(call('live'));
	assert.deepEqual(chat.items.map((i) => [i.title, i.status]), [['first', 'completed'], ['previous', 'completed'], ['live', 'pending']]);
});

test('a replacement restore for the same session blocks an older fallback', { timeout: 3000 }, async (t) => {
	const chat = fixture(t).current;
	const reading = Promise.withResolvers();
	const delayed = Promise.withResolvers();
	const calls = [];
	chat.status = 'online';
	chat.conn = {
		close() {},
		async request(method) {
			calls.push(method);
			reading.resolve();
			return delayed.promise;
		}
	};
	const opening = chat.openHistory({ ...entry, record: 'previous.jsonl' });
	await reading.promise;
	chat.restored = { ...chat.restored, agent: 'other' };
	delayed.reject(new Error('record unavailable'));
	await opening;
	assert.deepEqual(calls, ['_webacp/conversations/read']);
	assert.equal(chat.restored.agent, 'other');
});

test('Chat forwards shared fields across conversations but keeps page tools with their owner', async (t) => {
	const hub = fixture(t);
	const first = hub.current;
	const figure = first.widget('Chart', '<p>First</p>');
	const second = await first.newChat();
	assert.equal(hub.current, second);
	assert.notEqual(first, second);
	first.pairCode = 'K7QM-2XPD';
	assert.equal(second.pairCode, first.pairCode);
	second.history = [entry];
	assert.equal(first.history, hub.s.history);
	assert.equal(first.history[0].sessionId, entry.sessionId);
	assert.equal(first.figure(figure).title, 'Chart');
	assert.equal(second.figure(figure), undefined);
});

test('a full history store does not prevent sending the next prompt or choosing a model', async (t) => {
	const chat = fixture(t).current;
	chat.status = 'online';
	chat.phase = 'ready';
	chat.sessionId = 'local';
	const calls = [];
	chat.conn = {
		close() {},
		async request(method) {
			calls.push(method);
			return { stopReason: 'end_turn' };
		}
	};
	const full = () => { throw new DOMException('full', 'QuotaExceededError'); };
	t.mock.method(globalThis.localStorage, 'setItem', full);
	t.mock.method(globalThis.sessionStorage, 'setItem', full);
	await chat.setOption('model', 'test');
	await chat.send('Still here');
	assert.deepEqual(calls, ['session/set_config_option', 'session/prompt']);
	assert.equal(chat.history[0].title, 'Still here');
	assert.equal(chat.busy, false);
});

test('invalid but parseable storage cannot crash the next history update', (t) => {
	const chat = fixture(t).current;
	for (const key of ['webacp.forgotten.', 'webacp.history.']) localStorage.setItem(key, '{}');
	chat.conversations.loadHistory();
	assert.deepEqual(chat.history, []);
	chat.sessionId = 'next';
	chat.conversations.remember('Valid');
	assert.equal(chat.history[0].title, 'Valid');
});

test('mixed history keeps valid legacy and renamed rows safe for the sidebar and next save', (t) => {
	const chat = fixture(t).current;
	const named = { ...entry, sessionId: 'named', title: 'My title', titleBy: 'user', titleAt: 2, record: 'named.jsonl', segments: ['first', 'named'] };
	localStorage.setItem('webacp.history.', JSON.stringify([
		entry, null,
		{ ...entry, sessionId: 'bad-title', title: null },
		{ ...entry, sessionId: 'missing-title', title: undefined },
		{ ...entry, sessionId: 'bad-folder', cwd: 42 },
		{ ...entry, sessionId: 'bad-segments', segments: [null, 'previous'] },
		{ ...named, titleAt: 'invalid', updated: 9 },
		named
	]));
	chat.conversations.loadHistory();
	assert.deepEqual(chat.history.map((row) => said(row.title)), ['Earlier', 'My title']);
	chat.sessionId = 'next';
	chat.conversations.remember('New prompt');
	const stored = JSON.parse(localStorage.getItem('webacp.history.'));
	assert.deepEqual(stored.slice(1), [named, entry]);
});

test('an older tab cannot broadcast malformed history back into the sidebar', { timeout: 2000 }, async (t) => {
	const { sync } = fixture(t).s;
	const peer = new BroadcastChannel('webacp-history');
	t.after(() => peer.close());
	const received = Promise.withResolvers();
	sync.watch('device', ({ entries }) => { if (entries.length) received.resolve(entries); });
	peer.postMessage({ kind: 'state', key: 'device', from: 'old', entries: [entry, { ...entry, sessionId: 'bad', title: 3 }], forgotten: [] });
	assert.deepEqual(await received.promise, [entry]);
});

test('a late update to an earlier tool schedules persistence of the changed row', async (t) => {
	const chat = fixture(t).current;
	chat.sessionId = 'local';
	chat.turns.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'reader' });
	chat.turns.onUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'next' } });
	await new Promise(setImmediate);
	const schedule = t.mock.method(chat.keeping, 'scheduleSave', () => {});
	chat.turns.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'reader', status: 'completed' });
	await new Promise(setImmediate);
	assert.equal(chat.items[0].status, 'completed');
	assert.equal(schedule.mock.callCount(), 1);
});

test('two renames in one millisecond keep the last edit even when it sorts first', (t) => {
	const chat = fixture(t).current;
	chat.history = [entry];
	t.mock.method(Date, 'now', () => 100);
	chat.renameConversation(entry.sessionId, 'Z');
	chat.renameConversation(entry.sessionId, 'A');
	assert.equal(chat.history[0].title, 'A');
});
