// A voice call on the computer (webacp docs/notes/voice-call.md), the conversation's side: the call
// starts in the conversation's session (made first if need be), the guide goes with its first
// turn, the person's words the computer heard show as theirs, the reply streams as any reply,
// and the turn ends when the computer says so; the page reads nothing aloud itself.
import { afterEach, describe, expect, test } from 'bun:test';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { setup, until } from './chat-kit.ts';

let stops: (() => void)[] = [];
afterEach(() => {
	for (const s of stops) s();
	stops = [];
});

async function ready(o: Parameters<typeof setup>[0] = {}) {
	const t = await setup(o);
	stops.push(() => t.hub.stop());
	await t.hub.start();
	const c = t.hub.current.peek() as ConversationImpl;
	await until(() => c.status.peek() === 'online' && !!t.hub.info.peek(), 'online');
	return { ...t, c };
}

describe('a voice call on the computer: the conversation', () => {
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

	test('hostile call notifications never throw', async () => {
		const { c, world } = await ready({ calls: true });
		const conn = world.conns.at(-1)!;
		for (const params of [null, 42, { turn: 5, text: {} }, { turn: 'x', text: '' }]) {
			await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/heard', params });
			await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/turn_ended', params });
			await conn.send({ jsonrpc: '2.0', method: '_webacp/voice/barge', params });
			await conn.send({ jsonrpc: '2.0', method: '_webacp/speech/audio', params });
		}
		expect(c.items.peek().some((i) => i.kind === 'user')).toBe(false);
		await c.send('still fine');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'agent', text: 'You said: still fine' });
	});
});
