// WebACP accounts (docs/PROTOCOL.md §2.8 of webacp): a signed-in person's computers connect
// without a pairing code, against tests/fake-relay.ts with `accounts` (the relay's /v1/devices,
// the token on connect, the device checking the owner's signed grant in the e2e offer,
// revocation, 4003 / 4005), and an older relay without accounts.
import { afterEach, describe, expect, test } from 'bun:test';
import { privateKeyToAccount } from 'viem/accounts';
import { createAccount } from '../src/account/account.ts';
import { accountLink } from '../src/account/account-link.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { AccountLink } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { type AccountConfig, sub3Sites } from '../src/app/config.ts';
import { pickStrings } from '../src/i18n/i18n.ts';
import type { MessageLike, WindowLike } from '../../clients/ts/sub3.ts';
import { memoryBackend } from '../src/storage.ts';
import { b64url } from '../../clients/ts/base64url.ts';
import { ownedDevices } from '../../clients/ts/accounts.ts';
import { page, until } from './chat-kit.ts';
import { World, chatAgent, fakeToken, signGrant } from './fake-relay.ts';

let stops: (() => void)[] = [];
afterEach(() => {
	// Last made, first undone: a test that fakes the DOM twice (two accounts) must end with the real
	// `document` back, or every test file after this one runs with a fake one.
	for (const stop of stops.reverse()) stop();
	stops = [];
});

const WALLET = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const; // a test key, no funds anywhere
const OTHER = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' as const;

async function key() {
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	return { keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)) };
}

async function setup(o: { accounts?: boolean; terminals?: boolean } = {}) {
	const world = await new World({ accounts: o.accounts ?? true, terminals: o.terminals ?? true, park: true }).local();
	world.changesEvery = 10;
	const state = chatAgent(world);
	return { world, state };
}

/** A browser signed in with `wallet` (sub3 "with a key", §2.8): no pairing at all. */
async function signedIn(world: World, wallet: `0x${string}`, label: string, o: { grant?: boolean; mismatch?: string | null; iss?: string } = {}) {
	const browser = await key();
	const g = await signGrant({ privateKey: wallet, origin: world.pageOrigin, key: browser.key, sub3: world.sub3Issuer, chainId: world.sub3Chain });
	const token = fakeToken({ address: g.address, iss: o.iss ?? world.sub3Issuer, aud: world.pageOrigin });
	const events = { revoked: 0, signIns: 0 };
	let grant = o.grant === false ? null : { message: g.message, signature: g.signature, expires: g.keyExpiresAt, key: browser.key };
	const link: AccountLink = {
		session: () => ({ address: g.address, token, grant }),
		mismatch: () => o.mismatch ?? null,
		browserKey: async () => browser,
		label,
		signIn: () => void events.signIns++,
		revoked: () => void events.revoked++,
	};
	const p = page(world, memoryBackend(), {
		prefs: memoryPrefs(),
		session: memoryPrefs(),
		transcripts: memoryTranscripts(),
		account: link,
		label,
	});
	stops.push(() => p.hub.stop());
	return { ...p, browser, address: g.address, events, c: () => p.hub.current.peek() as ConversationImpl, setGrant: (on: boolean) => (grant = on ? { message: g.message, signature: g.signature, expires: g.keyExpiresAt, key: browser.key } : null) };
}

