// Local first: what this browser has is on screen before the computer answers, and the
// connection comes up behind it without showing anything again. Against the fake device
// (tests/fake-relay.ts); the account gate against a fake sub3 written here (a fetch stub,
// session tokens signed with a real Ed25519 key) and a DOM stand-in just big enough for
// the gate's panels.
import { describe, expect, test } from 'bun:test';
import { createAccount, firstGate } from '../src/account/account.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { AgentItem, Item, LoadState, PrefStore } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import type { AccountConfig } from '../src/app/config.ts';
import { pickStrings } from '../src/i18n/i18n.ts';
import { effect } from '../src/signal.ts';
import { memoryBackend } from '../src/storage.ts';
import { b64url } from '../../clients/ts/base64url.ts';
import { page, until } from './chat-kit.ts';
import { World, chatAgent } from './fake-relay.ts';
import { accountFixture, fakeDom } from './chat-fixture.ts';

// Last made, first undone (see chat-accounts.test.ts).
const stops = accountFixture();

/** One browser tab that can reload (the same storage each time), and a computer that can be slow. */
async function tab(o: { park?: boolean } = {}) {
	const world = await new World({ park: o.park ?? true }).local();
	const state = chatAgent(world);
	const kv = memoryBackend();
	await world.paired(kv);
	const store = { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts() };
	const load = (session: PrefStore = store.session) => {
		const p = page(world, kv, { ...store, session });
		stops.push(() => p.hub.stop());
		return p;
	};
	return { world, state, kv, store, load };
}

/** Holds every connection the page opens until `release()` (the relay is slow). */
function slowRelay(world: World) {
	const verify = world.verify.bind(world);
	let open!: () => void;
	const gate = new Promise<void>((r) => (open = r));
	world.verify = async (...args) => (await gate, verify(...args));
	return { release: () => open(), restore: () => (world.verify = verify) };
}

