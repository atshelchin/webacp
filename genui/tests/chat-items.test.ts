// The thread (items), permission cards, every page tool (incl. ui_ask and the
// device cards) and hostile frames, against the fake device and agent.
import { describe, expect, test } from 'bun:test';
import { effect } from '../src/signal.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { Thread } from '../src/chat/thread.ts';
import { registerGuide } from '../src/core/guides.ts';
import type { DeviceItem, FormItem, Item, PermissionItem, ToolItem } from '../src/chat/types.ts';
import { until } from './chat-kit.ts';
import { chatFixture } from './chat-fixture.ts';

const { ready } = chatFixture();

const last = <K extends Item['kind']>(items: readonly Item[], kind: K) => items.filter((i) => i.kind === kind).at(-1) as Extract<Item, { kind: K }> | undefined;
const doc = (id: string, extra: Record<string, unknown> = {}) => ({
	version: 1,
	id,
	revision: 1,
	title: 'Quiz',
	state: { answer: '' },
	root: {
		id: 'root',
		type: 'column',
		children: [
			{ id: 'q', type: 'text', text: 'Two plus two?' },
			{ id: 'a', type: 'input', bind: 'answer', label: 'Answer' },
			{ id: 'go', type: 'button', text: 'Check', action: { type: 'dispatch', name: 'check', payload: { a: { bind: 'answer' } }, label: 'Checked the answer' } },
		],
	},
	...extra,
});
const tool = (name: string, args: unknown) => `!tool ${name} ${JSON.stringify(args)}`;