describe('connecting by account (no pairing code)', () => {
	test('signed in: the relay lists the computer (id checked), it connects with the token and the grant, encrypted', async () => {
		const { world, state } = await setup();
		const a = await signedIn(world, WALLET, 'Chrome on macOS');
		world.own(a.address, world.device, 'work-mac');
		await a.hub.start();
		await until(() => a.c().status.peek() === 'online' && a.c().phase.peek() === 'ready', 'online by account');
		expect(a.hub.devices.peek()).toMatchObject([{ id: world.device.id, name: 'work-mac', via: 'account', current: true }]);
		expect(a.hub.accountView.peek()).toMatchObject({ state: 'ready', computers: 1, webacp: { allowed: true } });
		expect(a.c().encrypted.peek()).toBe(true); // an owner's page always encrypts (its grant travels in the offer)
		const conn = world.conns.at(-1)!;
		expect(conn.account).toBe(a.address);
		expect(conn.admitted).toMatchObject({ key: a.browser.key, label: 'Chrome on macOS', origin: world.pageOrigin });
		await a.c().send('hello by account');
		expect(state.prompts.length).toBe(1);
		// The device keeps the key: the next connection offers no grant (one chain check less for smart accounts).
		const offers = () => world.conns.flatMap((c) => c.frames).filter((f) => f.includes('_webacp/e2e/offer')).map((f) => JSON.parse(f).params);
		expect(offers()[0].grant).toBeTruthy();
		await a.hub.newConversation();
		await until(() => a.c().status.peek() === 'online');
		expect(offers().at(-1).grant).toBeUndefined();
		expect(offers().at(-1).label).toBe('Chrome on macOS');
	});

	test('two browsers of the same wallet join the same agent; a browser of another wallet sees no computer', async () => {
		const { world, state } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook');
		world.own(a.address);
		await a.hub.start();
		await until(() => a.c().phase.peek() === 'ready');
		await a.c().send('from the laptop');
		const id = a.c().sessionId.peek();
		const b = await signedIn(world, WALLET, 'iPhone');
		await b.hub.start();
		await until(() => b.hub.history.peek().some((h) => h.sessionId === id), 'B lists it');
		await b.hub.openHistory(id);
		await until(() => b.c().sessionId.peek() === id && b.c().phase.peek() === 'ready');
		expect(state.attaches.length).toBe(1);
		const stranger = await signedIn(world, OTHER, 'Firefox on Linux');
		await stranger.hub.start();
		await until(() => stranger.hub.accountView.peek().state === 'ready');
		expect(stranger.hub.devices.peek()).toEqual([]);
	});

	test('a session signed in before (no grant): one sign-in asked only when the computer does not know this key', async () => {
		const { world } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook', { grant: false });
		world.own(a.address);
		await a.hub.start();
		await until(() => a.hub.accountView.peek().needsGrant, 'needs a grant');
		expect(a.c().status.peek()).not.toBe('online');
		a.setGrant(true);
		a.hub.accountChanged();
		await until(() => a.c().status.peek() === 'online' && !a.hub.accountView.peek().needsGrant, 'connected after the sign-in');
	});

	test('revoke B\'s grant from A: B is let go and goes back to sign-in; A lists and revokes', async () => {
		const { world, state } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook');
		world.own(a.address);
		await a.hub.start();
		await until(() => a.c().phase.peek() === 'ready');
		const b = await signedIn(world, WALLET, 'iPhone');
		await b.hub.start();
		await until(() => b.c().status.peek() === 'online');
		const list = await a.hub.signedInBrowsers();
		expect(list?.map((g) => [g.label, g.self])).toEqual([
			['MacBook', true],
			['iPhone', false],
		]);
		expect(await a.hub.revokeOtherBrowsers()).toBe(1);
		expect(state.revokes).toEqual([{ key: b.browser.key }]);
		expect(world.accountCalls.some((c) => c.path === '/v1/account/revoke' && c.body.key === b.browser.key)).toBe(true);
		await until(() => b.events.revoked === 1, 'B told to sign in again');
		expect(b.hub.accountView.peek().state).toBe('revoked');
		expect(a.c().status.peek()).toBe('online');
	});

	test('signing out ends this browser\'s permission at the relay (and on the computer)', async () => {
		const { world, state } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook');
		world.own(a.address);
		await a.hub.start();
		await until(() => a.c().phase.peek() === 'ready');
		await a.hub.revokeThisBrowser();
		expect(state.revokes).toEqual([{ key: a.browser.key }]);
		expect(world.accountOf(a.address).revoked.has(a.browser.key)).toBe(true);
	});

	test('WebACP\'s free week over and no membership: 4005, a calm state with the upgrade link', async () => {
		const { world } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook');
		const acct = world.own(a.address);
		acct.trialEnds = Date.now() - 1000;
		acct.member = false;
		await a.hub.start();
		await until(() => a.hub.accountView.peek().webacp?.allowed === false);
		await until(() => a.c().items.peek().some((i) => i.kind === 'notice' && i.text.includes('free week')), 'said once');
		expect(a.hub.accountView.peek().webacp?.upgrade).toBe(`${world.sub3Issuer}/checkout?product=webacp/pro`); // the released relay's SUB3_PRODUCT
		expect(a.c().status.peek()).toBe('closed');
		expect(a.c().reconnecting.peek()).toBe(false);
	});

	test('a leftover session from another sub3 than the relay trusts: never sent, one sign-in asked; pairing still possible', async () => {
		const { world } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook', { mismatch: 'signed in at the sandbox; the relay trusts production' });
		world.own(a.address);
		await a.hub.start();
		expect(a.hub.accountView.peek()).toMatchObject({ state: 'mismatch', computers: 0, needsGrant: true });
		expect(world.accountCalls).toEqual([]);
		expect(world.conns.length).toBe(0);
		expect(a.hub.device.peek()).toBeNull();
		a.hub.accountSignIn();
		expect(a.events.signIns).toBe(1);
		void a.hub.beginPairing();
		await until(() => a.hub.pairing.peek().state === 'waiting', 'a code, if the person wants one');
	});

	test('an older relay (no accounts): "unsupported", nothing breaks, pairing still works', async () => {
		const { world, state } = await setup({ accounts: false, terminals: false });
		const a = await signedIn(world, WALLET, 'MacBook');
		await a.hub.start();
		await until(() => a.hub.accountView.peek().state === 'unsupported');
		void a.hub.beginPairing();
		await until(() => a.hub.pairing.peek().state === 'waiting');
		world.approve(a.hub.pairing.peek().code);
		await until(() => a.c().phase.peek() === 'ready', 'paired and ready');
		// The pairing used this browser's key (the one its sign-in names).
		expect(a.hub.pairingNow()?.key).toBe(a.browser.key);
		await a.c().send('paired');
		expect(state.prompts.length).toBe(1);
	});

	test('a pairing comes first: a paired computer that is also owned goes by its pairing (no token sent)', async () => {
		const { world } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook');
		world.own(a.address);
		await world.paired(a.env.kv);
		await a.hub.start();
		await until(() => a.c().status.peek() === 'online');
		expect(a.hub.devices.peek()).toMatchObject([{ via: 'pairing' }]);
		expect(world.conns.at(-1)!.account).toBeNull();
	});
});

