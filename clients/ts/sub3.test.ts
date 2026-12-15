// The sub3 client against a fake sub3 written here: a fetch stub serving the JWKS, /v1/products, /v1/access and
// /v1/orders in the shapes of sub3's spec (and its own examples/testing/fake-sub3.mjs), session tokens signed
// with a real Ed25519 key, a fake popup window and a manual clock. Nothing talks to the real sub3.
import { describe, expect, test } from 'bun:test';
import { createSub3, Sub3Error, wellKnown, type Entitlement, type MessageLike, type Sub3Config, type WindowLike } from './sub3.ts';
import { b64url } from './base64url.ts';

const ORIGIN = 'https://app.example';
const PROD = 'https://sub3.dev';
const SANDBOX = 'https://sub3.dev/sandbox';
const USER = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const user = USER.toLowerCase();
const PAYER = `0x${'bb'.repeat(20)}`;
const ORDER_ID = `0x${'0'.repeat(63)}7`;
const T0 = 1_800_000_000_000;
const enc = new TextEncoder();
const json = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
const fragment = (v: unknown) => `#sub3=${json(v)}`;

const keyPair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
const otherPair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'k1', alg: 'EdDSA', use: 'sig' };

async function mint(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = keyPair.privateKey) {
	const now = T0 / 1000;
	const h = json({ alg: 'EdDSA', typ: 'JWT', kid: 'k1', ...header });
	const p = json({ sub: user, iss: PROD, aud: ORIGIN, iat: now, exp: now + 7 * 86400, ...claims });
	const signature = await crypto.subtle.sign({ name: 'Ed25519' }, key, enc.encode(`${h}.${p}`));
	return `${h}.${p}.${b64url(signature)}`;
}
const loginResult = async (claims = {}, header = {}) => ({
	address: USER,
	token: await mint(claims, header),
	expiresAt: T0 / 1000 + 7 * 86400,
	siwe: { message: 'm', signature: '0x00' },
});

const membership = (fields: Record<string, unknown> = {}) => ({
	active: true,
	tier: 'pro',
	tierId: `0x${'0'.repeat(63)}2`,
	level: 2,
	start: T0 / 1000 - 100,
	end: T0 / 1000 + 30 * 86400,
	generation: '1',
	revision: '1',
	cycle: { id: `0x${'0'.repeat(63)}1`, index: '0', start: T0 / 1000 - 100, end: T0 / 1000 + 86400 },
	...fields,
});
const checkoutResult = (fields: Record<string, unknown> = {}) => ({
	type: 'tier',
	action: 'purchase',
	product: 'acme/app',
	productId: `0x${'aa'.repeat(32)}`,
	item: 'pro',
	itemId: `0x${'cc'.repeat(32)}`,
	user: USER,
	payer: PAYER,
	orderId: ORDER_ID,
	units: 1,
	txHash: `0x${'dd'.repeat(32)}`,
	chainId: 5042,
	contract: `0x${'ee'.repeat(20)}`,
	...fields,
});
const order = (confirmed: boolean) => ({ ...checkoutResult(), kind: 'tier', paidAt: T0 / 1000, confirmations: confirmed ? 1 : 0, requiredConfirmations: 1, confirmed });

/** A manual clock: timers fire only when the test (or drive) says so. */
class Clock {
	t = T0;
	private timers: { id: number; at: number; fn: () => void }[] = [];
	private seq = 0;
	now = () => this.t;
	setTimeout = (fn: () => void, ms: number) => {
		this.timers.push({ id: ++this.seq, at: this.t + ms, fn });
		return this.seq;
	};
	clearTimeout = (id: unknown) => {
		this.timers = this.timers.filter((t) => t.id !== id);
	};
	/** Fires the earliest timer. */
	next() {
		this.timers.sort((a, b) => a.at - b.at);
		const timer = this.timers.shift();
		if (!timer) return false;
		this.t = Math.max(this.t, timer.at);
		timer.fn();
		return true;
	}
	get pending() {
		return this.timers.length;
	}
}
const flush = () => new Promise((done) => setTimeout(done, 0));

/** Lets `promise` run, firing timers whenever it is waiting on one. */
async function drive<T>(promise: Promise<T>, clock: Clock): Promise<T> {
	let settled = false;
	promise.then(
		() => (settled = true),
		() => (settled = true),
	);
	for (let i = 0; i < 500 && !settled; i++) {
		await flush();
		if (!settled) clock.next();
	}
	return promise;
}

function fakeSub3(site: string) {
	const base = new URL(site).pathname.replace(/\/$/, '');
	const state = {
		calls: [] as string[],
		keys: [publicJwk] as unknown[],
		jwksDown: false,
		access: new Map<string, { membership: unknown; lifetime: string[] }>(),
		accessStatus: 200,
		retryAfter: '',
		orders: [] as unknown[], // answers to GET /v1/orders/{payer}/{orderId}, in turn; null = 404 unknown_order
		products: null as unknown,
	};
	const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
	const fetch = async (url: string) => {
		state.calls.push(url);
		const u = new URL(url);
		if (u.origin !== new URL(site).origin || !u.pathname.startsWith(base)) throw new TypeError('wrong host');
		const path = u.pathname.slice(base.length);
		if (path === '/.well-known/jwks.json') {
			if (state.jwksDown) throw new TypeError('network down');
			return reply(200, { keys: state.keys });
		}
		if (path === '/v1/access') {
			if (state.accessStatus === 429) return reply(429, { error: 'slow down', code: 'rate_limited' }, { 'retry-after': state.retryAfter });
			if (state.accessStatus !== 200) return reply(state.accessStatus, { error: 'Could not read the chain', code: 'unavailable' });
			const who = (u.searchParams.get('user') ?? '').toLowerCase();
			const a = state.access.get(who) ?? { membership: null, lifetime: [] };
			return reply(200, { product: u.searchParams.get('product'), productId: `0x${'aa'.repeat(32)}`, user: USER, ...a, chainId: 5042, contract: `0x${'ee'.repeat(20)}`, blockNumber: 1, confirmed: true, checkedAt: T0 / 1000 });
		}
		if (path === '/v1/products/acme/app') return state.products ? reply(200, state.products) : reply(404, { error: 'Not found', code: 'unknown_product' });
		if (path === `/v1/orders/${PAYER}/${ORDER_ID}`) {
			const next = state.orders.length > 1 ? state.orders.shift() : state.orders[0];
			return next ? reply(200, next) : reply(404, { error: 'Not found', code: 'unknown_order' });
		}
		return reply(404, { error: 'Not found', code: 'not_found' });
	};
	return { state, fetch, hits: (part: string) => state.calls.filter((c) => c.includes(part)).length };
}

