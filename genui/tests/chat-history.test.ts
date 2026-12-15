// The conversation list (merge, tabs in sync, tombstones, titles, search,
// groups) and kept transcripts (save, sanitize, restore, reopen paths: kept
// copy, device record, agent replay with blocks rebuilt).
import { describe, expect, spyOn, test } from 'bun:test';
import '../src/chat/strings-zh.ts';
import { effect } from '../src/signal.ts';
import { memoryBackend } from '../src/storage.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { HistorySync, cleanEntry, groupHistory, mergeHistory, resolveEntry } from '../src/chat/history.ts';
import { chatStrings } from '../src/chat/strings.ts';
import { memoryTranscripts, sanitizeItems } from '../src/chat/transcripts.ts';
import type { HistoryEntry } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { World, chatAgent } from './fake-relay.ts';
import { bus, page, setup, until } from './chat-kit.ts';
import { chatFixture } from './chat-fixture.ts';

const { ready, stops } = chatFixture();

const e = (sessionId: string, updated: number, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ sessionId, agent: 'claude', agentName: 'Claude Code', cwd: '/w', title: `t-${sessionId}`, updated, ...extra });

describe('merge', () => {
	test('a recorded task keeps its badge when a tab has the same revision without a task', () => {
		const plain = e('run', 1);
		const task = { ...plain, task: 'daily' };
		for (const order of [[plain, task], [task, plain]]) expect(mergeHistory(order, []).entries).toEqual([task]);
	});

	test('a stronger title cannot discard other fields or split a continued session on a tie', () => {
		const a = e('next', 1, { title: 'z' });
		const b = e('next', 1, { title: 'a', titleBy: 'user' });
		const c = e('next', 1, { title: 'm', record: 'file', segments: ['prev', 'next'] });
		expect(resolveEntry(resolveEntry(a, b), c)).toEqual(resolveEntry(a, resolveEntry(b, c)));
		const result = mergeHistory([e('prev', 1), a, b, c], []);
		expect(result.entries).toEqual([{ ...c, title: 'a', titleBy: 'user' }]);
	});

	const states = [
		[e('a', 1), e('b', 5, { title: 'first prompt' })],
		[e('b', 3, { title: 'agent title', titleBy: 'agent', titleAt: 3 }), e('c', 2)],
		[e('b', 4, { title: 'mine', titleBy: 'user', titleAt: 4 })],
		[e('b', 9, { title: 'agent later', titleBy: 'agent', titleAt: 9 }), e('d', 7)],
	];
	const tomb = [[], ['c'], [], []];
	const merge = (order: number[]) => mergeHistory(order.flatMap((i) => states[i]!), order.flatMap((i) => tomb[i]!));

	test('commutative, associative and idempotent: every order gives the same list', () => {
		const reference = JSON.stringify(merge([0, 1, 2, 3]));
		for (const order of [[3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]]) expect(JSON.stringify(merge(order))).toBe(reference);
		// (a ∪ b) ∪ c = a ∪ (b ∪ c), through intermediate states
		const ab = mergeHistory([...states[0]!, ...states[1]!], tomb[1]!);
		const left = mergeHistory([...ab.entries, ...states[2]!, ...states[3]!], ab.forgotten);
		const bc = mergeHistory([...states[2]!, ...states[3]!], []);
		const right = mergeHistory([...states[0]!, ...states[1]!, ...bc.entries], [...tomb[1]!, ...bc.forgotten]);
		expect(JSON.stringify(left)).toBe(JSON.stringify(right));
		const once = merge([0, 1, 2, 3]);
		expect(JSON.stringify(mergeHistory([...once.entries, ...once.entries], [...once.forgotten, ...once.forgotten]))).toBe(JSON.stringify(once));
	});

	test('the title: the person beats the agent beats the first prompt, whichever is newer; the rest takes the newest state', () => {
		const merged = merge([0, 1, 2, 3]);
		const b = merged.entries.find((x) => x.sessionId === 'b')!;
		expect([b.title, b.titleBy, b.updated]).toEqual(['mine', 'user', 9]);
		expect(merged.entries.map((x) => x.sessionId)).toEqual(['b', 'd', 'a']); // c is tombstoned
		expect(merged.forgotten).toEqual(['c']);
		expect(resolveEntry(e('x', 1, { title: 'z' }), e('x', 1, { title: 'y' })).title).toBe('z');
	});

	test('continued conversations hide their earlier segments; 100 kept, the person\'s titles a little longer; malformed entries dropped', () => {
		expect(mergeHistory([e('old', 1), e('new', 2, { segments: ['old', 'new'] })], []).entries.map((x) => x.sessionId)).toEqual(['new']);
		const many = Array.from({ length: 130 }, (_, i) => e(`s${i}`, i, i < 5 ? { titleBy: 'user', titleAt: 1 } : {}));
		const kept = mergeHistory(many, []).entries;
		expect(kept.length).toBe(105);
		expect(kept.slice(-5).every((x) => x.titleBy === 'user')).toBe(true);
		expect(cleanEntry({ sessionId: 1 })).toBeNull();
		expect(mergeHistory([null, 'x', { sessionId: 'ok', updated: 1, title: 7 }], []).entries[0]).toMatchObject({ sessionId: 'ok', title: '' });
	});

	test('groups: Today / Previous 7 days / Older', () => {
		const now = new Date(2026, 11, 10, 15).getTime();
		const day = 86_400_000;
		const groups = groupHistory([e('a', now - 1000), e('b', now - 2 * day), e('c', now - 30 * day)], now, chatStrings('en'));
		expect(groups.map((g) => [g.key, g.label, g.entries.map((x) => x.sessionId)])).toEqual([
			['today', 'Today', ['a']],
			['week', 'Previous 7 days', ['b']],
			['older', 'Older', ['c']],
		]);
		expect(groupHistory([e('a', now)], now, chatStrings('zh'))[0]!.label).toBe('今天');
	});

	test('watch reloads storage and local edits notify every listener even when one throws', () => {
		const prefs = memoryPrefs();
		const sync = new HistorySync({ prefs, prefix: 'p.', channel: null, onStorage: () => () => {} });
		const seen: string[][] = [];
		const watch = () => sync.watch('dev', ({ entries }) => seen.push(entries.map((x) => x.sessionId)));
		const stop = sync.watch('dev', ({ entries }) => { if (entries.length) throw Error('listener'); });
		const off = watch();
		sync.publish('dev', [e('a', 1)]);
		stop();
		off();
		prefs.setItem('p.history.dev', JSON.stringify([e('b', 2)]));
		watch();
		expect(seen).toEqual([[], ['a'], ['b']]);
		sync.close();
	});

	test('GenUI keeps the lexically last 500 forgotten ids regardless of insertion order', () => {
		const ids = Array.from({ length: 501 }, (_, i) => String(i).padStart(3, '0'));
		expect(mergeHistory([], ids.slice().reverse()).forgotten).toEqual(ids.slice(1));
	});

	test('history still merges in memory when the browser denies access to preferences', () => {
		const denied = () => { throw Error('storage denied'); };
		const prefs = { getItem: denied, setItem: denied, removeItem: denied };
		const sync = new HistorySync({ prefs, prefix: 'p.', channel: null, onStorage: () => () => {} });
		sync.publish('dev', [e('a', 1)]);
		sync.publish('dev', [e('b', 2)]);
		expect(sync.state('dev').entries).toEqual([e('b', 2), e('a', 1)]);
		sync.close();
	});

	test('two tabs over a BroadcastChannel converge; a rename locks the title against a concurrent agent title', async () => {
		const prefs = memoryPrefs();
		const channel = bus();
		const opts = (name: string) => ({ prefs, prefix: 'p.', channel: channel(name), onStorage: () => () => {} });
		const a = new HistorySync(opts('h'));
		const b = new HistorySync(opts('h'));
		const seen: HistoryEntry[][] = [];
		b.watch('dev', (s) => void seen.push(s.entries));
		a.watch('dev', () => {});
		a.publish('dev', [e('x', 1)]);
		await until(() => seen.at(-1)?.length === 1);
		// Same instant: the agent names it in A, the person in B.
		a.publish('dev', [e('x', 2, { title: 'Agent', titleBy: 'agent', titleAt: 2 })]);
		b.publish('dev', [e('x', 2, { title: 'Person', titleBy: 'user', titleAt: 2 })]);
		await Bun.sleep(10);
		expect(a.state('dev').entries[0]!.title).toBe('Person');
		expect(b.state('dev').entries[0]!.title).toBe('Person');
		a.publish('dev', [], ['x']);
		await Bun.sleep(10);
		expect(b.state('dev').entries).toEqual([]);
		b.publish('dev', [e('x', 50)]); // an older list cannot bring it back
		expect(b.state('dev').entries).toEqual([]);
		a.close();
		b.close();
	});
});

