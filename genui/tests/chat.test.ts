// The chat core (src/chat): conversation lifecycle, sending, queueing and
// prompt building, against the fake relay + device + scripted chat agent of
// tests/fake-relay.ts, in-process (tests/chat-kit.ts).
import { describe, expect, test } from 'bun:test';
import { memoryBackend } from '../src/storage.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { readAttachment } from '../src/chat/attachments.ts';
import { readPrompt } from '../src/chat/record.ts';
import { sanitizeItems } from '../src/chat/transcripts.ts';
import { chatStrings } from '../src/chat/strings.ts';
import type { Attachment, Item } from '../src/chat/types.ts';
import { World, chatAgent } from './fake-relay.ts';
import { fakeCodec, page, setup, until } from './chat-kit.ts';
import { chatFixture, pairedBrowser } from './chat-fixture.ts';

const { ready, stops } = chatFixture();

const kinds = (items: readonly Item[]) => items.map((i) => i.kind);
const texts = (prompt: any[]) => prompt.filter((b) => b.type === 'text').map((b) => b.text);

describe('lifecycle', () => {
	test('nothing connects before start(); then online, info, a session made ready (warming)', async () => {
		const t = await setup();
		stops.push(() => t.hub.stop());
		await Bun.sleep(20);
		expect(t.world.conns.length).toBe(0);
		await t.hub.start();
		const c = t.hub.current.peek();
		await until(() => c.phase.peek() === 'ready');
		expect([c.status.peek(), c.warming.peek(), c.indicator.peek(), c.agentId.peek(), c.cwd.peek()]).toEqual(['online', true, 'ready', 'claude', '/home/u/webacp-apps/genui.test']);
		expect(t.hub.info.peek()?.name).toBe('test-mac');
		expect(t.state.inits[0]._meta.webacp).toEqual({ agent: 'claude', cwd: '/home/u/webacp-apps/genui.test' });
		expect(t.state.inits[0].clientInfo).toEqual({ name: 'Test app', version: '1.0.0' });
		expect(t.state.registered[0].tools.map((x: any) => x.name)).toContain('ui_ask');
		expect(c.modes.peek()?.current).toBe('default');
		expect(c.configOptions.peek().map((o) => [o.id, o.currentValue])).toEqual([
			['model', 'sonnet'],
			['effort', 'medium'],
		]);
		expect(c.configOptions.peek()[0]!.options.map((o) => o.value)).toEqual(['sonnet', 'opus']); // groups flattened
	});

	test('starting the agent does not wait a round trip for the tools to be registered: initialize goes right behind', async () => {
		const t = await setup();
		stops.push(() => t.hub.stop());
		const order: string[] = [];
		const register = t.world.handlers['_webacp/tools/register']!;
		t.world.handlers['_webacp/tools/register'] = async (...args) => {
			order.push('register');
			await Bun.sleep(60);
			order.push('registered');
			return register(...args);
		};
		const initialize = t.world.handlers.initialize!;
		t.world.handlers.initialize = (...args) => {
			order.push('initialize');
			return initialize(...args);
		};
		await t.hub.start();
		await until(() => t.hub.current.peek().phase.peek() === 'ready');
		expect(order.slice(0, 3)).toEqual(['register', 'initialize', 'registered']);
		expect(t.state.registered[0].tools.map((x: any) => x.name)).toContain('ui_ask');
	});

	test('the first prompt carries the person\'s words first, then the guide and the topics (the domain instructions are the device\'s here); later ones do not', async () => {
		const { c, state } = await ready();
		await c.send('one');
		await c.send('two');
		const [first, second] = state.prompts;
		const guide = first!.prompt.at(-1).text;
		expect(guide).toMatch(/^<genui-guide>\n/);
		expect(guide).not.toContain('DOMAIN RULES'); // a 0.8.0 device in the app folder tells them (below)
		expect(guide.endsWith('</genui-guide>')).toBe(true);
		// The device titles a conversation with the first text block (record.rs prompt_title).
		expect(first!.prompt[0]).toEqual({ type: 'text', text: 'one' });
		expect(texts(first!.prompt).slice(0, -1)).toEqual(['one']);
		expect(texts(second!.prompt)).toEqual(['two']);
		expect(kinds(c.items.peek())).toEqual(['user', 'agent', 'user', 'agent']);
	});

	// The page's own queue (released devices). With the `terminals` patch the device queues instead:
	// one turn per message, `send` settles when its turn ends (chat-terminals.test.ts, "one page alone").
	test('a message while busy waits in the queue; the queue goes out as one merged turn', async () => {
		const { c, state } = await ready({ released: true });
		const first = c.send('!slow');
		await until(() => c.busy.peek());
		await c.send('second');
		await c.send('third');
		expect(c.queued.peek().map((q) => q.text)).toEqual(['second', 'third']);
		expect(c.indicator.peek()).toBe('working');
		c.cancel();
		await first;
		await until(() => !c.busy.peek() && !c.queued.peek().length && state.prompts.length === 2);
		expect(texts(state.prompts[1]!.prompt)).toEqual(['second', 'third']);
		expect(c.items.peek().filter((i) => i.kind === 'notice').map((i: any) => i.text)).toEqual(['Stopped.']);
		expect(kinds(c.items.peek())).toEqual(['user', 'notice', 'user', 'user', 'agent']);
	});

	// The page's own queue, as above (the device's: chat-terminals.test.ts "send now and remove").
	test('send now stops the turn and sends that message first; unqueue removes one', async () => {
		const { c, state } = await ready({ released: true });
		void c.send('!slow');
		await until(() => c.busy.peek());
		await c.send('a');
		await c.send('b');
		await c.send('c');
		const [a, b, cc] = c.queued.peek();
		c.unqueue(a!.id);
		c.sendNow(cc!.id);
		await until(() => state.prompts.length === 2 && !c.busy.peek());
		expect(texts(state.prompts[1]!.prompt)).toEqual(['c', 'b']);
		expect(b).toBeDefined();
	});

	test('stopped before the prompt went out (the session still starting): nothing is sent', async () => {
		const { c, state } = await ready();
		const turn = c.send('never sent');
		c.cancel();
		await turn;
		expect(state.prompts).toEqual([]);
		expect(c.items.peek().map((i) => i.kind)).toEqual(['user', 'notice']);
	});

	test('stop reasons other than end_turn are said', async () => {
		const { c } = await ready();
		await c.send('!stop max_tokens');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Stopped: max_tokens', tone: 'info' });
	});

	test('"No agent is running" (webacp restarted): the session is reopened and the message sent again, once', async () => {
		const { c, state } = await ready();
		await c.send('first');
		const session = c.sessionId.peek();
		state.noAgentOnce = true;
		await c.send('again');
		expect(state.loads.map((l) => l.sessionId)).toEqual([session]);
		expect(c.sessionId.peek()).toBe(session);
		expect(texts(state.prompts.at(-1)!.prompt)).toEqual(['again']);
		expect(c.items.peek().filter((i) => i.kind === 'notice')).toEqual([]);
	});

	test('webacp restarted under an agent that cannot reopen sessions: the message goes in a new session on one agent start, none stopped', async () => {
		const { c, state } = await ready({ loadSession: false });
		await c.send('first');
		const session = c.sessionId.peek();
		state.noAgentOnce = true;
		await c.send('again');
		expect(state.inits.length).toBe(2);
		expect(state.stops).toBe(0);
		expect(state.loads).toEqual([]);
		expect(c.sessionId.peek()).not.toBe(session);
		expect(texts(state.prompts.at(-1)!.prompt)).toContain('again');
	});

	test('the agent exits: a notice with the last stderr lines, the next message starts a new agent', async () => {
		const { c, state } = await ready();
		await c.send('!exit');
		await until(() => !c.busy.peek());
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', tone: 'error', text: 'claude exited (code 1)\nboom\nlast line' });
		expect(c.phase.peek()).toBe('idle');
		await c.send('hi');
		expect(state.inits.length).toBe(2);
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'agent', text: 'You said: hi' });
	});

	test('reset: the agent is stopped (not parked) and a fresh one made ready', async () => {
		const { c, state } = await ready();
		await c.send('hello');
		await c.reset();
		expect(c.items.peek()).toEqual([]);
		await until(() => c.phase.peek() === 'ready' && state.stops === 1);
		expect(state.news.length).toBe(2);
	});

	test('a dropped connection reconnects and resumes the parked run; the turn finishes from the buffer', async () => {
		const { c, state, world } = await ready({ park: true });
		await c.send('!say before\n!drop\n!say after the drop');
		await until(() => !c.busy.peek(), 'turn over', 4000);
		expect(c.items.peek().filter((i) => i.kind === 'agent').map((i: any) => i.text)).toEqual(['beforeafter the drop']);
		expect(world.conns.length).toBe(2);
		expect(c.status.peek()).toBe('online');
		expect(c.items.peek().filter((i) => i.kind === 'notice')).toEqual([]);
		expect(state.prompts.length).toBe(1);
		await c.send('next');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'agent', text: 'You said: next' });
	});

	test('dropped again while the agent is being taken back: the next connection takes it back, nothing is said to have ended', async () => {
		const world = await new World({ park: true, terminals: true }).local();
		chatAgent(world);
		const { hub, c } = await pairedBrowser(stops, world);
		await hub.start();
		await until(() => c().phase.peek() === 'ready', 'ready');
		await c().send('Hello');
		const session = c().sessionId.peek();
		const attach = world.handlers['_webacp/attach']!;
		let asked = 0;
		world.handlers['_webacp/attach'] = (params, conn, message) => {
			if (asked++ === 0) conn.dropped();
			return attach(params, conn, message);
		};
		world.conns.at(-1)!.dropped();
		await until(() => asked === 2 && c().phase.peek() === 'ready', 'taken back at the second try', 5000);
		expect([c().sessionId.peek(), c().status.peek()]).toEqual([session, 'online']);
		expect(c().items.peek().map((i) => i.kind)).toEqual(['user', 'agent']);
	});

	test('dropped and nothing to resume: says so, and the next message starts a new session', async () => {
		const { c, state } = await ready({ park: false });
		await c.send('!say before\n!drop\n!say lost');
		await until(() => !c.busy.peek(), 'turn over', 4000);
		expect(c.items.peek().filter((i) => i.kind === 'notice').map((i: any) => i.text)).toEqual(['The agent on test-mac had ended meanwhile: your next message starts a new session.']);
		await c.send('again');
		expect(state.news.length).toBe(2);
	});

	test('a drop reconnects with backoff; online / visible events reconnect at once', async () => {
		const { c, env, world } = await ready({ page: { timing: { backoff: () => 60_000 } } });
		world.conns.at(-1)!.dropped();
		await until(() => c.reconnecting.peek() && c.status.peek() === 'closed');
		expect(c.indicator.peek()).toBe('reconnecting');
		await Bun.sleep(30);
		expect(world.conns.length).toBe(1); // waiting a minute
		env.fire('online');
		await until(() => c.status.peek() === 'online', 'back');
		expect(world.conns.length).toBe(2);
		expect(c.reconnecting.peek()).toBe(false);
	});

	test('fatal closes: 4003 forgets the device; 4002 says why and does not loop', async () => {
		const { c, hub, world } = await ready();
		world.conns.at(-1)!.ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_webacp/closed', params: { code: 4002, reason: 'Clock skew' } }));
		await until(() => c.status.peek() === 'closed');
		expect(c.reconnecting.peek()).toBe(false);
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', tone: 'error' });
		c.reconnect();
		await until(() => c.status.peek() === 'online');
		world.conns.at(-1)!.ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_webacp/closed', params: { code: 4003, reason: 'The device revoked this pairing' } }));
		await until(() => !hub.device.peek(), 'forgotten');
		expect(hub.pairing.peek()).toMatchObject({ state: 'ended', note: 'test-mac no longer accepts this browser: its pairing was removed on that computer. Connect it again to go on.' });
		expect(c.indicator.peek()).toBe('unpaired');
	});
});