class Events {
	listeners = new Set<(e: MessageLike) => void>();
	addEventListener = (_: 'message', l: (e: MessageLike) => void) => void this.listeners.add(l);
	removeEventListener = (_: 'message', l: (e: MessageLike) => void) => void this.listeners.delete(l);
	dispatch(e: MessageLike) {
		for (const l of [...this.listeners]) l(e);
	}
}
class Popup implements WindowLike {
	closed = false;
	sent: [unknown, string][] = [];
	postMessage(message: unknown, targetOrigin: string) {
		this.sent.push([message, targetOrigin]);
	}
	close() {
		this.closed = true;
	}
}

function setup(options: { config?: Partial<Sub3Config>; href?: string; prefs?: Map<string, string>; blocked?: boolean } = {}) {
	const config: Sub3Config = { product: 'acme/app', ...options.config };
	const site = config.site ?? (config.sandbox ? SANDBOX : PROD);
	const product = fakeSub3(site);
	// With `signIn` elsewhere: a second fake sub3 for the sign-in environment (each request to the
	// environment whose base is its longest prefix: https://sub3.dev/sandbox/… is the sandbox's).
	const idp = config.signIn && config.signIn.site !== site ? fakeSub3(config.signIn.site) : product;
	const requests: { url: string; init?: RequestInit }[] = [];
	const fake = {
		...product,
		fetch: (url: string, init?: RequestInit) => {
			requests.push({ url, init });
			const bases: [string, typeof product][] = [[site, product], [config.signIn?.site ?? site, idp]];
			const owner = bases.filter(([b]) => url.startsWith(`${b}/`)).sort((a, b) => b[0].length - a[0].length)[0]?.[1] ?? product;
			return owner.fetch(url);
		},
	};
	const clock = new Clock();
	const store = options.prefs ?? new Map<string, string>();
	const prefs = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
	const location = { href: options.href ?? `${ORIGIN}/app?x=1` };
	const replaced: string[] = [];
	const history = { state: { route: 'home' }, replaceState: (_: unknown, __: string, url: string) => void (replaced.push(url), (location.href = url)) };
	const events = new Events();
	const opened: string[] = [];
	const navigated: string[] = [];
	const popup = new Popup();
	const sub3 = createSub3(config, {
		fetch: fake.fetch,
		prefs,
		now: clock.now,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		location,
		history,
		events,
		open: (url) => (opened.push(url), options.blocked ? null : popup),
		navigate: (url) => void navigated.push(url),
	});
	const seen: Entitlement[] = [];
	sub3.subscribe((e) => seen.push(e));
	const from = (data: unknown, origin = new URL(config.signIn?.site ?? site).origin, source: unknown = popup) => events.dispatch({ origin, source, data });
	return { sub3, fake, idp, requests, clock, store, location, replaced, events, opened, navigated, popup, seen, from, site };
}

/** Signs in through the popup handshake. */
async function signIn(t: ReturnType<typeof setup>, result?: unknown) {
	const pending = t.sub3.login();
	t.from({ type: 'sub3:ready' });
	t.from({ type: 'sub3:result', result: result ?? (await loginResult()) });
	return drive(pending, t.clock);
}

describe('session tokens', () => {
	test('a valid token from the popup signs in, is stored and verified once against the JWKS', async () => {
		const t = setup();
		const session = await signIn(t);
		expect(session).toEqual({ address: user, token: expect.any(String), expiresAt: T0 / 1000 + 7 * 86400 });
		expect(t.sub3.session()?.address).toBe(user);
		expect(t.fake.hits('jwks.json')).toBe(1);
		const stored = [...t.store.entries()].find(([k]) => k.endsWith(':session'));
		expect(stored?.[0]).toBe('genui:sub3:https://sub3.dev|acme/app:session');
		expect(JSON.parse(stored![1])).toEqual({ address: user, token: session.token, expiresAt: session.expiresAt });
	});

	const rejected: [string, () => Promise<unknown>][] = [
		['wrong aud', () => loginResult({ aud: 'https://evil.example' })],
		['aud with a path', () => loginResult({ aud: `${ORIGIN}/` })],
		['wrong iss (sandbox token on production)', () => loginResult({ iss: SANDBOX })],
		['expired', () => loginResult({ exp: T0 / 1000 - 3600 })],
		['address is not sub', async () => ({ ...(await loginResult()), address: PAYER })],
		['sub not lowercase hex', () => loginResult({ sub: USER })],
		['alg none', async () => {
			const [, p] = (await mint()).split('.');
			return { address: USER, token: `${json({ alg: 'none', kid: 'k1' })}.${p}.`, expiresAt: 0 };
		}],
		['alg HS256', () => loginResult({}, { alg: 'HS256' })],
		['tampered payload', async () => {
			const [h, , s] = (await mint()).split('.');
			return { address: PAYER, token: `${h}.${json({ sub: PAYER, iss: PROD, aud: ORIGIN, exp: T0 / 1000 + 999 })}.${s}`, expiresAt: 0 };
		}],
		['signed by another key', async () => ({ address: USER, token: await mint({}, {}, otherPair.privateKey), expiresAt: 0 })],
		['not a JWT', async () => ({ address: USER, token: 'a.b', expiresAt: 0 })],
	];
	for (const [name, make] of rejected)
		test(`rejects: ${name}`, async () => {
			const t = setup({ href: `${ORIGIN}/app${fragment(await make())}` });
			expect(await drive(t.sub3.init(), t.clock)).toEqual({ returned: 'error', flow: 'login', error: 'invalid_result' });
			expect(t.sub3.session()).toBeNull();
			expect(t.location.href).toBe(`${ORIGIN}/app`);
		});

	test('an unknown kid refetches the JWKS once, then fails', async () => {
		const t = setup();
		await signIn(t); // caches the JWKS
		const pending = t.sub3.login();
		t.from({ type: 'sub3:ready' });
		t.from({ type: 'sub3:result', result: await loginResult({}, { kid: 'k2' }) });
		await expect(drive(pending, t.clock)).rejects.toMatchObject({ code: 'invalid' });
		expect(t.fake.hits('jwks.json')).toBe(2);
	});

	test('a rotated key is picked up by that one refetch', async () => {
		const t = setup();
		await signIn(t);
		t.fake.state.keys = [{ ...publicJwk, kid: 'k2' }];
		const pending = t.sub3.login();
		t.from({ type: 'sub3:result', result: await loginResult({}, { kid: 'k2' }) });
		expect((await drive(pending, t.clock)).address).toBe(user);
	});

	test('a JWKS outage keeps the stored session and reports unknown, never signed out', async () => {
		const first = setup();
		await signIn(first);
		const t = setup({ prefs: first.store });
		t.fake.state.jwksDown = true;
		await drive(t.sub3.init(), t.clock);
		expect(t.sub3.session()?.address).toBe(user);
		const e = await drive(t.sub3.entitlement(), t.clock);
		expect(e).toMatchObject({ status: 'unknown', error: 'unverified', address: user });
		expect(t.fake.hits('/v1/access')).toBe(0);
		t.fake.state.jwksDown = false;
		t.fake.state.access.set(user, { membership: membership(), lifetime: [] });
		expect(await drive(t.sub3.entitlement(), t.clock)).toMatchObject({ status: 'active', tier: 'pro' });
	});
});