describe('items', () => {
	test('every published list agrees with its first waiting card, chat requirement and latest tool', () => {
		const thread = new Thread(() => 0);
		const stop = effect(() => {
			const rows = thread.items.get();
			const needsChat = (i: Item) => (i.kind === 'form' && i.values === undefined) || (i.kind === 'device' && !i.outcome);
			expect(thread.waitingItem.get()).toBe(rows.find(i => needsChat(i) || (i.kind === 'permission' && !i.answer)));
			expect(thread.needsChat.get()).toBe(rows.some(needsChat));
			expect(thread.lastTool.get()).toBe(last(rows, 'tool'));
		});
		const permission = thread.push({ kind: 'permission', rpcId: 'p', title: 'Run', options: [], expiresAt: 1 });
		const form = thread.push({ kind: 'form', documentId: 'q' });
		const device = thread.push({ kind: 'device', request: { action: 'scan' } });
		const first = thread.push({ kind: 'tool', callId: '1', title: 'Read', content: [], status: 'pending' });
		thread.push({ kind: 'tool', callId: '2', title: 'Write', content: [], status: 'pending' });
		thread.append('agent', 'A');
		thread.append('agent', 'B');
		thread.update<ToolItem>(first.id, () => ({ status: 'completed' }));
		thread.update<PermissionItem>(permission.id, () => ({ answer: 'yes' }));
		thread.set([...thread.list].reverse());
		thread.update<DeviceItem>(device.id, () => ({ outcome: 'cancelled' }));
		thread.update<FormItem>(form.id, () => ({ values: null }));
		thread.replaceWhere(i => i.kind === 'form' ? form : undefined);
		thread.set([]);
		stop();
	});

	test('a turn settles all abandoned tools together, keeping finished calls and the previous snapshot intact', async () => {
		const { c } = await ready();
		for (let i = 0; i < 40; i++) c.thread.push({ kind: 'tool', callId: String(i), title: 'Read', content: [], status: i ? 'pending' : 'completed' });
		const before = c.items.peek();
		const settled = new Set<number>();
		const stop = effect(() => {
			settled.add(c.items.get().filter((i) => i.kind === 'tool' && i.status === 'cancelled').length);
		});
		await c.send('!say done');
		stop();
		expect(c.items.peek()[0]).toBe(before[0]);
		expect(before[1]).toMatchObject({ status: 'pending' });
		expect([...settled]).toEqual([0, 39]);
	});

	test('thought, streamed text, tool with diff/terminal/text content, plan replaced in place, image, mode and config updates', async () => {
		const { c } = await ready();
		await c.send('!think pondering\n!say hello world\n!diff\n!plan\n!image\n!mode\n!config');
		const items = c.items.peek();
		expect(items.map((i) => i.kind)).toEqual(['user', 'thought', 'agent', 'tool', 'plan', 'image']);
		const thought = items[1] as any;
		expect(thought.text).toBe('pondering');
		expect(thought.ended).toBeGreaterThanOrEqual(thought.started);
		expect((items[2] as any).text).toBe('hello world');
		const t = items[3] as ToolItem;
		expect([t.title, t.status, t.toolKind]).toEqual(['Edit app.ts', 'completed', 'edit']);
		expect(t.content).toEqual([
			{ type: 'diff', path: '/p/app.ts', oldText: 'a', newText: 'b' },
			{ type: 'terminal', terminalId: 'term1' },
			{ type: 'text', text: 'done' },
		]);
		expect((items[4] as any).entries).toEqual([
			{ content: 'Read', status: 'completed' },
			{ content: 'Write', status: 'in_progress' },
		]);
		expect(items[5]).toMatchObject({ kind: 'image', src: 'data:image/png;base64,iVBORw0KGgo=', from: 'agent' });
		expect(c.modes.peek()?.current).toBe('acceptEdits');
		expect(c.configOptions.peek().find((o) => o.id === 'effort')?.currentValue).toBe('high');
	});

	test('items are immutable: a streamed chunk replaces the item object, others keep their identity', async () => {
		const { c } = await ready();
		const seen: (readonly Item[])[] = [];
		const { effect } = await import('../src/signal.ts');
		const stop = effect(() => void seen.push(c.items.get()));
		await c.send('!say abcdefghijklmnopqrstuvwxyz');
		stop();
		const withAgent = seen.filter((list) => list[1]?.kind === 'agent');
		expect(withAgent.length).toBeGreaterThan(1);
		expect(withAgent[0]![1]).not.toBe(withAgent.at(-1)![1]);
		expect(withAgent[0]![0]).toBe(withAgent.at(-1)![0]);
		expect(c.textOf(withAgent.at(-1)![1]!.id)).toBe('abcdefghijklmnopqrstuvwxyz');
	});

	test('a cancelled last tool does not keep the voice call in working mode', async () => {
		const { c } = await ready();
		c.busy.set(true);
		const tool = c.thread.push({ kind: 'tool', callId: '1', title: 'Run', toolKind: 'execute', status: 'pending', content: [] });
		expect(c.voice.working.peek()).toBe('execute');
		c.thread.update<ToolItem>(tool.id, () => ({ status: 'cancelled' }));
		expect(c.voice.working.peek()).toBe('');
		c.busy.set(false);
	});

	test('a block being written for the page is its own kind of work in a call', async () => {
		const { c } = await ready();
		c.busy.set(true);
		const tool = c.thread.push({ kind: 'tool', callId: '2', title: 'mcp__webacp__ui_render', toolKind: 'other', own: 'ui_render', status: 'in_progress', content: [] });
		expect(c.voice.working.peek()).toBe('show');
		c.thread.update<ToolItem>(tool.id, () => ({ status: 'completed' }));
		expect(c.voice.working.peek()).toBe('');
		c.busy.set(false);
	});

	test('a closed thought stays closed at time zero, with one search between bulk replacements', () => {
		let now = 0, reads = 0;
		const thread = new Thread(() => now);
		thread.push({ kind: 'thought', started: 0, text: 'thinking' });
		thread.closeThought();
		now = 42;
		thread.closeThought();
		expect(thread.list[0]).toMatchObject({ ended: 0 });
		const marker = { id: 7001, get kind() { reads++; return 'agent' as const; }, text: 'before' };
		thread.set([marker]);
		for (let i = 0; i < 100; i++) {
			thread.closeThought();
			thread.push({ kind: 'tool', callId: String(i), title: 'tool', status: 'pending', content: [] });
		}
		expect(reads).toBeLessThanOrEqual(1);
		thread.set([{ kind: 'thought', id: 7002, started: 1, text: 'again' }, marker]);
		thread.closeThought();
		expect(thread.list[0]).toMatchObject({ ended: 42 });
	});

	test('a streamed call keeps its full identity when two IDs share a long prefix', async () => {
		const { c, world } = await ready();
		const notify = (update: object) => world.conns.at(-1)!.notify('session/update', { update });
		const prefix = 'x'.repeat(200);
		for (const title of ['First', 'Second']) await notify({ sessionUpdate: 'tool_call', toolCallId: prefix + title, title, status: 'pending' });
		await notify({ sessionUpdate: 'tool_call_update', toolCallId: prefix + 'First', status: 'completed' });
		await notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
		await until(() => last(c.items.peek(), 'agent')?.text === 'ok');
		expect(c.items.peek().filter(i => i.kind === 'tool').map(i => i.status)).toEqual(['completed', 'pending']);
	});

	test('hostile frames never throw or wedge the connection', async () => {
		const { c, world } = await ready();
		const conn = world.conns.at(-1)!;
		const send = (m: unknown) => conn.send(m);
		await send({ jsonrpc: '2.0', method: 'session/update', params: null });
		await send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 5, title: {} } } });
		await send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'text/html', data: '<script>' } } } });
		await send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'plan', entries: 'x' } } });
		await send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'config_option_update', configOptions: [{ type: 'select', category: 'model' }] } } });
		await send({ jsonrpc: '2.0', method: '_webacp/permission_expired', params: { id: { a: 1 } } });
		await send({ jsonrpc: '2.0', method: '_webacp/tools/cancel', params: 7 });
		await send({ jsonrpc: '2.0', method: '_webacp/voice/transcript', params: { text: 42 } });
		await send({ jsonrpc: '2.0', method: '_auth/status_update', params: { email: 'x@y.z' } });
		await send({ jsonrpc: '2.0', method: '_webacp/agent_exited', params: { stderr: 'not a list' } });
		await send({ jsonrpc: '2.0', id: 'webacp:x', method: '_webacp/tools/call', params: { name: '__proto__', arguments: 'nope' } });
		await send({ jsonrpc: '2.0', id: 'webacp:y', method: '_webacp/tools/call', params: { name: 'ui_get', arguments: '[1,2]' } });
		await send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: { options: 'all' } });
		await send({ jsonrpc: '2.0', id: 78, method: 'fs/read_text_file', params: {} });
		await until(() => conn.received.filter((m) => m.id === 'webacp:y' || m.id === 77 || m.id === 78 || m.id === 'webacp:x').length === 4);
		const reply = (id: unknown) => conn.received.find((m) => m.id === id);
		expect(reply('webacp:x').error.code).toBe(-32601);
		expect(reply('webacp:y').result).toMatchObject({ isError: true });
		expect(reply(77).result).toEqual({ outcome: { outcome: 'cancelled' } });
		expect(reply(78).error.code).toBe(-32601);
		expect(c.items.peek().filter((i) => i.kind === 'tool' || i.kind === 'image' || i.kind === 'plan').length).toBe(1); // the empty plan only
		expect(JSON.stringify(c.items.peek())).not.toContain('x@y.z');
		await c.send('still fine');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'agent', text: 'You said: still fine' });
	});
});

