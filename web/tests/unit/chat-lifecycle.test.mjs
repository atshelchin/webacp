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
const { Config, readModes, defaultModesFor } = await import('../../src/lib/demo/chat/config.svelte.ts');
const { Files } = await import('../../src/lib/demo/chat/files.ts');
const { conversationToMarkdown } = await import('../../src/lib/demo/chat/export.ts');
const { pinnedMap, splitPinnedHistory, togglePin, unpin } = await import('../../src/lib/demo/chat/pinned.ts');
const { chartToCsv } = await import('../../src/lib/demo/render/chart-export.ts');
const { renderMarkdown } = await import('../../src/lib/demo/render/markdown.ts');
const { optionLabel, optionValueLabel, permissionOptionLabel, toolGroupTitle, toolLabel } = await import('../../src/lib/i18n.ts');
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

test('streamed figures and pending cards follow the tail without rescanning old replies', (t) => {
	const chat = fixture(t).current;
	let reads = 0;
	chat.items = Array.from({ length: 200 }, (_, id) => ({
		id, get kind() { reads++; return 'agent'; }, text: '{{fig-1}}'
	}));
	const original = chat.items;
	chat.items.push({ id: 201, kind: 'form' }, { id: 202, kind: 'permission' }, { id: 203, kind: 'agent', text: '{{fig-2}}' });
	assert.deepEqual([...chat.placedFigures], ['fig-1', 'fig-2']);
	assert.equal(chat.waitingItem.id, 201);
	assert.equal(chat.waitingPermissions[0].id, 202);
	chat.items[200].values = null;
	assert.equal(chat.waitingItem.id, 202);
	chat.items[201].answer = 'No';
	reads = 0;
	for (let i = 0; i < 10; i++) {
		chat.items.at(-1).text += 'x'; // no longer a figure reference on its own line
		assert.deepEqual([...chat.placedFigures], ['fig-1']);
		assert.equal(chat.waitingItem, undefined);
		assert.deepEqual(chat.waitingPermissions, []);
	}
	assert.equal(reads, 0, 'the streaming tail is the only mutable reply');
	chat.items.at(-1).text += '\n{{fig-3}}';
	chat.items.push({ kind: 'device', id: 204 });
	assert.deepEqual([...chat.placedFigures], ['fig-1', 'fig-3']);
	assert.equal(chat.waitingItem.id, 204);
	chat.items = [];
	assert.deepEqual([...chat.placedFigures], []);
	assert.equal(chat.waitingItem, undefined);
	chat.items = original;
	assert.deepEqual([...chat.placedFigures], ['fig-1', 'fig-3']);
	assert.equal(chat.waitingItem.id, 204);
});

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
		notify() {},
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

test('only a change of foreground chat releases its device voice, and late audio cannot stop the next chat', async (t) => {
	const { chat, calls } = onlineChat(t, () => ({}));
	const { hub, speaker } = chat;
	chat.sessionId = 'first';
	chat.voiceMode = true;
	chat.info.speech = { engine: 'webacp-speech', languages: ['en'] };
	chat.items.push({ kind: 'agent', id: 1, text: 'First!' });
	speaker.device = chat.speech.deviceVoice();
	chat.speech.speakStream();
	hub.reveal('first');
	assert.equal(chat.speaking, true);
	const second = await hub.newChat();
	assert.equal(speaker.busy, false);
	assert.equal(speaker.device, null);
	assert.deepEqual(calls.map((c) => c.method), ['_webacp/speech/say', '_webacp/speech/stop']);
	second.status = 'online';
	second.conn = { close() {}, async request() {} };
	second.sessionId = 'second';
	speaker.device = second.speech.deviceVoice();
	speaker.stream('next', 'Second!', false);
	chat.speech.notify('_webacp/speech/done', { stream: 'reply-1' });
	assert.equal(second.speaking, true);
	await hub.openHistory({ ...entry, sessionId: 'first' });
	chat.items[0].text += ' More!';
	chat.speech.speakStream(true);
	assert.equal(speaker.busy, false, 'returning does not resume the interrupted turn');
});