describe('fragments', () => {
	test('a login result comes back by redirect and is stripped from the URL', async () => {
		const t = setup({ href: `${ORIGIN}/app?x=1${fragment(await loginResult())}` });
		expect(await drive(t.sub3.init(), t.clock)).toEqual({ returned: 'login' });
		expect(t.replaced).toEqual([`${ORIGIN}/app?x=1`]);
		expect(t.sub3.session()?.address).toBe(user);
	});

	const garbage = ['#sub3=%%%', '#sub3=!!notbase64', `#sub3=${b64url(enc.encode('not json'))}`, `#sub3=${b64url(new Uint8Array([0xff, 0xfe]))}`, `#sub3=${json([1, 2])}`, `#sub3=${json('x'.repeat(70_000))}`, '#sub3=a'];
	for (const hash of garbage)
		test(`garbage is an error, never a throw: ${hash.slice(0, 24)}`, async () => {
			const t = setup({ href: `${ORIGIN}/${hash}` });
			expect(await drive(t.sub3.init(), t.clock)).toEqual({ returned: 'error', error: 'invalid_result' });
			expect(t.location.href).toBe(`${ORIGIN}/`);
		});

	test('#sub3_error after a redirect says which flow it ended', async () => {
		const first = setup({ blocked: true });
		await drive(first.sub3.init(), first.clock);
		void first.sub3.login(); // blocked popup: redirect
		expect(first.navigated.length).toBe(1);
		const back = setup({ prefs: first.store, href: `${ORIGIN}/app#sub3_error=cancelled` });
		expect(await drive(back.sub3.init(), back.clock)).toEqual({ returned: 'error', error: 'cancelled', flow: 'login' });
		const again = setup({ prefs: first.store, href: `${ORIGIN}/app#sub3_error=%3Cscript%3E` }); // the flow was consumed
		expect(await drive(again.sub3.init(), again.clock)).toEqual({ returned: 'error', error: 'cancelled' });
		const owned = setup({ href: `${ORIGIN}/app#sub3_error=already_owned` });
		expect((await drive(owned.sub3.init(), owned.clock)).error).toBe('already_owned');
	});

	test('a page without a sub3 fragment keeps its own fragment', async () => {
		const t = setup({ href: `${ORIGIN}/app#section-2` });
		expect(await drive(t.sub3.init(), t.clock)).toEqual({});
		expect(t.replaced).toEqual([]);
	});
});