describe('permissions', () => {
	test('a card the person answers; the answer goes back; 1..n options as given', async () => {
		const { c, state } = await ready();
		const turn = c.send('!permission');
		await until(() => c.waitingItem.peek()?.kind === 'permission');
		const card = c.waitingItem.peek() as PermissionItem;
		expect(card).toMatchObject({ title: 'Write notes.md', detail: '{\n  "file_path": "notes.md"\n}' });
		expect(card.options.map((o) => o.kind)).toEqual(['allow_always', 'allow_once', 'reject_once']);
		expect(card.expiresAt).toBeGreaterThan(Date.now() + 290_000);
		expect(c.indicator.peek()).toBe('waiting');
		c.answerPermission(card.id, 'once');
		await turn;
		expect(state.permissionAnswers).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }]);
		expect((c.items.peek().find((i) => i.id === card.id) as PermissionItem).answer).toBe('Allow');
		c.answerPermission(card.id, 'no'); // twice: ignored
		expect(state.permissionAnswers.length).toBe(1);
	});

	test('cancel answers every open request cancelled (ACP)', async () => {
		const { c, state } = await ready();
		const turn = c.send('!permission');
		await until(() => c.waitingItem.peek());
		c.cancel();
		await turn;
		expect(state.permissionAnswers).toEqual([{ outcome: { outcome: 'cancelled' } }]);
		expect((last(c.items.peek(), 'permission') as PermissionItem).answer).toBe('Cancelled');
	});

	test('expiry: the device answered; the card closes and a late click sends nothing', async () => {
		const { c, world } = await ready();
		const turn = c.send('!expire');
		await turn;
		const card = last(c.items.peek(), 'permission')!;
		expect(card.answer).toBe('No answer in 5 minutes: cancelled');
		const answers = () => world.conns.at(-1)!.received.filter((m) => m.result?.outcome).length;
		const before = answers();
		c.answerPermission(card.id, 'once');
		await Bun.sleep(10);
		expect(answers()).toBe(before);
	});

	test('own harmless UI tools are allowed once by the page; device tools ask the person', async () => {
		const { c, state } = await ready();
		await c.send(tool('ui_toast', { message: 'Hi' }));
		expect(state.permissionAnswers[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
		const turn = c.send(tool('device_info', {}));
		await until(() => c.waitingItem.peek()?.kind === 'permission');
		c.answerPermission(c.waitingItem.peek()!.id, 'reject');
		await turn;
		expect(state.permissionAnswers[1]).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
	});

	test('voice permissions use only the current request, never a stale card or an ambiguous option', async () => {
		const { c, world } = await ready({ version: '0.6.0' });
		const once = { optionId: 'x', kind: 'allow_once', name: 'Once' };
		const always = { optionId: 'x', kind: 'allow_always', name: 'Always' };
		const old = c.thread.push({ kind: 'permission', rpcId: 'resume', title: 'Old', options: [once], expiresAt: Date.now() + 60_000 });
		const conn = world.conns.at(-1)!;
		const result = conn.request('session/request_permission', { toolCall: { title: 'New' }, options: [always] }, 'resume');
		await conn.send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'synced' } } } });
		await until(() => last(c.items.peek(), 'agent')?.text === 'synced');
		await c.voice.converse(true);
		expect(c.thread.byId(old.id)).toMatchObject({ title: 'New', options: [always] });
		expect(c.waitingItem.peek()?.id).toBe(old.id);
		c.answerPermission(old.id, null);
		expect((await result).result).toEqual({ outcome: { outcome: 'cancelled' } });
		const ambiguous = await conn.request('session/request_permission', { options: [once, always] });
		expect(ambiguous.result).toEqual({ outcome: { outcome: 'cancelled' } });
		c.voice.stop();
	});

	test('a voice conversation allows read-only actions once automatically, never "always", edits, or commands', async () => {
		const { c, state, hub } = await ready({ version: '0.6.0' });
		await c.voice.converse(true);
		expect(hub.voiceActive.peek()).toBe(c);
		await until(() => state.warms === 1, 'speech warmed');
		await c.send('!permission read');
		expect(state.permissionAnswers).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }]);
		expect(last(c.items.peek(), 'permission')!.answer).toBe('Allow · allowed automatically (voice conversation)');
		// Destructive actions (edit, execute) stay open for explicit approval even during a voice call.
		const editTurn = c.send('!permission edit');
		await until(() => c.waitingItem.peek()?.kind === 'permission');
		expect(state.permissionAnswers).toHaveLength(1);
		const editCard = c.waitingItem.peek() as PermissionItem;
		const rejectId = editCard.options.find((o) => o.kind === 'reject_once')!.optionId;
		c.answerPermission(editCard.id, rejectId);
		await editTurn;
		expect(state.permissionAnswers[1]).toEqual({ outcome: { outcome: 'selected', optionId: rejectId } });
		c.voice.stop();
		expect(hub.voiceActive.peek()).toBeNull();
	});
});

