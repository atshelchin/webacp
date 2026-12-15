// WebACP 0.4 (docs/PROTOCOL.md §3.13 of webacp): several browsers on one agent and one
// conversation, against tests/fake-relay.ts in its 0.4 mode (`terminals`): attach with the
// record catch-up, live sync of turns, the device's queue, first answer wins, mirrored page
// tools, Stop naming the turn, detached → attach again, titles on the device. The same
// scenarios on a device before 0.4 keep today's behaviour (own agent per browser, session/load).
import { describe, expect, test } from 'bun:test';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { outline } from '../src/chat/record.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { FormItem, Item, PermissionItem } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { memoryBackend } from '../src/storage.ts';
import { page, until } from './chat-kit.ts';
import { type ChatAgentState, World, chatAgent, promptTitle } from './fake-relay.ts';
import { chatFixture } from './chat-fixture.ts';

const { stops } = chatFixture();

const tool = (name: string, args: unknown) => `!claude ${name} ${JSON.stringify(args)}`;
const normal = (items: readonly Item[]) => JSON.parse(JSON.stringify(outline(items)).replace(/"ask-\d+"/g, '"ask"'));
const quizDoc = (id: string) => ({
	version: 1,
	id,
	revision: 1,
	title: 'Quiz',
	state: { answer: '', feedback: '' },
	root: {
		id: 'root',
		type: 'card',
		children: [
			{ id: 'answer', type: 'input', bind: 'answer', label: 'Your answer' },
			{ id: 'check', type: 'button', text: 'Check', action: { type: 'dispatch', name: 'check_answer', label: 'Checked', payload: { answer: { bind: 'answer' } } } },
			{ id: 'feedback', type: 'text', text: { bind: 'feedback' } },
		],
	},
});

async function world04(o: { terminals?: boolean } = {}) {
	const world = await new World({ terminals: o.terminals ?? true, park: true }).local();
	world.changesEvery = 10;
	const state = chatAgent(world);
	return { world, state };
}

/** A browser paired with `world`'s computer: its own key, storage and transcripts, its own label. */
async function browser(world: World, label: string, o: Parameters<typeof page>[2] = {}) {
	const kv = memoryBackend();
	await world.paired(kv);
	const p = page(world, kv, { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts(), label, ...o });
	stops.push(() => p.hub.stop());
	await p.hub.start();
	const c = () => p.hub.current.peek() as ConversationImpl;
	await until(() => c().status.peek() === 'online' && !!p.hub.info.peek(), `${label} online`);
	return { ...p, kv, c };
}

/** A starts a conversation; B (another browser) opens it from its list. */
async function two(state: ChatAgentState, world: World, first = 'Hello there') {
	const a = await browser(world, 'MacBook');
	await until(() => a.c().phase.peek() === 'ready', 'A ready');
	await a.c().send(first);
	const id = a.c().sessionId.peek();
	const b = await browser(world, 'iPhone');
	await until(() => b.hub.history.peek().some((h) => h.sessionId === id), 'B lists it');
	await b.hub.openHistory(id);
	await until(() => b.c().sessionId.peek() === id && b.c().phase.peek() === 'ready', 'B attached');
	await until(() => a.c().terminals.peek().length === 2, 'A sees two browsers');
	return { a, b, id };
}