describe('transcripts', () => {
	test('reset between batches discards partial rows and releases the restored voice recording', async () => {
		const { c, hub: { env } } = await ready();
		const items = Array(5001).fill({ kind: 'agent', text: 'old' });
		items[0] = { kind: 'user', audio: { data: 'UklGRg==' } };
		env.transcripts.get = async () => ({ v: 1, saved: 1, items, documents: [] });
		const timer = env.setTimeout;
		let resume: (() => void) | undefined;
		env.setTimeout = (fn, ms) => ms === 0 ? (resume = fn) : timer(fn, ms);
		const revoke = spyOn(URL, 'revokeObjectURL');
		try {
			const opening = c.openEntry(e('big', 1));
			await until(() => resume, 'between two batches');
			expect(c.thread.list).toHaveLength(0);
			env.setTimeout = timer;
			const reset = c.reset();
			resume!();
			await Promise.all([opening, reset]);
			expect(c.thread.list).toHaveLength(0);
			expect(c.loading.peek()).toBeNull();
			expect(revoke).toHaveBeenCalledTimes(1);
		} finally {
			revoke.mockRestore();
		}
	});

	test('saving keeps v1 JSON semantics and the store never shares live rows or mutable caller data', async () => {
		const transcripts = memoryTranscripts();
		const { c, world } = await ready({ page: { transcripts } });
		await c.send('start');
		const key = world.device.id + ':' + c.sessionId.peek();
		const rows = [
			{ kind: 'agent' as const, id: 1, text: 'unchanged' },
			{ kind: 'user' as const, id: 2, text: 'voice', from: undefined, audio: { url: '', data: 'UklGRg==', seconds: 0.75 } },
			{ kind: 'tool' as const, id: 3, callId: 't', title: 'tool', status: 'completed', content: [], rawInput: { a: undefined, b: [NaN, false] } },
		];
		c.thread.set(rows);
		const clone = spyOn(globalThis, 'structuredClone');
		try {
			await c.flush();
			expect(clone.mock.calls.some(([value]) => value?.items?.length === 3)).toBe(false);
		} finally {
			clone.mockRestore();
		}
		const expected = JSON.parse(JSON.stringify(rows));
		const saved = transcripts.data.get(key)!;
		expect(saved.items).toStrictEqual(expected);
		expect((saved.items[1] as typeof rows[1]).audio).not.toBe(rows[1]!.audio);
		for (const [i, row] of rows.entries()) expect(saved.items[i]).not.toBe(row);
		const copy = (await transcripts.get(key))!;
		await transcripts.put('other', copy);
		copy.items.length = 0;
		expect(transcripts.data.get('other')!.items).toStrictEqual(expected);
		expect(saved.items).toStrictEqual(expected);
	});

	test('an unchanged background tab cannot write over a newer transcript or resurrect a forgotten one', async () => {
		const { c, env, world, hub } = await ready();
		await c.send('first tab');
		await c.flush();
		const key = `${world.device.id}:${c.sessionId.peek()}`;
		const latest = (await env.transcripts.get(key))!;
		latest.items.push({ kind: 'agent', text: 'from the second tab' });
		await env.transcripts.put(key, latest);
		await c.flush();
		expect(await env.transcripts.get(key)).toEqual(latest);
		hub.forget(c.sessionId.peek());
		await c.flush();
		expect(await env.transcripts.get(key)).toBeUndefined();
	});

	test('flush retries failed writes, shares an in-flight save and still writes changed messages', async () => {
		const { c, env } = await ready();
		await c.send('hello');
		let calls = 0;
		let settle!: () => void;
		let fail!: () => void;
		env.transcripts.put = async () => {
			if (++calls === 1) throw new Error('out of space');
			if (calls === 2) await new Promise<void>((done) => { settle = done; });
			if (calls === 3) await new Promise<void>((_, reject) => { fail = () => reject(new Error('late failure')); });
		};
		c.notice('new');
		await c.flush();
		const a = c.flush();
		let done = false;
		const b = c.flush().then(() => { done = true; });
		await Bun.sleep(1);
		expect(done).toBe(false);
		settle();
		await Promise.all([a, b]);
		expect(calls).toBe(2);
		c.notice('again');
		const older = c.flush();
		c.notice('last');
		await c.flush();
		fail();
		await older;
		await c.flush();
		expect(calls).toBe(4); // the late failure did not invalidate the newer write
	});

	test('sanitize: fresh ids, waiting cards closed, kept audio back as a URL, malformed items dropped', () => {
		const s = chatStrings('en');
		const items = sanitizeItems(
			[
				{ kind: 'permission', id: 9, rpcId: '5', title: 'Write', options: [] },
				{ kind: 'form', id: 10, documentId: 'ask-1' },
				{ kind: 'device', id: 11, request: { action: 'camera' } },
				{ kind: 'user', id: 12, text: 'hi', audio: { url: 'blob:old', seconds: 2, data: 'UklGRg==', mime: 'audio/wav' } },
				{ kind: 'image', id: 13, src: 'javascript:alert(1)' },
				{ kind: 'evil', id: 14 },
				'junk',
			],
			s,
			(data, mime) => `blob:new:${mime}:${data.length}`,
		);
		expect(items.map((i) => i.kind)).toEqual(['permission', 'form', 'device', 'user']);
		expect(items[0]).toMatchObject({ answer: 'No answer (the page was reloaded)' });
		expect(items[1]).toMatchObject({ values: null });
		expect(items[2]).toMatchObject({ outcome: 'Expired' });
		expect(items[3]).toMatchObject({ audio: { url: 'blob:new:audio/wav:8', seconds: 2 } });
		expect(new Set(items.map((i) => i.id)).size).toBe(4);
		expect(items.every((i) => ![9, 10, 11, 12].includes(i.id))).toBe(true);
	});

	test('saved debounced with blocks; restored after a reload with no agent running; session pointer beats the global one', async () => {
		const world = await new World().local();
		const state = chatAgent(world);
		const kv = memoryBackend();
		await world.paired(kv);
		const prefs = memoryPrefs();
		const transcripts = memoryTranscripts();
		const a = page(world, kv, { prefs, transcripts, session: memoryPrefs() });
		await a.hub.start();
		const c = a.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		await c.send(`!tool ui_render ${JSON.stringify({ document: { version: 1, id: 'card', revision: 1, state: { n: 1 }, root: { id: 'r', type: 'text', text: { bind: 'n' } } } })}`);
		await c.flush();
		a.surfaces().set('card', 'n', 2);
		await c.flush();
		expect([...transcripts.data.values()][0]!.documents[0]).toMatchObject({ state: { n: 2 } });
		void c.send('!permission');
		await until(() => c.waitingItem.peek(), 'permission waiting');
		await c.flush();
		const saved = [...transcripts.data.values()][0]!;
		expect(saved.documents).toEqual([{ version: 1, id: 'card', revision: 1, state: { n: 2 }, root: { id: 'r', type: 'text', text: { bind: 'n' } } }]);
		a.hub.stop();
		// A new tab: no session pointer of its own, so the global "last" is used.
		const b = page(world, kv, { prefs, transcripts, session: memoryPrefs() });
		stops.push(() => b.hub.stop());
		await b.hub.start();
		const d = b.hub.current.peek() as ConversationImpl;
		await until(() => d.items.peek().length > 0, 'restored');
		expect(d.items.peek().map((i) => i.kind)).toEqual(['user', 'tool', 'ui', 'agent', 'user', 'permission', 'agent'].filter((k) => saved.items.some((i: any) => i.kind === k)));
		expect(b.surfaces().snapshotOf('card')?.state).toEqual({ n: 2 });
		expect(d.restored.peek()?.sessionId).toBe('s1');
		expect(d.phase.peek()).toBe('idle'); // no agent was started for it
		expect(state.inits.length).toBe(1);
		expect(d.conversationId.peek()).toBe('s1');
		expect(b.env.hashes.at(-1)).toBe('#c=s1');
	});
});