describe('after a reload, this browser first', () => {
	test('the tail of a long local transcript survives reload, a follow-up and another save', async () => {
		const t = await tab();
		const first = t.load();
		await first.hub.start();
		const c = first.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		c.thread.set(Array.from({ length: 10_000 }, (_, id) => ({ kind: id % 2 ? 'agent' : 'user', id, text: String(id) } as Item)));
		await c.send('past both boundaries');
		await c.flush();
		const key = t.world.device.id + ':' + c.sessionId.peek();
		first.hub.stop();
		await until(() => t.world.parked.length === 1);
		const next = t.load();
		await next.hub.start();
		const d = next.hub.current.peek() as ConversationImpl;
		await until(() => d.phase.peek() === 'ready');
		const restored = d.items.peek();
		await d.send('follow up');
		await d.flush();
		const saved = await t.store.transcripts.get(key);
		expect(saved?.items).toHaveLength(10_004);
		expect(restored).toHaveLength(10_002);
		expect(restored.every((item, i) => i >= 10_000 || ('text' in item && item.text === String(i)))).toBe(true);
		expect(saved!.items[10_001]).toMatchObject({ kind: 'agent', text: 'You said: past both boundaries' });
		expect(saved!.items.at(-1)).toMatchObject({ kind: 'agent', text: 'You said: follow up' });
	});

	test('the transcript is on screen before the connection exists; the computer answering keeps the same items (no flicker) and takes the agent back', async () => {
		const t = await tab();
		const first = t.load();
		await first.hub.start();
		const c = first.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		await c.send('remember me');
		await c.flush();
		first.hub.stop();
		await until(() => t.world.parked.length === 1, 'parked');

		const relay = slowRelay(t.world);
		const next = t.load();
		const started = next.hub.start();
		const d = next.hub.current.peek() as ConversationImpl;
		await until(() => next.hub.ready.peek(), 'ready from this browser');
		expect(d.status.peek()).not.toBe('online');
		expect(d.items.peek().map((i) => i.kind)).toEqual(['user', 'agent']);
		expect(d.restored.peek()?.sessionId).toBe('s1');
		expect(d.indicator.peek()).toBe('connecting');
		const shown = d.items.peek();
		// Every change of the item list from here on (none expected but appends).
		const lists: (readonly Item[])[] = [];
		const stop = effect(() => void lists.push(d.items.get()));
		stops.push(stop);
		const words = new Set<string>();
		stops.push(effect(() => void words.add(d.indicator.get())));
		relay.release();
		await started;
		await until(() => t.state.resumes.length === 1 && d.phase.peek() === 'ready', 'its own run taken back');
		expect(words.has('resuming')).toBe(true);
		expect(words.has('ready')).toBe(true);
		// The same item objects, in the same order: nothing was shown again.
		for (const list of lists) expect(list.slice(0, 2)).toEqual(shown as Item[]);
		expect(d.items.peek()[0]).toBe(shown[0]!);
		expect(d.items.peek()[1]).toBe(shown[1]!);
		expect(d.items.peek().filter((i) => i.kind === 'notice')).toEqual([]);
		expect([t.state.inits.length, t.state.loads.length]).toEqual([1, 0]);
		relay.restore();
	});

	test('a message written before the computer answers waits in the queue (visible), is sent once when it can be, and `send` settles then', async () => {
		const t = await tab();
		const first = t.load();
		await first.hub.start();
		const c = first.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		await c.send('hello');
		await c.flush();
		first.hub.stop();
		await until(() => t.world.parked.length === 1, 'parked');

		const relay = slowRelay(t.world);
		const next = t.load();
		const started = next.hub.start();
		const d = next.hub.current.peek() as ConversationImpl;
		await until(() => d.items.peek().length === 2, 'shown');
		let settled = false;
		const sending = d.send('written early').then(() => (settled = true));
		expect(d.queued.peek().map((q) => q.text)).toEqual(['written early']);
		expect(d.items.peek().length).toBe(2); // not in the thread yet: in the queue
		await Bun.sleep(30);
		expect(settled).toBe(false);
		relay.release();
		await started;
		await sending;
		expect(d.queued.peek()).toEqual([]);
		const prompts = t.state.prompts.filter((p) => JSON.stringify(p.prompt).includes('written early'));
		expect(prompts.length).toBe(1);
		expect(prompts[0]).toMatchObject({ sessionId: 's1' }); // after its own run was taken back
		expect((d.items.peek().at(-1) as AgentItem).text).toBe('You said: written early');
		await Bun.sleep(50);
		expect(t.state.prompts.filter((p) => JSON.stringify(p.prompt).includes('written early')).length).toBe(1);
		relay.restore();
	});

	test('the computer offline: this browser\'s copy, the indicator says so; the message waits and goes once it is back', async () => {
		const t = await tab();
		const first = t.load();
		await first.hub.start();
		const c = first.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		await c.send('hi');
		await c.flush();
		first.hub.stop();
		await until(() => t.world.parked.length === 1, 'parked');
		t.world.online = false;
		const next = t.load();
		await next.hub.start();
		const d = next.hub.current.peek() as ConversationImpl;
		await until(() => d.indicator.peek() === 'offline', 'offline');
		expect(d.items.peek().length).toBe(2);
		const sending = d.send('while away');
		expect(d.queued.peek().length).toBe(1);
		t.world.setOnline(true);
		await sending;
		expect(t.state.prompts.filter((p) => JSON.stringify(p.prompt).includes('while away')).length).toBe(1);
		expect(d.queued.peek()).toEqual([]);
	});
});