describe('0.4: two browsers on one agent', () => {
	test('B opens A\'s conversation by attaching (no second agent): the same thread; then they take turns', async () => {
		const { world, state } = await world04();
		const { a, b, id } = await two(state, world);
		expect(state.attaches.length).toBe(1);
		// One agent for the conversation (B's empty screen had one made ready, given up when it opened this one).
		expect(world.runs04.filter((r) => !r.ended).map((r) => r.terminals.length)).toEqual([2]);
		expect(state.loads.length).toBe(0);
		expect(normal(b.c().items.peek())).toEqual(normal(a.c().items.peek()));
		expect(b.c().terminals.peek().map((t) => [t.label, t.me])).toEqual([
			['MacBook', false],
			['iPhone', true],
		]);
		// B speaks: A shows it live, from iPhone.
		await b.c().send('From the phone');
		await until(() => a.c().items.peek().some((i) => i.kind === 'agent' && i.text.includes('From the phone')), 'A sees the reply');
		const fromB = a.c().items.peek().find((i) => i.kind === 'user' && i.text === 'From the phone');
		expect(fromB).toMatchObject({ from: 'iPhone' });
		await until(() => !a.c().busy.peek() && !b.c().busy.peek(), 'both idle');
		expect(normal(a.c().items.peek())).toEqual(normal(b.c().items.peek()));
		expect(state.prompts.every((p) => p.sessionId === id)).toBe(true);
	});

	test('B sends while A\'s turn runs: queued on the device, shown on both, runs after; both threads end the same', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		void a.c().send('Long one\n!wait 150\n!say done long');
		await until(() => b.c().busy.peek(), 'B sees A busy');
		const sent = b.c().send('Queued from B');
		await until(() => a.c().queued.peek().length === 1 && b.c().queued.peek().length === 1, 'queued on both');
		expect(a.c().queued.peek()[0]).toMatchObject({ text: 'Queued from B', from: 'iPhone' });
		expect(b.c().queued.peek()[0]).toMatchObject({ text: 'Queued from B' });
		expect(b.c().queued.peek()[0]!.from).toBeUndefined();
		// Not in B's thread until it runs.
		expect(b.c().items.peek().some((i) => i.kind === 'user' && i.text === 'Queued from B')).toBe(false);
		await sent;
		await until(() => !a.c().busy.peek() && !b.c().busy.peek() && !a.c().queued.peek().length, 'all done');
		const texts = (x: typeof a) => x.c().items.peek().filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text);
		expect(texts(a)).toEqual(['Hello there', 'Long one\n!wait 150\n!say done long', 'Queued from B']);
		expect(normal(a.c().items.peek())).toEqual(normal(b.c().items.peek()));
		expect(state.prompts.length).toBe(3);
	});
});

describe('0.4: sending while another browser\'s reply streams', () => {
	test('B\'s queued message does not split the reply it was written during', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		void a.c().send('!say first half of the reply \n!wait 150\n!say and the second half.');
		await until(() => b.c().items.peek().some((i) => i.kind === 'agent' && i.text.includes('first half')), 'B streams');
		const sent = b.c().send('meanwhile');
		await sent;
		await until(() => !a.c().busy.peek() && !b.c().busy.peek());
		const replies = (x: typeof a) => x.c().items.peek().filter((i) => i.kind === 'agent').map((i) => (i as { text: string }).text);
		expect(replies(b)).toEqual(replies(a));
		expect(replies(b).some((t) => t.includes('first half of the reply and the second half.'))).toBe(true);
		expect(normal(a.c().items.peek())).toEqual(normal(b.c().items.peek()));
	});
});