test('returning to a manually stopped reply stays silent and late history cannot interrupt the foreground', async (t) => {
	const hub = fixture(t);
	const first = hub.current;
	first.sessionId = 'first';
	first.voiceMode = true;
	first.items.push({ kind: 'agent', id: 1, text: 'Stopped!' });
	first.speech.stopReply();
	const second = await hub.newChat();
	const reading = Promise.withResolvers();
	t.mock.method(second.keeping, 'transcript', () => reading.promise);
	const opening = hub.openHistory(entry);
	await new Promise(setImmediate);
	hub.reveal('first');
	const say = t.mock.method(first.speaker, 'say', () => {});
	first.items[0].text += ' Late!';
	first.speech.speakStream(true);
	assert.equal(say.mock.callCount(), 0);
	const stop = t.mock.method(first.speaker, 'stop', () => {});
	reading.resolve({ items: [], figures: 0 });
	await opening;
	assert.equal(second.restoredSession, entry.sessionId);
	assert.equal(stop.mock.callCount(), 0);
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

test('readModes adds Turbo to Antigravity/OpenCode without duplicating native bypass modes', () => {
	const agy = readModes({
		sessionId: 's1',
		modes: {
			currentModeId: 'default',
			availableModes: [
				{ id: 'default', name: 'Default' },
				{ id: 'accept-edits', name: 'Accept edits' },
				{ id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
				{ id: 'plan', name: 'Plan' }
			]
		}
	});
	assert.equal(agy.via, 'modes');
	assert.equal(agy.turboBacking, 'auto');
	assert.ok(agy.available.some((m) => m.id === 'turbo'));

	const opencode = readModes({
		sessionId: 's2',
		configOptions: [
			{ id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] }
		]
	});
	assert.equal(opencode.via, 'config');
	assert.equal(opencode.turboBacking, 'build');
	assert.ok(opencode.available.some((m) => m.id === 'turbo'));

	const claude = readModes({
		sessionId: 's3',
		modes: {
			currentModeId: 'default',
			availableModes: [
				{ id: 'default', name: 'Default' },
				{ id: 'bypassPermissions', name: 'Bypass permissions' }
			]
		}
	});
	assert.equal(claude.available.some((m) => m.id === 'turbo'), false);

	const goose = readModes({
		sessionId: 's4',
		modes: {
			currentModeId: 'approve',
			availableModes: [
				{ id: 'auto', name: 'auto', description: 'Automatically approve tool calls' },
				{ id: 'approve', name: 'approve', description: 'Ask before every tool call' }
			]
		}
	});
	assert.equal(goose.available.some((m) => m.id === 'turbo'), false);

	const deepseek = readModes({ sessionId: 's5' });
	assert.equal(deepseek.via, 'client');
	assert.deepEqual(deepseek.available.map((m) => m.id), ['default', 'turbo']);
});

test('switching to Turbo queues safely when busy, survives backing update, and persists across new sessions', async (t) => {
	let sessions = 0;
	const { chat, calls } = onlineChat(t, (method) => {
		if (method === 'initialize') return {};
		if (method === 'session/new') {
			return {
				sessionId: `s-${++sessions}`,
				modes: {
					currentModeId: 'default',
					availableModes: [
						{ id: 'default', name: 'Default' },
						{ id: 'auto', name: 'Auto', description: 'Ask before irreversible actions.' },
						{ id: 'plan', name: 'Plan' }
					]
				}
			};
		}
		if (method === 'session/set_mode') {
			queueMicrotask(() => chat.turns.onUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }));
			return {};
		}
		return {};
	});

	await chat.lifecycle.startSession();
	assert.equal(chat.modes.current, 'default');
	chat.busy = true;
	await chat.setMode('turbo');
	assert.equal(chat.modes.current, 'turbo');
	assert.equal(calls.some((c) => c.method === 'session/set_mode'), false, 'mode change during busy turn waits for turn end');
	assert.equal(chat.config.hasPending, true);

	chat.busy = false;
	await chat.config.applyPendingOptions();
	await new Promise(setImmediate);
	assert.deepEqual(calls.find((c) => c.method === 'session/set_mode')?.params, { sessionId: 's-1', modeId: 'auto' });
	assert.equal(chat.modes.current, 'turbo', 'current_mode_update to backing mode keeps Turbo selected');

	// New session for the same agent restores persisted Turbo choice automatically.
	await chat.reset();
	assert.equal(chat.modes.current, 'turbo');
	await chat.lifecycle.exclusive(async () => {});
	assert.deepEqual(
		calls.filter((c) => c.method === 'session/set_mode').map((c) => c.params),
		[{ sessionId: 's-1', modeId: 'auto' }, { sessionId: 's-2', modeId: 'auto' }]
	);
	assert.equal(chat.modes.current, 'turbo');
});