describe('opening a conversation this browser has no copy of', () => {
	/** Browser A talks; browser B (another key, nothing kept) lists it from the computer. */
	async function twoBrowsers() {
		const world = await new World().local();
		chatAgent(world);
		const kvA = memoryBackend();
		await world.paired(kvA);
		const a = page(world, kvA, { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts() });
		stops.push(() => a.hub.stop());
		await a.hub.start();
		const c = a.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		for (const words of ['one', 'two', 'three']) await c.send(words);
		const id = c.sessionId.peek();
		const kvB = memoryBackend();
		await world.paired(kvB);
		const b = page(world, kvB, { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts() });
		stops.push(() => b.hub.stop());
		await b.hub.start();
		await until(() => b.hub.history.peek().some((h) => h.sessionId === id), 'B lists it');
		expect(b.hub.listed.peek()).toBe(true);
		const d = b.hub.current.peek() as ConversationImpl;
		await until(() => d.phase.peek() === 'ready');
		return { world, id, b, d };
	}

	test('its loading state at once, the reading page by page with how far it got, then the content', async () => {
		const { world, id, b, d } = await twoBrowsers();
		world.recorder!.pageSize = 2;
		const seen: (LoadState | null)[] = [];
		stops.push(effect(() => void seen.push(d.loading.get())));
		await b.hub.openHistory(id);
		await until(() => d.items.peek().filter((i) => i.kind === 'user').length === 3, 'shown');
		const states = seen.filter((x): x is LoadState => !!x);
		expect(states[0]).toEqual({ from: 'browser', read: 0 });
		const reads = states.filter((x) => x.from === 'computer').map((x) => x.read);
		expect(reads[0]).toBe(0);
		expect(reads.length).toBeGreaterThan(3); // page by page
		expect(reads).toEqual([...reads].sort((x, y) => x - y));
		expect(d.loading.peek()).toBeNull();
	});

	test('the computer offline: a clear "offline" state (no notice in the thread); it is read when the computer is back, or on Retry', async () => {
		const { world, id, b, d } = await twoBrowsers();
		world.setOnline(false);
		await until(() => d.status.peek() === 'offline', 'offline');
		await b.hub.openHistory(id);
		await until(() => d.loading.peek()?.failed === 'offline', 'failed: offline');
		expect(d.items.peek()).toEqual([]);
		world.setOnline(true);
		await until(() => d.items.peek().filter((i) => i.kind === 'user').length === 3, 'read once back');
		expect(d.loading.peek()).toBeNull();
		// Retry while it is still away: the same honest state, no error thrown, nothing in the thread.
		await until(() => !d.reviving.peek() && d.phase.peek() === 'ready', 'its agent back');
		await d.reset();
		// Its new session is made before the computer goes away: a request sent while it is away waits for
		// it to come back (end-to-end encrypted, it goes out with the new keys), it is not answered meanwhile.
		await until(() => d.phase.peek() === 'ready', 'a new session');
		world.setOnline(false);
		await until(() => d.status.peek() === 'offline', 'offline again');
		await b.hub.openHistory(id);
		await until(() => d.loading.peek()?.failed === 'offline', 'failed: offline', 6000).catch((e) => {
			throw new Error(`${e.message} ${JSON.stringify({ loading: d.loading.peek(), status: d.status.peek(), phase: d.phase.peek(), items: d.items.peek().length, current: b.hub.current.peek() === d, convs: b.hub.conversations.peek().length })}`);
		});
		d.retryLoad();
		await until(() => d.loading.peek()?.failed === 'offline', 'still offline after Retry');
		expect(d.items.peek()).toEqual([]);
		// The connection drops in the middle of the reading: it comes back by itself and reads it again.
		world.setOnline(true);
		await until(() => d.items.peek().filter((i) => i.kind === 'user').length === 3, 'read once back');
		const read = world.handlers['_webacp/conversations/read']!;
		let drops = 1;
		world.handlers['_webacp/conversations/read'] = (p, conn, m) => {
			if (drops-- > 0) {
				(conn as any).dropped?.();
				return new Promise(() => {});
			}
			return read(p, conn, m);
		};
		await until(() => !d.reviving.peek() && d.phase.peek() === 'ready', 'its agent back');
		await d.reset();
		await b.hub.openHistory(id);
		await until(() => d.items.peek().filter((i) => i.kind === 'user').length === 3, 'read after the drop');
		expect(d.loading.peek()).toBeNull();
		expect(d.items.peek().filter((i) => i.kind === 'notice')).toEqual([]);
		world.handlers['_webacp/conversations/read'] = read;
	}, 15_000);
});