describe('0.4: catch-up, requests, page tools', () => {
	test('attaching mid-turn: nothing missing, nothing twice; the end equals the originator\'s thread', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready');
		await a.c().send('first');
		const id = a.c().sessionId.peek();
		void a.c().send(['second', '!think pondering', '!say part one of the answer ', '!wait 120', '!say and part two.', tool('ui_render', { document: quizDoc('quiz') }), '!say after the block'].join('\n'));
		await until(() => a.c().items.peek().some((i) => i.kind === 'agent' && i.text.includes('part one')), 'A mid-turn');
		const b = await browser(world, 'iPhone');
		await until(() => b.hub.history.peek().some((h) => h.sessionId === id));
		await b.hub.openHistory(id);
		await until(() => b.c().phase.peek() === 'ready' && b.c().busy.peek(), 'B attached mid-turn');
		await until(() => !a.c().busy.peek() && !b.c().busy.peek(), 'turn over on both');
		expect(normal(b.c().items.peek())).toEqual(normal(a.c().items.peek()));
		const agentTexts = b.c().items.peek().filter((i) => i.kind === 'agent').map((i) => (i as { text: string }).text);
		expect(agentTexts.join('|')).toContain('part one of the answer and part two.');
		expect(b.surfaces().snapshotOf('quiz')?.revision).toBe(a.surfaces().snapshotOf('quiz')?.revision);
		expect(state.attaches.length).toBe(1);
	});

	test('a permission asked during A\'s turn: on both; B answers; A\'s card closes "in iPhone"; the agent got B\'s answer', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		void a.c().send('!permission');
		const waiting = (x: typeof a) => x.c().items.peek().find((i): i is PermissionItem => i.kind === 'permission' && !i.answer);
		await until(() => waiting(a) && waiting(b), 'card on both');
		b.c().answerPermission(waiting(b)!.id, 'once');
		await until(() => !a.c().busy.peek() && !b.c().busy.peek());
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
		const onA = a.c().items.peek().find((i): i is PermissionItem => i.kind === 'permission')!;
		expect(onA.answer).toBe('Allow · in iPhone');
		expect(normal(a.c().items.peek())).toEqual(normal(b.c().items.peek()));
	});

	test('attaching while a permission waits: the open request comes with the catch-up; answered there', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready');
		await a.c().send('hi');
		const id = a.c().sessionId.peek();
		void a.c().send('!permission');
		await until(() => a.c().waitingItem.peek()?.kind === 'permission');
		const b = await browser(world, 'iPhone');
		await until(() => b.hub.history.peek().some((h) => h.sessionId === id));
		await b.hub.openHistory(id);
		await until(() => b.c().waitingItem.peek()?.kind === 'permission', 'B has the card');
		b.c().answerPermission(b.c().waitingItem.peek()!.id, 'no');
		await until(() => !a.c().busy.peek());
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
		expect((a.c().items.peek().find((i) => i.kind === 'permission') as PermissionItem).answer).toBe('Reject · in iPhone');
	});

	test('a question (ui_ask, "x-webacp-person") shows on both and is answered on B; A shows B\'s answer', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		expect(state.registered.at(-1).tools.find((t: any) => t.name === 'ui_ask').inputSchema['x-webacp-person']).toBe(true);
		void a.c().send(tool('ui_ask', { title: 'Ready?', options: ['Yes', 'Later'] }));
		const open = (x: typeof a) => x.c().items.peek().find((i): i is FormItem => i.kind === 'form' && i.values === undefined);
		await until(() => open(a) && open(b), 'question on both');
		b.surfaces().dispatch(open(b)!.documentId, 'ask_submit', { choice: 'Later' });
		await until(() => !a.c().busy.peek() && !b.c().busy.peek());
		expect(state.toolResults.at(-1)).toMatchObject({ structuredContent: { choice: 'Later' } });
		const formA = a.c().items.peek().find((i): i is FormItem => i.kind === 'form')!;
		await until(() => (a.c().items.peek().find((i) => i.id === formA.id) as FormItem).values?.choice === 'Later', 'A shows the answer');
		expect(normal(a.c().items.peek())).toEqual(normal(b.c().items.peek()));
	});

	test('mirrored ui_render / ui_patch keep the same revision; B submits the block; the patch applies on both', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		await a.c().send(tool('ui_render', { document: quizDoc('quiz') }));
		await until(() => !!b.surfaces().snapshotOf('quiz'), 'B mirrored the render');
		b.surfaces().set('quiz', 'answer', 'from the phone');
		expect(b.surfaces().dispatch('quiz', 'check_answer', { answer: 'from the phone' }, 'Checked')).toBe(true);
		await until(() => a.c().items.peek().some((i) => i.kind === 'action' && i.from === 'iPhone'), 'A shows B\'s action');
		await until(() => !a.c().busy.peek() && !b.c().busy.peek());
		const rev = a.surfaces().snapshotOf('quiz')!.revision;
		// B drives the next turn (its prompt): the patch runs on B, A mirrors it.
		await b.c().send(tool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: rev, operations: [{ op: 'setState', path: 'feedback', value: 'Well done' }] } }));
		await until(() => a.surfaces().snapshotOf('quiz')?.state.feedback === 'Well done', 'A mirrored the patch');
		expect(a.surfaces().snapshotOf('quiz')!.revision).toBe(b.surfaces().snapshotOf('quiz')!.revision);
		// A later patch from A's turn fits both.
		await a.c().send(tool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: rev + 1, operations: [{ op: 'setState', path: 'feedback', value: 'Again' }] } }));
		await until(() => b.surfaces().snapshotOf('quiz')?.state.feedback === 'Again');
		expect(a.surfaces().snapshotOf('quiz')!.revision).toBe(rev + 2);
		expect(b.surfaces().snapshotOf('quiz')!.revision).toBe(rev + 2);
		// What B typed and sent is A's too (the event's state); unsent input stays local.
		expect(a.surfaces().snapshotOf('quiz')!.state.answer).toBe('from the phone');
		b.surfaces().set('quiz', 'answer', 'not sent');
		expect(a.surfaces().snapshotOf('quiz')!.state.answer).toBe('from the phone');
	});

	test('a refused ui_render is not mirrored', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		// An id of a question's block: refused by the page (the result says so), so nothing to mirror.
		await a.c().send(tool('ui_render', { document: quizDoc('ask-1') }));
		await until(() => !b.c().busy.peek());
		expect(state.toolResults.at(-1)).toMatchObject({ isError: true });
		expect(b.surfaces().snapshotOf('ask-1')).toBeNull();
		expect(a.surfaces().snapshotOf('ask-1')).toBeNull();
	});
});