test('defaultModesFor provides fallback modes for restored sessions and cycleMode steps through enabled modes', async () => {
	const agy = defaultModesFor('antigravity');
	assert.ok(agy);
	assert.equal(agy.via, 'modes');
	assert.deepEqual(agy.available.map((m) => m.id), ['default', 'accept-edits', 'auto', 'plan', 'turbo']);

	const claude = defaultModesFor('claude');
	assert.ok(claude.available.some((m) => m.id === 'bypassPermissions'));
	assert.equal(claude.available.some((m) => m.id === 'turbo'), false);

	const other = defaultModesFor('custom-agent');
	assert.equal(other.via, 'client');
	assert.deepEqual(other.available.map((m) => m.id), ['default', 'turbo']);

	const chat = {
		agentId: 'antigravity',
		agent: { deniedModes: [] },
		sessionId: '',
		phase: 'idle',
		busy: false,
		configOptions: [],
		modes: null,
		s: { choices: {} }
	};
	const config = new Config(chat);
	config.cachedOptions();
	assert.equal(chat.modes?.current, 'default');
	assert.ok(chat.modes?.available.some((m) => m.id === 'turbo'));

	await config.cycleMode(1);
	assert.equal(chat.modes?.current, 'accept-edits');
	await config.cycleMode(1);
	assert.equal(chat.modes?.current, 'auto');
});

test('Files.listWorkspaceFiles caches/ranks matches and attachWorkspaceFile builds attachments', async () => {
	let listCalls = 0;
	const chat = {
		status: 'online',
		cwd: '/repo',
		device: { id: 'dev-1' },
		conn: {
			async request(method, params) {
				if (method === '_webacp/file/list') {
					listCalls++;
					return {
						truncated: false,
						files: [
							{ path: '/repo/README.md', rel: 'README.md', size: 120 },
							{ path: '/repo/src/lib/Composer.svelte', rel: 'src/lib/Composer.svelte', size: 4200 },
							{ path: '/repo/src/routes/+page.svelte', rel: 'src/routes/+page.svelte', size: 3100 }
						]
					};
				}
				if (method === '_webacp/file/read') {
					if (params.path.endsWith('.png')) {
						return { path: params.path, name: 'shot.png', mime: 'image/png', size: 16, base64: 'AAAA' };
					}
					return { path: params.path, name: 'Composer.svelte', mime: 'text/plain', size: 19, text: '<textarea />' };
				}
				throw new Error(`unexpected method: ${method}`);
			}
		},
		items: [],
		notice() {}
	};
	const files = new Files(chat);
	const first = await files.listWorkspaceFiles('');
	assert.equal(first.length, 3);
	const ranked = await files.listWorkspaceFiles('composer');
	assert.equal(listCalls, 1, 'non-truncated unfiltered list is reused from cache');
	assert.equal(ranked[0]?.rel, 'src/lib/Composer.svelte');

	const textAtt = await files.attachWorkspaceFile('src/lib/Composer.svelte');
	assert.equal(textAtt.kind, 'text');
	assert.equal(textAtt.text, '<textarea />');
	assert.equal(textAtt.name, 'Composer.svelte');

	const imgAtt = await files.attachWorkspaceFile('/repo/shot.png');
	assert.equal(imgAtt.kind, 'image');
	assert.equal(imgAtt.dataUrl, 'data:image/png;base64,AAAA');
});

test('permissionOptionLabel preserves English and translates Chinese option labels', () => {
	assert.equal(permissionOptionLabel('en', 'Allow once', 'allow_once'), 'Allow once');
	assert.equal(permissionOptionLabel('zh', 'Allow', 'allow_once'), '允许');
	assert.equal(permissionOptionLabel('zh', 'Allow once', 'allow_once'), '允许一次');
	assert.equal(permissionOptionLabel('zh', 'Always allow tools', 'allow_always'), '始终允许');
	assert.equal(permissionOptionLabel('zh', 'Reject', 'reject_once'), '拒绝');
});