// ---- The first screen and the account gate ------------------------------------------------------

const ORIGIN = 'https://app.example';
const SITE = 'https://sub3.dev/sandbox';
const USER = '0xabcdef0123456789abcdef0123456789abcdef01';
const enc = new TextEncoder();
const json = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
const otherKeys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1', alg: 'EdDSA', use: 'sig' };

async function token(o: { exp?: number; key?: CryptoKey } = {}) {
	const now = Math.floor(Date.now() / 1000);
	const h = json({ alg: 'EdDSA', typ: 'JWT', kid: 'k1' });
	const p = json({ sub: USER, iss: SITE, aud: ORIGIN, iat: now, exp: o.exp ?? now + 86400 });
	return `${h}.${p}.${b64url(await crypto.subtle.sign({ name: 'Ed25519' }, o.key ?? keys.privateKey, enc.encode(`${h}.${p}`)))}`;
}

/** The account with a stored session (or none) and a sub3 that answers `access` (null: unreachable). */
function account(o: { gate: AccountConfig['gate']; stored?: string | null; remembered?: boolean; access?: 'active' | 'inactive' | null; jwks?: boolean }) {
	const restore = fakeDom();
	stops.push(restore);
	const store = new Map<string, string>();
	if (o.stored) store.set(`genui:sub3:${SITE}|acme/app:session`, JSON.stringify({ address: USER, token: o.stored, expiresAt: 0 }));
	const prefs = new Map<string, string>();
	if (o.remembered) prefs.set('account.active', JSON.stringify({ address: USER, level: 2, end: Math.floor(Date.now() / 1000) + 86400, lifetime: false }));
	const calls: string[] = [];
	let release: () => void = () => {};
	const held = new Promise<void>((r) => (release = r));
	const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
	const fetch = async (url: string) => {
		const path = new URL(url).pathname;
		calls.push(path);
		await held; // sub3 answers only when the test says so
		if (o.access === null) throw new TypeError('unreachable');
		if (path.endsWith('/.well-known/jwks.json')) return o.jwks === false ? new Response('', { status: 503 }) : reply({ keys: [jwk] });
		if (path.endsWith('/v1/access')) {
			const end = Math.floor(Date.now() / 1000) + 86400;
			const membership = o.access === 'active' ? { active: true, tier: 'pro', tierId: `0x${'0'.repeat(63)}2`, level: 2, start: 1, end, generation: '1', revision: '1', cycle: null } : null;
			return reply({ product: 'acme/app', productId: `0x${'aa'.repeat(32)}`, user: USER, membership, lifetime: [], chainId: 1, contract: `0x${'cc'.repeat(20)}`, blockNumber: 1, confirmed: true, checkedAt: 1 });
		}
		return new Response('{}', { status: 404 });
	};
	const gates: (unknown | null)[] = [];
	const { s } = pickStrings('en');
	const config: AccountConfig = { provider: 'sub3', product: 'acme/app', sandbox: true, site: SITE, gate: o.gate, minLevel: 1, lang: 'en' } as AccountConfig;
	const acc = createAccount(
		config,
		{ s, lang: 'en', storage: { getPref: (k) => prefs.get(k) ?? null, setPref: (k, v) => void (v === null ? prefs.delete(k) : prefs.set(k, v)) }, toast() {}, publish() {}, onGate: (panel) => void gates.push(panel) },
		{ fetch, prefs: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) }, location: { href: `${ORIGIN}/app/` } },
	);
	const open = () => gates.at(-1) === null;
	return { acc, gates, calls, release: () => release(), open };
}

