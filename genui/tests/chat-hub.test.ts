// The hub: pairing and devices, pickers (agents, options, modes, folders),
// files, goals, notifications, voice, the account hook, config and the
// agent instructions.
import { describe, expect, test } from 'bun:test';
import { resolveObjectURL } from 'node:buffer';
import '../src/chat/strings-zh.ts';
import { validateConfig } from '../src/app/config.ts';
import { memoryBackend } from '../src/storage.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { chatInstructions, coreInstructions, firstPromptGuide } from '../src/chat/instructions.ts';
import { fill } from '../src/chat/strings.ts';
import { effect } from '../src/signal.ts';
import { TOOL_NAMES } from '../src/chat/tool-names.ts';
import { ALL_TOOLS } from '../src/chat/tools.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { Sentences, Speaker, Turns, encodeWav, languageOf, speakable } from '../src/chat/voice.ts';
import { DEFER, World, chatAgent, identity } from './fake-relay.ts';
import { fakeMic, page, setup, until } from './chat-kit.ts';
import { chatFixture } from './chat-fixture.ts';

const { ready, stops } = chatFixture();

describe('pairing and devices', () => {
	async function unpaired(o: Parameters<typeof page>[2] = {}) {
		const world = await new World().local();
		chatAgent(world);
		const kv = memoryBackend();
		const p = page(world, kv, o);
		stops.push(() => p.hub.stop());
		await p.hub.start();
		return { world, kv, ...p };
	}

	test('a local deadline ends pairing even when the relay keeps saying pending', async () => {
		const { hub } = await unpaired();
		hub.env.now = () => Date.now() + 601_000;
		await hub.beginPairing();
		expect(hub.pairing.peek().state).toBe('ended');
		expect(hub.pairing.peek().note).toContain('expired');
		expect(hub.pairing.peek().commands).toBeNull();
	});

	test('a broken relay cannot leave pairing waiting forever', async () => {
		const { hub } = await unpaired();
		const { env } = hub;
		const original = env.fetch;
		let attempts = 0;
		env.fetch = async (url, init) => {
			if (!url.includes('/pair/status')) return original(url, init);
			attempts++;
			return new Response(null, { status: 503 });
		};
		await hub.beginPairing();
		expect(attempts).toBe(3);
		expect(hub.pairing.peek().state).toBe('ended');
		expect(hub.pairing.peek().note).toContain('503');
	});

	test('a relay that cannot be reached: a sentence, not the browser\'s "Load failed"', async () => {
		const { hub } = await unpaired();
		hub.env.fetch = async () => {
			throw new TypeError('Load failed');
		};
		await hub.beginPairing();
		expect(hub.pairing.peek().state).toBe('ended');
		expect(hub.pairing.peek().note).toMatch(/^Could not reach the relay \(.+\)\. Check the network, then try again\.$/);
	});

	for (const action of ['cancel', 'expire'] as const) {
		test(`an approval already in flight is ignored after ${action}`, async () => {
			const { hub, world } = await unpaired();
			const original = hub.env.fetch;
			const received = Promise.withResolvers<AbortSignal>();
			const release = Promise.withResolvers<void>();
			hub.env.fetch = async (url, init) => {
				const response = await original(url, init);
				if (url.includes('/pair/status') && hub.pairing.peek().checkCode) {
					received.resolve(init!.signal!);
					// A transport may have buffered the reply before the abort.
					await release.promise;
				}
				return response;
			};
			const attempt = hub.beginPairing();
			await until(() => hub.pairing.peek().state === 'waiting');
			world.approve(hub.pairing.peek().code);
			const signal = await received.promise;
			if (action === 'cancel') hub.cancelPairing();
			else hub.env.now = () => Date.now() + 601_000;
			release.resolve();
			await attempt;
			expect(signal.aborted).toBe(action === 'cancel');
			expect(hub.pairing.peek().state).toBe(action === 'cancel' ? 'idle' : 'ended');
			expect(hub.pairing.peek().commands).toBeNull();
			expect(hub.checkNotice.peek()).toBeNull();
			expect(hub.devices.peek()).toEqual([]);
		});
	}

	test('unpaired → code and commands → approved (key checked) → check code → connected', async () => {
		const { world, hub } = await unpaired();
		expect(hub.current.peek().indicator.peek()).toBe('unpaired');
		void hub.beginPairing();
		await until(() => hub.pairing.peek().state === 'waiting');
		const { code, commands } = hub.pairing.peek();
		expect(commands?.installed).toBe(`webacp pair ${code} --relay ${world.relay}`);
		const asked = world.codes.get(code)!;
		expect(asked.name).toBe('Test app');
		// While the person compares, the page shows the computer's six digits (§2.2).
		const shown: string[] = [];
		const stop = effect(() => void (hub.pairing.get().checkCode && shown.push(hub.pairing.get().checkCode)));
		world.approve(code);
		await until(() => hub.device.peek(), 'paired');
		// The pairing is saved before the check code is worked out.
		await until(() => hub.checkNotice.peek(), 'check code');
		stop();
		expect(shown).toEqual([world.codes.get(code)!.deviceCode!]);
		expect(hub.checkNotice.peek()).toEqual({ device: world.device.id, name: 'test-mac', code: world.codes.get(code)!.deviceCode! });
		await until(() => hub.current.peek().phase.peek() === 'ready');
		expect(hub.devices.peek()).toEqual([{ id: world.device.id, name: 'test-mac', label: 'test-mac', online: true, current: true, via: 'pairing' }]);
		// The check code stays while the person compares it, and goes with their first message.
		await Bun.sleep(50);
		expect(hub.checkNotice.peek()).not.toBeNull();
		await hub.current.peek().send('hello');
		expect(hub.checkNotice.peek()).toBeNull();
	});

	test('declined, expired, a device key that does not match its id, a computer older than the check; cancel', async () => {
		const { world, hub } = await unpaired();
		void hub.beginPairing();
		await until(() => hub.pairing.peek().state === 'waiting');
		world.codes.get(hub.pairing.peek().code)!.status = { status: 'rejected' };
		await until(() => hub.pairing.peek().state === 'ended');
		expect(hub.pairing.peek().note).toBe('The pairing was declined on the computer.');
		void hub.beginPairing();
		await until(() => hub.pairing.peek().state === 'waiting');
		world.codes.get(hub.pairing.peek().code)!.status = 'gone';
		await until(() => hub.pairing.peek().state === 'ended');
		expect(hub.pairing.peek().note).toBe('The code expired. Try again.');
		void hub.beginPairing();
		await until(() => hub.pairing.peek().state === 'waiting');
		const other = await identity();
		const nonce = 'A'.repeat(43);
		world.codes.get(hub.pairing.peek().code)!.status = { status: 'check', device: world.device.id, devicePub: other.pub, nonce };
		await until(() => hub.pairing.peek().state === 'ended');
		expect(hub.pairing.peek().note).toContain("changed the computer's key");
		expect(hub.device.peek()).toBeNull();
		// Approved with no check before it (a computer of 0.10.4), or rejected by the relay for that reason.
		for (const status of [{ status: 'approved', device: world.device.id, devicePub: world.device.pub }, { status: 'rejected', reason: 'device_outdated' }]) {
			void hub.beginPairing();
			await until(() => hub.pairing.peek().state === 'waiting');
			world.codes.get(hub.pairing.peek().code)!.status = status;
			await until(() => hub.pairing.peek().state === 'ended');
			expect(hub.pairing.peek().note).toContain('webacp update');
			expect(hub.device.peek()).toBeNull();
		}
		void hub.beginPairing();
		await until(() => hub.pairing.peek().state === 'waiting');
		hub.cancelPairing();
		expect(hub.pairing.peek().state).toBe('idle');
	});

	test('an invitation: #join=… in the address (dropped from it at once) pairs with invite', async () => {
		const invite = 'A'.repeat(20);
		const { world, hub, env } = await unpaired({ hash: `#join=${invite}&c=s7` });
		expect(env.hashes[0]).toBe('#c=s7');
		await until(() => hub.pairing.peek().state === 'waiting');
		expect(world.codes.get(hub.pairing.peek().code)!.invite).toBe(invite);
		expect(hub.pairing.peek().joining).toBe(true);
		expect(hub.join('not an invitation')).toBe(false);
		expect(hub.join(`webacp:join?invite=${invite}`)).toBe(true);
	});

	test('two devices: labels, switching drops the other conversations, forgetting moves to the next', async () => {
		const { hub, world, c } = await ready({ second: true });
		await c.send('hi');
		const other = await hub.newConversation();
		await until(() => other.phase.peek() === 'ready');
		expect(hub.devices.peek().map((d) => [d.label, d.current])).toEqual([
			['test-mac', true],
			['second-pc', false],
		]);
		const second = world.devices[1]!.id;
		await hub.selectDevice(second);
		expect(hub.conversations.peek()).toHaveLength(1);
		const now = hub.current.peek();
		await until(() => now.phase.peek() === 'ready');
		expect(world.conns.at(-1)!.deviceId).toBe(second);
		expect(hub.info.peek()?.name).toBe('second-pc');
		expect(hub.history.peek()).toEqual([]); // a list per device
		await hub.forgetDevice();
		expect(hub.devices.peek().map((d) => d.id)).toEqual([world.device.id]);
		await until(() => hub.current.peek().status.peek() === 'online');
		await hub.forgetDevice();
		expect(hub.devices.peek()).toEqual([]);
		expect(hub.current.peek().indicator.peek()).toBe('unpaired');
	});

	test('voice playback URLs live until the queued message or its conversation is removed', async () => {
		const { c } = await ready({ released: true });
		const clip = () => ({ url: URL.createObjectURL(new Blob(['test'])), data: 'UklGRg==', mime: 'audio/wav' as const, seconds: 1 });
		const playing = clip();
		const queued = clip();
		await c.send('', { recording: playing });
		c.status.set('offline');
		const pending = c.send('', { recording: queued });
		c.unqueue(c.queued.peek()[0]!.id);
		await pending;
		expect(resolveObjectURL(queued.url)).toBeUndefined();
		expect(resolveObjectURL(playing.url)).toBeDefined();
		await c.reset();
		expect(resolveObjectURL(playing.url)).toBeUndefined();
	});

	test('offline voice messages never cross computers, even when the new computer comes online', async () => {
		const { hub, world, c, state } = await ready({ second: true });
		c.status.set('offline');
		const pending = c.send('for the first computer', { recording: { data: 'UklGRg==', mime: 'audio/wav', seconds: 1, url: 'blob:x' } });
		expect(c.queued.peek()).toHaveLength(1);
		await hub.selectDevice(world.devices[1]!.id);
		await pending;
		await until(() => hub.info.peek()?.name === 'second-pc');
		const next = hub.current.peek();
		expect(next.queued.peek()).toHaveLength(0);
		await next.send('fresh');
		expect(state.voiceFiles).toHaveLength(0);
		expect(state.prompts).toHaveLength(1);
	});

	test('switching computers never sends queued title reads to the next computer', async () => {
		const { hub, world, c } = await ready({ second: true });
		const second = world.devices[1]!.id;
		const reads: string[][] = [];
		world.handlers['_webacp/conversations'] = (_, conn) => ({
			conversations: (conn.deviceId === second ? ['new'] : ['old1', 'old2', 'old3']).map((sessionId) => ({ sessionId, title: '<genui-guide>', updated: 1 })),
		});
		world.handlers['_webacp/conversations/read'] = ({ sessionId }, conn) => {
			reads.push([conn.deviceId, sessionId]);
			if (conn.deviceId !== second) return DEFER; // switching closes this socket with two more titles queued
			return { entries: [{ from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'New question' }] } } }], next: null };
		};
		await hub.loadRecorded(c);
		await until(() => reads.length, 'first title read pending');
		await hub.selectDevice(second);
		await until(() => hub.history.peek().some((e) => e.title === 'New question'), 'new title derived');
		expect(reads).toEqual([[world.device.id, 'old1'], [second, 'new']]);
		expect(hub.history.peek().map((e) => e.sessionId)).toEqual(['new']);
	});

	test('presence per device', async () => {
		const { hub, world } = await ready({ second: true });
		world.offlineDevices.add(world.devices[1]!.id);
		await hub.refreshPresence();
		expect(hub.devices.peek().map((d) => d.online)).toEqual([true, false]);
	});

	test('a parked run is offered once after loading; picking it up shows the kept copy and continues', async () => {
		const world = await new World({ park: true }).local();
		const state = chatAgent(world);
		const kv = memoryBackend();
		await world.paired(kv);
		const a = page(world, kv);
		await a.hub.start();
		const c = a.hub.current.peek();
		await until(() => c.phase.peek() === 'ready');
		await c.send('hello');
		a.hub.stop();
		await until(() => world.parked.length === 1);
		const b = page(world, kv); // another browser profile: no transcript, no pointer
		stops.push(() => b.hub.stop());
		await b.hub.start();
		const d = b.hub.current.peek();
		await until(() => d.parked.peek(), 'offered');
		await d.resume(d.parked.peek()!);
		expect(d.sessionId.peek()).toBe('s1');
		expect(d.items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Picked up Claude Code where you left it. What it wrote meanwhile follows.' });
		expect(d.parked.peek()).toBeNull();
		await d.send('again');
		expect(state.prompts.at(-1)!.sessionId).toBe('s1');
	});
});