describe('0.4: the queue, Stop, leaving', () => {
	test('send now and remove from the other browser; a removed prompt is no error and never shows', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		void a.c().send('!slow');
		await until(() => b.c().busy.peek());
		const first = a.c().send('queued one');
		const second = a.c().send('queued two');
		await until(() => b.c().queued.peek().length === 2, 'B sees both');
		b.c().unqueue(b.c().queued.peek()[0]!.id); // "queued one", taken back from B
		await until(() => a.c().queued.peek().length === 1);
		await first;
		expect(a.c().items.peek().some((i) => i.kind === 'notice' && i.tone === 'error')).toBe(false);
		b.c().sendNow(b.c().queued.peek()[0]!.id); // stops A's turn, runs "queued two"
		await second;
		await until(() => !a.c().busy.peek() && !b.c().busy.peek());
		const texts = a.c().items.peek().filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text);
		expect(texts).toEqual(['Hello there', '!slow', 'queued two']);
		expect(state.prompts.map((p) => p.prompt.at(-1)?.text ?? p.prompt[0]?.text)).not.toContain('queued one');
		expect(normal(a.c().items.peek())).toEqual(normal(b.c().items.peek()));
	});

	test('Stop on B names the turn: it stops A\'s turn; a late Stop does not stop the next one', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		void a.c().send('!slow');
		await until(() => b.c().busy.peek());
		b.c().cancel();
		await until(() => !a.c().busy.peek() && !b.c().busy.peek());
		expect(a.c().items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Stopped.' });
		expect(b.c().items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Stopped.' });
		const cancel = world.conns.flatMap((c) => c.received).filter((m) => m.method === 'session/cancel').at(-1);
		expect(typeof cancel?.params?._meta?.webacp?.turn === 'number' || cancel?.params?._meta === undefined).toBe(true);
		// A late cancel naming that turn: the device drops it.
		const before = state.cancels;
		b.c().connection!.notify('session/cancel', { sessionId: b.c().sessionId.peek(), _meta: { webacp: { turn: 1 } } });
		void a.c().send('!slow');
		await until(() => b.c().busy.peek());
		await Bun.sleep(30);
		expect(state.cancels).toBe(before);
		a.c().cancel();
		await until(() => !a.c().busy.peek());
	});

	test('the driver leaves mid-turn: the turn goes on for B, which sees it end', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		void a.c().send('!wait 80\n!say finished without A');
		await until(() => b.c().busy.peek());
		a.hub.stop();
		await until(() => b.c().items.peek().some((i) => i.kind === 'agent' && i.text.includes('finished without A')), 'B sees the end');
		await until(() => !b.c().busy.peek());
		await until(() => b.c().terminals.peek().length === 1);
		await b.c().send('B goes on');
		await until(() => b.c().items.peek().some((i) => i.kind === 'agent' && i.text.includes('B goes on')));
	});

	test('catch-up refreshes a tool even when the old card had the same title, status and content length', async () => {
		const { world, state } = await world04();
		const { b } = await two(state, world, tool('ui_toast', { message: 'New' }));
		const current = () => b.c().items.peek().find(i => i.kind === 'tool');
		const row = current()!;
		expect(row.rawInput).toEqual({ message: 'New' });
		b.c().thread.update<typeof row>(row.id, () => ({ rawInput: { message: 'Old' } }));
		const conn = world.conns.find(c => c.attached && c.label === 'iPhone')!;
		conn.live!.detach(conn);
		await until(() => state.attaches.length === 2 && b.c().phase.peek() === 'ready', 'attached again');
		expect(current()?.rawInput).toEqual({ message: 'New' });
	});

	test('detached (fell behind): B attaches again by itself and keeps the thread', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		const conn = world.conns.find((c) => c.attached && c.label === 'iPhone')!;
		conn.live!.detach(conn);
		await until(() => state.attaches.length === 2 && b.c().phase.peek() === 'ready', 'attached again');
		await a.c().send('after the detach');
		await until(() => b.c().items.peek().some((i) => i.kind === 'agent' && i.text.includes('after the detach')));
		expect(normal(a.c().items.peek())).toEqual(normal(b.c().items.peek()));
	});

	test('reload mid-turn (a new page, same tab): it attaches again, the shown items keep their identity', async () => {
		const { world, state } = await world04();
		const prefs = memoryPrefs();
		const session = memoryPrefs();
		const transcripts = memoryTranscripts();
		const kv = memoryBackend();
		await world.paired(kv);
		const first = page(world, kv, { prefs, session, transcripts, label: 'MacBook' });
		await first.hub.start();
		const c1 = first.hub.current.peek() as ConversationImpl;
		await until(() => c1.phase.peek() === 'ready');
		await c1.send('one');
		void c1.send('!say streaming…\n!wait 150\n!say the rest');
		await until(() => c1.items.peek().some((i) => i.kind === 'agent' && i.text.includes('streaming')));
		await c1.flush();
		first.hub.stop();
		const again = page(world, kv, { prefs, session, transcripts, label: 'MacBook' });
		stops.push(() => again.hub.stop());
		await again.hub.start();
		const c2 = again.hub.current.peek() as ConversationImpl;
		const shown = c2.items.peek()[0];
		await until(() => c2.phase.peek() === 'ready' && state.attaches.length === 1, 'attached after the reload');
		expect(c2.items.peek()[0]).toBe(shown!); // same object: nothing redrawn
		await until(() => c2.items.peek().some((i) => i.kind === 'agent' && i.text.includes('the rest')), 'the turn continues');
		await until(() => !c2.busy.peek());
		expect(state.inits.length).toBe(1);
		expect(state.loads.length).toBe(0);
	});
});