describe('page tools', () => {
	test('ui_render adds a block, the same id replaces it; ui_patch; ui_get; errors come back as results', async () => {
		const { c, state, surfaces } = await ready();
		await c.send(tool('ui_render', { document: doc('quiz') }));
		expect(state.toolResults[0]).toMatchObject({ structuredContent: { ok: true, document: 'quiz', revision: 1 } });
		expect(last(c.items.peek(), 'ui')).toMatchObject({ documentId: 'quiz', title: 'Quiz' });
		expect(last(c.items.peek(), 'tool')!.own).toBe('ui_render');
		await c.send(tool('ui_render', { document: { ...doc('quiz'), revision: 5 } }));
		expect(c.items.peek().filter((i) => i.kind === 'ui').length).toBe(1);
		await c.send(tool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: 5, operations: [{ op: 'setState', path: 'answer', value: '4' }] } }));
		expect(state.toolResults[2]).toMatchObject({ structuredContent: { ok: true, revision: 6 } });
		await c.send(tool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: 1, operations: [] } }));
		expect(state.toolResults[3]).toMatchObject({ isError: true, structuredContent: { ok: false } });
		expect(state.toolResults[3].content[0].text).toContain('Not applied');
		await c.send(tool('ui_get', { document: 'quiz' }));
		expect(state.toolResults[4].structuredContent).toMatchObject({ revision: 6, state: { answer: '4' } });
		await c.send(tool('ui_get', { document: 'nope' }));
		expect(state.toolResults[5]).toMatchObject({ isError: true });
		await c.send(tool('ui_render', { document: { version: 1, id: 'bad' } }));
		expect(state.toolResults[6]).toMatchObject({ isError: true });
		expect(surfaces().ids()).toEqual(['quiz']);
	});

	test('the 1 MiB cap and the calls-per-second limit', async () => {
		const { c, state } = await ready();
		await c.send(tool('ui_toast', { message: 'x'.repeat(1024 * 1024) }));
		expect(state.toolResults[0].content[0].text).toContain('larger than 1 MiB');
		// The test machine may take over a second to deliver 31 messages.
		// Give all of them one timestamp, after the previous window.
		let now = c.hub.env.now() + 1000;
		c.hub.env.now = () => now;
		await c.send(Array.from({ length: 31 }, () => tool('ui_get', {})).join('\n'));
		expect(state.toolResults.at(-2).content[0].text).not.toContain('Too many page tool calls');
		expect(state.toolResults.at(-1).content[0].text).toContain('Too many page tool calls');
		now += 1000;
		await c.send(tool('ui_get', {}));
		expect(state.toolResults.at(-1).content[0].text).not.toContain('Too many page tool calls');
	});

	// Queued while busy in the page's own queue (released devices); with the `terminals` patch the
	// device queues it (chat-terminals.test.ts, "one page alone").
	test('a UI event from a block is the person\'s turn: an action item with the label, a <genui-event> prompt; queued while busy', async () => {
		const { c, state, surfaces } = await ready({ released: true });
		await c.send(tool('ui_render', { document: doc('quiz') }));
		surfaces().set('quiz', 'answer', '4');
		expect(surfaces().dispatch('quiz', 'check', { a: '4' }, 'Checked the answer')).toBe(true);
		await until(() => state.prompts.length === 2 && !c.busy.peek());
		expect(last(c.items.peek(), 'action')).toMatchObject({ label: 'Checked the answer', name: 'check', documentId: 'quiz' });
		const text = state.prompts[1]!.prompt[0].text as string;
		expect(text.split('\n')[0]).toContain('UI event');
		expect(JSON.parse(text.slice(text.indexOf('<genui-event>') + 13, -14))).toEqual({ name: 'check', document: 'quiz', revision: 1, label: 'Checked the answer', payload: { a: '4' }, state: { answer: '4' } });
		expect(surfaces().statuses).toContain('busy');
		const turn = c.send('!slow');
		await until(() => state.prompts.length === 3, 'slow prompt sent');
		surfaces().dispatch('quiz', 'check', {}, 'Again');
		expect(c.queued.peek().map((q) => q.text)).toEqual(['Again']);
		c.cancel();
		await turn;
		await until(() => state.prompts.length === 4);
	});

	test('ui_guide lists topics and returns one; set_conversation_title set / unchanged / locked', async () => {
		registerGuide('test-topic', 'A test topic', () => 'TOPIC TEXT');
		const { c, state, hub } = await ready();
		await c.send(tool('ui_guide', {}));
		expect(state.toolResults[0].structuredContent.topics).toContainEqual({ topic: 'test-topic', title: 'A test topic' });
		await c.send(tool('ui_guide', { topic: 'test-topic' }));
		expect(state.toolResults[1].content[0].text).toBe('TOPIC TEXT');
		await c.send(tool('ui_guide', { topic: 'nope' }));
		expect(state.toolResults[2].isError).toBe(true);
		await c.send(tool('set_conversation_title', { title: '  Fixing\nthe CORS error ' }));
		expect(state.toolResults[3].content[0].text).toBe('Named it "Fixing the CORS error".');
		expect(hub.history.peek()[0]).toMatchObject({ title: 'Fixing the CORS error', titleBy: 'agent' });
		await c.send(tool('set_conversation_title', { title: 'Fixing the CORS error' }));
		expect(state.toolResults[4].content[0].text).toBe('The title is already that.');
		hub.rename(c.sessionId.peek(), 'My own name');
		await c.send(tool('set_conversation_title', { title: 'Other' }));
		expect(state.toolResults[5].content[0].text).toContain('their title stays');
		expect(c.title.peek()).toBe('My own name');
	});

	test('chat.widgets false: the blocks get it, ui_guide offers neither the widget topics nor the components, the first prompt neither', async () => {
		const { c, state, surfaces } = await ready({ page: { widgets: false } });
		expect(surfaces().options.widgets).toBe(false);
		await c.send(tool('ui_guide', {}));
		const topics = state.toolResults[0].structuredContent.topics.map((t: any) => t.topic);
		expect(topics).not.toContain('widget');
		expect(topics).not.toContain('libs');
		expect(topics).toContain('icons');
		for (const topic of ['widget', 'libs', 'component:widget', 'component:model']) {
			await c.send(tool('ui_guide', { topic }));
			expect(state.toolResults.at(-1).isError).toBe(true);
			expect(state.toolResults.at(-1).content[0].text).toContain('turned off');
		}
		await c.send(tool('ui_guide', { topic: 'components' }));
		const all = state.toolResults.at(-1).content[0].text as string;
		expect(all).toContain('lumencode — ');
		expect(all).not.toMatch(/^widget — |^model — /m);
		const first = JSON.stringify(state.prompts[0]!.prompt);
		expect(first).toContain('MORE REFERENCE');
		expect(first).not.toMatch(/widget \(Sandboxed|libs \(/);
		expect(state.registered[0].instructions).not.toContain('sandboxed interactive widgets');
	});

	test('chat.widgets on (default): the topics are offered; the blocks read aloud through the conversation', async () => {
		const { c, state, surfaces } = await ready();
		expect(surfaces().options.widgets).toBeUndefined();
		expect(typeof surfaces().options.speak).toBe('function');
		await c.send(tool('ui_guide', {}));
		expect(state.toolResults[0].structuredContent.topics.map((t: any) => t.topic)).toContain('widget');
	});

	test('an inline block\'s dispatch: label and payload reach the agent (an event from no document, which says it cannot be patched); an action item', async () => {
		const { c, state, surfaces } = await ready();
		await c.send('hello');
		expect(surfaces().send('pick', { plan: 'Pro' }, undefined, 'Chose Pro')).toBe(true);
		await until(() => state.prompts.length === 2 && !c.busy.peek());
		expect(last(c.items.peek(), 'action')).toMatchObject({ label: 'Chose Pro', name: 'pick', documentId: null });
		const text = state.prompts[1]!.prompt[0].text as string;
		expect(text).toContain('cannot be patched');
		expect(JSON.parse(text.slice(text.indexOf('<genui-event>') + 13, -14))).toEqual({ name: 'pick', document: null, revision: 0, label: 'Chose Pro', payload: { plan: 'Pro' } });
	});

	// The page refuses the call itself (released devices). With the `terminals` patch the device routes
	// calls by what each page registered and answers this one without asking (chat-terminals.test.ts).
	test('a disabled tool is not registered and refused', async () => {
		const { c, hub, state } = await ready({ page: { tools: { device: false } }, released: true });
		expect(state.registered[0].tools.map((x: any) => x.name)).not.toContain('take_photo');
		expect(hub.tools.peek().find((x) => x.name === 'take_photo')?.enabled).toBe(false);
		await hub.setToolEnabled('take_photo', true);
		expect(state.registered.at(-1).tools.map((x: any) => x.name)).toContain('take_photo');
		await hub.setToolEnabled('ui_toast', false);
		const turn = c.send(tool('ui_toast', { message: 'x' }));
		await until(() => c.waitingItem.peek()); // no longer auto-allowed either
		c.answerPermission(c.waitingItem.peek()!.id, 'allow');
		await turn;
		expect(state.toolResults[0].error.code).toBe(-32601);
	});
});

