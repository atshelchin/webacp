import test from 'node:test';
import assert from 'node:assert/strict';
import { HistorySync, mergeHistory } from '../../src/lib/demo/chat/history-sync.ts';
import { Conversations, resolveHistoryEntry as join, isUserTitle } from '../../src/lib/demo/chat/conversations.svelte.ts';

const row = (sessionId, fields = {}) => ({ sessionId, title: sessionId, updated: 1, cwd: '/', agent: 'a', agentName: 'A', ...fields });
const options = { resolve: join, keep: isUserTitle };

test('same timestamp and stronger title cannot change the winner for the other fields', () => {
	const rows = [
		row('x', { title: 'z' }),
		row('x', { title: 'a', titleBy: 'user', agent: 'b' }),
		row('x', { title: 'm', agent: 'c' }),
		row('x', { updated: 2, titleBy: 'agent', titleAt: 4 }),
		row('x', { titleBy: 'user', titleAt: 2 }),
		row('x', { record: 'x.jsonl', segments: ['p', 'x'] })
	];
	const wire = (e) => JSON.parse(JSON.stringify(e));
	for (const a of rows) {
		assert.deepEqual(wire(join(a, a)), a);
		for (const b of rows) {
			assert.deepEqual(join(a, b), join(b, a));
			for (const c of rows) assert.deepEqual(join(join(a, b), c), join(a, join(b, c)));
		}
	}
	assert.equal(rows.reduce(join).title, 'x');
	assert.equal(rows.reduce(join).titleBy, 'user');
	assert.equal(rows.reduce(join).updated, 2);
});

test('equal timestamps give a deterministic top 100 and at most 20 extra personal titles', () => {
	const entries = Array.from({ length: 125 }, (_, i) => row(String(i).padStart(3, '0'), { titleBy: 'user' }));
	const { entries: kept } = mergeHistory(entries, [], options);
	assert.equal(kept.length, 120);
	assert.deepEqual(mergeHistory(entries.reverse(), [], options).entries, kept);
});

test('counterexample to unlimited convergence after truncation or tombstone expiry', () => {
	const all = Array.from({ length: 101 }, (_, i) => row(String(i), { updated: i }));
	const early = mergeHistory(all, []).entries;
	assert.equal(mergeHistory(early, ['100']).entries.length, 99);
	assert.equal(mergeHistory(all, ['100']).entries.length, 100);
	const gone = mergeHistory([], Array.from({ length: 501 }, (_, i) => String(i))).forgotten;
	assert.equal(gone.length, 500);
	assert.deepEqual(mergeHistory([row('0'), row('1')], gone).entries, [row('0')]);
});

function fixture(t) {
	const store = new Map();
	const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
	Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
	const sync = new HistorySync(options);
	t.after(() => {
		sync.close();
		if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
		else delete globalThis.localStorage;
	});
	const chat = { history: [], items: [], s: { sync }, pairing: { current: 'device' }, status: 'online', info: { workspace: '/app', roots: [], agents: [] }, loadLoop() {} };
	return { store, sync, chat, conversations: new Conversations(chat) };
}

test('generic history accepts entries without chat fields and rejects malformed segments', (t) => {
	const { store } = fixture(t);
	const sync = new HistorySync();
	t.after(() => sync.close());
	const bare = { sessionId: 'bare', updated: 1 };
	store.set('webacp.history.device', JSON.stringify([bare, { sessionId: 'invalid', updated: 2, segments: ['bare', 1] }]));
	assert.deepEqual(sync.read('device').entries, [bare]);
});

test('broadcast accepts reactive proxies and sends an independent snapshot', { timeout: 2000 }, async (t) => {
	const { sync } = fixture(t);
	const peer = new BroadcastChannel('webacp-history');
	t.after(() => peer.close());
	const next = new Promise((resolve) => { peer.onmessage = (event) => resolve(event.data); });
	const entry = row('proxy', { segments: ['p', 'proxy'] });
	sync.publish('device', [new Proxy(entry, {})], []);
	entry.title = 'changed';
	const message = await next;
	assert.equal(message.kind, 'state');
	assert.deepEqual(message.entries, [row('proxy', { segments: ['p', 'proxy'] })]);
});

test('forgetting local-only history survives a stale tab publishing its copy', (t) => {
	const { sync, chat, conversations } = fixture(t);
	const entry = row('old');
	chat.history = sync.publish('device', [entry], []).entries;
	conversations.forgetHistory(entry);
	assert.deepEqual(chat.history, []);
	assert.deepEqual(sync.publish('device', [entry], []).entries, []);
});