// What tests/chat.test.ts and chat-items.test.ts pin to a released device (`released: true`), here as
// the patch does it for one page alone: the queue is the device's, page tool calls are routed and
// cancelled by the device.
describe('0.4: one page alone', () => {
	const userTexts = (items: readonly Item[]) => items.filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text);

	test('messages while busy queue on the device (shown, not merged); Stop ends the turn; each then runs as its own turn, and send settles when it has', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready', 'ready');
		const slow = a.c().send('!slow');
		await until(() => a.c().busy.peek());
		let settled = 0;
		const second = a.c().send('second').then(() => settled++);
		const third = a.c().send('third').then(() => settled++);
		await until(() => a.c().queued.peek().length === 2, 'queued on the device');
		expect(a.c().queued.peek().map((q) => [q.text, !!q.remote])).toEqual([
			['second', true],
			['third', true],
		]);
		expect(settled).toBe(0); // its turn has not run
		a.c().cancel();
		await Promise.all([slow, second, third]);
		expect(state.prompts.map((p) => p.prompt.filter((b: any) => b.type === 'text' && !String(b.text).startsWith('<genui-guide>')).map((b: any) => b.text))).toEqual([['!slow'], ['second'], ['third']]);
		expect(userTexts(a.c().items.peek())).toEqual(['!slow', 'second', 'third']);
		expect(a.c().items.peek().filter((i) => i.kind === 'notice').map((i: any) => i.text)).toEqual(['Stopped.']);
	});

	test('a UI event while busy queues on the device and runs after the turn', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready', 'ready');
		await a.c().send(tool('ui_render', { document: quizDoc('quiz') }));
		const slow = a.c().send('!slow');
		await until(() => a.c().busy.peek());
		expect(a.surfaces().dispatch('quiz', 'check', {}, 'Again')).toBe(true);
		await until(() => a.c().queued.peek().length === 1, 'the event queued on the device');
		expect(a.c().queued.peek()[0]!.remote).toBeTruthy();
		a.c().cancel();
		await slow;
		await until(() => !a.c().busy.peek() && !a.c().queued.peek().length && JSON.stringify(state.prompts.at(-1)).includes('<genui-event>'), 'the event ran');
	});

	test('page tools: a tool the page did not register never reaches it (the device answers); a call the agent cancels is answered by the device, the block and the card close', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook', { tools: { device: false } });
		await until(() => a.c().phase.peek() === 'ready', 'ready');
		const photo = a.c().send(`!tool take_photo {}`);
		await until(() => a.c().waitingItem.peek()?.kind === 'permission');
		a.c().answerPermission(a.c().waitingItem.peek()!.id, 'allow');
		await photo;
		expect(state.toolResults.at(-1)).toMatchObject({ error: { code: -32603 } });
		expect(a.c().items.peek().some((i) => i.kind === 'device')).toBe(false);
		await a.c().send(`!cancel-tool ui_ask ${JSON.stringify({ options: ['A'] })}`);
		const form = a.c().items.peek().filter((i) => i.kind === 'form').at(-1) as FormItem;
		expect(form.values).toBeNull();
		expect(state.toolResults.at(-1)).toMatchObject({ error: { message: 'cancelled by the agent' } });
	});
});