describe('ui_ask', () => {
	const ask = { title: 'Your trip', message: 'Tell me **more**', fields: [{ name: 'city', type: 'text', required: true }, { name: 'days', type: 'number', min: 1 }, { name: 'extras', type: 'checkbox', options: ['Hotel', 'Car'] }, { name: 'class', type: 'radio', options: ['Economy', 'Business'] }, { name: 'ok', type: 'checkbox' }, { name: 'budget', type: 'range', min: 0, max: 10 }] };

	test('a form block; submitting answers the tool call with JSON (in the agent\'s field names), never an agent turn', async () => {
		const { c, state, surfaces } = await ready();
		const turn = c.send(tool('ui_ask', ask));
		await until(() => c.waitingItem.peek()?.kind === 'form');
		const form = c.waitingItem.peek() as FormItem;
		expect(form.documentId).toMatch(/^ask-/);
		expect(form.title).toBe('Your trip');
		expect(c.items.peek().filter((i) => i.kind === 'ui')).toEqual([]); // the form item carries the block
		const s = surfaces();
		s.set(form.documentId, 'v.f0', 'Lisbon');
		s.set(form.documentId, 'v.f1', '3');
		s.set(form.documentId, 'v.f2_1', true);
		s.set(form.documentId, 'v.f3', 'Business');
		s.set(form.documentId, 'v.f4', true);
		expect(s.dispatch(form.documentId, 'ask_submit')).toBe(false);
		await turn;
		expect(state.toolResults[0].structuredContent).toEqual({ city: 'Lisbon', days: 3, extras: ['Car'], class: 'Business', ok: true, budget: 0 });
		expect((c.items.peek().find((i) => i.id === form.id) as FormItem).values).toEqual({ city: 'Lisbon', days: 3, extras: ['Car'], class: 'Business', ok: true, budget: 0 });
		expect(state.prompts.length).toBe(1);
		const answered = s.snapshotOf(form.documentId)!;
		expect(answered.revision).toBe(2);
		expect(JSON.stringify(answered.document)).toContain('city: Lisbon');
		// The agent may not draw over it.
		await c.send(tool('ui_render', { document: doc(form.documentId) }));
		expect(state.toolResults[1].content[0].text).toContain('belong to ui_ask');
	});

	test('options: one button each; Skip dismisses', async () => {
		const { c, state, surfaces } = await ready();
		let turn = c.send(tool('ui_ask', { options: ['Red', 'Blue'] }));
		await until(() => c.waitingItem.peek());
		let id = (c.waitingItem.peek() as FormItem).documentId;
		surfaces().dispatch(id, 'ask_submit', { choice: 'Blue' });
		await turn;
		expect(state.toolResults[0].structuredContent).toEqual({ choice: 'Blue' });
		turn = c.send(tool('ui_ask', { options: ['Red', 'Blue'] }));
		await until(() => c.waitingItem.peek());
		id = (c.waitingItem.peek() as FormItem).documentId;
		surfaces().dispatch(id, 'ask_skip');
		await turn;
		expect(state.toolResults[1].content[0].text).toBe('The person skipped the question without answering.');
		await c.send(tool('ui_ask', { title: 'nothing' }));
		expect(state.toolResults[2].isError).toBe(true);
	});

	// What the agent gets is the page's answer on a released device; with the `terminals` patch the
	// device answers a cancelled call itself (chat-terminals.test.ts). The block closes either way.
	test('the agent cancels it (_webacp/tools/cancel): the block closes as skipped', async () => {
		const { c, state } = await ready({ released: true });
		await c.send(`!cancel-tool ui_ask ${JSON.stringify({ options: ['A'] })}`);
		const form = last(c.items.peek(), 'form')!;
		expect(form.values).toBeNull();
		expect(state.toolResults[0].content[0].text).toContain('skipped');
	});
});