describe('popup and redirect', () => {
	test('handshake: hello only to sub3, foreign messages ignored', async () => {
		const t = setup();
		const pending = t.sub3.login();
		expect(t.opened).toEqual(['https://sub3.dev/login?merchant=acme']);
		t.from({ type: 'sub3:ready' }, 'https://evil.example');
		expect(t.popup.sent).toEqual([]);
		t.from({ type: 'sub3:ready' });
		expect(t.popup.sent).toEqual([[{ type: 'sub3:hello' }, PROD]]);
		t.from({ type: 'sub3:result', result: await loginResult({}, {}) }, 'https://evil.example');
		t.from({ type: 'sub3:result', result: {} }, PROD, {}); // another window
		t.from('sub3:result');
		expect(t.events.listeners.size).toBe(1);
		t.from({ type: 'sub3:result', result: await loginResult() });
		await drive(pending, t.clock);
		expect(t.events.listeners.size).toBe(0);
		expect(t.clock.pending).toBe(0);
	});

	test('cancel rejects with the reason and cleans up', async () => {
		const t = setup();
		const pending = t.sub3.login();
		t.from({ type: 'sub3:cancel', reason: 'cancelled' });
		const error = await pending.catch((e) => e);
		expect(error).toBeInstanceOf(Sub3Error);
		expect(error).toMatchObject({ code: 'cancelled', reason: 'cancelled' });
		expect(t.events.listeners.size).toBe(0);
		expect(t.clock.pending).toBe(0);
	});

	test('a closed popup rejects', async () => {
		const t = setup();
		const pending = t.sub3.login();
		t.clock.next();
		t.popup.closed = true;
		t.clock.next();
		t.clock.next();
		await expect(pending).rejects.toMatchObject({ code: 'closed' });
		expect(t.events.listeners.size).toBe(0);
	});

	test('a popup left open times out', async () => {
		const t = setup();
		const pending = t.sub3.login();
		while (t.clock.next());
		await expect(pending).rejects.toMatchObject({ code: 'timeout' });
		expect(t.popup.closed).toBe(true);
		expect(t.clock.t - T0).toBeGreaterThan(15 * 60_000);
	});

	test('a blocked popup falls back to a redirect with return (sandbox, lang)', () => {
		const t = setup({ blocked: true, config: { sandbox: true, lang: 'ja-JP' }, href: `${ORIGIN}/app?x=1#old` });
		void t.sub3.login();
		expect(t.navigated).toEqual([`${SANDBOX}/login?merchant=acme&lang=ja-JP&return=${encodeURIComponent(`${ORIGIN}/app?x=1`)}`]);
		expect(JSON.parse(t.store.get(`genui:sub3:${SANDBOX}|acme/app:flow`)!)).toEqual({ flow: 'login', at: T0 });
	});

	test('checkout URL: production, every parameter through URLSearchParams, user = the session', async () => {
		const t = setup();
		await signIn(t);
		void t.sub3.checkout('pro', { units: 12, mode: 'redirect' });
		expect(t.navigated[0]).toBe(`${PROD}/checkout?product=acme%2Fapp&item=pro&units=12&user=${user}&return=${encodeURIComponent(`${ORIGIN}/app?x=1`)}`);
	});

	test('checkout input is validated before anything opens', async () => {
		const t = setup();
		await expect(t.sub3.checkout('pro')).rejects.toMatchObject({ code: 'signed_out' });
		await signIn(t);
		for (const [item, units] of [['Pro', 1], ['-pro', 1], ['a'.repeat(33), 1], ['pro&x=1', 1], ['pro', 0], ['pro', 121], ['pro', 1.5], ['pro', Number.NaN]] as const)
			await expect(t.sub3.checkout(item, { units })).rejects.toMatchObject({ code: 'bad_request' });
		expect(t.opened.length).toBe(1); // the sign-in only
	});

	test('invalid config throws', () => {
		expect(() => createSub3({ product: 'acme' })).toThrow();
		expect(() => createSub3({ product: 'ac/app' })).toThrow();
		expect(() => createSub3({ product: 'acme/app', site: 'javascript:alert(1)' })).toThrow();
	});
});

describe('entitlement', () => {
	test('signed out', async () => {
		const t = setup();
		expect(await t.sub3.entitlement()).toEqual({ status: 'signed_out', lifetime: [] });
	});

	const states: [string, { membership: unknown; lifetime: string[] }, Partial<Entitlement>][] = [
		['never subscribed', { membership: null, lifetime: [] }, { status: 'inactive', lifetime: [] }],
		['active tier', { membership: membership(), lifetime: [] }, { status: 'active', tier: 'pro', level: 2, end: T0 / 1000 + 30 * 86400 }],
		['ended membership', { membership: membership({ active: false, end: T0 / 1000 - 10, cycle: null }), lifetime: [] }, { status: 'inactive' }],
		['lifetime only', { membership: null, lifetime: ['forever'] }, { status: 'active', lifetime: ['forever'] }],
	];
	for (const [name, access, expected] of states)
		test(name, async () => {
			const t = setup();
			t.fake.state.access.set(user, access);
			await signIn(t);
			const e = await drive(t.sub3.entitlement({ fresh: true }), t.clock);
			expect(e).toMatchObject({ address: user, checkedAt: T0 / 1000, ...expected });
			expect('tier' in e).toBe(expected.tier !== undefined);
			expect(t.seen.at(-1)).toEqual(e);
		});

	test('cached ~45 s, fresh bypasses, and a membership ending expires the cache', async () => {
		const t = setup();
		t.fake.state.access.set(user, { membership: membership({ end: T0 / 1000 + 100 }), lifetime: [] });
		await signIn(t);
		await drive(t.sub3.entitlement(), t.clock);
		const hits = t.fake.hits('/v1/access');
		await t.sub3.entitlement();
		expect(t.fake.hits('/v1/access')).toBe(hits);
		await drive(t.sub3.entitlement({ fresh: true }), t.clock);
		expect(t.fake.hits('/v1/access')).toBe(hits + 1);
		t.clock.t += 46_000;
		await drive(t.sub3.entitlement(), t.clock);
		expect(t.fake.hits('/v1/access')).toBe(hits + 2);
		t.clock.t += 60_000; // past `end`, cached answer still says active
		const ended = await t.sub3.entitlement();
		expect(ended.status).toBe('inactive');
		expect('tier' in ended).toBe(false);
	});

	test('502 is unknown, with the last good answer kept', async () => {
		const t = setup();
		t.fake.state.access.set(user, { membership: membership(), lifetime: [] });
		await signIn(t);
		await drive(t.sub3.entitlement(), t.clock);
		t.fake.state.accessStatus = 502;
		const e = await drive(t.sub3.entitlement({ fresh: true }), t.clock);
		expect(e).toMatchObject({ status: 'unknown', error: 'unavailable', last: { status: 'active', tier: 'pro' } });
	});

	test('429 is unknown and Retry-After holds further requests', async () => {
		const t = setup();
		await signIn(t);
		await drive(t.sub3.entitlement(), t.clock);
		t.fake.state.accessStatus = 429;
		t.fake.state.retryAfter = '30';
		expect(await drive(t.sub3.entitlement({ fresh: true }), t.clock)).toMatchObject({ status: 'unknown', error: 'rate_limited' });
		const hits = t.fake.hits('/v1/access');
		t.fake.state.accessStatus = 200;
		t.clock.t += 20_000;
		expect(await t.sub3.entitlement({ fresh: true })).toMatchObject({ status: 'unknown', error: 'rate_limited' });
		expect(t.fake.hits('/v1/access')).toBe(hits);
		t.clock.t += 11_000;
		expect(await drive(t.sub3.entitlement({ fresh: true }), t.clock)).toMatchObject({ status: 'inactive' });
	});

	test('a malformed or foreign answer is unknown', async () => {
		const t = setup();
		t.fake.state.access.set(user, { membership: { active: 'yes' }, lifetime: [] });
		await signIn(t);
		expect(await drive(t.sub3.entitlement(), t.clock)).toMatchObject({ status: 'unknown', error: 'invalid_response' });
	});

	test('logout signs out and notifies', async () => {
		const t = setup();
		await signIn(t);
		t.sub3.logout();
		expect(t.sub3.session()).toBeNull();
		expect([...t.store.keys()].some((k) => k.endsWith(':session'))).toBe(false);
		expect(t.seen.at(-1)).toEqual({ status: 'signed_out', lifetime: [] });
	});
});