// What the port of the patch to 0.9.0 does that the page had missed (webacp docs/notes/README.md §6).
describe('0.4 on 0.9.0: encryption, loading, resume labels, failed turns, voice', () => {
	const attachAsks = (world: World) => world.conns.reduce((n, x) => n + x.sent('_webacp/attach').length, 0);
	const errors = (items: readonly Item[]) => items.filter((i) => i.kind === 'notice' && i.tone === 'error');

	test('-32004 (an unencrypted page, an agent an encrypted page has been on): no agent to attach to, so its own reopens it; no error', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready', 'A ready');
		await a.c().send('Hello there');
		const id = a.c().sessionId.peek();
		// A device that answers -32004 to the attach (an older one, or one taking pages in the clear).
		world.runs04.find((r) => r.sessions.includes(id))!.refusesAttach = true;
		const b = await browser(world, 'iPhone');
		await until(() => b.hub.history.peek().some((h) => h.sessionId === id), 'B lists it');
		await b.hub.openHistory(id);
		await until(() => b.c().items.peek().some((i) => i.kind === 'user'), 'B shows it from the record');
		expect(attachAsks(world)).toBe(1);
		expect(state.attaches).toHaveLength(0);
		await b.c().send('from B');
		expect(state.loads.map((l) => l.sessionId)).toContain(id);
		expect(b.c().sessionId.peek()).toBe(id);
		expect(errors(b.c().items.peek())).toEqual([]);
		// Asked once more before reopening (as for any "no agent"), never in a loop.
		const asked = attachAsks(world);
		expect(asked).toBeLessThanOrEqual(2);
		await b.c().send('again from B');
		expect(attachAsks(world)).toBe(asked);
	});

	test('-32001 "being loaded": the page asks again a moment later and attaches', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready', 'A ready');
		await a.c().send('Hello there');
		const id = a.c().sessionId.peek();
		const run = world.runs04.find((r) => r.sessions.includes(id))!;
		run.loading.add(id);
		setTimeout(() => run.loading.delete(id), 500);
		const b = await browser(world, 'iPhone');
		await until(() => b.hub.history.peek().some((h) => h.sessionId === id), 'B lists it');
		await b.hub.openHistory(id);
		await until(() => b.c().sessionId.peek() === id && b.c().phase.peek() === 'ready', 'B attached', 6000);
		expect(attachAsks(world)).toBeGreaterThanOrEqual(2);
		expect(state.attaches).toHaveLength(1);
		expect(errors(b.c().items.peek())).toEqual([]);
	});

	test('picking up the parked agent (_webacp/resume) sends the page\'s label, as attach does', async () => {
		const { world, state } = await world04();
		const kv = memoryBackend();
		await world.paired(kv);
		const open = async () => {
			const p = page(world, kv, { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts(), label: 'MacBook' });
			stops.push(() => p.hub.stop());
			await p.hub.start();
			return p;
		};
		const first = await open();
		const c1 = first.hub.current.peek() as ConversationImpl;
		await until(() => c1.phase.peek() === 'ready', 'ready');
		await c1.send('Hello there');
		first.hub.stop();
		await until(() => world.runs04.some((r) => r.parkedSince > 0), 'parked');
		const again = await open();
		const c2 = again.hub.current.peek() as ConversationImpl;
		await until(() => !!again.hub.info.peek()?.parked.length, 'listed as parked');
		await c2.resume(again.hub.info.peek()!.parked[0]!);
		expect(state.resumes.at(-1)).toMatchObject({ label: 'MacBook' });
		expect(world.conns.find((x) => x.attached && !x.gone)?.label).toBe('MacBook');
	});

	test('a turn that failed in another browser (turn_ended.error) is said here as a failed turn of its own', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		await a.c().send('!fail The model is overloaded');
		expect(errors(a.c().items.peek()).map((i: any) => i.text)).toEqual(['The model is overloaded']);
		await until(() => errors(b.c().items.peek()).length === 1, 'said on B');
		expect(errors(b.c().items.peek()).map((i: any) => i.text)).toEqual(['The model is overloaded']);
		expect(b.c().busy.peek()).toBe(false);
	});

	test('a voice message the device saved for the agent shows on the other browser as a voice row ("the agent transcribes this"), never as the device\'s note', async () => {
		const { world, state } = await world04();
		const { a, b } = await two(state, world);
		await a.c().send('', { recording: { data: 'UklGRg==', mime: 'audio/wav', seconds: 2, url: 'blob:x' } });
		expect(state.voiceFiles).toHaveLength(1);
		await until(() => b.c().items.peek().filter((i) => i.kind === 'user').length === 2, 'mirrored');
		const row = b.c().items.peek().filter((i) => i.kind === 'user').at(-1) as Extract<Item, { kind: 'user' }>;
		expect(row).toMatchObject({ text: '', heard: 'agent' });
		// (The scripted agent echoes what it got; that is the agent's text, not the person's.)
		expect(JSON.stringify(b.c().items.peek().filter((i) => i.kind === 'user'))).not.toContain('instead of typing');
	});

	test('the context mark: the device titles a conversation by the person\'s words, never a block the page marked, and the agent gets the blocks without the mark', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready', 'ready');
		await a.c().send('Plan my week');
		const recorder = world.recorder!;
		expect(recorder.marks).toBe(true);
		const marked = { params: { prompt: [{ type: 'text', text: '<genui-guide>\nGenUI Protocol v1', _meta: { webacp: { context: true } } }, { type: 'text', text: 'Plan my week' }] } };
		expect(promptTitle(marked, true)).toBe('Plan my week');
		expect(promptTitle(marked)).toStartWith('<genui-guide>'); // a released device titles by the first block
		const id = a.c().sessionId.peek();
		expect(JSON.stringify(recorder.files.get(id))).toContain('"context":true'); // the record keeps the mark
		expect(JSON.stringify(state.seen.at(-1)!.prompt)).not.toContain('"context":true'); // the agent never sees it
		expect(state.seen.at(-1)!.prompt.some((b: any) => String(b.text).startsWith('<genui-guide>'))).toBe(true);
	});

});

