// An agent outlives a page reload: the tab takes its own parked run back (§3.7) by
// itself, mid-turn included; without one, the conversation on screen reopens its
// agent in the background. Against the fake device with parking (tests/fake-relay.ts).
import { afterEach, describe, expect, test } from 'bun:test';
import { memoryBackend } from '../src/storage.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { AgentItem, PrefStore } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { World, chatAgent } from './fake-relay.ts';
import { page, until } from './chat-kit.ts';

let stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops) stop();
	stops = [];
});

/** One browser tab that can reload: the same local storage, session storage and transcripts each time. */
async function tab() {
	const world = await new World({ park: true }).local();
	const state = chatAgent(world);
	const kv = memoryBackend();
	await world.paired(kv);
	const store = { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts() };
	const load = (session: PrefStore = store.session) => {
		const p = page(world, kv, { ...store, session });
		stops.push(() => p.hub.stop());
		return p;
	};
	const first = load();
	await first.hub.start();
	const c = first.hub.current.peek() as ConversationImpl;
	await until(() => c.phase.peek() === 'ready', 'ready');
	return { world, state, kv, store, load, first, c };
}

/** The page goes away (its agent is parked) and comes back in the same tab. */
async function reload(t: Awaited<ReturnType<typeof tab>>, from: { hub: { stop(): void } }, session?: PrefStore) {
	await (from as any).hub.current.peek().flush();
	from.hub.stop();
	await until(() => t.world.parked.length > 0, 'parked');
	const next = t.load(session);
	await next.hub.start();
	return { next, d: next.hub.current.peek() as ConversationImpl };
}

describe('a reload keeps the agent', () => {
	test('idle: the tab takes its own parked run back by itself; the next message goes to the same run', async () => {
		const t = await tab();
		await t.c.send('remember me');
		const { d } = await reload(t, t.first);
		await until(() => t.state.resumes.length === 1 && d.phase.peek() === 'ready', 'resumed');
		expect(d.sessionId.peek()).toBe('s1');
		expect(d.items.peek().map((i) => i.kind)).toEqual(['user', 'agent']);
		expect(d.items.peek().filter((i) => i.kind === 'notice')).toEqual([]); // silently
		expect([t.state.inits.length, t.state.loads.length]).toEqual([1, 0]); // no second agent, no session/load
		await d.send('and now?');
		expect(t.state.prompts.at(-1)).toMatchObject({ sessionId: 's1' });
		expect(t.state.inits.length).toBe(1);
		expect((d.items.peek().at(-1) as AgentItem).text).toBe('You said: and now?');
	});

	test('mid-turn: the turn goes on visibly in the same message and ends; nothing doubled; Stop would work', async () => {
		const t = await tab();
		void t.c.send('!say part one\n!wait 250\n!say part two');
		await until(() => t.c.items.peek().some((i) => i.kind === 'agent'), 'streaming');
		const { d } = await reload(t, t.first);
		await until(() => t.state.resumes.length === 1, 'resumed');
		expect(d.busy.peek()).toBe(true);
		await until(() => !d.busy.peek(), 'the turn ended', 3000);
		const agents = d.items.peek().filter((i): i is AgentItem => i.kind === 'agent');
		expect(agents.map((a) => a.text)).toEqual(['part onepart two']);
		expect(t.state.inits.length).toBe(1);
		await d.send('next');
		expect(t.state.prompts.at(-1)).toMatchObject({ sessionId: 's1' });
	});

	test('mid-turn, stopped after the reload: the device is told, the page is free at once', async () => {
		const t = await tab();
		void t.c.send('!slow');
		await until(() => t.c.busy.peek());
		const { d } = await reload(t, t.first);
		await until(() => t.state.resumes.length === 1 && d.busy.peek(), 'resumed busy');
		d.cancel();
		await until(() => !d.busy.peek(), 'free');
		await until(() => t.state.cancels === 1, 'session/cancel sent');
		expect(d.items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Stopped.' });
	});

	test('a permission the agent waits for stays answerable after the reload', async () => {
		const t = await tab();
		void t.c.send('!permission');
		await until(() => t.c.waitingItem.peek()?.kind === 'permission', 'asked');
		const { d } = await reload(t, t.first);
		await until(() => t.state.resumes.length === 1 && d.phase.peek() === 'ready', 'resumed');
		const card = d.waitingItem.peek();
		expect(card?.kind).toBe('permission');
		d.answerPermission(card!.id, 'once');
		await until(() => t.state.permissionAnswers.length === 1, 'answered');
		expect(t.state.permissionAnswers[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
		await until(() => !d.busy.peek());
	});

	test('a duplicated tab (the same session storage): the first takes the run, the other reopens with session/load', async () => {
		const t = await tab();
		await t.c.send('hi');
		await t.c.flush();
		const copy = memoryPrefs();
		for (const [k, v] of (t.store.session as ReturnType<typeof memoryPrefs>).data) copy.setItem(k, v);
		t.first.hub.stop();
		await until(() => t.world.parked.length === 1);
		const one = t.load();
		const two = t.load(copy);
		await Promise.all([one.hub.start(), two.hub.start()]);
		const [a, b] = [one.hub.current.peek(), two.hub.current.peek()];
		await until(() => a.phase.peek() === 'ready' && b.phase.peek() === 'ready', 'both ready');
		expect([t.state.resumes.length, t.state.loads.length]).toEqual([1, 1]);
		expect([a.sessionId.peek(), b.sessionId.peek()]).toEqual(['s1', 's1']);
	});

	test('the run is gone (more than 5 minutes): reopened in the background; a message written meanwhile goes after', async () => {
		const t = await tab();
		await t.c.send('hi');
		await t.c.flush();
		t.first.hub.stop();
		await until(() => t.world.parked.length === 1);
		for (const run of t.world.parked.splice(0)) run.conn.run = false; // the device ended it
		const next = t.load();
		await next.hub.start();
		const d = next.hub.current.peek() as ConversationImpl;
		await until(() => d.items.peek().length === 2, 'shown');
		void d.send('meanwhile');
		await until(() => !d.busy.peek() && t.state.prompts.length === 2, 'answered');
		expect(t.state.loads.map((l) => l.sessionId)).toEqual(['s1']);
		expect(t.state.prompts.at(-1)).toMatchObject({ sessionId: 's1' });
		expect(d.items.peek().map((i) => i.kind)).toEqual(['user', 'agent', 'user', 'agent']);
		expect(d.items.peek().filter((i) => i.kind === 'notice')).toEqual([]);
	});

	test('opening a conversation from the list whose agent this page left parked: resumed, not reloaded', async () => {
		const t = await tab();
		await t.c.send('first');
		await t.c.flush();
		const other = (await t.first.hub.newConversation()) as ConversationImpl;
		await until(() => other.phase.peek() === 'ready');
		await other.send('second');
		const { next, d } = await reload(t, t.first);
		await until(() => t.state.resumes.length === 1 && d.phase.peek() === 'ready', 'this tab\'s own run back');
		expect(d.sessionId.peek()).toBe('s2');
		await next.hub.openHistory('s1');
		const opened = next.hub.current.peek() as ConversationImpl;
		await until(() => t.state.resumes.length === 2 && opened.phase.peek() === 'ready', 'the other one resumed');
		expect(opened.sessionId.peek()).toBe('s1');
		expect([t.state.inits.length, t.state.loads.length]).toEqual([2, 0]);
	});
});