// ---- The app's real account joined to the engine (src/account/account.ts + src/account/account-link.ts, as main.ts does) ----

const PROD = 'https://sub3.dev';
const SANDBOX = 'https://sub3.dev/sandbox';
const enc = new TextEncoder();
const part = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
const idpKeys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
const idpJwk = { ...(await crypto.subtle.exportKey('jwk', idpKeys.publicKey)), kid: 'k1', alg: 'EdDSA', use: 'sig' };

/** A session token as sub3 signs it (EdDSA), issued by `iss` for `aud`. */
async function sub3Token(address: string, iss: string, aud: string) {
	const now = Math.floor(Date.now() / 1000);
	const h = part({ alg: 'EdDSA', typ: 'JWT', kid: 'k1' });
	const p = part({ sub: address.toLowerCase(), iss, aud, iat: now, exp: now + 7 * 86400 });
	return `${h}.${p}.${b64url(await crypto.subtle.sign({ name: 'Ed25519' }, idpKeys.privateKey, enc.encode(`${h}.${p}`)))}`;
}

/** Just enough DOM for the gate's panels (as tests/chat-startup.test.ts). */
function fakeDom() {
	class El {
		children: unknown[] = [];
		attributes = new Map<string, string>();
		dataset: Record<string, string> = {};
		className = '';
		textContent = '';
		hidden = false;
		type = '';
		disabled = false;
		isConnected = true;
		classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
		append(...c: unknown[]) {
			this.children.push(...c);
		}
		prepend(...c: unknown[]) {
			this.children.unshift(...c);
		}
		replaceChildren(...c: unknown[]) {
			this.children = c;
		}
		replaceWith() {}
		setAttribute(k: string, v: string) {
			this.attributes.set(k, v);
		}
		removeAttribute(k: string) {
			this.attributes.delete(k);
		}
		toggleAttribute() {}
		addEventListener() {}
	}
	const before = (globalThis as any).document;
	(globalThis as any).document = { createElement: () => new El(), createTextNode: (text: string) => ({ textContent: text }) };
	stops.push(() => ((globalThis as any).document = before));
}
const textOf = (el: any): string => (typeof el === 'string' ? el : typeof el?.textContent === 'string' && !el.children?.length ? el.textContent : (el?.children ?? []).map(textOf).join(' '));