describe('pickers', () => {
	test('config options: remembered per agent, sent with session/new, set at once, after the turn while busy, rolled back on failure', async () => {
		const { c, state, hub } = await ready();
		await c.setOption('model', 'opus');
		expect(state.options.find((o) => o.id === 'model').currentValue).toBe('opus');
		void c.send('!slow');
		await until(() => c.busy.peek());
		await c.setOption('effort', 'low');
		expect(state.options.find((o) => o.id === 'effort').currentValue).toBe('medium'); // not yet
		c.cancel();
		await until(() => state.options.find((o) => o.id === 'effort').currentValue === 'low');
		expect(hub.choices('claude')).toEqual({ model: 'opus', effort: 'low' });
		await c.setOption('bogus', 'x');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', tone: 'error' });
		// A new session: the choices go with session/new; an agent that ignores the model gets it set after.
		state.options = state.options.map((o) => (o.id === 'model' ? { ...o, currentValue: 'sonnet' } : o));
		await c.reset();
		await until(() => c.phase.peek() === 'ready' && state.news.length === 2);
		expect(state.news[1].configOptions).toEqual([
			{ configId: 'model', value: 'opus' },
			{ configId: 'effort', value: 'low' },
			{ configId: 'bogus', value: 'x' },
		]);
		await until(() => c.configOptions.peek().find((o) => o.id === 'model')?.currentValue === 'opus');
	});

	test('modes: set, denied modes refused here, rollback when the device refuses', async () => {
		const { c, state } = await ready();
		await c.setMode('acceptEdits');
		expect(state.modes.currentModeId).toBe('acceptEdits');
		state.denied = ['bypassPermissions'];
		await c.setMode('bypassPermissions'); // the device's info is from before: it refuses (-32001)
		expect(c.modes.peek()?.current).toBe('acceptEdits');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', tone: 'error' });
		await c.refreshAgents();
		const before = c.items.peek().length;
		await c.setMode('bypassPermissions'); // now known: not even asked
		expect(c.items.peek().length).toBe(before);
	});

	test('another agent: nothing written → changed in place; in the app folder with a thread → continues the same conversation', async () => {
		const { c, state, hub } = await ready();
		await c.setAgent('codex');
		await until(() => c.phase.peek() === 'ready' && state.inits.length === 2);
		expect(state.inits[1]._meta.webacp.agent).toBe('codex');
		expect(hub.conversations.peek()).toHaveLength(1);
		await c.send('hello');
		const first = c.sessionId.peek();
		await c.setAgent('claude');
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Now with Claude Code.' });
		await c.send('go on');
		expect(state.news.at(-1)._meta).toEqual({ webacp: { continues: first } });
		expect(hub.history.peek()).toHaveLength(1);
		expect(hub.history.peek()[0]!.segments).toEqual([first, c.sessionId.peek()]);
	});

	test('another agent outside the app folder: a new conversation; installing guides', async () => {
		const { c, hub } = await ready();
		await c.useFolder('/home/u/projects');
		await until(() => c.phase.peek() === 'ready' && c.cwd.peek() === '/home/u/projects');
		await c.send('hi');
		await c.setAgent('codex');
		expect(hub.conversations.peek()).toHaveLength(2);
		expect(hub.current.peek().agentId.peek()).toBe('codex');
		expect(c.agentId.peek()).toBe('claude');
		expect(hub.installGuide('goose')).toMatchObject({ site: 'https://block.github.io/goose/' });
		expect(hub.installGuide('weird').note).toContain('Install this agent');
		expect(hub.installGuide('cursor')).toEqual(hub.installGuide('weird'));
	});

	test('folders: list, create, browse, share and unshare; lockRoots refuses; recent folders', async () => {
		const { c, state, hub } = await ready();
		expect((await c.listFolders()).folders.map((f) => f.path)).toEqual(['/home/u/projects']);
		expect((await c.listFolders('/home/u/projects')).folders[0]!.name).toBe('site');
		expect(await c.createFolder('/home/u/projects', 'idea')).toBe('/home/u/projects/idea');
		expect((await c.browse()).folders[0]).toEqual({ name: 'u', path: '/home/u', shared: false, kind: 'home' });
		expect(await c.addRoot('~/work')).toBe('/home/u/work');
		expect(hub.info.peek()?.roots).toEqual(['/home/u/projects', '/home/u/work']);
		await c.removeRoot('/home/u/work');
		expect(hub.info.peek()?.roots).toEqual(['/home/u/projects']);
		state.lockRoots = true;
		await c.refreshAgents();
		await expect(c.addRoot('/x')).rejects.toThrow('does not let pages change');
		await expect(c.browse()).rejects.toThrow('does not let pages change');
		expect(hub.recentFolders.peek()).toEqual(['/home/u/webacp-apps/genui.test']);
	});

	test('opening a file: image, text, download; offline and method-missing notices (A8)', async () => {
		const { c, state, env, world } = await ready();
		state.files.set('/home/u/projects/a.png', { mime: 'image/png', base64: 'iVBORw==' });
		state.files.set('/home/u/projects/n.md', { mime: 'text/markdown', text: '# n' });
		state.files.set('/home/u/projects/r.pdf', { mime: 'application/pdf', base64: 'JVBE' });
		c.openFile('/home/u/projects/a.png');
		c.openFile('/home/u/projects/n.md');
		c.openFile('/home/u/projects/r.pdf');
		c.openFile('/elsewhere');
		await until(() => c.items.peek().length === 3 && env.downloads.length === 1);
		expect(c.items.peek().map((i) => i.kind).sort()).toEqual(['file', 'image', 'notice']);
		expect(env.downloads).toEqual(['r.pdf']);
		delete world.handlers['_webacp/file/read'];
		c.openFile('/home/u/projects/n.md');
		await until(() => c.items.peek().length === 4);
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', text: 'Update webacp on your computer to open files.' });
		world.conns.at(-1)!.dropped();
		await until(() => c.status.peek() !== 'online');
		c.openFile('/home/u/projects/n.md');
		expect(c.items.peek().at(-1)).toMatchObject({ text: 'Your computer is not connected, so the file cannot be opened.' });
	});

	test('an old device: a voice message needs an update; before 0.1.2 a card with the command', async () => {
		const { c, state } = await ready({ version: '0.1.0' });
		await c.send('', { recording: { data: 'UklGRg==', mime: 'audio/wav', seconds: 1, url: 'blob:x' } });
		expect(c.items.peek().map((i) => i.kind)).toEqual(['user', 'update']);
		expect(c.items.peek()[1]).toMatchObject({ device: 'test-mac', version: '0.1.0', why: 'Voice message', commands: { unix: 'curl -fsSL https://webacp.dev/install.sh | sh' } });
		expect(state.prompts).toEqual([]);
	});
});