describe('checkout', () => {
	test('popup result → order polled (404 unknown_order, unconfirmed, confirmed) → access read again', async () => {
		const t = setup();
		await signIn(t);
		await drive(t.sub3.entitlement(), t.clock);
		t.fake.state.orders = [null, null, order(false), order(true)];
		const pending = t.sub3.checkout('pro', { units: 1 });
		t.from({ type: 'sub3:ready' });
		t.fake.state.access.set(user, { membership: membership(), lifetime: [] });
		t.from({ type: 'sub3:result', result: checkoutResult() });
		const e = await drive(pending, t.clock);
		expect(e).toMatchObject({ status: 'active', tier: 'pro' });
		expect(t.fake.hits('/v1/orders/')).toBe(4);
		const last = t.fake.state.calls.at(-1)!;
		expect(last).toBe(`${PROD}/v1/access?product=acme%2Fapp&user=${user}`); // the default (confirmed) view
		expect(t.seen.at(-1)).toMatchObject({ status: 'active' });
	});

	test('a result for someone else is refused, not polled', async () => {
		const t = setup();
		await signIn(t);
		const pending = t.sub3.checkout('pro');
		t.from({ type: 'sub3:result', result: checkoutResult({ user: PAYER }) });
		await expect(drive(pending, t.clock)).rejects.toMatchObject({ code: 'invalid' });
		expect(t.fake.hits('/v1/orders/')).toBe(0);
	});

	test('never confirmed in time: pending (access still refreshed)', async () => {
		const t = setup();
		await signIn(t);
		t.fake.state.orders = [null];
		const pending = t.sub3.checkout('pro');
		t.from({ type: 'sub3:result', result: checkoutResult() });
		await expect(drive(pending, t.clock)).rejects.toMatchObject({ code: 'pending' });
		expect(t.clock.t - T0).toBeLessThanOrEqual(121_000);
		expect(t.fake.state.calls.at(-1)).toContain('/v1/access');
	});

	test('a checkout result back by redirect is confirmed after init', async () => {
		const first = setup();
		await signIn(first);
		const t = setup({ prefs: first.store, href: `${ORIGIN}/app${fragment(checkoutResult())}` });
		t.fake.state.orders = [order(true)];
		t.fake.state.access.set(user, { membership: null, lifetime: ['forever'] });
		const out = await drive(t.sub3.init(), t.clock);
		expect(out.returned).toBe('checkout');
		expect(await drive(out.confirmation!, t.clock)).toMatchObject({ status: 'active', lifetime: ['forever'] });
		expect(t.location.href).toBe(`${ORIGIN}/app`);
	});
});

describe('storage and product', () => {
	test('restore: valid, corrupt and expired sessions', async () => {
		const first = setup();
		await signIn(first);
		const restored = setup({ prefs: first.store });
		await drive(restored.sub3.init(), restored.clock);
		expect(restored.sub3.session()?.address).toBe(user);

		const key = 'genui:sub3:https://sub3.dev|acme/app:session';
		const corrupt = setup({ prefs: new Map([[key, '{not json']]) });
		await drive(corrupt.sub3.init(), corrupt.clock);
		expect(corrupt.sub3.session()).toBeNull();

		const forged = setup({ prefs: new Map([[key, JSON.stringify({ address: PAYER, token: (await loginResult()).token, expiresAt: 9e9 })]]) });
		await drive(forged.sub3.init(), forged.clock);
		expect(forged.sub3.session()).toBeNull();
		expect(forged.store.has(key)).toBe(false);

		const later = setup({ prefs: first.store });
		await drive(later.sub3.init(), later.clock);
		later.clock.t += 8 * 86400_000;
		expect(later.sub3.session()).toBeNull();
		expect(await later.sub3.entitlement()).toEqual({ status: 'signed_out', lifetime: [] });
	});

	test('product is validated and cached; unknown_product is reported', async () => {
		const t = setup();
		await expect(t.sub3.product()).rejects.toMatchObject({ code: 'unknown_product' });
		t.fake.state.products = {
			product: 'acme/app',
			productId: `0x${'aa'.repeat(32)}`,
			key: 'app',
			name: 'App',
			merchant: { handle: 'acme' },
			items: [
				{ key: 'pro', itemId: '0x1', kind: 'tier', name: 'Pro', active: true, level: 2, price: '20.00', priceUnits: '20000000', credits: '0' },
				{ key: 'gift', kind: 'voucher', name: 'Later kind', active: true, level: 0, price: '1.00', credits: '0' },
			],
			chainId: 5042,
		};
		const p = await t.sub3.product();
		expect(p).toEqual({ product: 'acme/app', name: 'App', items: [{ key: 'pro', kind: 'tier', name: 'Pro', active: true, level: 2, price: '20.00', credits: '0' }] });
		await t.sub3.product();
		expect(t.fake.hits('/v1/products')).toBe(2);
	});

	test('wellKnown', () => {
		expect(JSON.parse(wellKnown('acme', '/logo.png'))).toEqual({ merchant: 'acme', logo: '/logo.png' });
		expect(() => wellKnown('Acme', '/logo.png')).toThrow();
		expect(() => wellKnown('acme', 'http://x/logo.png')).toThrow();
		expect(() => wellKnown('acme', '//evil/logo.png')).toThrow();
	});
});

