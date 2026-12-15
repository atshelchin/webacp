// Context management: the agent's usage reports (or an estimate), its compact command,
// tidying up (by hand and at chat.context.tidyAt), going on in a fresh conversation with
// a hand-over, the blocks the page marks as its context, chat.new, and chat.context.
import { afterEach, describe, expect, test } from 'bun:test';
import { contextPolicy, readCommands, readUsage, usageLevel } from '../src/chat/context-use.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { readHandover } from '../src/chat/instructions.ts';
import { newChatCapability } from '../src/chat/new-chat.ts';
import type { Hub } from '../src/chat/types.ts';
import { validateConfig } from '../src/app/config.ts';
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
	await until(() => c.phase.peek() === 'ready', 'prepared');
	return { ...t, c };
}

const update = (u: Record<string, unknown>) => `!update ${JSON.stringify(u)}`;
const usage = (used: number, size = 200_000, extra = {}) => update({ sessionUpdate: 'usage_update', used, size, ...extra });
const commands = (...names: string[]) => update({ sessionUpdate: 'available_commands_update', availableCommands: names.map((name) => ({ name, description: name })) });
const isContext = (b: any) => b?._meta?.webacp?.context === true;

describe('reading what agents send', () => {
	test('usage_update: used / size (and cost), anything else ignored', () => {
		expect(readUsage({ used: 53000, size: 200000, cost: { amount: 0.21, currency: 'USD' } })).toEqual({ used: 53000, size: 200000, cost: { amount: 0.21, currency: 'USD' } });
		expect(readUsage({ used: 10, size: 0 })).toBeNull();
		expect(readUsage({ used: '10', size: 100 })).toBeNull();
		expect(readCommands([{ name: 'compact' }, { name: '/review' }, { nope: 1 }, 7])).toEqual(['compact', 'review']);
	});

	test('levels: nothing below warnAt, quiet, strong at tidyAt (or 85 %)', () => {
		const at = (fraction: number) => ({ used: 0, size: 1, fraction, estimated: false });
		const p = contextPolicy();
		expect([usageLevel(null, p), usageLevel(at(0.59), p), usageLevel(at(0.6), p), usageLevel(at(0.85), p)]).toEqual(['none', 'none', 'quiet', 'strong']);
		expect(usageLevel(at(0.75), contextPolicy({ warnAt: 0.5, tidyAt: 0.7 }))).toBe('strong');
	});

	test('the hand-over in a reply', () => {
		expect(readHandover('Saved.\n<handover>Lesson 3 done; next: articles.</handover>')).toBe('Lesson 3 done; next: articles.');
		expect(readHandover('  plain summary ')).toBe('plain summary');
	});
});