test('the computer is at the relay but not ready to answer yet (webacp just started): tried again by itself, nothing said to have failed', async () => {
	const t = await setup({ page: { timing: { handshake: 60, backoff: () => 30 } } });
	stops.push(() => t.hub.stop());
	t.world.latency = 100; // every answer comes after the page has stopped waiting
	await t.hub.start();
	const c = t.hub.current.peek() as ConversationImpl;
	await until(() => t.world.conns.length >= 2, 'a second try');
	t.world.latency = 0;
	await until(() => c.phase.peek() === 'ready', 'ready', 5000);
	expect(c.items.peek()).toEqual([]);
	expect(t.world.conns.every((x) => x.frames.every((f) => f.includes('_webacp/e2e')))).toBe(true);
});

describe('more pickers', () => {
	test('the app folder: made on first use and used; the list of recorded conversations reloaded', async () => {
		const { c, hub } = await ready();
		await c.useFolder('/home/u/projects');
		await until(() => c.cwd.peek() === '/home/u/projects' && c.phase.peek() === 'ready');
		expect(c.inAppFolder.peek()).toBe(false);
		await c.useAppFolder();
		await until(() => c.inAppFolder.peek() && c.phase.peek() === 'ready');
		expect(c.hasAppFolder.peek()).toBe(true);
		expect(hub.recentFolders.peek().slice(0, 2)).toEqual(['/home/u/webacp-apps/genui.test', '/home/u/projects']);
	});

	describe('an app about the person\'s project (chat.folder)', () => {
		/** `folders`: what the shared folder holds, hidden ones only when asked for (as a device answers). */
		const project = async (folders: string[], store: { prefs?: ReturnType<typeof memoryPrefs> } = {}) => {
			const t = await setup({ page: { projectFolder: true, ...store } });
			stops.push(() => t.hub.stop());
			t.world.handlers['_webacp/folders'] = (p: any) => ({ path: p.path ?? null, parent: null, folders: folders.filter((f) => p.hidden || !f.startsWith('.')).map((name) => ({ name, path: `${p.path}/${name}` })) });
			await t.hub.start();
			const c = t.hub.current.peek() as ConversationImpl;
			await until(() => t.hub.listed.peek(), 'the computer answered');
			return { ...t, c };
		};

		test('none chosen: nothing starts, a message is not sent; once chosen it works there', async () => {
			const { c, state, hub, env } = await project(['shop']);
			expect([c.needsProject.peek(), c.cwd.peek(), c.phase.peek()]).toEqual([true, '', 'idle']);
			await c.send('Question me');
			// A toast: the empty page, with its button to choose one, stays.
			expect([c.items.peek(), hub.toasts.peek().map((t) => t.text)]).toEqual([[], ['Choose a project first.']]);
			let mics = 0;
			Object.assign(env, { openMic: async () => (mics++, null) });
			await c.voice.record();
			await c.voice.converse(true);
			expect([mics, c.voice.message.peek(), c.voice.conversing.peek()]).toEqual([0, null, false]);
			expect(state.prompts).toEqual([]);
			await c.useFolder('/home/u/projects/shop');
			await until(() => c.phase.peek() === 'ready', 'ready in the project');
			expect(c.needsProject.peek()).toBe(false);
			await c.send('Question me');
			expect(state.prompts.length).toBe(1);
		});

		test('the one shared folder is a project itself: chosen, never the app\'s own folder', async () => {
			const { c } = await project(['.git', 'src']);
			await until(() => c.phase.peek() === 'ready', 'ready');
			expect([c.needsProject.peek(), c.cwd.peek(), c.inAppFolder.peek()]).toEqual([false, '/home/u/projects', false]);
		});

		test('the project chosen last time is used again', async () => {
			const prefs = memoryPrefs();
			const first = await project(['shop'], { prefs });
			await first.c.useFolder('/home/u/projects/shop');
			first.hub.stop();
			const again = page(first.world, first.kv, { projectFolder: true, prefs });
			stops.push(() => again.hub.stop());
			await again.hub.start();
			const c = again.hub.current.peek() as ConversationImpl;
			await until(() => c.phase.peek() === 'ready', 'ready');
			expect([c.needsProject.peek(), c.cwd.peek()]).toEqual([false, '/home/u/projects/shop']);
		});
	});

	test('read aloud on a 0.8 device: this browser\'s voice, the device never asked, also with the computer\'s chosen before', async () => {
		const prefs = memoryPrefs();
		prefs.setItem('genui:test:chat.voiceOut', 'computer');
		const { c, hub, state, env, world } = await ready({ page: { prefs } });
		expect(hub.info.peek()?.speech).toEqual({ engine: null });
		await c.send('!say Hello there. How are you today?');
		const reply = c.items.peek().find((i) => i.kind === 'agent')!;
		c.readAloud(reply.id);
		await until(() => env.spoken.length > 0 && !hub.speaking.peek());
		expect(env.spoken.join(' ')).toContain('Hello there.');
		expect(state.speaks).toEqual([]);
		expect(world.conns.flatMap((x) => x.sent('_webacp/speak'))).toEqual([]);
		expect(hub.toasts.peek()).toEqual([]);
	});

	test('read aloud: the browser\'s voice by default; the computer\'s when chosen on a device that has one (before 0.7); again stops', async () => {
		const { c, hub, state, env } = await ready({ version: '0.6.0' });
		await c.send('!say Hello there. How are you today?');
		const reply = c.items.peek().find((i) => i.kind === 'agent')!;
		expect(hub.voiceOut.peek()).toBe('browser');
		hub.setVoiceOut('computer');
		c.readAloud(reply.id);
		expect(hub.speakingId.peek()).toBe(reply.id);
		await until(() => state.speaks.length > 0 && !hub.speaking.peek());
		expect(state.speaks.join(' ')).toContain('Hello there.');
		hub.setVoiceOut('browser');
		c.readAloud(reply.id);
		await until(() => env.spoken.length > 0 && !hub.speaking.peek());
		c.readAloud(reply.id);
		expect(hub.speaking.peek()).toBe(true);
		c.readAloud(reply.id); // the same reply again: stop
		expect([hub.speaking.peek(), hub.speakingId.peek()]).toEqual([false, 0]);
	});

	test('the computer\'s voice gone meanwhile (-32002, updated to 0.7+): this browser\'s voice at once, no error', async () => {
		const { c, hub, state, env } = await ready({ version: '0.6.0' });
		hub.setVoiceOut('computer');
		await c.send('!say Hello there. How are you today?');
		const reply = c.items.peek().find((i) => i.kind === 'agent')!;
		state.version = '0.8.0'; // the device answers as 0.8 now, its info still says it speaks
		c.readAloud(reply.id);
		await until(() => env.spoken.length > 0 && !hub.speaking.peek());
		expect(env.spoken.join(' ')).toContain('Hello there.');
		expect(hub.info.peek()?.speech).toEqual({ engine: null });
		expect(hub.toasts.peek()).toEqual([]);
	});

	test('another of the app\'s relays (agent.relays): its own pairing (none here), the old connection closed; any other refused', async () => {
		const { hub, c, env, world } = await ready({ page: { relays: ['ws://localhost:9'] } });
		expect(hub.relays).toEqual([world.relay, 'ws://localhost:9']);
		await expect(hub.setRelay('http://nope')).rejects.toThrow('This app does not connect through http://nope');
		await expect(hub.setRelay('wss://relay.elsewhere.example')).rejects.toThrow('does not connect through wss://relay.elsewhere.example');
		expect(hub.relay.peek()).toBe(world.relay);
		await hub.setRelay('ws://localhost:9');
		expect(hub.relay.peek()).toBe('ws://localhost:9');
		expect(env.prefs.getItem('genui:test:chat.relayChoice')).toBe('ws://localhost:9');
		expect(hub.device.peek()).toBeNull();
		expect(c.indicator.peek()).toBe('unpaired');
	});

	test('a saved relay choice: kept while the app allows it; one it no longer allows (or an old page\'s `relay` key) falls back to agent.relay', async () => {
		const prefs = memoryPrefs();
		prefs.setItem('genui:test:chat.relayChoice', 'ws://localhost:9');
		prefs.setItem('genui:test:chat.relay', 'ws://localhost:7');
		const world = await new World().local();
		chatAgent(world);
		const kept = page(world, memoryBackend(), { prefs, relays: ['ws://localhost:9'] });
		expect(kept.hub.relay.peek()).toBe('ws://localhost:9');
		const gone = page(world, memoryBackend(), { prefs });
		expect(gone.hub.relay.peek()).toBe(world.relay);
		expect([prefs.getItem('genui:test:chat.relayChoice'), prefs.getItem('genui:test:chat.relay')]).toEqual([null, null]);
	});

	test('an invitation naming a relay the app does not use: refused with a reason, nothing paired, the relay unchanged', async () => {
		const id = 'AbCdEfGhIjKlMnOpQr';
		const other = encodeURIComponent('wss://relay.elsewhere.example');
		const world = await new World().local();
		chatAgent(world);
		const p = page(world, memoryBackend(), { hash: `#join=${id}&relay=${other}` });
		stops.push(() => p.hub.stop());
		await p.hub.start();
		expect(p.hub.relay.peek()).toBe(world.relay);
		expect(p.hub.pairing.peek()).toMatchObject({ state: 'ended', note: expect.stringContaining('does not connect through wss://relay.elsewhere.example') });
		expect(p.hub.toasts.peek().at(-1)).toMatchObject({ tone: 'error' });
		expect(world.codes.size).toBe(0);
		// A scanned one: the same.
		expect(p.hub.join(`webacp:join?invite=${id}&relay=${other}`)).toBe(true);
		await Bun.sleep(20);
		expect([p.hub.relay.peek(), world.codes.size]).toEqual([world.relay, 0]);
		// One naming the app's own relay pairs as before.
		expect(p.hub.join(`webacp:join?invite=${id}&relay=${encodeURIComponent(world.relay)}`)).toBe(true);
		await until(() => p.hub.pairing.peek().state === 'waiting' || world.codes.size > 0, 'pairing started');
	});

	test('an unknown #c= target: a notice, the address cleared', async () => {
		const t = await setup({ page: { hash: '#c=gone' } });
		stops.push(() => t.hub.stop());
		await t.hub.start();
		const c = t.hub.current.peek();
		await until(() => c.items.peek().length === 1);
		expect(c.items.peek()[0]).toMatchObject({ kind: 'notice', text: 'That conversation is not on this computer yet (or it has not synced).' });
		expect(t.env.hashes.at(-1)).toBe('');
	});

	test('the computer’s agents are named offline too, as last seen there', async () => {
		const { c, hub } = await ready();
		const id = c.agentId.peek();
		const name = hub.info.peek()!.agents.find((a) => a.id === id)!.name;
		expect(hub.agentNameOf(id)).toBe(name);
		(hub as any).info.set(null); // the computer gone, the page loaded afresh
		expect(hub.agentNameOf(id)).toBe(name);
		expect(hub.agentNameOf('never-seen')).toBe('');
	});

	test('the address names a conversation only once it is in the list: a session not used yet is in none', async () => {
		const { c, hub } = await ready();
		const env = hub.env as unknown as { hashes: string[] };
		await until(() => !!c.conversationId.peek(), 'the session made ahead');
		expect(env.hashes.at(-1) ?? '').toBe('');
		await c.send('hi');
		await until(() => env.hashes.at(-1) === `#c=${c.conversationId.peek()}`, 'named once listed');
	});
});