const KEY = 'A'.repeat(43);
/** sub3's "with a key" sign-in message (§2.8), for `uri` (the environment's /login). */
const keyMessage = (uri: string) =>
	[
		`sub3.dev wants you to sign in with your Ethereum account:`,
		USER,
		'',
		`Sign in to ${ORIGIN} with sub3, and let the key it keeps in this browser act for you there until 2027-02-01T00:00:00Z.`,
		'',
		`URI: ${uri}`,
		'Version: 1',
		'Chain ID: 5042',
		'Nonce: n',
		'Issued At: 2027-01-02T00:00:00Z',
		'Expiration Time: 2027-02-01T00:00:00Z',
		'Resources:',
		`- ${ORIGIN}`,
		`- urn:sub3:key:ed25519:${KEY}`,
	].join('\n');

describe('two environments: sign-in where the WebACP relay trusts, the product in its own', () => {
	// The examples' setup: sub3/test-item exists only in the sandbox; the public relay trusts production tokens.
	const twoEnvs = (extra: Partial<Sub3Config> = {}, rest: Omit<Parameters<typeof setup>[0] & object, 'config'> = {}) =>
		setup({ ...rest, config: { sandbox: true, signIn: { site: PROD }, ...extra } });

	test('login at production with the key; the token is checked against production; the session is kept under production', async () => {
		const t = twoEnvs();
		expect([t.sub3.signInSite, t.sub3.productSite]).toEqual([PROD, SANDBOX]);
		const pending = t.sub3.login({ key: KEY });
		expect(t.opened).toEqual([`${PROD}/login?merchant=acme&key=ed25519%3A${KEY}`]);
		t.from({ type: 'sub3:ready' });
		expect(t.popup.sent).toEqual([[{ type: 'sub3:hello' }, PROD]]);
		t.from({ type: 'sub3:result', result: { ...(await loginResult()), siwe: { message: keyMessage(`${PROD}/login`), signature: '0x01' }, keyExpiresAt: 1_801_000_000 } });
		const session = await drive(pending, t.clock);
		expect(session.grant).toMatchObject({ key: KEY, expiresAt: 1_801_000_000 });
		expect(t.idp.hits(`${PROD}/.well-known/jwks.json`)).toBe(1);
		expect(t.fake.hits('jwks.json')).toBe(0);
		expect([...t.store.keys()]).toContain('genui:sub3:https://sub3.dev|acme/app:session');
		expect([...t.store.keys()].some((k) => k.startsWith(`genui:sub3:${SANDBOX}|`))).toBe(false);
	});

	test('a sandbox token is refused (people sign in at production now); a sandbox grant is not kept', async () => {
		const t = twoEnvs({}, { href: `${ORIGIN}/app${fragment(await loginResult({ iss: SANDBOX }))}` });
		expect(await drive(t.sub3.init(), t.clock)).toEqual({ returned: 'error', flow: 'login', error: 'invalid_result' });
		const u = twoEnvs();
		const pending = u.sub3.login({ key: KEY });
		u.from({ type: 'sub3:result', result: { ...(await loginResult()), siwe: { message: keyMessage(`${SANDBOX}/login`), signature: '0x01' }, keyExpiresAt: 1_801_000_000 } });
		expect((await drive(pending, u.clock)).grant).toBeUndefined(); // a computer trusting production would refuse it
	});

	test('the entitlement comes from the product\'s environment, by address, with no token', async () => {
		const t = twoEnvs();
		t.fake.state.access.set(user, { membership: membership(), lifetime: [] });
		await signIn(t);
		expect(await drive(t.sub3.entitlement({ fresh: true }), t.clock)).toMatchObject({ status: 'active', tier: 'pro' });
		const access = t.requests.filter((r) => r.url.includes('/v1/access'));
		expect(access.length).toBeGreaterThan(0);
		for (const r of access) {
			expect(r.url).toBe(`${SANDBOX}/v1/access?product=acme%2Fapp&user=${user}`);
			expect(JSON.stringify(r.init?.headers ?? {})).not.toContain('uthorization');
		}
		expect(t.idp.hits('/v1/access')).toBe(0);
		await expect(t.sub3.product()).rejects.toMatchObject({ code: 'unknown_product' });
		expect(t.requests.at(-1)!.url).toBe(`${SANDBOX}/v1/products/acme/app`);
	});

	test('checkout opens in the product\'s environment for the signed-in address; its result is confirmed there', async () => {
		const t = twoEnvs();
		await signIn(t);
		t.fake.state.orders = [order(true)];
		const pending = t.sub3.checkout('pro', { units: 1 });
		expect(t.opened.at(-1)).toBe(`${SANDBOX}/checkout?product=acme%2Fapp&item=pro&units=1&user=${user}`);
		t.fake.state.access.set(user, { membership: membership(), lifetime: [] });
		t.from({ type: 'sub3:result', result: checkoutResult() }, PROD);
		expect(await drive(pending, t.clock)).toMatchObject({ status: 'active' });
		expect(t.requests.some((r) => r.url === `${SANDBOX}/v1/orders/${PAYER}/${ORDER_ID}`)).toBe(true);
		expect(t.idp.hits('/v1/orders')).toBe(0);
	});

	test('popups answer only from their own environment\'s origin (a product on another host)', async () => {
		const t = setup({ config: { site: 'https://pay.example', signIn: { site: PROD } } });
		const login = t.sub3.login();
		t.from({ type: 'sub3:ready' }, 'https://pay.example');
		expect(t.popup.sent).toEqual([]);
		t.from({ type: 'sub3:result', result: await loginResult() }, PROD);
		await drive(login, t.clock);
		const buying = t.sub3.checkout('pro');
		expect(t.opened.at(-1)).toStartWith('https://pay.example/checkout?');
		t.from({ type: 'sub3:result', result: checkoutResult() }, PROD); // the sign-in's origin: not this page
		t.from({ type: 'sub3:cancel', reason: 'cancelled' }, 'https://pay.example');
		await expect(buying).rejects.toMatchObject({ code: 'cancelled' });
	});

	test('redirects: the sign-in goes to production, a checkout to the sandbox, and each result is taken where it belongs', async () => {
		const t = twoEnvs({}, { blocked: true });
		void t.sub3.login();
		expect(t.navigated[0]).toStartWith(`${PROD}/login?merchant=acme&return=`);
		const signedIn = twoEnvs({}, { href: `${ORIGIN}/app${fragment(await loginResult())}`, blocked: true });
		expect(await drive(signedIn.sub3.init(), signedIn.clock)).toEqual({ returned: 'login' });
		void signedIn.sub3.checkout('forever', { mode: 'redirect' });
		expect(signedIn.navigated[0]).toStartWith(`${SANDBOX}/checkout?product=acme%2Fapp&item=forever&user=${user}&return=`);
		const back = twoEnvs({}, { prefs: signedIn.store, href: `${ORIGIN}/app${fragment(checkoutResult({ item: 'forever' }))}` });
		back.fake.state.orders = [order(true)];
		back.fake.state.access.set(user, { membership: null, lifetime: ['forever'] });
		const out = await drive(back.sub3.init(), back.clock);
		expect(out.returned).toBe('checkout');
		expect(await drive(out.confirmation!, back.clock)).toMatchObject({ status: 'active', lifetime: ['forever'] });
		expect(back.idp.hits('/v1/orders')).toBe(0);
	});

	test('a session kept by the previous version (signed in at the sandbox) asks for one fresh sign-in, once', async () => {
		const legacy = `genui:sub3:${SANDBOX}|acme/app:session`;
		const prefs = new Map([[legacy, JSON.stringify({ address: user, token: await mint({ iss: SANDBOX }), expiresAt: T0 / 1000 + 86400 })]]);
		const t = twoEnvs({}, { prefs });
		expect(t.sub3.stored()).toBeNull(); // the first screen: the sign-in
		expect(await drive(t.sub3.init(), t.clock)).toEqual({ signInAgain: true });
		expect(t.sub3.session()).toBeNull();
		expect(prefs.has(legacy)).toBe(false);
		expect(t.seen.at(-1)).toEqual({ status: 'signed_out', lifetime: [] }); // no error, nothing to retry
		const again = twoEnvs({}, { prefs });
		expect(await drive(again.sub3.init(), again.clock)).toEqual({});
		// Signed in meanwhile by redirect: the leftover goes quietly.
		prefs.set(legacy, '{}');
		const back = twoEnvs({}, { prefs, href: `${ORIGIN}/app${fragment(await loginResult())}` });
		expect(await drive(back.sub3.init(), back.clock)).toEqual({ returned: 'login' });
		expect(prefs.has(legacy)).toBe(false);
	});

	test('one environment (no separate sign-in): the key and the behaviour are those of before', async () => {
		const t = setup({ config: { sandbox: true } });
		const prefs = t.store;
		await signIn(t, await loginResult({ iss: SANDBOX }));
		expect([...prefs.keys()]).toContain(`genui:sub3:${SANDBOX}|acme/app:session`);
		const next = setup({ config: { sandbox: true }, prefs });
		expect(await drive(next.sub3.init(), next.clock)).toEqual({});
		expect(next.sub3.session()?.address).toBe(user);
	});
});