/** The examples' account (sub3/test-item, only in the sandbox) under `agentSub3` (null: "off"), with sub3 faked in both
 * environments: production signs in, the sandbox holds the product. Popups complete when the test says. */
async function realAccount(world: World, agentSub3: string | null, o: { wallet?: `0x${string}`; gate?: AccountConfig['gate']; store?: Map<string, string> } = {}) {
	fakeDom();
	const config: AccountConfig = { provider: 'sub3', product: 'sub3/test-item', sandbox: true, gate: o.gate ?? 'login', minLevel: 0, lang: 'en' };
	const sites = sub3Sites({ account: config, agent: { e2e: true, sub3: agentSub3 } })!;
	const wallet = privateKeyToAccount(o.wallet ?? WALLET);
	const browser = await key();
	const requests: { url: string; auth: boolean }[] = [];
	const member = { active: true, tier: 'pro', tierId: `0x${'0'.repeat(63)}2`, level: 2, start: 1, end: Math.floor(Date.now() / 1000) + 86400, generation: '1', revision: '1', cycle: null };
	const fetch = async (url: string, init?: RequestInit) => {
		requests.push({ url, auth: JSON.stringify(init?.headers ?? {}).toLowerCase().includes('authorization') });
		const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
		const env = url.startsWith(`${SANDBOX}/`) ? SANDBOX : PROD;
		const path = url.slice(env.length).split('?')[0];
		// Each environment signs with its own keys; this fake gives both the same one, so only `iss` tells them apart.
		if (path === '/.well-known/jwks.json') return reply({ keys: [idpJwk] });
		if (path === '/v1/access' && env === SANDBOX) return reply({ product: 'sub3/test-item', productId: `0x${'aa'.repeat(32)}`, user: new URL(url).searchParams.get('user'), membership: member, lifetime: [], chainId: 5042002, contract: `0x${'cc'.repeat(20)}`, blockNumber: 1, confirmed: true, checkedAt: 1 });
		return reply({ error: 'Not found', code: 'unknown_product' }, 404); // sub3/test-item does not exist in production
	};
	const listeners = new Set<(e: MessageLike) => void>();
	const popups: { url: string; win: WindowLike }[] = [];
	const toasts: string[] = [];
	const store = o.store ?? new Map<string, string>();
	const prefs = new Map<string, string>();
	const { s } = pickStrings('en');
	const gates: unknown[] = [];
	const acc = createAccount(
		config,
		{
			s,
			lang: 'en',
			storage: { getPref: (k) => prefs.get(k) ?? null, setPref: (k, v) => void (v === null ? prefs.delete(k) : prefs.set(k, v)) },
			toast: (text) => void toasts.push(text),
			publish() {},
			onGate: (panel) => void gates.push(panel),
			...(sites.accounts ? { signIn: sites.signIn } : {}),
			browserKey: () => (sites.accounts ? browser.key : null),
		},
		{
			fetch,
			prefs: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
			location: { href: `${world.pageOrigin}/app/` },
			open: (url) => {
				const win = { closed: false, postMessage() {}, close() {} };
				popups.push({ url, win });
				return win;
			},
			events: { addEventListener: (_t, l) => void listeners.add(l), removeEventListener: (_t, l) => void listeners.delete(l) },
		},
	);
	await acc.start();
	/** The sign-in page answers: the wallet signs sub3's message (with the browser key when the login named one). */
	async function completeSignIn() {
		await until(() => popups.length > 0, 'the sign-in popup');
		const { url, win } = popups.at(-1)!;
		const at = new URL(url);
		const site = url.startsWith(`${SANDBOX}/`) ? SANDBOX : PROD;
		const named = /^ed25519:(.{43})$/.exec(at.searchParams.get('key') ?? '')?.[1];
		const g = named ? await signGrant({ privateKey: o.wallet ?? WALLET, origin: world.pageOrigin, key: named, sub3: site, chainId: site === PROD ? 5042 : 5042002 }) : null;
		const result = { address: wallet.address, token: await sub3Token(wallet.address, site, world.pageOrigin), expiresAt: 0, siwe: g ? { message: g.message, signature: g.signature } : { message: 'plain', signature: '0x00' }, ...(g ? { keyExpiresAt: g.keyExpiresAt } : {}) };
		for (const l of [...listeners]) l({ origin: at.origin, source: win, data: { type: 'sub3:result', result } });
		await until(() => acc.session() !== null, 'signed in');
	}
	const link = sites.accounts
		? accountLink({ account: acc, relaySub3: sites.signIn, browserKey: async () => browser, label: 'Chrome on macOS', mismatchText: (a, r) => `${a} ≠ ${r}`, revoked() {} })
		: undefined;
	/** The engine, as main.ts opens it once the gate lets the person in. */
	function engine() {
		const p = page(world, memoryBackend(), { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts(), ...(link ? { account: link } : {}), label: 'Chrome on macOS' });
		stops.push(() => p.hub.stop());
		return { ...p, c: () => p.hub.current.peek() as ConversationImpl };
	}
	return { acc, sites, browser, address: wallet.address.toLowerCase(), requests, popups, toasts, gates, completeSignIn, engine, link };
}