describe('the app folder, notifications, account', () => {
	test('goals and proposals on a 0.8 device (the goal loop deleted): never asked, nothing shown, no error', async () => {
		const { c, state, hub, world } = await ready();
		state.goals = [{ file: 'run.md', title: 'Run 5 km', steps: {}, waiting: [], toVerify: [] }];
		await c.send('hi');
		await c.send('again');
		await hub.loadLoop();
		expect(state.goalCalls).toBe(0);
		expect(world.conns.flatMap((x) => [...x.sent('_webacp/goals'), ...x.sent('_webacp/proposals')])).toEqual([]);
		expect([hub.goals.peek(), hub.proposals.peek(), hub.toasts.peek()]).toEqual([[], [], []]);
		expect(c.items.peek().some((i) => i.kind === 'notice')).toBe(false);
	});

	test('goals and proposals: a device that answers "method not found" after all is not asked again', async () => {
		const { c, state, hub } = await ready({ version: '0.7.0' });
		state.version = '0.8.0'; // its info still says 0.7 (as a device that updated under the page)
		await c.send('hi');
		await until(() => state.goalCalls >= 1);
		await Bun.sleep(50); // the loads already under way (after the list and after the turn) answer
		const calls = state.goalCalls;
		await c.send('again');
		await hub.loadLoop();
		expect(state.goalCalls).toBe(calls);
		expect([hub.goals.peek(), hub.toasts.peek()]).toEqual([[], []]);
	});

	test('goals and proposals (devices 0.3 to 0.7): loaded after a turn in the app folder; answering a proposal', async () => {
		const { c, state, hub } = await ready({ version: '0.7.0' });
		state.goals = [{ file: 'run.md', title: 'Run 5 km', status: 'doing', steps: { total: 6, verified: 2, selfReported: 1 }, waiting: ['Choose a rhythm'], toVerify: [], recheck: { text: 'soon', date: '2026-12-14', due: false } }];
		state.proposals = [{ file: 'p.md', title: 'Change', status: 'open', text: 'T' }];
		await c.send('hi');
		await until(() => hub.goals.peek().length === 1 && hub.proposals.peek().length === 1);
		expect(hub.goals.peek()[0]).toMatchObject({ title: 'Run 5 km', steps: { total: 6, verified: 2, selfReported: 1 } });
		await hub.answerProposal('p.md', 'approved', 'ok');
		expect(state.answers).toEqual([{ file: 'p.md', answer: 'approved', note: 'ok' }]);
		expect(hub.toasts.peek().at(-1)!.text).toContain('Approved');
	});

	test('a legacy guide proposal waits for the person; neither decision starts a turn', async () => {
		const { c, state, hub } = await ready({ version: '0.7.0' });
		const change = { file: 'guide.md', title: 'Guide', status: 'open', changes: 'Edit business/GUIDE.md', why: 'Costs one extra check', text: 'Details' };
		state.proposals = [change, { ...change, file: 'rule.md' }];
		await c.send('Review the guide');
		await until(() => hub.proposals.peek().length === 2);
		expect(hub.proposals.peek()[0]).toEqual(change);
		expect(state.answers).toEqual([]);
		const turns = state.prompts.length;
		await hub.answerProposal('guide.md', 'approved');
		await hub.answerProposal('rule.md', 'declined', 'Keep this rule');
		expect(state.answers).toEqual([
			{ file: 'guide.md', answer: 'approved' },
			{ file: 'rule.md', answer: 'declined', note: 'Keep this rule' },
		]);
		expect(state.prompts).toHaveLength(turns);
	});

	test('streaming cannot keep postponing a pending notification while away', async () => {
		const grace = 8713;
		const { c, hub, env } = await ready({ page: { timing: { notifyGrace: grace } } });
		await hub.enableNotifications();
		hub.focused.set(false);
		const timer = hub.env.setTimeout;
		const pending: (() => void)[] = [];
		hub.env.setTimeout = (fn, ms) => ms === grace ? (pending.push(fn), undefined) : timer(fn, ms);
		try {
			c.thread.push({ kind: 'permission', title: 'Confirm', options: [], rpcId: 'p', expiresAt: Date.now() + 5000 });
			for (let i = 0; i < 100; i++) c.thread.append('agent', 'word ');
			expect(pending).toHaveLength(1);
			pending[0]!();
			expect(env.notes.map(n => n.body)).toEqual(['Confirm']);
			c.thread.set([]);
			expect(env.notes[0]!.closed).toBe(true);
		} finally {
			hub.env.setTimeout = timer;
		}
	});

	test('"a conversation needs you": after the grace, only while away, with a tag; closed when answered', async () => {
		const { c, env, hub } = await ready();
		await hub.enableNotifications();
		expect(hub.notifyOn.peek()).toBe(true);
		void c.send('!permission');
		await until(() => c.waitingItem.peek());
		await Bun.sleep(40);
		expect(env.notes).toEqual([]); // on screen: nothing rings
		hub.focused.set(false);
		await until(() => env.notes.length === 1, 'rang');
		expect(env.notes[0]).toMatchObject({ body: 'Write notes.md', tag: `genui:${c.sessionId.peek()}` });
		c.answerPermission(c.waitingItem.peek()!.id, 'once');
		await until(() => env.notes[0]!.closed);
	});

	test('$account reaches every conversation\'s blocks, also later ones', async () => {
		const { hub, surfaces } = await ready();
		hub.setAccount({ signedIn: true, address: '0xabc' });
		expect(surfaces(0).runtimeState.get('account')).toEqual({ signedIn: true, address: '0xabc' });
		await hub.current.peek().send('x');
		await hub.newConversation();
		expect(surfaces(1).runtimeState.get('account')).toEqual({ signedIn: true, address: '0xabc' });
	});
});