describe('a program grant (WebACP program keys: a key with the use label "program-<device id>")', () => {
	const KEY = 'B'.repeat(43);
	const DEVICE = 'mzuhvlpymk6xo3epygfy5h4o';
	const LABEL = `program-${DEVICE}`;
	const ISSUED = '2027-01-02T00:00:00Z';
	const plus = (days: number) => new Date(Date.parse(ISSUED) + days * 86_400_000).toISOString().replace('.000Z', 'Z');
	/** sub3's general "key with a use label" message (the program-keys contract §2). */
	const programMessage = (o: { use?: string; days?: number; key?: string; origin?: string; uri?: string; resources?: string[] } = {}) => {
		const until = plus(o.days ?? 90);
		const origin = o.origin ?? ORIGIN;
		const key = o.key ?? KEY;
		return [
			'sub3.dev wants you to sign in with your Ethereum account:',
			USER,
			'',
			`Sign in to ${origin} with sub3, and let its "${o.use ?? LABEL}" key, which may be used outside this browser, act for you there until ${until}.`,
			'',
			`URI: ${o.uri ?? `${PROD}/login`}`,
			'Version: 1',
			'Chain ID: 5042',
			'Nonce: n',
			`Issued At: ${ISSUED}`,
			`Expiration Time: ${until}`,
			'Resources:',
			...(o.resources ?? [`- ${origin}`, `- urn:sub3:key:ed25519:${key}`, `- urn:sub3:key-use:${o.use ?? LABEL}`]),
		].join('\n');
	};
	const answer = async (message: string, extra: Record<string, unknown> = { keyUse: LABEL }) => ({ ...(await loginResult()), siwe: { message, signature: '0x1234' }, keyExpiresAt: Date.parse(plus(90)) / 1000, ...extra });

	async function grant(t: ReturnType<typeof setup>, result: unknown, days = 90) {
		const pending = t.sub3.programGrant(KEY, days, DEVICE);
		t.from({ type: 'sub3:ready' });
		t.from({ type: 'sub3:result', result });
		return drive(pending, t.clock);
	}

	test('asks in a popup with use=program-<device> and the days; returns the signed message; the session and the browser grant stay as they were', async () => {
		const t = setup();
		await signIn(t, { ...(await loginResult()), siwe: { message: 'm', signature: '0x00' } });
		const before = [...t.store.entries()];
		const sessionBefore = t.sub3.session();
		const g = await grant(t, await answer(programMessage()));
		expect(t.opened.at(-1)).toBe(`${PROD}/login?merchant=acme&key=ed25519%3A${KEY}&use=${LABEL}&days=90`);
		expect(g).toEqual({ address: user, message: programMessage(), signature: '0x1234', expiresAt: Date.parse(plus(90)) / 1000 });
		expect([...t.store.entries()]).toEqual(before);
		expect(t.sub3.session()).toEqual(sessionBefore);
		expect(t.navigated).toEqual([]);
	});

	test('the answer is never adopted as a session, even with a fresh token for another wallet', async () => {
		const t = setup();
		await grant(t, { ...(await answer(programMessage())) });
		expect(t.sub3.session()).toBeNull();
		expect([...t.store.keys()].some((k) => k.endsWith(':session'))).toBe(false);
	});

	test('a blocked popup is an error ("blocked"), never a redirect', async () => {
		const t = setup({ blocked: true });
		await expect(t.sub3.programGrant(KEY, 30, DEVICE)).rejects.toMatchObject({ code: 'blocked' });
		expect(t.navigated).toEqual([]);
		expect([...t.store.keys()].some((k) => k.endsWith(':flow'))).toBe(false);
	});

	test('a sub3 that does not know `use` answers the browser-key sign-in: "unsupported", distinctly', async () => {
		const t = setup();
		const browserForm = [...programMessage().split('\n').slice(0, 3), `Sign in to ${ORIGIN} with sub3, and let the key it keeps in this browser act for you there until ${plus(30)}.`, ...programMessage().split('\n').slice(4, -1)].join('\n');
		await expect(grant(t, await answer(browserForm, {}))).rejects.toMatchObject({ code: 'unsupported' });
		// keyUse there but only two resources: still the browser form.
		await expect(grant(t, await answer(programMessage({ resources: [`- ${ORIGIN}`, `- urn:sub3:key:ed25519:${KEY}`] })))).rejects.toMatchObject({ code: 'unsupported' });
	});

	const invalid: [string, () => Promise<unknown>, number?][] = [
		['another label', async () => answer(programMessage({ use: 'backup' }), { keyUse: 'backup' })],
		['the label in keyUse only', async () => answer(programMessage({ use: 'backup' }))],
		['plain "program" (no computer named)', async () => answer(programMessage({ use: 'program' }), { keyUse: 'program' })],
		["another computer's id", async () => answer(programMessage({ use: `program-${'a'.repeat(24)}` }), { keyUse: `program-${'a'.repeat(24)}` })],
		['another key', async () => answer(programMessage({ key: 'C'.repeat(43) }))],
		['another site', async () => answer(programMessage({ origin: 'https://evil.example' }))],
		['another sub3', async () => answer(programMessage({ uri: 'https://evil.example/login' }))],
		['other days than asked', async () => answer(programMessage({ days: 365 })), 90],
		['resources in another order', async () => answer(programMessage({ resources: [`- urn:sub3:key:ed25519:${KEY}`, `- ${ORIGIN}`, `- urn:sub3:key-use:${LABEL}`] }))],
		['a signer that is not the address', async () => ({ ...(await answer(programMessage())), address: PAYER })],
		['no signature', async () => ({ ...(await answer(programMessage())), siwe: { message: programMessage() } })],
	];
	for (const [name, make, days] of invalid)
		test(`refused (invalid): ${name}`, async () => {
			const t = setup();
			await expect(grant(t, await make(), days ?? 90)).rejects.toMatchObject({ code: 'invalid' });
			expect(t.sub3.session()).toBeNull();
		});

	test('a key or days out of range are refused before any popup', async () => {
		const t = setup();
		await expect(t.sub3.programGrant('short', 30, DEVICE)).rejects.toMatchObject({ code: 'bad_request' });
		await expect(t.sub3.programGrant(KEY, 367, DEVICE)).rejects.toMatchObject({ code: 'bad_request' });
		await expect(t.sub3.programGrant(KEY, 30, 'NOT-A-DEVICE')).rejects.toMatchObject({ code: 'bad_request' });
		expect(t.opened).toEqual([]);
	});
});