describe('0.4: titles on the device, the list', () => {
	test('a rename in A is written to the device and shows in B (conversations/changed, no polling)', async () => {
		const { world, state } = await world04();
		const { a, b, id } = await two(state, world);
		a.hub.rename(id, 'Weekly plan');
		await until(() => state.renames.length === 1);
		expect(state.renames[0]).toEqual({ sessionId: id, title: 'Weekly plan', by: 'person' });
		await until(() => b.hub.history.peek().find((h) => h.sessionId === id)?.title === 'Weekly plan', 'B has it');
		expect(b.hub.history.peek().find((h) => h.sessionId === id)?.titleBy).toBe('user');
		// The agent's title does not replace the person's (the device keeps it).
		await b.c().send(tool('set_conversation_title', { title: 'Agent name' }));
		await until(() => !b.c().busy.peek());
		expect(world.recorder!.list().find((e: any) => e.sessionId === id)).toMatchObject({ title: 'Weekly plan', titleBy: 'person' });
	});

	test('the agent\'s title goes to the device as the agent\'s; another browser takes it from the list, no record read', async () => {
		const { world, state } = await world04();
		const { a, b, id } = await two(state, world);
		await a.c().send(tool('set_conversation_title', { title: 'German drill' }));
		await until(() => state.renames.some((r) => r.by === 'agent'));
		await until(() => b.hub.history.peek().find((h) => h.sessionId === id)?.title === 'German drill');
		expect(b.hub.history.peek().find((h) => h.sessionId === id)?.titleBy).toBe('agent');
	});
});