test('a continuation displaces earlier segments even when storage or another tab has the old list', async (t) => {
	const { sync, chat, conversations } = fixture(t);
	const old = row('old');
	chat.history = sync.publish('device', [old], []).entries;
	chat.conn = { request: async () => ({ conversations: [{ ...row('next'), file: 'next.jsonl', segments: [old, row('next')] }] }) };
	await conversations.loadRecorded();
	assert.deepEqual(chat.history.map((r) => r.sessionId), ['next']);
	assert.deepEqual(sync.publish('device', [old], []).entries, chat.history);
});

test('complete records win ties and forgetting a continuation covers all its segments', (t) => {
	const { sync, chat, conversations } = fixture(t);
	const old = row('a');
	const partial = row('b', { record: 'b.jsonl' });
	const complete = { ...partial, segments: ['a', 'b'] };
	chat.history = sync.publish('device', [old, partial, complete], []).entries;
	assert.deepEqual(chat.history, [complete]);
	conversations.forgetHistory(complete);
	assert.deepEqual(sync.publish('device', [old, complete], []).entries, []);
});

test('a delayed record listing never writes into another device', async (t) => {
	const { chat, conversations, store } = fixture(t);
	chat.conn = { request: async () => ({ conversations: [{ ...row('private'), file: 'private.jsonl' }] }) };
	const pending = conversations.loadRecorded();
	chat.conn = {};
	chat.pairing.current = 'other';
	await pending;
	assert.deepEqual(chat.history, []);
	assert.equal(store.size, 0);
});

test('switching during paged history stops before requesting a page from the next device', async (t) => {
	const { chat, conversations } = fixture(t);
	chat.generation = 1;
	chat.conn = { request: async () => ({ entries: [], next: 10 }) };
	const pending = conversations.showRecord(['old'], 1);
	let calls = 0;
	chat.generation++;
	chat.conn = { request: async () => { calls++; return { entries: [], next: null }; } };
	await pending;
	assert.equal(calls, 0);
});

test('concurrent writes merge the pending local cache, storage and a new edit', (t) => {
	const { store, sync } = fixture(t);
	sync.publish('device', [row('a')], []);
	store.set('webacp.history.device', JSON.stringify([row('b')]));
	const result = sync.publish('device', [row('c')], []);
	assert.deepEqual(result.entries.map((e) => e.sessionId), ['a', 'b', 'c']);
});

test('watch merges the cached device again while local edits are returned without a second notification', (t) => {
	const { sync, store } = fixture(t);
	const seen = [];
	const watch = () => sync.watch('device', ({ entries }) => seen.push(entries.map((e) => e.sessionId)));
	const stop = watch();
	sync.publish('device', [row('a')], []);
	stop();
	store.set('webacp.history.device', JSON.stringify([row('b')]));
	watch();
	assert.deepEqual(seen, [[], ['a', 'b']]);
});

test('at 500 tombstones a storage event cannot move an evicted id to the front of the queue', (t) => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const bus = new EventTarget();
	Object.defineProperty(globalThis, 'window', { value: bus, configurable: true });
	t.after(() => previous ? Object.defineProperty(globalThis, 'window', previous) : delete globalThis.window);
	const { store, sync } = fixture(t);
	const peer = new HistorySync(options);
	t.after(() => peer.close());
	const full = Array.from({ length: 500 }, (_, i) => String(i));
	sync.publish('device', [], full);
	peer.watch('device', () => {});
	sync.publish('device', [], ['500']);
	const key = 'webacp.forgotten.device';
	const expected = JSON.stringify([...full.slice(1), '500']);
	for (let i = 0; i < 3; i++) {
		bus.dispatchEvent(Object.assign(new Event('storage'), { key }));
		assert.equal(store.get(key), expected);
	}
});

test('a delayed record never overwrites a new prompt or a replacement restore', async (t) => {
	const { chat, conversations } = fixture(t);
	chat.generation = 1;
	chat.conn = { request: async () => ({ entries: [], next: null }) };
	for (const replace of [true, false]) {
		chat.items = [];
		chat.restored = { sessionId: 'old' };
		const pending = conversations.showRecord(['old'], 1);
		if (replace) chat.restored = { sessionId: 'old' };
		else chat.items.push({ kind: 'user', text: 'new prompt' });
		const items = chat.items;
		assert.equal(await pending, true);
		assert.equal(chat.items, items);
	}
});

test('a record page must advance its offset or fall back without looping', async (t) => {
	const { chat, conversations } = fixture(t);
	chat.items = [];
	chat.generation = 1;
	let reads = 0;
	chat.conn = { request: async () => ({ entries: [], next: ++reads === 1 ? 0 : null }) };
	const notices = [];
	chat.notice = (msg) => notices.push(msg);
	assert.equal(await conversations.showRecord(['old'], 1), false);
	assert.equal(reads, 1);
	assert.match(notices[0], /offset/);
});