describe('the first screen, from this browser alone', () => {
	test('the rules', () => {
		const yes = () => true;
		const no = () => false;
		const session = { address: USER };
		expect(firstGate('none', null, no, false)).toBe('open');
		expect(firstGate('login', null, no, false)).toBe('signin');
		expect(firstGate('login', session, no, false)).toBe('open');
		expect(firstGate('subscription', session, yes, false)).toBe('open');
		expect(firstGate('subscription', session, no, false)).toBeNull(); // "Checking…" until sub3 answers
		expect(firstGate('login', session, yes, true)).toBeNull(); // a sign-in result in the address
	});

	test('a stored session whose token is not expired: the app opens before any answer from sub3', async () => {
		const a = account({ gate: 'login', stored: await token(), access: 'active' });
		void a.acc.start();
		expect(a.open()).toBe(true);
		expect(a.acc.address()).toBe(USER); // the account's local data is known at once
		a.release();
		await until(() => a.acc.summary.peek()?.signedIn === true, 'verified');
		expect(a.open()).toBe(true);
		expect(a.gates.filter((g) => g !== null).length).toBe(1); // only the construction's "loading" before start
	});

	test('an expired token (by its own claims): the sign-in screen at once, no network needed to decide', async () => {
		const a = account({ gate: 'login', stored: await token({ exp: Math.floor(Date.now() / 1000) - 3600 }), access: 'active' });
		void a.acc.start();
		expect(a.open()).toBe(false);
		expect(a.gates.at(-1)).not.toBeNull();
		expect(a.acc.address()).toBeNull();
		a.release();
	});

	test('no stored session: the sign-in screen at once', async () => {
		const a = account({ gate: 'subscription', stored: null, access: 'active' });
		void a.acc.start();
		expect(a.open()).toBe(false);
		expect(a.acc.address()).toBeNull();
		a.release();
	});

	test('verification fails (a forged token): the app locks back to the sign-in screen', async () => {
		const a = account({ gate: 'login', stored: await token({ key: otherKeys.privateKey }), access: 'active' });
		void a.acc.start();
		expect(a.open()).toBe(true);
		a.release();
		await until(() => !a.open(), 'locked');
		expect(a.acc.address()).toBeNull();
	});

	test('"subscription": the membership last seen active opens at once; lapsed meanwhile, it locks to the paywall', async () => {
		const a = account({ gate: 'subscription', stored: await token(), remembered: true, access: 'inactive' });
		void a.acc.start();
		expect(a.open()).toBe(true);
		a.release();
		await until(() => !a.open(), 'locked to the plans');
		expect(a.acc.summary.peek()).toMatchObject({ signedIn: true, active: false });
	});

	test('"subscription" never seen active here: "Checking…" (neither screen can be chosen yet), then the app', async () => {
		const a = account({ gate: 'subscription', stored: await token(), remembered: false, access: 'active' });
		void a.acc.start();
		expect(a.open()).toBe(false);
		a.release();
		await until(() => a.open(), 'opened once sub3 answered');
	});

	test('sub3 unreachable ("unknown"): an optimistic app stays open', async () => {
		const a = account({ gate: 'subscription', stored: await token(), remembered: true, access: null });
		void a.acc.start();
		expect(a.open()).toBe(true);
		a.release();
		await until(() => a.acc.summary.peek() !== null, 'an answer');
		await Bun.sleep(20);
		expect(a.open()).toBe(true);
		expect(a.acc.address()).toBe(USER);
	});
});

describe('the hub with a locked account', () => {
	test('stopping the hub (what the page does when the gate locks again) closes its connections', async () => {
		const t = await tab({ park: false });
		const p = t.load();
		await p.hub.start();
		const c = p.hub.current.peek() as ConversationImpl;
		await until(() => c.status.peek() === 'online');
		const before = t.world.conns.filter((x) => !x.gone).length;
		expect(before).toBeGreaterThan(0);
		p.hub.stop();
		await until(() => t.world.conns.every((x) => x.gone), 'every connection closed');
	});
});