describe('the sign-in environment ≠ the product environment (the examples: sign in at production, product in the sandbox)', () => {
	test('one sign-in at production connects by account (token to the relay, grant to the computer); the plan comes from the sandbox by address', async () => {
		const { world, state } = await setup();
		world.sub3Issuer = PROD; // the public relay and webacp trust production
		const r = await realAccount(world, PROD);
		expect(r.sites).toEqual({ product: SANDBOX, signIn: PROD, accounts: true });
		r.acc.signIn();
		await until(() => r.popups.length === 1);
		expect(r.popups[0]!.url).toBe(`${PROD}/login?merchant=sub3&key=ed25519%3A${r.browser.key}&lang=en`);
		await r.completeSignIn();
		expect(r.acc.session()?.grant?.key).toBe(r.browser.key);
		world.own(r.address, world.device, 'studio-mac');
		const e = r.engine();
		await e.hub.start();
		await until(() => e.c().status.peek() === 'online' && e.c().phase.peek() === 'ready', 'online by account');
		expect(world.accountCalls.filter((c) => c.path === '/v1/devices').map((c) => c.owner)).toContain(r.address);
		expect(world.codes.size).toBe(0); // never a pairing code
		const conn = world.conns.at(-1)!;
		expect(conn.account).toBe(r.address);
		expect(conn.admitted).toMatchObject({ key: r.browser.key, label: 'Chrome on macOS' });
		await e.c().send('hello');
		expect(state.prompts.length).toBe(1);
		// The app's plan: from the sandbox, by address, never with the token.
		await until(() => r.acc.summary.peek()?.active === true, 'the plan from the sandbox');
		const access = r.requests.filter((q) => q.url.includes('/v1/access'));
		expect(access.length).toBeGreaterThan(0);
		expect(access.every((q) => q.url.startsWith(`${SANDBOX}/v1/access?`) && q.url.includes(`user=${r.address}`) && !q.auth)).toBe(true);
		expect(r.requests.filter((q) => q.url.includes('jwks')).every((q) => q.url === `${PROD}/.well-known/jwks.json`)).toBe(true);
		expect(r.acc.summary.peek()).toMatchObject({ sandbox: true }); // the product's badge
		// Checkout: in the sandbox, for the signed-in address.
		void r.acc.capabilities['account.checkout']!.handler({ item: 'pro', units: 1 }, {} as never);
		await until(() => r.popups.length === 2, 'the checkout popup');
		expect(r.popups[1]!.url).toBe(`${SANDBOX}/checkout?product=sub3%2Ftest-item&item=pro&units=1&user=${r.address}&lang=en`);
	});

	test('the sign-in screen does not say "Sandbox" (the product does)', async () => {
		const { world } = await setup();
		const r = await realAccount(world, PROD);
		expect(textOf(r.gates.at(-1))).not.toContain('Sandbox');
		const off = await realAccount(world, null);
		expect(textOf(off.gates.at(-1))).toContain('Sandbox'); // there people do sign in at the sandbox
	});

	test('a session kept from before (signed in at the sandbox): the sign-in screen asks once more, and says why, once', async () => {
		const { world } = await setup();
		const wallet = privateKeyToAccount(WALLET).address;
		const store = new Map([[`genui:sub3:${SANDBOX}|sub3/test-item:session`, JSON.stringify({ address: wallet.toLowerCase(), token: await sub3Token(wallet, SANDBOX, world.pageOrigin), expiresAt: 0 })]]);
		const { s } = pickStrings('en');
		const r = await realAccount(world, PROD, { store });
		await until(() => textOf(r.gates.at(-1)).includes(s.signInMoved), 'the sign-in says why');
		expect(r.acc.session()).toBeNull();
		expect(r.toasts).toEqual([]); // not an error
		const later = await realAccount(world, PROD, { store });
		await Bun.sleep(20);
		expect(textOf(later.gates.at(-1))).toContain(s.gateSignIn);
		expect(textOf(later.gates.at(-1))).not.toContain(s.signInMoved);
	});

	test('the same environment for both (agent.sub3 "sandbox"): unchanged, one sign-in serves both', async () => {
		const { world } = await setup();
		world.sub3Issuer = SANDBOX;
		world.sub3Chain = 5042002;
		const r = await realAccount(world, SANDBOX);
		expect(r.sites).toEqual({ product: SANDBOX, signIn: SANDBOX, accounts: true });
		r.acc.signIn();
		await r.completeSignIn();
		expect(r.popups[0]!.url).toStartWith(`${SANDBOX}/login?`);
		world.own(r.address);
		const e = r.engine();
		await e.hub.start();
		await until(() => e.c().status.peek() === 'online', 'online by account');
		expect(world.conns.at(-1)!.account).toBe(r.address);
	});

	test('agent.sub3 "off": the sign-in stays in the product\'s environment, without a key; no token reaches the relay', async () => {
		const { world } = await setup();
		const r = await realAccount(world, null);
		expect(r.sites).toEqual({ product: SANDBOX, signIn: SANDBOX, accounts: false });
		r.acc.signIn();
		await r.completeSignIn();
		expect(r.popups[0]!.url).toBe(`${SANDBOX}/login?merchant=sub3&lang=en`);
		expect(r.link).toBeUndefined();
		world.own(r.address);
		const e = r.engine();
		await e.hub.start();
		expect(e.hub.accountView.peek().state).toBe('off');
		expect(world.accountCalls).toEqual([]);
		expect(e.hub.device.peek()).toBeNull(); // pairing is the way
	});

	test('a wallet that owns no computer: the explanatory empty state, and a pairing code on request', async () => {
		const { world } = await setup();
		world.sub3Issuer = PROD;
		const r = await realAccount(world, PROD);
		r.acc.signIn();
		await r.completeSignIn();
		const e = r.engine();
		await e.hub.start();
		await until(() => e.hub.accountView.peek().state === 'ready');
		expect(e.hub.accountView.peek()).toMatchObject({ state: 'ready', computers: 0, needsGrant: false });
		expect(e.hub.devices.peek()).toEqual([]);
		void e.hub.beginPairing();
		await until(() => e.hub.pairing.peek().state === 'waiting', 'a code');
		expect(world.codes.size).toBe(1);
	});
});