describe('a conversation', () => {
	test('the first prompt: the person\'s words unmarked, the guide marked as the app\'s context', async () => {
		const { c, state } = await ready();
		await c.send('hello');
		const blocks = state.prompts[0]!.prompt;
		expect(blocks.map((b: any) => [b.text.slice(0, 13), isContext(b)])).toEqual([
			['hello', false],
			['<genui-guide>', true],
		]);
		await c.send('again');
		expect(state.prompts[1]!.prompt).toEqual([{ type: 'text', text: 'again' }]);
	});

	test('usage reported by the agent; an estimate before; compact offered by its commands', async () => {
		const { c } = await ready();
		await c.send('hello');
		expect(c.usage.peek()).toMatchObject({ estimated: true, size: 200_000 });
		expect(c.canTidy.peek()).toBe(false);
		await c.send(`${usage(150_000, 200_000, { cost: { amount: 1.5, currency: 'USD' } })}\n${commands('review', 'compact')}`);
		expect(c.usage.peek()).toEqual({ used: 150_000, size: 200_000, fraction: 0.75, cost: { amount: 1.5, currency: 'USD' }, estimated: false });
		expect(c.canTidy.peek()).toBe(true);
	});

	test('tidy up: "/compact" alone, a quiet line instead of a bubble, the new usage said', async () => {
		const { c, state } = await ready();
		await c.send(`${usage(150_000)}\n${commands('compact')}`);
		const n = state.prompts.length;
		const done = c.tidy();
		expect(c.tidying.peek()).toBe(true);
		await done;
		expect(state.prompts[n]!.prompt).toEqual([{ type: 'text', text: '/compact' }]);
		const items = c.items.peek();
		expect(items.filter((i) => i.kind === 'user').map((i) => (i as any).text)).not.toContain('/compact');
		expect(items.some((i) => i.kind === 'notice' && i.text === 'Tidying up the conversation…')).toBe(true);
		expect(c.tidying.peek()).toBe(false);
	});

	test('chat.context.tidyAt: tidies at the end of the turn that crosses it, once', async () => {
		const { c, state } = await ready({ page: { context: { warnAt: 0.5, tidyAt: 0.7 } } });
		await c.send(commands('compact'));
		await c.send(usage(150_000)); // 75 %
		await until(() => state.prompts.some((p) => p.prompt[0]?.text === '/compact'), 'tidied');
		await until(() => !c.busy.peek() && !c.tidying.peek());
		const tidies = () => state.prompts.filter((p) => p.prompt[0]?.text === '/compact').length;
		expect(c.items.peek().some((i) => i.kind === 'notice' && /it reached 75 %/.test(i.text))).toBe(true);
		await c.send('more'); // still above (the fake agent reports nothing new): not again
		expect(tidies()).toBe(1);
	});

	test('no compact command: continue in a fresh conversation with a hand-over and the block in use', async () => {
		const { c, state, hub } = await ready();
		await c.send(`!tool ui_render ${JSON.stringify({ document: { version: 1, id: 'lesson', revision: 1, state: { step: 2 }, root: { id: 'root', type: 'text', text: 'Task 2' } } })}`);
		await c.continueFresh();
		const ask = state.prompts.at(-1)!.prompt;
		expect(ask.length).toBe(1);
		expect(isContext(ask[0])).toBe(true);
		expect(ask[0].text.startsWith('(From the page:')).toBe(true);
		const next = hub.current.peek() as ConversationImpl;
		expect(next).not.toBe(c);
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Continued in a new conversation.' });
		expect(next.items.peek().map((i) => i.kind)).toEqual(['notice', 'ui']);
		expect(next.surfaces.snapshotOf('lesson')).toMatchObject({ revision: 1, state: { step: 2 } });
		await next.send('go on');
		const first = state.prompts.at(-1)!.prompt;
		expect(first.map((b: any) => [b.text.split(/[\n ]/)[0], isContext(b)])).toEqual([
			['go', false],
			['<genui-handover', true],
			['<genui-current-document>', true],
			['<genui-guide>', true],
		]);
		expect(first[1].text).toContain('You said: (From the page:'); // the fake agent's reply was the hand-over
	});
});

describe('chat.new', () => {
	test('starts a new conversation with the same agent and folder, and sends the message', async () => {
		const calls: unknown[] = [];
		const sent: string[] = [];
		const hub = {
			current: { peek: () => ({ agentId: { peek: () => 'claude' }, cwd: { peek: () => '/app' } }) },
			newConversation: async (o: unknown) => (calls.push(o), { send: async (m: string) => void sent.push(m) }),
		} as unknown as Hub;
		const cap = newChatCapability(() => hub);
		expect(cap.description).toContain('message');
		await cap.handler({ message: '  Start my next lesson ' });
		await cap.handler({});
		expect(calls).toEqual([{ agentId: 'claude', cwd: '/app' }, { agentId: 'claude', cwd: '/app' }]);
		expect(sent).toEqual(['Start my next lesson']);
	});
});

describe('app.json chat.context', () => {
	const base = { id: 'x', brand: { name: 'X' }, agent: { instructions: 'Be kind.' } };
	const chat = (context: unknown) => validateConfig({ ...base, chat: { context } });
	test('defaults, values and errors', () => {
		const ok = chat({ warnAt: 0.5, tidyAt: 0.8 });
		expect(ok.ok && ok.value.chat?.context).toEqual({ warnAt: 0.5, tidyAt: 0.8 });
		const def = chat({});
		expect(def.ok && def.value.chat?.context).toEqual({ warnAt: 0.6, tidyAt: null });
		expect(chat({ warnAt: 0.9, tidyAt: 0.8 })).toMatchObject({ ok: false, errors: ['chat.context.tidyAt: must be above warnAt'] });
		expect(chat({ warnAt: 2 })).toMatchObject({ ok: false });
		expect(chat({ tidy: true })).toMatchObject({ ok: false });
		expect(validateConfig({ ...base, capabilities: { 'chat.new': { url: 'https://x.test/a' } } })).toMatchObject({ ok: false });
	});
});