describe('opening past conversations', () => {
	test('a paged record publishes one complete list, never each prefix', async () => {
		const { hub, c, state } = await ready();
		const prompts = Array.from({ length: 80 }, (_, i) => ({
			t: i + 1, from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: String(i) }] } },
		}));
		state.records.set('many', prompts);
		const sizes: number[] = [];
		stops.push(effect(() => {
			const n = c.items.get().length;
			if (n) sizes.push(n);
		}));
		await hub.openHistory(e('many', 1, { record: 'many.jsonl' }));
		expect(c.items.peek().map((i) => i.kind === 'user' && i.text)).toEqual(prompts.map((_, i) => String(i)));
		expect(sizes).toEqual([prompts.length]);
	});

	test('eviction and re-mount during replay leave one row per document, tracking the final live set', async () => {
		const { hub, c, state, surfaces } = await ready();
		const surface = surfaces();
		const apply = surface.host.applyDocument;
		surface.host.applyDocument = (doc) => {
			for (const id of surface.ids()) surface.remove(id); // one live block
			return apply(doc);
		};
		state.records.set('blocks', ['one', 'two', 'one'].map((id, i) => {
			const document = { version: 1, id, revision: i + 1, title: id, root: { id: 'r', type: 'text', text: id } };
			const update = { sessionUpdate: 'tool_call', toolCallId: String(i), title: 'mcp__webacp__ui_render', rawInput: { document }, status: 'completed' };
			return { t: i + 1, from: 'agent', msg: { method: 'session/update', params: { update } } };
		}));
		await hub.openHistory(e('blocks', 1, { record: 'blocks.jsonl' }));
		expect(c.items.peek().flatMap((i) => i.kind === 'ui' ? [[i.documentId, i.title, !!i.closed]] : [])).toEqual([['one', 'one', false], ['two', 'two', true]]);
		expect(surface.snapshotOf('one')?.revision).toBe(3);
	});

	test('from the device record (paged, segments in order, page notes hidden, UI events as actions), with blocks rebuilt', async () => {
		const t = await setup();
		stops.push(() => t.hub.stop());
		const render = { document: { version: 1, id: 'rec', revision: 1, root: { id: 'r', type: 'text', text: 'from the record' } } };
		t.state.recorded = [{ sessionId: 'r2', agent: 'codex', cwd: '/home/u/projects/site', title: 'Recorded talk', started: 1, updated: 5, file: 'r2.jsonl', segments: [{ sessionId: 'r1', agent: 'claude' }, { sessionId: 'r2', agent: 'codex' }] }];
		const prompt = (text: string) => ({ t: 1, from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: '<genui-guide>\nG\n</genui-guide>' }, { type: 'text', text }] } } });
		const update = (u: unknown) => ({ t: 2, from: 'agent', msg: { method: 'session/update', params: { update: u } } });
		// Different agents may both start numbering their calls at x1.
		t.state.records.set('r1', [
			prompt('first question'),
			update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first answer' } }),
			update({ sessionUpdate: 'tool_call', toolCallId: 'x1', title: 'First tool', status: 'failed' }),
		]);
		t.state.records.set('r2', [
			prompt('The person used the interface in this page. …\n<genui-event>{"name":"go","document":"rec","revision":1,"label":"Pressed go"}</genui-event>'),
			update({ sessionUpdate: 'tool_call', toolCallId: 'x1', title: 'mcp__webacp__ui_render', rawInput: render }),
			update({ sessionUpdate: 'tool_call_update', toolCallId: 'x1', status: 'completed' }),
			update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second answer' } }),
		]);
		await t.hub.start();
		const c = t.hub.current.peek() as ConversationImpl;
		await until(() => t.hub.history.peek().length === 1, 'recorded listed');
		expect(t.hub.history.peek()[0]).toMatchObject({ sessionId: 'r2', title: 'Recorded talk', record: 'r2.jsonl', segments: ['r1', 'r2'], agentName: 'Codex' });
		await until(() => c.phase.peek() === 'ready');
		await t.hub.openHistory('r2');
		await until(() => c.items.peek().some((i) => i.kind === 'ui'));
		expect(c.items.peek().map((i) => i.kind)).toEqual(['user', 'agent', 'tool', 'action', 'tool', 'ui', 'agent']);
		expect(c.items.peek()[0]).toMatchObject({ text: 'first question' });
		expect(c.items.peek()[2]).toMatchObject({ title: 'First tool', status: 'failed' });
		expect(c.items.peek()[4]).toMatchObject({ status: 'completed', own: 'ui_render' });
		expect(c.items.peek()[3]).toMatchObject({ label: 'Pressed go', name: 'go', documentId: 'rec' });
		expect(t.surfaces().ids()).toEqual(['rec']);
		expect(c.restored.peek()).toMatchObject({ sessionId: 'r2', agent: 'codex', record: 'r2.jsonl' });
		// The other agent is chosen: the next message goes on in a new session that continues the record.
		expect(c.agentId.peek()).toBe('codex');
		await c.setAgent('claude');
		await c.send('go on');
		expect(t.state.news.at(-1)._meta).toEqual({ webacp: { continues: 'r2' } });
		expect(t.hub.history.peek()[0]).toMatchObject({ title: 'Recorded talk', segments: ['r1', 'r2', c.sessionId.peek()] });
		expect(t.hub.history.peek().length).toBe(1);
		// A fresh live agent can reuse x1 too. It cannot rewrite either record.
		const sessionId = c.sessionId.peek();
		const conn = t.world.conns.find((conn) => !conn.gone && conn.sessionIds.includes(sessionId))!;
		const notify = (update: object) => conn.notify('session/update', { sessionId, update });
		await notify({ sessionUpdate: 'tool_call', toolCallId: 'x1', title: 'Third tool' });
		await notify({ sessionUpdate: 'tool_call_update', toolCallId: 'x1', status: 'completed' });
		await notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'third answer' } });
		await until(() => c.items.peek().some((i) => i.kind === 'agent' && i.text.includes('third answer')), 'fresh agent response');
		expect(c.items.peek().filter((i) => i.kind === 'tool' && i.callId === 'x1')).toHaveLength(3);
	});

	test('no kept copy and no record: session/load with the replay shown and blocks rebuilt from ui_render / ui_patch', async () => {
		const t = await setup({ workspace: false });
		stops.push(() => t.hub.stop());
		await t.hub.start();
		const c = t.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		const doc = { version: 1, id: 'live', revision: 1, state: { n: 1 }, root: { id: 'r', type: 'text', text: { bind: 'n' } } };
		await c.send(`!tool ui_render ${JSON.stringify({ document: doc })}\n!tool ui_patch ${JSON.stringify({ patch: { type: 'patch', document: 'live', baseRevision: 1, operations: [{ op: 'setState', path: 'n', value: 7 }] } })}`);
		const session = c.sessionId.peek();
		const entry = t.hub.history.peek()[0]!;
		await c.flush();
		await t.env.transcripts.delete(`${t.world.device.id}:${session}`);
		await c.reset();
		await until(() => c.phase.peek() === 'ready');
		await (t.hub as any).current.peek().openEntry(entry);
		await until(() => t.state.loads.length === 1 && c.phase.peek() === 'ready');
		await Bun.sleep(10);
		expect(c.sessionId.peek()).toBe(session);
		expect(c.items.peek().filter((i) => i.kind === 'ui').length).toBe(1);
		expect(t.surfaces().snapshotOf('live')).toMatchObject({ revision: 2, state: { n: 7 } });
		expect(c.items.peek()[0]).toMatchObject({ kind: 'user' });
		expect((c.items.peek()[0] as any).text).toContain('!tool ui_render');
	});

	test('#c=<session> in the address opens that conversation once the list is known', async () => {
		const t = await setup({ page: { hash: '#c=r9' } });
		stops.push(() => t.hub.stop());
		t.state.recorded = [{ sessionId: 'r9', agent: 'claude', title: 'Linked', started: 1, updated: 2, file: 'r9.jsonl' }];
		t.state.records.set('r9', [{ t: 1, from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'linked question' }] } } }]);
		await t.hub.start();
		const c = t.hub.current.peek();
		await until(() => c.items.peek().length === 1, 'opened');
		expect(c.conversationId.peek()).toBe('r9');
		expect(t.env.hashes.at(-1)).toBe('#c=r9');
	});

	test('title matches avoid storage and pending text hits cannot follow a device switch', async () => {
		const { c, env, hub, world } = await ready({ second: true });
		await c.send('Lisbon');
		await c.send('!say tram 28');
		await c.flush();
		const list = spyOn(env.transcripts, 'list');
		expect(await hub.search('lisbon')).toHaveLength(1);
		expect(list).not.toHaveBeenCalled();
		const rows = await env.transcripts.list(`${world.device.id}:`);
		let release!: () => void;
		list.mockImplementation(() => new Promise((done) => { release = () => done(rows); }));
		const pending = hub.search('tram 28');
		await hub.selectDevice(world.devices[1]!.id);
		release();
		expect(await pending).toEqual([]);
	});

	test('rename locks, forget tombstones (the record does not bring it back), search finds titles and kept text', async () => {
		const t = await setup();
		stops.push(() => t.hub.stop());
		await t.hub.start();
		const c = t.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		await c.send('Plan a trip to Lisbon');
		await c.send('!say the tram 28 is worth it');
		await c.flush();
		const id = c.sessionId.peek();
		expect(t.hub.history.peek()[0]).toMatchObject({ sessionId: id, title: 'Plan a trip to Lisbon' });
		t.hub.rename(id, '  Lisbon   trip ');
		expect(t.hub.history.peek()[0]).toMatchObject({ title: 'Lisbon trip', titleBy: 'user' });
		expect((await t.hub.search('lisbon')).map((h) => h.where)).toEqual(['title']);
		const hits = await t.hub.search('TRAM 28');
		expect(hits).toHaveLength(1);
		expect(hits[0]).toMatchObject({ where: 'text' });
		expect(hits[0]!.snippet).toContain('tram 28');
		expect(await t.hub.search('')).toEqual([]);
		t.state.recorded = [{ sessionId: id, agent: 'claude', title: 'Recorded', updated: 1, file: `${id}.jsonl` }];
		t.hub.forget(id);
		expect(t.hub.history.peek()).toEqual([]);
		await t.hub.loadRecorded(c);
		expect(t.hub.history.peek()).toEqual([]);
		expect(await t.env.transcripts.get(`${t.world.device.id}:${id}`)).toBeUndefined();
	});
});