describe('voice', () => {
	test('a voice message: levels for the meter, sent on finish with the text; under half a second dropped', async () => {
		const { c, world } = await ready({ page: { mic: () => fakeMic([0.2, 0.4, 0.6], 2) } });
		await c.voice.record();
		// One bar per 70 ms holds the loudest frame since the last bar: how many frames share
		// a bar depends on the machine's speed, so only the peak is certain.
		await until(() => (c.voice.message.peek()?.levels.length ?? 0) >= 2);
		const levels = c.voice.message.peek()!.levels;
		expect(Math.max(...levels)).toBe(0.6);
		expect(levels.every((l) => l >= 0 && l <= 0.6)).toBe(true);
		await c.voice.finish('with text');
		expect(c.voice.message.peek()).toBeNull();
		// What the page sent (a 0.8 device then turns the audio into a note for the agent).
		const sent = world.conns.flatMap((x) => x.sent('session/prompt'));
		expect(sent[0]!.params.prompt.slice(0, -1).map((b: any) => b.type)).toEqual(['audio', 'text']);
	});

	test('a voice conversation on a 0.8 device: not started, the reason said (no recognition on the computer); voice messages still go', async () => {
		let opened = 0;
		const { c } = await ready({ page: { mic: () => (opened++, fakeMic([], 1)) } });
		await c.voice.converse(true);
		expect([c.voice.conversing.peek(), c.voice.conversation.peek(), opened]).toEqual([false, null, 0]);
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'notice', text: expect.stringContaining('needs speech recognition, and WebACP on test-mac no longer has it') });
		await c.voice.record();
		await c.voice.finish();
		expect(c.items.peek().some((i) => i.kind === 'user' && !!i.audio && i.heard === 'agent')).toBe(true);
	});

	test('a voice conversation with an agent that takes audio itself: allowed on a 0.8 device', async () => {
		const { c } = await ready({ promptCaps: { audio: true }, page: { mic: () => fakeMic([], 1) } });
		await c.voice.converse(true);
		expect(c.voice.conversing.peek()).toBe(true);
		await c.voice.converse(false);
	});

	test('a voice conversation (a 0.4–0.6 device): sends on a pause, the spoken-reply preamble, the reply read aloud by the computer; barge-in', async () => {
		// Frames come every ~2 ms here: 150 of them are enough of a voice to send (MIN_SPEECH_MS).
		const speech = [...Array(150).fill(0.5), ...Array(400).fill(0)];
		const { c, state, hub, env } = await ready({ version: '0.6.0', page: { mic: () => fakeMic(speech, 1) } });
		hub.setVoiceOut('computer');
		const turns = new Turns();
		expect(turns.feed(0.5, 0) || turns.feed(0.5, 10) || turns.feed(0.5, 20) || turns.feed(0.5, 30)).toBe(false);
		expect(turns.feed(0, 40)).toBe(false);
		expect(turns.feed(0, 40 + turns.wait + 20)).toBe(true);
		state.prompts.length = 0;
		hub.setVoiceSend('auto');
		await c.voice.converse(true);
		expect(c.voice.conversing.peek()).toBe(true);
		await until(() => state.prompts.length === 1, 'sent after the pause', 4000);
		const blocks = state.prompts[0]!.prompt.filter((b: any) => !String(b.text ?? '').startsWith('<genui-guide>'));
		// The recording first (the device titles a conversation with the first text, its transcript), then the preamble.
		expect(blocks[0].type).toBe('audio');
		expect(blocks[1].text).toMatch(/^\(Voice conversation: your reply will be read aloud/);
		await until(() => env.played.length + state.speaks.length > 0, 'spoken');
		expect(state.speaks.length).toBeGreaterThan(0); // the computer's voice (_webacp/speak)
		// Talking over the voice stops it.
		hub.speaker.say('a long sentence to interrupt');
		expect(hub.speaking.peek()).toBe(true);
		c.voice.tap();
		expect(hub.speaking.peek()).toBe(false);
		c.voice.toggleMute();
		expect(c.voice.conversation.peek()?.phase).toBe('muted');
		await c.voice.converse(false);
		expect(c.voice.conversation.peek()).toBeNull();
	});

	test('an interruption: the rest of the turn is not read aloud, the turn is stopped, the next voice message says what was heard', async () => {
		const { c, state, hub } = await ready({ version: '0.6.0', page: { mic: () => fakeMic([], 1) } });
		hub.setVoiceOut('computer');
		const cv = c as unknown as ConversationImpl;
		await c.voice.converse(true);
		const recording = { data: 'UklGRg==', mime: 'audio/wav', seconds: 1, url: 'blob:x' };
		// The agent goes on after the Stop reaches it (as a real one may, for a moment).
		const first = c.send('!say First sentence is here. \n!wait 300\n!say Third sentence arrives late.', { recording });
		await until(() => state.speaks.some((t) => t.includes('First')), 'the first sentence spoken');
		cv.voiceInterrupted();
		await until(() => state.cancels > 0, 'the turn stopped');
		await first;
		await until(() => !c.busy.peek(), 'the turn over');
		expect(state.speaks.join(' ')).not.toContain('Third');
		await c.send('!say Fine.', { recording });
		const notes = (p: any) => p.prompt.filter((b: any) => /the person stopped your last/.test(String(b.text ?? '')));
		expect(notes(state.prompts.at(-1)!).length).toBe(1);
		expect(notes(state.prompts.at(-1)!)[0]._meta).toEqual({ webacp: { context: true } });
		// The next turn is read aloud again; the note went once.
		await until(() => state.speaks.some((t) => t.includes('Fine')), 'the next reply spoken');
		await c.send('!say Again.', { recording });
		expect(notes(state.prompts.at(-1)!).length).toBe(0);
		await c.voice.converse(false);
	});

	test('long voice messages waiting for a turn go out in turns of their own: together they would be too large to send', async () => {
		const { c, state } = await ready();
		// Five minutes of 16 kHz WAV is ~13 million base64 characters.
		const big = (n: number) => ({ data: String(n).repeat(13_000_000), mime: 'audio/wav', seconds: 300, url: 'blob:x' });
		const working = c.send('!wait 300');
		await until(() => c.busy.peek(), 'the agent working');
		const before = state.prompts.length;
		const errors: string[] = [];
		const one = c.send('', { recording: big(1) }).catch((e) => void errors.push(String(e)));
		const two = c.send('', { recording: big(2) }).catch((e) => void errors.push(String(e)));
		await working;
		await until(() => state.prompts.length >= before + 3, 'both sent', 8000);
		await Promise.all([one, two]);
		expect(errors).toEqual([]);
		// Each prompt carried one recording (a 0.8 device saved it and gave the agent its path).
		const audio = state.prompts.slice(before + 1).map((p) => p.prompt.filter((b: any) => b.type === 'audio' || /saved at \/tmp\/webacp\/voice\//.test(String(b.text ?? ''))).length);
		expect(audio).toEqual([1, 1]);
		expect(state.voiceFiles.length).toBe(2);
	});

	test('sentences for speech: first clause early, code skipped, short pieces joined; speakable text; languages', () => {
		const s = new Sentences();
		expect(s.take('Well, here we go')).toEqual(['Well, here we go'.slice(0, 0) || 'Well,'].filter((x) => x.length >= 8));
		const t = new Sentences();
		expect(t.take('Hello there, my friend. This is fine. ```js\ncode();\n``` After code. Unfinished')).toEqual(['Hello there,', 'my friend. This is fine.', 'After code.']);
		expect(t.take('Hello there, my friend. This is fine. ```js\ncode();\n``` After code. Unfinished', true)).toEqual(['Unfinished']);
		expect(speakable('## Title\n**bold** [link](https://x.y) `code` $x^2$ https://a.b')).toBe('Title bold link code');
		expect(speakable('literal {{fig-12}}')).toBe('literal {{fig-12}}');
		expect(languageOf('你好，世界')).toBe('zh-CN');
		expect(languageOf('hello')).toBeUndefined();
	});

	test('the speaker: the computer\'s clips in order, the browser\'s voice when the computer fails', async () => {
		const played: string[] = [];
		const spoken: string[] = [];
		const out = { play: async (src: string) => void played.push(src), speak: async (t: string) => void spoken.push(t), stop() {}, unlock() {} };
		const speaker = new Speaker(out);
		let n = 0;
		speaker.synth = async (text) => {
			if (text === 'bad') throw new Error('no voice');
			return { mimeType: 'audio/mp4', data: `${++n}` };
		};
		const errors: string[] = [];
		speaker.onerror = (e) => void errors.push(e);
		speaker.say('one');
		speaker.say('bad');
		speaker.say('two');
		await until(() => !speaker.busy);
		expect(played).toEqual(['data:audio/mp4;base64,1', 'data:audio/mp4;base64,2']);
		expect(spoken).toEqual(['bad']);
		expect(errors).toEqual(['no voice']);
	});

	test('WAV: 16 kHz mono 16-bit PCM header and clamped samples', () => {
		const wav = encodeWav(new Float32Array([0, 1, -1, 2]));
		const v = new DataView(wav.buffer);
		const tag = (at: number) => String.fromCharCode(...wav.slice(at, at + 4));
		expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
		expect([v.getUint16(20, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true), v.getUint32(40, true)]).toEqual([1, 1, 16000, 16, 8]);
		expect([v.getInt16(44, true), v.getInt16(46, true), v.getInt16(48, true), v.getInt16(50, true)]).toEqual([0, 32767, -32768, 32767]);
	});
});

describe('config and instructions', () => {
	test('chat config: validated, optional, defaults', () => {
		const base = { id: 'demo', brand: { name: 'Demo' } };
		const ok = validateConfig({ ...base, chat: { greeting: { en: 'Hi', zh: '你好' }, placeholder: 'Ask', suggestions: ['Plain', { icon: 'send', text: 'With icon', prompt: 'Long prompt' }], tools: { device: false, ui_ask: true }, widgets: false } });
		expect(ok.ok && ok.value.chat).toEqual({ greeting: { en: 'Hi', zh: '你好' }, placeholder: 'Ask', suggestions: [{ text: 'Plain' }, { text: 'With icon', prompt: 'Long prompt', icon: 'send' }], tools: { device: false, ui_ask: true }, widgets: false, programKeys: true });
		const plain = validateConfig(base);
		expect(plain.ok && plain.value.chat).toBeUndefined();
		const bad = validateConfig({ ...base, chat: { greeting: {}, suggestions: [{ icon: 'nope', text: 'x' }, {}], tools: { show_widget: true, device: 'yes' }, widgets: 1, extra: 1 } });
		expect(bad.ok ? [] : bad.errors).toEqual([
			'chat: unknown field "extra" (expected greeting, placeholder, folder, suggestions, tools, widgets, context, programKeys)',
			'chat.widgets: must be true or false',
			'chat.greeting: must be a text, or {"en": …, "zh": …} with at least one of them',
			expect.stringContaining('chat.suggestions[0].icon: must be one of the built-in icons'),
			'chat.suggestions[1].text: is required (≤ 120 characters)',
			expect.stringContaining('chat.tools.show_widget: is not a page tool'),
			'chat.tools.device: must be true or false',
		]);
	});

	test('tool labels and groups follow the hub language; the names and the agent descriptions do not', async () => {
		const world = await new World().local();
		const hubs = (['en', 'zh'] as const).map((lang) => {
			const p = page(world, memoryBackend(), { lang });
			stops.push(() => p.hub.stop());
			return p.hub;
		});
		const [en, zh] = hubs.map((h) => h.tools.peek());
		expect(en!.map((t) => t.name)).toEqual([...TOOL_NAMES]);
		expect(zh!.map((t) => t.name)).toEqual([...TOOL_NAMES]);
		expect(zh!.map((t) => t.description)).toEqual(ALL_TOOLS.map((t) => t.description));
		expect(en!.find((t) => t.name === 'ui_render')!.label).toBe('Show interactive screens');
		expect(zh!.find((t) => t.name === 'ui_render')!.label).toBe('展示互动界面');
		const han = /[\u4e00-\u9fff]/;
		for (const t of zh!) expect(t.label).toMatch(han);
		for (const t of en!) expect(t.label).not.toMatch(han);
		expect(new Set(zh!.map((t) => t.label)).size).toBe(TOOL_NAMES.length);
		expect(hubs[0]!.toolGroups.map((g) => [g.id, g.title])).toEqual([
			['interface', 'In the conversation'],
			['device', 'This device'],
			['schedule', 'Scheduled tasks'],
		]);
		for (const g of hubs[1]!.toolGroups) {
			expect(g.title).toMatch(han);
			expect(g.description).toMatch(han);
		}
	});

	test('fill: no space where an inserted Chinese phrase meets Chinese text; Latin keeps its spaces', () => {
		expect(fill('已与 {name} 配对。', { name: '你的电脑' })).toBe('已与你的电脑配对。');
		expect(fill('已与 {name} 配对。', { name: 'my-mac' })).toBe('已与 my-mac 配对。');
		expect(fill('{device} 上的 agent', { device: '书房电脑' })).toBe('书房电脑上的 agent');
		expect(fill('忘记 {name}？', { name: '你的电脑' })).toBe('忘记你的电脑？');
		expect(fill('已发送 {n} 个文件', { n: 3 })).toBe('已发送 3 个文件');
		expect(fill('Paired with {name}. Code {code}', { name: '你的电脑', code: '123 456' })).toBe('Paired with 你的电脑. Code 123 456');
		expect(fill('{a} {b} 和 {missing}', { a: '甲', b: '乙' })).toBe('甲 乙和 {missing}');
	});

	test('the tool list used by config matches the tools', () => {
		expect([...TOOL_NAMES]).toEqual(ALL_TOOLS.map((t) => t.name));
		for (const t of ALL_TOOLS) {
			expect(t.name).toMatch(/^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/); // the device's rule (§3.2)
			expect(t.name.length).toBeLessThanOrEqual(48);
			expect(t.inputSchema.type).toBe('object');
		}
	});

	test('instructions: the fixed part is tight; with domain text never over 8000 code points', () => {
		const core = coreInstructions();
		expect(core.length).toBeLessThan(3800);
		expect(coreInstructions(false)).not.toContain('widgets');
		expect(chatInstructions('Domain.')).toContain('About this app (from its makers):\nDomain.');
		const long = chatInstructions('😀'.repeat(9000));
		expect(Array.from(long).length).toBe(8000);
		expect(long.endsWith('…')).toBe(true);
		const guide = firstPromptGuide('GUIDE', [{ topic: 'chart', title: 'Charts' }], 'Domain');
		expect(guide).toBe('<genui-guide>\nGUIDE\n\nMORE REFERENCE (ui_guide with a topic): chart (Charts).\n\nDomain\n</genui-guide>');
	});
});