describe('0.4: a legacy title from injected text', () => {
	test('read from the record once, then written back to the device (as the agent\'s) so every browser has it', async () => {
		const { world, state } = await world04();
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready');
		await a.c().send('Plan my week');
		const id = a.c().sessionId.peek();
		// As pages before the person's words came first left it: the device's title is the guide.
		world.recorder!.index.find((e) => e.sessionId === id)!.title = '<genui-guide>You draw interfaces…';
		const b = await browser(world, 'iPhone');
		await until(() => b.hub.history.peek().find((h) => h.sessionId === id)?.title === 'Plan my week', 'B fixed it from the record');
		await until(() => state.renames.some((r) => r.sessionId === id), 'written back');
		expect(state.renames.find((r) => r.sessionId === id)).toEqual({ sessionId: id, title: 'Plan my week', by: 'agent' });
		expect(world.recorder!.list().find((e: any) => e.sessionId === id)).toMatchObject({ title: 'Plan my week', titleBy: 'agent' });
		// A title the list carries is not read from the record again.
		const reads = () => world.conns.flatMap((c) => c.received).filter((m) => m.method === '_webacp/conversations/read').length;
		const before = reads();
		await b.hub.loadRecorded(b.c());
		expect(reads()).toBe(before);
	});
});

test('a delayed rename probe is shared and the latest edit reaches capable devices', async () => {
	for (const terminals of [false, true]) {
		const { world } = await world04({ terminals });
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready');
		await a.c().send('before');
		const id = a.c().sessionId.peek();
		const wait = Promise.withResolvers<void>();
		const requests: string[] = [];
		world.handlers['_webacp/conversations/rename'] = async ({ title }) => {
			requests.push(title);
			await wait.promise;
			if (!terminals) throw { code: -32601, message: 'unsupported' };
			return { title, titleBy: 'person' };
		};
		const now = Date.now() + 500;
		a.hub.env.now = () => now;
		a.hub.rename(id, 'Z');
		await until(() => requests.length === 1);
		a.hub.rename(id, 'A');
		const barrier = () => a.c().connection!.request('_webacp/info');
		// The first request cannot answer until after the second edit.
		wait.resolve();
		await barrier();
		await barrier();
		if (terminals) await until(() => requests.length >= 2);
		expect(requests).toEqual(terminals ? ['Z', 'A'] : ['Z']);
		expect(a.hub.history.peek().find((e) => e.sessionId === id)?.title).toBe('A');
	}
});

describe('a device before 0.4 (no features): today\'s behaviour', () => {
	test('B opening A\'s conversation reopens it with its own agent (session/load); nothing of 0.4 is sent', async () => {
		const { world, state } = await world04({ terminals: false });
		const a = await browser(world, 'MacBook');
		await until(() => a.c().phase.peek() === 'ready');
		await a.c().send('hi there');
		const id = a.c().sessionId.peek();
		const b = await browser(world, 'iPhone');
		await until(() => b.hub.history.peek().some((h) => h.sessionId === id));
		await b.hub.openHistory(id);
		await until(() => b.c().items.peek().length > 1, 'B shows the record');
		await until(() => state.loads.length === 1 && b.c().phase.peek() === 'ready', 'B reopened its own agent');
		const sent = world.conns.flatMap((c) => c.received).map((m) => m.method);
		expect(sent).not.toContain('_webacp/attach');
		expect(sent).not.toContain('_webacp/conversations/rename');
		expect(state.registered.at(-1).tools.find((t: any) => t.name === 'ui_ask').inputSchema['x-webacp-person']).toBeUndefined();
		// Tried once: -32601, remembered, never again.
		const renames = () => world.conns.flatMap((c) => c.received).filter((m) => m.method === '_webacp/conversations/rename').length;
		a.hub.rename(id, 'Renamed');
		await until(() => renames() === 1);
		a.hub.rename(id, 'Renamed again');
		await Bun.sleep(20);
		expect(renames()).toBe(1);
		expect(a.hub.history.peek().find((h) => h.sessionId === id)?.title).toBe('Renamed again');
		// Busy: the page's own queue, as before.
		void a.c().send('!slow');
		await until(() => a.c().busy.peek());
		void a.c().send('waits here');
		expect(a.c().queued.peek()).toMatchObject([{ text: 'waits here' }]);
		expect(a.c().queued.peek()[0]!.remote).toBeUndefined();
		a.c().cancel();
		await until(() => !a.c().busy.peek() && !a.c().queued.peek().length);
	});
});
