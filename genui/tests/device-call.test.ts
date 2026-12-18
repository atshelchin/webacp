// A voice call on the computer (webacp docs/notes/voice-call.md), the conversation's side: the call
// starts in the conversation's session (made first if need be), the guide goes with its first
// turn, the person's words the computer heard show as theirs, the reply streams as any reply,
// and the turn ends when the computer says so; the page reads nothing aloud itself.
import { describe, expect, test } from 'bun:test';
import { fakeMic, until } from './chat-kit.ts';
import { chatFixture } from './chat-fixture.ts';

const { ready } = chatFixture('online');

async function withMic() {
	const t = await ready({ calls: true, page: { timing: { backoff: () => 60_000 } } });
	const mics: ReturnType<typeof fakeMic>[] = [];
	let closed = 0;
	t.c.env.openMic = async () => {
		const mic = fakeMic();
		mics.push(mic);
		return mic;
	};
	t.c.env.callPlayer = async () => ({
		busy: false, play() {}, playing: () => null, duck() {}, flush() {}, close() { closed++; },
	});
	return { ...t, mics, closed: () => closed };
}

describe('a voice call on the computer: the conversation', () => {
	test('switching computers drops an unfinished voice message before it can reach the next computer', async () => {
		const mic = fakeMic();
		const { c, hub, world, state } = await ready({ second: true, page: { mic: () => mic } });
		await c.voice.record();
		expect(c.voice.message.peek()).not.toBeNull();
		await hub.selectDevice(world.devices[1]!.id);
		await until(() => hub.info.peek()?.name === 'second-pc');
		expect(mic.closed).toBe(true);
		expect(c.voice.message.peek()).toBeNull();
		await c.voice.finish();
		expect(state.prompts).toHaveLength(0);
	});

	test('opening history in an empty conversation drops its pending microphone request', async () => {
		const { c, hub, state } = await ready();
		state.records.set('old', [{ t: 1, from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'Hello' }] } } }]);
		const mic = fakeMic();
		let grant!: () => void;
		c.env.openMic = () => new Promise((resolve) => grant = () => resolve(mic));
		const starting = c.voice.record();
		await hub.openHistory({ sessionId: 'old', agent: 'claude', agentName: 'Claude Code', cwd: '/w', title: 'Old', updated: 1, record: 'old.jsonl' });
		grant();
		await starting;
		expect(c.conversationId.peek()).toBe('old');
		expect(mic.closed).toBe(true);
		expect(c.voice.message.peek()).toBeNull();
	});

	test('reset during voice message conversion drops the pending recording', async () => {
		const mic = fakeMic();
		const { c, state } = await ready({ page: { mic: () => mic } });
		const recorder = mic.record();
		let release!: () => void;
		mic.record = () => ({
			...recorder,
			finish: () => new Promise((resolve) => release = () => resolve({ data: 'UklGRg==', mime: 'audio/wav', seconds: 1, url: 'blob:old' })),
		});
		await c.voice.record();
		const sending = c.voice.finish();
		expect(c.voice.message.peek()?.preparing).toBe(true);
		await c.reset();
		expect(mic.closed).toBe(true);
		expect(c.voice.message.peek()).toBeNull();
		release();
		await sending;
		expect(state.prompts).toHaveLength(0);
	});

	test('a pending read-only permission stays unanswered while the microphone opens or is denied', async () => {
		const { c, state } = await ready({ version: '0.6.0' });
		const turn = c.send('!permission read');
		await until(() => c.waitingItem.peek()?.kind === 'permission');
		let deny!: () => void;
		c.env.openMic = () => new Promise((_, reject) => deny = () => reject(new Error('Permission denied')));
		const start = c.voice.converse(true);
		await until(() => !!deny);
		expect(c.voiceMode).toBe(false);
		deny();
		await start;
		expect(c.voiceMode).toBe(false);
		expect(c.voice.conversation.peek()).toMatchObject({ phase: 'error', problem: 'Permission denied' });
		expect(state.permissionAnswers).toEqual([]);
		c.env.openMic = async () => fakeMic();
		await c.voice.converse(true);
		await turn;
		expect(state.permissionAnswers).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }]);
	});

	test('ending during session preparation never starts the cancelled call', async () => {
		const { c, state, world } = await withMic();
		const create = world.handlers['session/new']!;
		let resume!: () => void;
		world.handlers['session/new'] = async (...args) => {
			await new Promise<void>((resolve) => resume = resolve);
			return create(...args);
		};
		const start = c.voice.converse(true);
		await until(() => !!resume);
		await c.voice.converse(false);
		resume();
		await start;
		expect(state.voiceCalls).toEqual([]);
	});

	test('ending during call startup hangs up once and preserves the guide for a retry', async () => {
		const { c, state, world } = await withMic();
		const begin = world.handlers['_webacp/voice/call']!;
		let resume!: () => void;
		world.handlers['_webacp/voice/call'] = async (...args) => {
			const result = begin(...args);
			await new Promise<void>((resolve) => resume = resolve);
			return result;
		};
		const start = c.voice.converse(true);
		await until(() => !!resume);
		await c.voice.converse(false);
		world.handlers['_webacp/voice/call'] = begin;
		await c.voice.converse(true);
		resume();
		await start;
		const sent = world.conns.at(-1)!.received.map((r) => r.method).filter((m) => m?.startsWith('_webacp/voice/'));
		expect(sent).toEqual(['_webacp/voice/call', '_webacp/voice/hangup', '_webacp/voice/call', '_webacp/voice/next']);
		expect(state.voiceCalls[2]?.params.prompt).toBeDefined();
		expect(c.voice.conversation.peek()?.phase).toBe('listening');
	});

	test('the computer lowering its reading (someone may be talking over it) shows at once; its release clears it', async () => {
		const { c, world } = await withMic();
		await c.voice.converse(true);
		const conn = world.conns.at(-1)!;
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/barge', params: { action: 'duck' } });
		await until(() => c.voice.conversation.peek()?.ducked === true, 'ducked');
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/barge', params: { action: 'release' } });
		await until(() => c.voice.conversation.peek()?.ducked === false, 'released');
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/barge', params: { action: 'duck' } });
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/barge', params: { action: 'interrupt' } });
		await until(() => c.voice.conversation.peek()?.ducked === false, 'cleared by the cut-in');
		await c.voice.converse(false);
	});

	test('losing the connection releases both devices; back online the call starts again by itself', async () => {
		const { c, mics, closed, world, env } = await withMic();
		await c.voice.converse(true);
		world.conns.at(-1)!.dropped();
		await until(() => c.status.peek() === 'closed');
		expect(c.voice.conversation.peek()).toMatchObject({ phase: 'error', problem: c.s.deviceOffline });
		expect(mics[0].closed).toBe(true);
		expect(closed()).toBe(1);
		await c.voice.converse(true);
		expect(mics).toHaveLength(1);
		env.fire('online');
		await until(() => c.status.peek() === 'online');
		// Back online, the call the drop cut starts again by itself (the person never hung up).
		await until(() => c.voice.conversation.peek()?.phase === 'listening', 'the call again');
		expect(mics).toHaveLength(2);
		expect(mics[1].closed).toBe(false);
	});

	test('a computer that takes calls says so; one that does not is not used for them', async () => {
		expect((await ready({ calls: true })).c.callsOnDevice).toBe(true);
		expect((await ready()).c.callsOnDevice).toBe(false);
	});

	test('the call starts in a session made for it, and its first turn carries the guide', async () => {
		const { c, state } = await ready({ calls: true });
		await c.startCall({ pause: 2, endOn: 'pause' });
		const sessionId = c.sessionId.peek();
		expect(sessionId).toBeTruthy();
		expect(state.voiceCalls[0]).toEqual({ method: 'call', params: { sessionId, pause: 2, endOn: 'pause' } });
		const next = state.voiceCalls[1];
		expect(next?.method).toBe('next');
		expect(JSON.stringify(next?.params.prompt)).toContain('genui');
		// Retuned during the call: the guide is not sent twice.
		await c.startCall({ pause: 3, endOn: 'tap' });
		expect(state.voiceCalls.slice(2)).toEqual([{ method: 'call', params: { sessionId, pause: 3, endOn: 'tap' } }]);
	});

	test('the words the computer heard are the person’s; the reply streams; the turn ends when the computer says', async () => {
		const { c, world } = await ready({ calls: true });
		await c.startCall({ pause: 1.5, endOn: 'pause' });
		const conn = world.conns.at(-1)!;
		const sessionId = c.sessionId.peek();
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { turn: 'webacp-call-1-1', text: 'What is the weather tomorrow?', lang: 'en' } });
		await until(() => c.busy.peek(), 'busy');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'user', text: 'What is the weather tomorrow?' });
		await conn.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Mild and dry.' } } } });
		await until(() => c.items.peek().at(-1)?.kind === 'agent', 'the reply');
		// Another turn's end (not this one's) changes nothing.
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/turn_ended', params: { turn: 'someone-else', stopReason: 'end_turn' } });
		expect(c.busy.peek()).toBe(true);
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/turn_ended', params: { turn: 'webacp-call-1-1', stopReason: 'end_turn', error: null } });
		await until(() => !c.busy.peek(), 'the turn over');
		expect(c.textOf(c.items.peek().at(-1)!.id)).toBe('Mild and dry.');
	});

	test('words waiting for the agent (it works with a tool) are not drawn twice; a turn the person stopped ends without a notice', async () => {
		const { c, world } = await ready({ calls: true });
		await c.startCall({ pause: 1.5, endOn: 'pause' });
		const conn = world.conns.at(-1)!;
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: 'also the calendar', queued: true } });
		expect(c.items.peek().some((i) => i.kind === 'user')).toBe(false);
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { turn: 't2', text: 'also the calendar' } });
		await until(() => c.busy.peek(), 'busy');
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/turn_ended', params: { turn: 't2', stopReason: 'cancelled' } });
		await until(() => !c.busy.peek(), 'over');
		expect(c.items.peek().filter((i) => i.kind === 'user').length).toBe(1);
		expect(c.items.peek().some((i) => i.kind === 'notice')).toBe(false);
	});

	test('a permission answered aloud: a short "可以" picks the card’s option and is not sent on as words', async () => {
		const { c, world, state } = await ready({ calls: true });
		await c.startCall({ pause: 1.5, endOn: 'pause' });
		const conn = world.conns.at(-1)!;
		const turn = c.send('!permission');
		await until(() => c.waitingItem.peek()?.kind === 'permission', 'the card');
		// Longer words are for the agent: the card still waits.
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: '可以，不过先告诉我你要写什么内容', queued: true } });
		expect(c.waitingItem.peek()?.kind).toBe('permission');
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: '可以。', queued: true } });
		await turn;
		expect(state.permissionAnswers).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }]);
		expect(c.items.peek().filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text)).toEqual(['!permission']);
	});

	test('never "always" by voice, and never the agent\'s own words heard back', async () => {
		const { c, world, state } = await ready({ calls: true });
		await c.startCall({ pause: 1.5, endOn: 'pause' });
		const conn = world.conns.at(-1)!;
		const turn = c.send('!say 可以吗？\n!permission');
		await until(() => c.waitingItem.peek()?.kind === 'permission', 'the card');
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: '总是允许', queued: true } });
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: '可以吗', queued: true } });
		await Bun.sleep(30);
		expect(c.waitingItem.peek()?.kind).toBe('permission');
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: '好的', queued: true } });
		await turn;
		expect(state.permissionAnswers).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }]);
	});

	test('"不行" rejects; with no card waiting the same word is just words', async () => {
		const { c, world, state } = await ready({ calls: true });
		await c.startCall({ pause: 1.5, endOn: 'pause' });
		const conn = world.conns.at(-1)!;
		const turn = c.send('!permission');
		await until(() => c.waitingItem.peek()?.kind === 'permission', 'the card');
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: '不行', queued: true } });
		await turn;
		expect(state.permissionAnswers).toEqual([{ outcome: { outcome: 'selected', optionId: 'no' } }]);
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { turn: 't9', text: '不行' } });
		await until(() => c.items.peek().at(-1)?.kind === 'user', 'their words');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'user', text: '不行' });
	});

	test('a turn that ends with a card still open closes the card: nobody waits for that answer any more', async () => {
		const { c, world } = await ready({ calls: true });
		await c.startCall({ pause: 1.5, endOn: 'pause' });
		const conn = world.conns.at(-1)!;
		const sessionId = c.sessionId.peek();
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { turn: 'webacp-call-1-1', text: 'note that down' } });
		await until(() => c.busy.peek(), 'busy');
		const asked = conn.request('session/request_permission', {
			sessionId,
			toolCall: { toolCallId: 'w1', title: 'cat >> notes.md', kind: 'edit' },
			options: [
				{ optionId: 'once', name: 'Yes', kind: 'allow_once' },
				{ optionId: 'no', name: 'No', kind: 'reject_once' },
			],
		});
		await until(() => c.waitingItem.peek()?.kind === 'permission', 'the card');
		// The person talked on; the computer cancelled the turn and Claude Code gave its request up.
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/turn_ended', params: { turn: 'webacp-call-1-1', stopReason: 'cancelled' } });
		await until(() => !c.busy.peek(), 'over');
		expect(c.waitingItem.peek()?.kind).not.toBe('permission');
		expect(c.items.peek().find((i) => i.kind === 'permission')).toMatchObject({ answer: expect.any(String) });
		expect(await asked).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } });
	});

	test('dictated words go to the box, never to the agent as a turn', async () => {
		const { c, world } = await ready({ calls: true });
		await c.startCall({ pause: 1.5, endOn: 'pause', dictate: true });
		const conn = world.conns.at(-1)!;
		await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params: { text: 'note to self', dictated: true } });
		await Bun.sleep(30);
		expect(c.items.peek().some((i) => i.kind === 'user')).toBe(false);
		expect(c.busy.peek()).toBe(false);
	});

	test('hostile call notifications never throw', async () => {
		const { c, world } = await ready({ calls: true });
		const conn = world.conns.at(-1)!;
		for (const params of [null, 42, { turn: 5, text: {} }, { turn: 'x', text: '' }]) {
			for (const method of ['_webacp/voice/heard', '_webacp/voice/turn_ended', '_webacp/voice/barge', '_webacp/speech/audio']) {
				await conn.send({ jsonrpc: '2.0', method, params });
			}
		}
		expect(c.items.peek().some((i) => i.kind === 'user')).toBe(false);
		await c.send('still fine');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'agent', text: 'You said: still fine' });
	});
});