describe("the app's domain instructions on the computer (_webacp/workspace/setup, §3.11)", () => {
	const count = (text: string, part: string) => text.split(part).length - 1;
	const all = (prompt: any[]) => prompt.map((b) => String(b.text ?? '')).join('\n');
	const setupCalls = (world: World) => world.conns.reduce((n, x) => n + x.sent('_webacp/workspace/setup').length, 0);
	/** The page loaded again in the same browser (same preferences), on the same computer. */
	async function reload(t: Awaited<ReturnType<typeof setup>>, before: { stop(): void }, instructions = 'DOMAIN RULES') {
		before.stop();
		const p = page(t.world, t.kv, { prefs: t.env.prefs, instructions });
		stops.push(() => p.hub.stop());
		await p.hub.start();
		const c = p.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready', 'prepared again');
		return { c, hub: p.hub };
	}

	test('0.8.0, the app folder: sent once before the first session/new; the agent gets them once in its first prompt and once in its instructions, from the device; the page leaves them out', async () => {
		const { c, state, world, hub } = await ready();
		await c.send('one');
		expect(state.setups).toEqual([{ rules: 'DOMAIN RULES' }]); // only rules: no upkeep, no files
		const conn = world.conns.find((x) => x.sent('session/new').length)!;
		const order = conn.received.map((m) => m.method).filter((m) => ['_webacp/workspace/setup', '_webacp/tools/register', 'session/new'].includes(m));
		expect(order).toEqual(['_webacp/workspace/setup', '_webacp/tools/register', 'session/new']);
		const session = c.sessionId.peek();
		expect(c.domainOnDevice).toBe(true);
		// What the agent got: the device's context in front, the rules once in all of the prompt.
		expect(state.seen[0]!.prompt[0].text).toMatch(/^<webacp-context>\n[\s\S]*The app's own rules for this folder:\nDOMAIN RULES\n<\/webacp-context>$/);
		expect(count(all(state.seen[0]!.prompt), 'DOMAIN RULES')).toBe(1);
		expect(all(state.prompts[0]!.prompt)).not.toContain('DOMAIN RULES');
		// Its MCP instructions: the device's folder text with the rules, then the page's without them.
		expect(state.registered.at(-1).instructions).not.toContain('DOMAIN RULES');
		expect(count(state.instructions.get(session)!, 'DOMAIN RULES')).toBe(1);
		// The device's context is not recorded; later prompts are the page's alone.
		expect(JSON.stringify(world.recorder!.files.get(session))).not.toMatch(/DOMAIN RULES|webacp-context/);
		await c.send('two');
		expect(all(state.seen[1]!.prompt)).toBe('two');
		// A tool turned off registers again, still without them for this session.
		await hub.setToolEnabled('notify', false);
		expect(state.registered.at(-1).tools.map((x: any) => x.name)).not.toContain('notify');
		expect(state.registered.at(-1).instructions).not.toContain('DOMAIN RULES');
	});

	test('a session in another folder: the page gives them itself (guide and registration); the device only says where the data goes', async () => {
		const { c, state } = await ready();
		await c.useFolder('/home/u/projects');
		await until(() => c.phase.peek() === 'ready' && c.cwd.peek() === '/home/u/projects');
		await c.send('hi');
		expect(c.domainOnDevice).toBe(false);
		expect(state.setups).toHaveLength(1); // the computer has them all the same
		expect(state.seen.at(-1)!.prompt[0].text).toMatch(/^<webacp-context>\nThe web app at .* keeps its own data in its data folder/);
		expect(count(all(state.seen.at(-1)!.prompt), 'DOMAIN RULES')).toBe(1);
		expect(state.prompts.at(-1)!.prompt.at(-1).text).toContain('\n\nDOMAIN RULES\n</genui-guide>');
		expect(state.registered.at(-1).instructions).toContain('About this app (from its makers):\nDOMAIN RULES');
		expect(count(state.instructions.get(c.sessionId.peek())!, 'DOMAIN RULES')).toBe(1);
	});

	test('a 0.3.6 device (no setup): never asked; the page gives them as before', async () => {
		const { c, state, world } = await ready({ version: '0.3.6' });
		await c.send('one');
		expect(setupCalls(world)).toBe(0);
		expect(c.domainOnDevice).toBe(false);
		expect(state.prompts[0]!.prompt.at(-1).text).toContain('\n\nDOMAIN RULES\n</genui-guide>');
		expect(state.registered.at(-1).instructions).toContain('About this app (from its makers):\nDOMAIN RULES');
		expect(count(all(state.seen[0]!.prompt), 'DOMAIN RULES')).toBe(1);
	});

	test('unchanged text is not sent again by this browser (a hash per computer); changed text is', async () => {
		const t = await ready();
		expect(setupCalls(t.world)).toBe(1);
		const again = await reload(t, t.hub);
		expect(setupCalls(t.world)).toBe(1);
		expect(again.c.domainOnDevice).toBe(true);
		await again.c.send('hello');
		expect(all(t.state.prompts.at(-1)!.prompt)).not.toContain('DOMAIN RULES');
		expect(count(all(t.state.seen.at(-1)!.prompt), 'DOMAIN RULES')).toBe(1);
		const changed = await reload(t, again.hub, 'NEW RULES');
		expect(t.state.setups.map((s) => s.rules)).toEqual(['DOMAIN RULES', 'NEW RULES']);
		expect(changed.c.domainOnDevice).toBe(true);
		await changed.c.send('hello');
		expect(t.state.seen.at(-1)!.prompt[0].text).toContain('own rules for this folder:\nNEW RULES\n');
	});

	test('-32601 on a 0.3.13+ computer: the page gives them itself and does not ask that computer again', async () => {
		const t = await setup();
		stops.push(() => t.hub.stop());
		let asked = 0;
		t.world.handlers['_webacp/workspace/setup'] = () => {
			asked++;
			throw { code: -32601, message: 'Unknown webacp method _webacp/workspace/setup' };
		};
		await t.hub.start();
		const c = t.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready', 'prepared');
		await c.send('one');
		expect(asked).toBe(1);
		expect(c.domainOnDevice).toBe(false);
		expect(t.state.prompts.at(-1)!.prompt.at(-1).text).toContain('\n\nDOMAIN RULES\n</genui-guide>');
		expect(t.state.registered.at(-1).instructions).toContain('DOMAIN RULES');
		const again = await reload(t, t.hub);
		expect(asked).toBe(1);
		expect(again.c.domainOnDevice).toBe(false);
	});

	test('over 16000 characters: not sent (the page gives them, cut as before); the fake device refuses such rules with -32602 and keeps nothing', async () => {
		const long = 'x'.repeat(16_001);
		const { c, state, world } = await ready({ page: { instructions: long } });
		await c.send('one');
		expect(setupCalls(world)).toBe(0);
		expect(c.domainOnDevice).toBe(false);
		expect(state.registered.at(-1).instructions).toContain('About this app (from its makers):\nxxx');
		const conn = world.conns.find((x) => x.sent('session/new').length)!;
		for (const params of [{ rules: long }, { rules: 7 }, { upkeep: { writable: ['data'] } }, { files: [{ path: '../out.md', content: '' }] }, { rules: 'ok', files: [{ path: 'a.md', content: '' }, { path: '.hidden', content: '' }] }]) {
			let code = 0;
			try {
				await world.handlers['_webacp/workspace/setup']!(params, conn, {});
			} catch (e: any) {
				code = e.code;
			}
			expect(code).toBe(-32602);
		}
		expect(state.appSetup.size).toBe(0);
		expect(state.written).toEqual([]);
	});
});

describe('multi-tab and multi-conversation', () => {
	test('a reload never takes another tab\'s parked run by session id (§3.7): the kept transcript shows, no resume', async () => {
		const world = await new World({ park: true }).local();
		const state = chatAgent(world);
		const kv = memoryBackend();
		await world.paired(kv);
		const prefs = (await import('../src/chat/util.ts')).memoryPrefs();
		const transcripts = (await import('../src/chat/transcripts.ts')).memoryTranscripts();
		const a = page(world, kv, { prefs, transcripts });
		await a.hub.start();
		const c = a.hub.current.peek();
		await until(() => c.phase.peek() === 'ready');
		await c.send('remember me');
		await (c as ConversationImpl).flush();
		a.hub.stop(); // the tab reloads: its agent is parked
		await until(() => world.parked.length === 1);
		const b = page(world, kv, { prefs, transcripts });
		stops.push(() => b.hub.stop());
		await b.hub.start();
		const d = b.hub.current.peek();
		await until(() => d.items.peek().length === 2, 'restored');
		expect(d.restored.peek()?.sessionId).toBe('s1');
		expect(world.parked.length).toBe(1); // not taken
		expect(d.parked.peek()).toBeNull(); // the offer is withdrawn once a conversation is restored
		await d.send('back');
		expect(state.loads.map((l) => l.sessionId)).toEqual(['s1']); // reopened with session/load
		expect(kinds(d.items.peek())).toEqual(['user', 'agent', 'user', 'agent']);
	});

	test('several live conversations; past the device limit the least recently used idle one ends its agent', async () => {
		const { c, hub, state } = await ready({ limit: 2 });
		await c.send('first');
		const second = await hub.newConversation();
		await until(() => second.phase.peek() === 'ready');
		await second.send('second');
		expect(hub.conversations.peek().length).toBe(2);
		const third = await hub.newConversation();
		await until(() => third.phase.peek() === 'ready');
		expect(hub.conversations.peek()).not.toContain(c);
		expect((c as ConversationImpl).retired).toBe(true);
		expect(state.stops).toBeGreaterThanOrEqual(1);
		expect(hub.liveOf(second.sessionId.peek())).toBe('live');
		expect(hub.liveOf(c.sessionId.peek())).toBeNull();
	});

	test('a new conversation while the current one is empty reuses it', async () => {
		const { c, hub } = await ready();
		expect(await hub.newConversation()).toBe(c);
		expect(hub.conversations.peek().length).toBe(1);
	});
});

describe('prompts', () => {
	const file = (name: string, type: string, body: string) => new File([body], name, { type });

	test('attachments by capability: image, resource, pasted text, other; images re-encoded by the rules', async () => {
		const { c, state } = await ready();
		await c.addFiles([file('a.png', 'image/png', 'IMG 100x80'), file('big.png', 'image/png', 'IMG 3000x2000'), file('notes.md', 'text/markdown', '# hi'), file('x.bin', 'application/octet-stream', 'zz')]);
		expect(c.addPastedText('short')).toBe(false);
		expect(c.addPastedText('x\n'.repeat(30))).toBe(true);
		const draft = c.draftAttachments.peek();
		expect(draft.map((a) => [a.kind, a.mime])).toEqual([
			['image', 'image/png'],
			['image', 'image/jpeg'],
			['text', 'text/markdown'],
			['other', 'application/octet-stream'],
			['text', 'text/plain'],
		]);
		expect(draft[1]!.dataUrl).toBe(`data:image/jpeg;base64,${btoa('shrunk 2000 0.86')}`);
		c.removeAttachment(draft[3]!.id);
		await c.send('look');
		expect(c.draftAttachments.peek()).toEqual([]);
		const prompt = state.prompts[0]!.prompt.slice(0, -1);
		expect(prompt.map((b: any) => b.type)).toEqual(['text', 'image', 'image', 'resource', 'text']);
		expect(prompt[3].resource).toEqual({ uri: 'attachment:///notes.md', mimeType: 'text/markdown', text: '# hi' });
		expect(prompt[4].text).toBe('x\n'.repeat(30));
		const user = c.items.peek()[0] as any;
		expect(user.attachments.map((a: any) => a.name)).toEqual(['a.png', 'big.png', 'notes.md', 'x']);
		expect(user.attachments[3].pasted).toBe('x\n'.repeat(30));
	});

	test('an agent without image / embeddedContext support gets text instead', async () => {
		const { c, state } = await ready({ promptCaps: {} });
		const atts: Attachment[] = [await readAttachment(file('a.png', 'image/png', 'IMG 10x10'), fakeCodec), await readAttachment(file('n.txt', 'text/plain', 'body'), fakeCodec)];
		await c.send('', { attachments: atts });
		expect(texts(state.prompts[0]!.prompt).slice(0, -1)).toEqual(['(The person attached the image a.png, but Claude Code does not take images.)', 'Attached file n.txt:\n\nbody']);
	});

	test('text files are cut at 200 000 characters, with a note', async () => {
		const a = await readAttachment(file('long.txt', 'text/plain', 'y'.repeat(200_010)), fakeCodec);
		expect(a.text!.endsWith('[cut to 200000 of 200010 characters]')).toBe(true);
	});

	test('a voice message on a 0.4–0.6 device: audio block (the device transcribes it); the transcript fills the bubble and the title', async () => {
		const { c, state, hub } = await ready({ version: '0.6.0' });
		await c.send('', { recording: { data: 'UklGRg==', mime: 'audio/wav', seconds: 2, url: 'blob:x' } });
		expect(state.prompts[0]!.prompt.slice(0, -1)).toEqual([{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' }]);
		expect(hub.history.peek()[0]!.title).toBe('Voice message');
		await c.send('!transcript what is three plus four');
		await until(() => (c.items.peek()[0] as any).text);
		expect(c.items.peek()[0]).toMatchObject({ kind: 'user', text: 'what is three plus four', audio: { seconds: 2, data: 'UklGRg==' } });
		expect((c.items.peek()[0] as any).segments).toEqual([{ start: 0, end: 1, speaker: 0, text: 'what is three plus four', main: true }]);
		expect(hub.history.peek()[0]!.title).toBe('what is three plus four');
	});

	test('a voice message on a 0.8 device: sent as audio, the agent gets the saved file to transcribe; never "transcribing"', async () => {
		const { c, state, hub, world } = await ready();
		await c.send('', { recording: { data: 'UklGRg==', mime: 'audio/wav', seconds: 2, url: 'blob:x' } });
		// The page sends the recording; the device saves it and the agent gets a note with the path (§3.8).
		const sent = world.conns.flatMap((x) => x.sent('session/prompt'));
		expect(sent[0]!.params.prompt[0]).toEqual({ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' });
		expect(state.voiceFiles).toEqual(['/tmp/webacp/voice/voice-1.wav']);
		expect(texts(state.prompts[0]!.prompt)[0]).toContain('saved at /tmp/webacp/voice/voice-1.wav');
		// Shown as the agent's to transcribe from the start: no words will come from the computer.
		expect(c.items.peek()[0]).toMatchObject({ kind: 'user', text: '', heard: 'agent', audio: { seconds: 2 } });
		expect(hub.history.peek()[0]!.title).toBe('Voice message');
		await c.send('!transcript never sent by a 0.8 device');
		await Bun.sleep(20);
		expect((c.items.peek()[0] as any).text).toBe('');
	});

	test('a voice message the device could not transcribe (0.4–0.6): shown as the agent\'s when the turn ends', async () => {
		const { c } = await ready({ version: '0.6.0' });
		const sending = c.send('', { recording: { data: 'UklGRg==', mime: 'audio/wav', seconds: 2, url: 'blob:x' } });
		expect(c.items.peek()[0]).toMatchObject({ kind: 'user', text: '' });
		expect((c.items.peek()[0] as any).heard).toBeUndefined(); // the device's words may still come
		await sending;
		expect(c.items.peek()[0]).toMatchObject({ kind: 'user', text: '', heard: 'agent' });
	});

	test('prompt history: ↑ / ↓ with the draft back at the end, 100 kept', async () => {
		const { c, hub } = await ready();
		await c.send('one');
		await c.send('two');
		expect(hub.prompts.peek()).toEqual(['one', 'two']);
		const r = c.recall;
		expect(r.step(1, 'draft')).toBeNull();
		expect(r.step(-1, 'draft')).toBe('two');
		expect(r.step(-1, 'two')).toBe('one');
		expect(r.step(-1, 'one')).toBeNull();
		expect(r.step(1, 'one')).toBe('two');
		expect(r.step(1, 'two')).toBe('draft');
		expect(r.index).toBe(-1);
		r.step(-1, 'draft');
		expect(r.escape()).toBe('draft');
		for (let i = 0; i < 120; i++) hub.rememberPrompt(`p${i}`);
		expect(hub.prompts.peek().length).toBe(100);
	});

	test('PDF attachments retain base64, upload via _webacp/file/upload, fall back on -32601, and restore across records', async () => {
		const pdfAtt = await readAttachment(new File(['%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'], 'resume.pdf', { type: '' }), fakeCodec);
		expect(pdfAtt.kind).toBe('other');
		expect(pdfAtt.mime).toBe('application/pdf');
		expect(pdfAtt.base64).toBeTruthy();

		// 1. Supported device: _webacp/file/upload saves to disk and passes saved path to agent + user item
		const { c, state, world } = await ready();
		world.handlers['_webacp/file/upload'] = (p: any) => ({ path: `/tmp/uploads/${p.name}`, name: p.name, mime: p.mime, size: 29 });
		await c.send('Review this PDF', { attachments: [pdfAtt] });
		expect(texts(state.prompts[0]!.prompt)).toContain('[Attached file resume.pdf (application/pdf, 29 bytes), saved on this computer at /tmp/uploads/resume.pdf]');
		const userItem = c.items.peek()[0] as any;
		expect(userItem.attachments[0]).toMatchObject({ name: 'resume.pdf', kind: 'other', mime: 'application/pdf', path: '/tmp/uploads/resume.pdf', data: pdfAtt.base64 });

		// 2. Device without _webacp/file/upload (-32601): falls back cleanly to resource.blob
		delete world.handlers['_webacp/file/upload'];
		await c.send('Fallback PDF', { attachments: [pdfAtt] });
		const secondPrompt = state.prompts[1]!.prompt;
		expect(secondPrompt.some((b: any) => b.type === 'resource' && b.resource?.blob === pdfAtt.base64)).toBe(true);

		// 3. Record replay parses saved file notes and transcript sanitizeItems rebuilds blob URLs from kept data
		const parsed = readPrompt([
			{ type: 'text', text: '参考这个pdf' },
			{ type: 'text', text: '[Attached file resume.pdf (application/pdf, 29 bytes), saved on this computer at /tmp/uploads/resume.pdf]' },
		]);
		expect(parsed).toEqual([
			{
				kind: 'user',
				text: '参考这个pdf',
				attachments: [{ name: 'resume.pdf', kind: 'other', mime: 'application/pdf', size: 29, path: '/tmp/uploads/resume.pdf' }],
				voice: false,
			},
		]);

		const restored = sanitizeItems(
			[{ kind: 'user', id: 1, text: 'hi', attachments: [{ name: 'resume.pdf', kind: 'other', mime: 'application/pdf', size: 29, data: pdfAtt.base64, url: 'blob:stale' }] }],
			chatStrings('en'),
			(_data, mime) => `blob:rebuilt/${mime}`,
		) as any[];
		expect(restored[0].attachments[0].url).toBe('blob:rebuilt/application/pdf');
	});
});