test('conversationToMarkdown formats turns/tools and tool i18n helpers translate labels', () => {
	const exported = conversationToMarkdown(
		{
			conversation: 'conv-1',
			agentName: 'Antigravity',
			cwd: '/repo/app',
			history: [{ sessionId: 'conv-1', title: 'Fix Chart Rendering' }],
			items: [
				{ kind: 'user', id: 1, text: 'Build a bar chart', attachments: [{ name: 'data.csv', kind: 'text' }] },
				{ kind: 'tool', id: 2, status: 'completed', title: 'Read data.csv', content: [] },
				{ kind: 'agent', id: 3, text: 'Done!' }
			]
		},
		'zh'
	);
	assert.equal(exported.filename, 'fix-chart-rendering.md');
	assert.match(exported.markdown, /# Fix Chart Rendering/);
	assert.match(exported.markdown, /工作目录.*\/repo\/app/);
	assert.match(exported.markdown, /\[completed\] Read data\.csv/);
	assert.match(exported.markdown, /## Antigravity\n\nDone!/);

	assert.equal(toolGroupTitle('en', { id: 'app', title: "This site's notes app" }), "This site's notes app");
	assert.equal(toolGroupTitle('zh', { id: 'app', title: "This site's notes app" }), '本页笔记应用');
	assert.equal(toolLabel('zh', { name: 'show_chart', label: 'Charts in the conversation' }), '数据图表绘制');
	assert.equal(toolLabel('en', { name: 'show_chart', label: 'Charts in the conversation' }), 'Charts in the conversation');
});

test('chartToCsv exports categorical and xy pair series with RFC-4180 quoting', () => {
	const catCsv = chartToCsv({
		type: 'bar',
		categories: ['Q1', 'Q2, Peak'],
		series: [{ name: 'Web', data: [10, 20] }, { data: [5, null] }]
	});
	assert.equal(catCsv, 'category,Web,Series 2\nQ1,10,5\n"Q2, Peak",20,');

	const pairCsv = chartToCsv({
		type: 'scatter',
		x: { label: 'Time' },
		y: { label: 'ms' },
		series: [{ name: 'p99', data: [[1, 12], [2, 18]] }]
	});
	assert.equal(pairCsv, 'series,Time,ms\np99,1,12\np99,2,18');
});

test('pinned helpers preserve pin order and toggle cleanly per device', () => {
	const entries = [{ sessionId: 's1' }, { sessionId: 's2' }, { sessionId: 's3' }];
	const { pinned, rest } = splitPinnedHistory(entries, ['s3', 's1']);
	assert.deepEqual(pinned.map((e) => e.sessionId), ['s3', 's1']);
	assert.deepEqual(rest.map((e) => e.sessionId), ['s2']);

	let current = {};
	const unsub = pinnedMap.subscribe((m) => (current = m));
	assert.equal(togglePin('dev-1', 's2'), true);
	assert.deepEqual(current['dev-1'], ['s2']);
	assert.equal(togglePin('dev-1', 's2'), false);
	assert.deepEqual(current['dev-1'], []);
	assert.equal(togglePin('dev-1', 's1'), true);
	unpin('dev-1', 's1');
	assert.deepEqual(current['dev-1'], []);
	unsub();
});

test('renderMarkdown wraps short code blocks normally and marks >32 line fences collapsible', () => {
	const shortHtml = renderMarkdown('```ts\nconst a = 1;\nconst b = 2;\n```');
	assert.match(shortHtml, /class="wrap-code"/);
	assert.match(shortHtml, /class="copy-code">Copy</);
	assert.doesNotMatch(shortHtml, /is-collapsible/);
	assert.doesNotMatch(shortHtml, /expand-code/);

	const lines = Array.from({ length: 40 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
	const longHtml = renderMarkdown(`\`\`\`ts\n${lines}\n\`\`\``);
	assert.match(longHtml, /class="code is-collapsible collapsed" data-lines="40"/);
	assert.match(longHtml, /<button type="button" class="expand-code">Show all 40 lines<\/button>/);
});

test('restoreLast keeps Antigravity options clean even when localStorage points to Grok', async (t) => {
	const { chat } = onlineChat(t, () => ({}));
	chat.pairing = { current: 'device', devices: [{ id: 'device' }] };
	chat.info = {
		device: 'device',
		name: 'Mac',
		version: '0.10.2',
		roots: ['/project'],
		parked: [],
		agents: [
			{ id: 'grok', name: 'Grok Build', available: true, deniedModes: [] },
			{ id: 'antigravity', name: 'Antigravity', available: true, deniedModes: [] }
		]
	};
	localStorage.setItem('webacp.agent', 'grok');
	// Seed Grok v2 options AND legacy poisoned key to verify old keys are ignored.
	localStorage.setItem(
		'webacp.options.v2.grok',
		JSON.stringify({ agent: 'grok', options: [{ id: 'model', name: 'Model', category: 'model', currentValue: 'grok-4.7', options: [{ value: 'grok-4.7', name: 'Grok 4.7' }] }] })
	);
	localStorage.setItem(
		'webacp.options.antigravity',
		JSON.stringify([{ id: 'model', name: 'Model', category: 'model', currentValue: 'grok-4.7', options: [{ value: 'grok-4.7', name: 'Grok 4.7' }] }])
	);
	chat.agentId = 'grok';
	chat.config.cachedOptions();
	assert.equal(chat.configOptions[0]?.currentValue, 'grok-4.7');

	const agyRestored = { sessionId: 'agy-1', agent: 'antigravity', cwd: '/project' };
	sessionStorage.setItem('webacp.current.device', JSON.stringify(agyRestored));
	await saveTranscript('device', 'agy-1', { items: [{ kind: 'user', text: 'hi' }], figures: 0, saved: 1 });
	await chat.keeping.restoreLast(chat.info);

	assert.equal(chat.agentId, 'antigravity');
	assert.equal(chat.agentName, 'Antigravity');
	assert.deepEqual(chat.configOptions, []);
	assert.equal(chat.modes?.current, 'default');
});

test('in-flight session/new from Grok cannot poison Antigravity config after setAgent', async (t) => {
	const grokSessionDeferred = Promise.withResolvers();
	const { chat, calls } = onlineChat(t, (method) => {
		if (method === 'initialize') return {};
		if (method === 'session/new') {
			const initCall = calls.filter((c) => c.method === 'initialize').at(-1);
			if (initCall?.params?._meta?.webacp?.agent === 'grok') {
				return grokSessionDeferred.promise;
			}
			return { sessionId: 'agy-live' };
		}
		return {};
	});
	chat.info = {
		device: 'device',
		name: 'Mac',
		version: '0.10.2',
		roots: ['/project'],
		parked: [],
		agents: [
			{ id: 'grok', name: 'Grok Build', available: true, deniedModes: [] },
			{ id: 'antigravity', name: 'Antigravity', available: true, deniedModes: [] }
		]
	};
	chat.agentId = 'grok';
	chat.config.cachedOptions();

	const pendingStart = chat.lifecycle.startSession();
	await new Promise(setImmediate);
	// Switch to Antigravity while Grok's session/new is still in flight.
	chat.agentId = 'antigravity';
	chat.config.cachedOptions();

	grokSessionDeferred.resolve({
		sessionId: 'grok-late',
		configOptions: [
			{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'grok-4.7', options: [{ value: 'grok-4.7', name: 'Grok 4.7' }] }
		]
	});
	await pendingStart;

	assert.equal(chat.agentId, 'antigravity');
	assert.equal(chat.agentName, 'Antigravity');
	assert.deepEqual(chat.configOptions, []);
	assert.equal(localStorage.getItem('webacp.options.v2.antigravity'), null);
});

test('in-place app-folder agent switch updates history, pending choices, and clears stale options', async (t) => {
	const { chat } = onlineChat(t, (method) => {
		if (method === 'initialize') return {};
		if (method === 'session/new') return { sessionId: 'agy-next' };
		return {};
	});
	chat.pairing = { current: 'device', devices: [{ id: 'device' }] };
	chat.info = {
		device: 'device',
		name: 'Mac',
		version: '0.10.2',
		roots: ['/project'],
		workspace: '/project/app',
		parked: [],
		agents: [
			{ id: 'grok', name: 'Grok Build', available: true, deniedModes: [] },
			{ id: 'antigravity', name: 'Antigravity', available: true, deniedModes: [] }
		]
	};
	chat.cwd = '/project/app';
	chat.agentId = 'grok';
	chat.agentName = 'Grok Build';
	chat.sessionId = 'sess-app-1';
	chat.phase = 'ready';
	chat.busy = true;
	chat.config.takeSession({
		configOptions: [
			{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'grok-4.7', options: [{ value: 'grok-4.7', name: 'Grok 4.7' }] },
			{ id: 'reasoning_effort', name: 'Reasoning Effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] }
		]
	});
	await chat.setOption('model', 'grok-4.7');
	assert.equal(chat.config.hasPending, true);
	chat.conversations.remember('hi');
	chat.items = [{ kind: 'user', id: 1, text: 'hi' }];

	await chat.setAgent('antigravity');
	assert.equal(chat.agentId, 'antigravity');
	assert.equal(chat.agentName, 'Antigravity');
	assert.equal(chat.history[0].agent, 'antigravity');
	assert.equal(chat.history[0].agentName, 'Antigravity');
	assert.equal(chat.restored?.targetAgent, 'antigravity');
	assert.equal(JSON.parse(sessionStorage.getItem('webacp.current.device')).targetAgent, 'antigravity');
	assert.equal(chat.config.hasPending, false);
	assert.deepEqual(chat.configOptions, []);

	// Chinese translation check for Reasoning Effort
	assert.equal(optionLabel('zh', { id: 'reasoning_effort', name: 'Reasoning Effort', category: 'thought_level' }), '思考强度');
	assert.equal(optionValueLabel('zh', { id: 'reasoning_effort', category: 'thought_level' }, { value: 'high', name: 'High' }), '高');
});