describe('sign-in only (no product): webacp.dev', () => {
	const signInOnly = (rest: { blocked?: boolean } = {}) => setup({ ...rest, config: { product: undefined } });
	const keyResult = async () => ({ ...(await loginResult()), siwe: { message: keyMessage(`${PROD}/login`), signature: '0x01' }, keyExpiresAt: 1_801_000_000 });

	test('a popup sign-in with the key gives the session and the grant; nothing asks for a product, access or plans', async () => {
		const t = signInOnly();
		const pending = t.sub3.login({ key: KEY, mode: 'popup-only' });
		expect(t.opened).toEqual([`${PROD}/login?key=ed25519%3A${KEY}`]);
		t.from({ type: 'sub3:ready' });
		t.from({ type: 'sub3:result', result: await keyResult() });
		const session = await drive(pending, t.clock);
		expect(session).toMatchObject({ address: user, grant: { key: KEY, signature: '0x01', expiresAt: 1_801_000_000 } });
		await drive(t.sub3.entitlement({ fresh: true }), t.clock);
		expect(t.requests.map((r) => new URL(r.url).pathname)).toEqual(['/.well-known/jwks.json']);
		expect(await t.sub3.entitlement()).toMatchObject({ status: 'unknown', address: user, error: 'no_product' });
		await expect(t.sub3.product()).rejects.toMatchObject({ code: 'unknown_product' });
		await expect(t.sub3.checkout('pro')).rejects.toMatchObject({ code: 'bad_request' });
		expect(t.opened.length).toBe(1);
	});

	test('popup-only: a blocked popup rejects with "blocked", never a redirect', async () => {
		const t = signInOnly({ blocked: true });
		await expect(t.sub3.login({ key: KEY, mode: 'popup-only' })).rejects.toMatchObject({ code: 'blocked' });
		expect(t.navigated).toEqual([]);
		expect([...t.store.keys()]).toEqual([]);
	});

	test('a grant for another site is not kept: the caller sees no grant', async () => {
		const t = signInOnly();
		const pending = t.sub3.login({ key: KEY, mode: 'popup-only' });
		const other = (await keyResult()) as { siwe: { message: string } };
		other.siwe.message = other.siwe.message.replace(`- ${ORIGIN}\n`, '- https://evil.example\n');
		t.from({ type: 'sub3:result', result: other });
		expect((await drive(pending, t.clock)).grant).toBeUndefined();
	});
});