describe('device tools', () => {
	test('immediate ones: device_info, location, clipboard, notify, speak', async () => {
		const { c, state, env } = await ready();
		const allow = async (line: string) => {
			const turn = c.send(line);
			await until(() => c.waitingItem.peek()?.kind === 'permission' || !c.busy.peek());
			if (c.waitingItem.peek()) c.answerPermission(c.waitingItem.peek()!.id, 'allow');
			await turn;
		};
		await allow(tool('device_info', {}));
		await allow(tool('get_location', { precise: true }));
		await allow(tool('clipboard_read', {}));
		await allow(tool('clipboard_write', { text: 'hi' }));
		await allow(tool('notify', { title: 'Done', body: 'All good' }));
		await allow(tool('speak', { text: 'Hello', lang: 'en-US' }));
		expect(state.toolResults.map((r) => r.structuredContent ?? r.content[0].text)).toEqual([
			{ languages: ['en'], timeZone: 'UTC' },
			{ latitude: 1, longitude: 2, precise: true },
			'clip text',
			'Copied.',
			'Notified.',
			'Speaking.',
		]);
		expect(env.notes.at(-1)).toMatchObject({ title: 'Done', body: 'All good' });
		expect(env.spoken).toContain('Hello');
	});

	/** Allows the tool's permission and waits for its card; `turn` is the running turn (not awaited here). */
	const allowThen = async (c: ConversationImpl, line: string) => {
		const turn = c.send(line);
		await until(() => c.waitingItem.peek()?.kind === 'permission');
		c.answerPermission(c.waitingItem.peek()!.id, 'allow');
		await until(() => c.waitingItem.peek()?.kind === 'device');
		return { turn };
	};

	test('camera: a card; the photo goes back shrunk; declining says so', async () => {
		const { c, state } = await ready();
		let { turn } = await allowThen(c, tool('take_photo', { facing: 'environment' }));
		let card = c.waitingItem.peek()!;
		expect(card).toMatchObject({ kind: 'device', request: { action: 'camera', facing: 'environment' } });
		await c.answerDevice(card.id, { photo: new Blob(['IMG 4000x3000']) });
		await turn;
		expect(state.toolResults[0].content[0]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: btoa('shrunk 1280 0.85') });
		expect((c.items.peek().find((i) => i.id === card.id) as any).outcome).toBe('Photo sent');
		({ turn } = await allowThen(c, tool('take_photo', {})));
		card = c.waitingItem.peek()!;
		await c.answerDevice(card.id, { decline: true });
		await turn;
		expect(state.toolResults[1]).toMatchObject({ isError: true, content: [{ text: 'The person declined: Declined.' }] });
	});

	test('pick_files: text as text, images as images, others by name and size', async () => {
		const { c, state } = await ready();
		const { turn } = await allowThen(c, tool('pick_files', { multiple: true }));
		await c.answerDevice(c.waitingItem.peek()!.id, { files: [new File(['a,b'], 'data.csv', { type: 'text/csv' }), new File(['IMG 10x10'], 'p.png', { type: 'image/png' }), new File(['zz'], 'x.bin', { type: 'application/octet-stream' })] });
		await turn;
		expect(state.toolResults[0].content.map((x: any) => x.type)).toEqual(['text', 'text', 'image', 'text']);
		expect(state.toolResults[0].content[0].text).toBe('File data.csv:\n\na,b');
		expect(state.toolResults[0].content[3].text).toBe('File x.bin: application/octet-stream, 2 bytes (not readable as text or image).');
	});

	test('open_url: only http(s), opened from the card', async () => {
		const { c, state, env } = await ready();
		const { turn } = await allowThen(c, tool('open_url', { url: 'https://example.com/a' }));
		await c.answerDevice(c.waitingItem.peek()!.id, { open: true });
		await turn;
		expect(env.opened).toEqual(['https://example.com/a']);
		const bad = c.send(tool('open_url', { url: 'javascript:alert(1)' }));
		await until(() => c.waitingItem.peek());
		c.answerPermission(c.waitingItem.peek()!.id, 'allow');
		await bad;
		expect(state.toolResults[1]).toMatchObject({ isError: true });
	});

	test('scan_code: a card; the scanner\'s text goes back; unavailable scanner → error at once', async () => {
		const { c, state, env } = await ready();
		const { turn } = await allowThen(c, tool('scan_code', { kinds: ['qr'] }));
		expect(c.waitingItem.peek()).toMatchObject({ request: { action: 'scan', kinds: ['qr'] } });
		await c.answerDevice(c.waitingItem.peek()!.id, { scan: true });
		await turn;
		expect(state.toolResults[0].structuredContent).toEqual({ kind: 'qr', text: 'hello qr' });
		env.scan.open = async () => ({ kind: 'lumen', name: 'pic.png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]) });
		const { turn: t2 } = await allowThen(c, tool('scan_code', {}));
		await c.answerDevice(c.waitingItem.peek()!.id, { scan: true });
		await t2;
		expect(state.toolResults[1].structuredContent).toEqual({ kind: 'lumen', name: 'pic.png', size: 6 });
		expect(state.toolResults[1].content[1].type).toBe('image');
		env.scan.available = () => false;
		const t3 = c.send(tool('scan_code', {}));
		await until(() => c.waitingItem.peek());
		c.answerPermission(c.waitingItem.peek()!.id, 'allow');
		await t3;
		expect(state.toolResults[2].content[0].text).toContain('cannot scan');
	});

	// As "the agent cancels it" above: the page's answer reaches the agent on a released device only.
	test('the agent cancels a device card', async () => {
		const { c, state } = await ready({ released: true });
		const turn = c.send('!cancel-tool take_photo {}');
		await until(() => c.waitingItem.peek()?.kind === 'permission');
		c.answerPermission(c.waitingItem.peek()!.id, 'allow');
		await turn;
		expect(last(c.items.peek(), 'device')!.outcome).toBe('Cancelled by the agent');
		expect(state.toolResults[0]).toMatchObject({ isError: true });
	});
});