describe('against the released 0.4.0 relay and device', () => {
	test('a 0.4.0 device (accounts, no `features`): connects by account and works without the 0.4.x additions', async () => {
		const { world, state } = await setup({ accounts: true, terminals: false });
		const a = await signedIn(world, WALLET, 'MacBook');
		world.own(a.address);
		await a.hub.start();
		await until(() => a.c().status.peek() === 'online' && a.c().phase.peek() === 'ready', 'online by account');
		expect(world.conns.at(-1)!.admitted).toBeTruthy();
		expect(a.hub.info.peek()?.features ?? []).toEqual([]);
		await a.c().send('on an older device');
		expect(state.prompts.length).toBe(1);
		expect(await a.hub.signedInBrowsers()).toMatchObject([{ label: 'MacBook', self: true }]);
	});

	test('an older relay seen by a browser (its 404 has no CORS headers: a network error): "unsupported", pairing', async () => {
		const { world } = await setup({ accounts: false, terminals: false });
		const a = await signedIn(world, WALLET, 'MacBook');
		// What a browser does with a cross-origin answer without Access-Control-Allow-Origin.
		const asked: string[] = [];
		const browserFetch = async (url: string, init?: RequestInit) => {
			asked.push(new URL(url).pathname);
			const r = await world.fetch(url, init);
			if (!r.headers.get('access-control-allow-origin')) throw new TypeError('Failed to fetch');
			return r;
		};
		a.hub.env.fetch = browserFetch;
		await a.hub.start();
		await until(() => a.hub.accountView.peek().state === 'unsupported');
		void a.hub.beginPairing();
		await until(() => a.hub.pairing.peek().state === 'waiting');
		// Signing out asks no revocation of a relay without accounts.
		await a.hub.revokeThisBrowser();
		expect(asked.filter((p) => p === '/v1/account/revoke')).toEqual([]);
	});

	test('/v1/devices: the released answer (memberEnds, upgrade), an older relay, and offline told apart', async () => {
		const { world } = await setup();
		const token = fakeToken({ address: '0x' + 'ab'.repeat(20), iss: world.sub3Issuer, aud: world.pageOrigin });
		const acct = world.accountOf('0x' + 'ab'.repeat(20));
		acct.member = true;
		acct.memberEnds = 1_900_000_000_000;
		expect(await ownedDevices(world.fetch, world.relay, token)).toMatchObject({ kind: 'ok', devices: [], account: { member: true, memberEnds: 1_900_000_000_000, allowed: true, upgrade: `${world.sub3Issuer}/checkout?product=webacp/pro` } });
		expect(await ownedDevices(world.fetch, world.relay, 'x.y.z')).toEqual({ kind: 'refused', status: 401, reason: 'The sub3 sign-in is not valid or has expired' });
		const offline = async () => Promise.reject(new TypeError('Failed to fetch'));
		expect(await ownedDevices(offline, world.relay, token)).toEqual({ kind: 'error', reason: 'Failed to fetch' });
		const old = await new World({ accounts: false }).local();
		const corsOnly = async (url: string, init?: RequestInit) => {
			const r = await old.fetch(url, init);
			if (!r.headers.get('access-control-allow-origin')) throw new TypeError('Failed to fetch');
			return r;
		};
		expect(await ownedDevices(corsOnly, old.relay, token)).toEqual({ kind: 'unsupported' });
	});

	test('the relay refuses the token on connect (4001 "…sign in again"): one sign-in asked, no error loop', async () => {
		const { world } = await setup();
		const a = await signedIn(world, WALLET, 'MacBook');
		world.own(a.address);
		// The token expires between the list and the connection: the relay's answer on /v1/connect (lib.rs `connect_browser`).
		const admit = world.admit.bind(world);
		let tries = 0;
		world.admit = async (q, origin) => (q.get('token') ? (tries++, { refuse: [4001, 'The sub3 sign-in is not valid or has expired: sign in again'], account: null }) : admit(q, origin));
		await a.hub.start();
		await until(() => a.hub.accountView.peek().needsGrant, 'a sign-in asked');
		expect(a.c().status.peek()).toBe('closed');
		expect(a.c().reconnecting.peek()).toBe(false);
		expect(tries).toBe(1);
		await Bun.sleep(150);
		expect(tries).toBe(1); // not tried again by itself
		expect(a.c().items.peek().some((i) => i.kind === 'notice')).toBe(false); // asked, not an error
	});
});
