// sub3 (https://sub3.dev) wallet sign-in, checkout and entitlement for this page. No UI. Shared by GenUI
// (sign-in, plans, checkout) and webacp.dev (sign-in only, no product: web/src/lib/account.ts): sub3's
// interface is frozen, and webacp's accounts (PROTOCOL.md §2.8) rest on its sign-in.
//
// LIMIT: this is a client-only gate. Anyone who edits the page's JavaScript can bypass it, and sub3's docs
// say access must be decided by a server calling GET /v1/access (llms.txt §2, §11). A business that must
// protect content needs a server that verifies the same session token (EdDSA, iss = the sign-in environment's
// site, aud = this origin) and asks /v1/access itself, in the product's environment: send it `session().token`
// as `Authorization: Bearer`.
//
// Protocol: https://sub3.dev/spec.md (v1, frozen); "§" below refers to it.
//
// Two environments may be at work (src/app/config.ts `sub3Sites`): the SIGN-IN environment issues the
// session (/login, its JWKS, the token's `iss`, the key permission) and the PRODUCT's environment
// holds the product, /v1/access, /checkout and /v1/orders. The product side is keyed by the signed-in
// ADDRESS and needs no token (§2.4, §2.5, §3.3 `user=`), so a sign-in at production serves a product
// in the sandbox. Without `signIn` both are the product's environment, as before.

import { unb64url } from './base64url.ts';

/** Where the session and a pending redirect are kept: localStorage by default. */
export type PrefBackend = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface Sub3Config {
	/** `handle/key` (or the `0x` productId) of the product created in the sub3 dashboard. Absent: sign-in
	 * only (no plans, entitlement or checkout: `product()` rejects with 'unknown_product', `checkout()` with
	 * 'bad_request', `entitlement()` of a signed-in person is 'unknown' with the error 'no_product'). */
	product?: string;
	/** The product is in the sandbox (Arc Testnet, test USDC). Default false. */
	sandbox?: boolean;
	/** Override the product's site, for tests or a local sub3 (e.g. 'http://localhost:5317'). */
	site?: string;
	/** Language of sub3's pages (§3.1): 'ja', 'zh-CN', 'auto'… Default English. */
	lang?: string;
	/** Where people sign in, when not in the product's environment (the sub3 a WebACP relay trusts). */
	signIn?: { site: string };
}

export interface WindowLike {
	readonly closed: boolean;
	postMessage(message: unknown, targetOrigin: string): void;
	close(): void;
}
export interface MessageLike {
	readonly origin: string;
	readonly source: unknown;
	readonly data: unknown;
}
export interface MessageTarget {
	addEventListener(type: 'message', listener: (event: MessageLike) => void): void;
	removeEventListener(type: 'message', listener: (event: MessageLike) => void): void;
}
/** Everything the browser provides, injectable for tests. Times are milliseconds. */
export interface Sub3Deps {
	fetch?: (url: string, init?: RequestInit) => Promise<Response>;
	prefs?: PrefBackend | null;
	now?: () => number;
	setTimeout?: (fn: () => void, ms: number) => unknown;
	clearTimeout?: (id: unknown) => void;
	location?: { readonly href: string };
	history?: { readonly state: unknown; replaceState(data: unknown, unused: string, url: string): void };
	open?: (url: string) => WindowLike | null;
	navigate?: (url: string) => void;
	events?: MessageTarget;
}

/** `expiresAt` is the token's `exp`, in Unix seconds. `address` is lowercase. */
export interface Sub3Session {
	address: string;
	token: string;
	expiresAt: number;
	/** The signed sign-in that lets this browser's key act for the person at this site (login with `key`, §2.8, §3.2). */
	grant?: Sub3Grant;
}

/** The person's permission for a key this site keeps: the SIWE message they signed, as sub3 returned it.
 * Checked here only for shape and the key it names; whoever relies on it checks the signature (§2.8). */
export interface Sub3Grant {
	/** The Ed25519 public key it names (43 base64url characters). */
	key: string;
	message: string;
	signature: string;
	/** Unix seconds. */
	expiresAt: number;
}
export interface Entitlement {
	/** active: an active tier or any lifetime item (sub3's whole-site paywall rule, llms.txt §2).
	 *  unknown: sub3 or its keys could not be read; never treat it as "not paid". */
	status: 'signed_out' | 'active' | 'inactive' | 'unknown';
	address?: string;
	/** Set only while a membership is active. `end` is Unix seconds. */
	tier?: string;
	level?: number;
	end?: number;
	/** Keys of the lifetime items owned. */
	lifetime: string[];
	/** Unix seconds, from sub3. */
	checkedAt?: number;
	/** With 'unknown': why (an API error code, 'unreachable', 'unverified', 'invalid_response'…). */
	error?: string;
	/** With 'unknown': the last good answer for this address, if any. */
	last?: Entitlement;
}
export interface ProductItem {
	key: string;
	kind: 'tier' | 'lifetime' | 'pack';
	name: string;
	active: boolean;
	/** Nonzero only for tiers; a strictly higher level is an upgrade. */
	level: number;
	/** Display dollars: a tier's price is monthly, a year costs 10 months. */
	price: string;
	/** Credits per pack (decimal string); "0" for tiers and lifetime items. */
	credits: string;
}
export interface Product {
	product: string;
	name: string;
	items: ProductItem[];
}
export type Flow = 'login' | 'checkout';
export interface InitResult {
	returned?: Flow | 'error';
	/** With 'error': the cancel reason (`cancelled`, `already_owned`, or one sub3 adds later) or `invalid_result`. */
	error?: string;
	/** With 'error': which page the user came back from, when known. */
	flow?: Flow;
	/** With 'checkout': settles like checkout() does. */
	confirmation?: Promise<Entitlement>;
	/** A session kept from when this app signed in at the product's environment was dropped (it was made
	 * at another sub3 than the one people sign in at now): the person signs in once more. Said once. */
	signInAgain?: true;
}
export type Sub3ErrorCode =
	| 'cancelled' // the user backed out; `reason` says why (§3.1)
	| 'closed' // the popup was closed
	| 'timeout'
	| 'invalid' // sub3 answered something that does not check out
	| 'signed_out'
	| 'bad_request'
	| 'pending' // paid but not confirmed in time: access appears later, never ask to pay again
	| 'unavailable'
	| 'unknown_product'
	| 'blocked' // the browser blocked the popup (a program grant never falls back to a redirect)
	| 'unsupported'; // sub3 answered a program grant with a browser-key sign-in: it cannot make program keys

/** The person's permission for a program's key (WebACP program keys, docs/programs.md): sub3's general
 * "key with a use label" sign-in with the label `program-<device id>` (the one computer it is for),
 * naming the app, the key and `urn:sub3:key-use:program-<device id>`. Checked here for its shape,
 * its address and what it names; the computer checks the signature. */
export interface ProgramGrant {
	/** Lowercase. */
	address: string;
	message: string;
	signature: string;
	/** Unix seconds: the message's Expiration Time. */
	expiresAt: number;
}
export class Sub3Error extends Error {
	readonly code: Sub3ErrorCode;
	readonly reason?: string;
	constructor(code: Sub3ErrorCode, reason?: string) {
		super(reason ? `${code}: ${reason}` : code);
		this.name = 'Sub3Error';
		this.code = code;
		if (reason !== undefined) this.reason = reason;
	}
}

export interface Sub3 {
	/** Where people sign in (the session's issuer) and where the product is; the same site unless `signIn` was given. */
	readonly signInSite: string;
	readonly productSite: string;
	/** Once at page load: consumes a `#sub3=` / `#sub3_error=` fragment (and strips it), restores the stored session. */
	init(): Promise<InitResult>;
	session(): Sub3Session | null;
	/** The stored session as far as it can be checked without the network: its token's own
	 * claims (EdDSA, issuer, audience, address, not expired). The signature is checked by
	 * init(); use this only to decide what to show first, never to trust it. */
	stored(): Sub3Session | null;
	/** Call from a click (popup blockers). A blocked popup falls back to a redirect: the promise then never settles;
	 * with mode 'popup-only' (a page that does not read a returning `#sub3=`) it rejects with 'blocked' instead.
	 * `key`: an Ed25519 public key this site keeps; the person's signature then also lets it act for them here (§3.2). */
	login(options?: { mode?: 'popup' | 'popup-only' | 'redirect'; key?: string }): Promise<Sub3Session>;
	logout(): void;
	/** Call from a click. A program grant for `key` (an Ed25519 public key a program will hold) on the
	 * computer `device` (its WebACP id: the label is `program-<device>`) for `days` days: popup only (a
	 * redirect would lose the page and the key it holds); a blocked popup rejects with 'blocked'. The
	 * stored session and this browser's own grant stay as they are, whatever sub3 answers. A sub3 that
	 * does not know `use` answers a browser-key sign-in: 'unsupported'. */
	programGrant(key: string, days: number, device: string): Promise<ProgramGrant>;
	product(): Promise<Product>;
	entitlement(options?: { fresh?: boolean }): Promise<Entitlement>;
	/** Call from a click. Resolves once the order is confirmed on chain and access was read again. */
	checkout(item: string, options?: { units?: number; mode?: 'popup' | 'redirect' }): Promise<Entitlement>;
	subscribe(listener: (entitlement: Entitlement) => void): () => void;
}

const PRODUCTION = 'https://sub3.dev';
const SANDBOX = 'https://sub3.dev/sandbox';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const KEY = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/; // §1.2: keys 1–32, handles 3–32
const PRODUCT = /^(?:[a-z0-9][a-z0-9-]{1,30}[a-z0-9]\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?|0x[0-9a-fA-F]{64})$/;
const REASON = /^[a-z0-9_]{1,64}$/;
const MAX_UNITS = 120; // §1.3
const MAX_ITEMS = 32;
const MAX_TOKEN = 4096;
const MAX_FRAGMENT = 64 * 1024; // the login result carries a SIWE signature, long for ERC-6492 wallets
const MAX_BODY = 512 * 1024;
const LEEWAY = 60; // seconds of clock skew accepted on `exp`
const ACCESS_TTL = 45_000; // §2: cache /v1/access 30–60 s
const PRODUCT_TTL = 60_000;
const KEYS_TTL = 3_600_000;
const POPUP_TIMEOUT = 15 * 60_000;
const CONFIRM_TIMEOUT = 120_000;
const FLOW_TTL = 3_600_000;
const SIGNED_OUT: Entitlement = { status: 'signed_out', lifetime: [] };

type Json = Record<string, unknown>;
type Reply = { status: number; body: Json; retryAfter?: number };
type Checked = { verdict: 'invalid' } | { verdict: 'valid' | 'unknown'; sub: string; exp: number };
type Access = { address: string; at: number; tier?: string; level?: number; active: boolean; end?: number; lifetime: string[]; checkedAt?: number };

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length <= max;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const addr = (v: unknown): v is string => typeof v === 'string' && ADDRESS.test(v);
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const itemRef = (v: unknown): v is string => str(v, 66) && (KEY.test(v) || BYTES32.test(v));
const reasonOf = (v: unknown) => (str(v, 64) && REASON.test(v) ? v : 'cancelled');
const utf8 = new TextDecoder('utf-8', { fatal: true });
const enc = new TextEncoder();

/** The body of `/.well-known/sub3.json` (§4), which lets sub3's pages show this site's logo. */
export function wellKnown(merchant: string, logo: string): string {
	if (!/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(merchant)) throw new TypeError('sub3: invalid merchant handle');
	if (!/^\/(?!\/)\S*$/.test(logo) && !/^https:\/\/\S+$/.test(logo)) throw new TypeError('sub3: logo must be a /path or an https URL');
	return JSON.stringify({ merchant, logo });
}

export function createSub3(config: Sub3Config, deps: Sub3Deps = {}): Sub3 {
	const product = config.product;
	if (product !== undefined && !PRODUCT.test(product)) throw new TypeError('sub3: product must be handle/key');
	const base = (url: string) => {
		const clean = url.replace(/\/+$/, '');
		if (!/^https?:\/\/[^\s?#]+$/.test(clean)) throw new TypeError('sub3: invalid site');
		return clean;
	};
	/** The product's environment: products, access, checkout, orders. */
	const site = base(config.site ?? (config.sandbox ? SANDBOX : PRODUCTION));
	/** The sign-in environment: /login, the JWKS, the token's `iss`. */
	const signInSite = config.signIn ? base(config.signIn.site) : site;
	const lang = config.lang && /^(?:auto|[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3})$/.test(config.lang) ? config.lang : undefined;
	const handle = product?.includes('/') ? product.split('/')[0] : undefined;

	const fetchFn = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
	const prefs = deps.prefs === undefined ? defaultPrefs() : deps.prefs;
	const now = deps.now ?? Date.now;
	const setTimer = deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
	const clearTimer = deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id as number));
	const loc = deps.location ?? globalThis.location;
	const hist = deps.history ?? globalThis.history;
	const openFn = deps.open ?? ((url) => globalThis.open(url, 'sub3', 'popup,width=440,height=760'));
	const navigate = deps.navigate ?? ((url) => globalThis.location.assign(url));
	const events = deps.events ?? (globalThis as unknown as MessageTarget);
	const origin = (() => {
		try {
			return new URL(loc.href).origin;
		} catch {
			return '';
		}
	})();
	const sleep = (ms: number) => new Promise<void>((done) => setTimer(done, ms));
	const seconds = () => now() / 1000;

	// Namespaced by the sign-in environment: a session is only ever read back where its issuer is the
	// one people sign in at now. (With one environment this is the key earlier versions used.)
	const prefKey = (name: string, at = signInSite) => `genui:sub3:${at}|${product ?? ''}:${name}`;
	const readPref = (name: string, at?: string) => {
		try {
			return prefs?.getItem(prefKey(name, at)) ?? null;
		} catch {
			return null;
		}
	};
	const writePref = (name: string, value: string | null, at?: string) => {
		try {
			if (value === null) prefs?.removeItem(prefKey(name, at));
			else prefs?.setItem(prefKey(name, at), value);
		} catch {
			// Quota or a sandboxed frame: the session lasts for this page only.
		}
	};

	let current: (Sub3Session & { verified: boolean }) | null = null;
	let access: Access | null = null;
	let accessing: { address: string; run: Promise<Entitlement> } | null = null;
	let keys: Map<string, string> | null = null; // kid → Ed25519 public key (x)
	let keysAt = 0;
	const blockedUntil = new Map<string, number>(); // origin → until: a 429's Retry-After holds that host's whole API (limits are per IP, §2)
	let productCache: { at: number; value: Promise<Product> } | null = null;
	const listeners = new Set<(e: Entitlement) => void>();
	let lastEmitted = '';

	function emit(e: Entitlement): Entitlement {
		const key = JSON.stringify(e);
		if (key !== lastEmitted) {
			lastEmitted = key;
			for (const listener of [...listeners])
				try {
					listener(e);
				} catch (error) {
					console.error(error);
				}
		}
		return e;
	}

	/** GET from the product's environment, or from `at` (the sign-in environment's JWKS). */
	async function get(path: string, params?: Record<string, string>, at = site): Promise<Reply> {
		const host = new URL(at).origin;
		const blocked = blockedUntil.get(host) ?? 0;
		if (now() < blocked) return { status: 429, body: { code: 'rate_limited' }, retryAfter: blocked - now() };
		const url = `${at}${path}${params ? `?${new URLSearchParams(params)}` : ''}`;
		try {
			const response = await fetchFn(url, { signal: AbortSignal.timeout(10_000) });
			const text = await response.text();
			let body: unknown = {};
			try {
				if (text.length <= MAX_BODY) body = JSON.parse(text);
			} catch {
				// Not JSON: validated as an empty answer below.
			}
			const reply: Reply = { status: response.status, body: isObj(body) ? body : {} };
			if (response.status === 429) {
				reply.retryAfter = retryAfter(response.headers.get('retry-after'));
				blockedUntil.set(host, now() + reply.retryAfter);
			}
			return reply;
		} catch {
			return { status: 0, body: {} };
		}
	}
	function retryAfter(header: string | null): number {
		const value = header?.trim() ?? '';
		const ms = /^\d{1,7}$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now();
		return Math.min(Math.max(Number.isFinite(ms) ? ms : 0, 1000), 600_000);
	}
	const transient = (r: Reply) => r.status === 0 || r.status === 429 || r.status >= 500;
	const codeOf = (r: Reply) =>
		r.status === 0 ? 'unreachable' : str(r.body.code, 64) && REASON.test(r.body.code) ? r.body.code : `http_${r.status}`;
	const isOurs = (b: Json) => product !== undefined && (b.product === product || same(b.productId, product));

	async function fetchKeys(): Promise<boolean> {
		const r = await get('/.well-known/jwks.json', undefined, signInSite);
		if (r.status !== 200 || !Array.isArray(r.body.keys)) return false;
		keys = new Map();
		keysAt = now();
		for (const jwk of r.body.keys.slice(0, 32)) {
			if (!isObj(jwk) || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !str(jwk.kid) || !str(jwk.x, 64)) continue;
			if ((jwk.alg !== undefined && jwk.alg !== 'EdDSA') || (jwk.use !== undefined && jwk.use !== 'sig')) continue;
			keys.set(jwk.kid, jwk.x);
		}
		return true;
	}

	// §2.8: EdDSA only, iss = the sign-in environment's site, aud = this page's exact origin, sub = lowercase address.
	// What can be checked without the keys; null when the token fails it.
	function claimsOf(token: unknown): { parts: string[]; kid: string; sub: string; exp: number; signature: Uint8Array<ArrayBuffer> } | null {
		if (!str(token, MAX_TOKEN)) return null;
		const parts = token.split('.');
		if (parts.length !== 3) return null;
		let header: unknown, claims: unknown, signature: Uint8Array<ArrayBuffer>;
		try {
			header = JSON.parse(utf8.decode(unb64url(parts[0])));
			claims = JSON.parse(utf8.decode(unb64url(parts[1])));
			signature = unb64url(parts[2]);
		} catch {
			return null;
		}
		if (!isObj(header) || header.alg !== 'EdDSA' || !str(header.kid) || header.crit !== undefined) return null;
		if (!isObj(claims) || claims.iss !== signInSite || signature.length !== 64) return null;
		const { aud, exp, nbf, sub } = claims;
		if (!(aud === origin || (Array.isArray(aud) && aud.includes(origin)))) return null;
		if (!num(exp) || exp <= seconds() - LEEWAY || (nbf !== undefined && (!num(nbf) || nbf > seconds() + LEEWAY))) return null;
		if (typeof sub !== 'string' || !/^0x[0-9a-f]{40}$/.test(sub)) return null;
		return { parts, kid: header.kid, sub, exp, signature };
	}

	// 'unknown' means the keys or WebCrypto were unavailable: keep the session, never sign out for it.
	async function verify(token: unknown): Promise<Checked> {
		const invalid = { verdict: 'invalid' } as const;
		const checked = claimsOf(token);
		if (!checked) return invalid;
		const { parts, sub, exp, signature, kid } = checked;
		if (!keys?.has(kid) || now() - keysAt > KEYS_TTL) {
			// First use, a rotated key or an old cache: one fetch (§2.8: `kid` identifies the key, for rotation).
			const fetched = await fetchKeys();
			if (!keys?.has(kid)) return fetched ? invalid : { verdict: 'unknown', sub, exp };
		}
		try {
			const jwk = { kty: 'OKP', crv: 'Ed25519', x: keys!.get(kid) };
			const key = await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['verify']);
			const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, enc.encode(`${parts[0]}.${parts[1]}`));
			return ok ? { verdict: 'valid', sub, exp } : invalid;
		} catch {
			return { verdict: 'unknown', sub, exp }; // no Ed25519 in this browser's WebCrypto
		}
	}

	/** A login result's permission for a key (or a stored one): its shape, its address and the key it names. */
	function grantOf(candidate: Json, address: string): Sub3Grant | undefined {
		const stored = isObj(candidate.grant) ? candidate.grant : null;
		const siwe = stored ?? (isObj(candidate.siwe) ? candidate.siwe : null);
		const expiresAt = stored ? stored.expiresAt : candidate.keyExpiresAt;
		if (!siwe || !str(siwe.message, 4096) || !str(siwe.signature, 4096) || !num(expiresAt)) return undefined;
		const message = siwe.message as string;
		const key = /\n- urn:sub3:key:ed25519:([A-Za-z0-9_-]{43})$/.exec(message)?.[1];
		const signer = /^[^\n]+\n(0x[0-9a-fA-F]{40})\n/.exec(message)?.[1];
		// Signed for this site, at the sign-in environment, by this address, naming one key: anything else is
		// not this browser's permission (a computer checks the same: WebACP account.rs `check`).
		if (!key || !signer || signer.toLowerCase() !== address || !message.includes(`\nSign in to ${origin} with sub3, and let the key`) || !message.includes(`\n- ${origin}\n`) || !message.includes(`\nURI: ${signInSite}/login\n`)) return undefined;
		return { key, message, signature: siwe.signature as string, expiresAt: expiresAt as number };
	}

	/** Adopts a login result or a stored session if its token checks out.
	 * Fresh logins require a cryptographically verified signature (`requireVerified`),
	 * whereas restoring an already-stored session tolerates a transient JWKS outage. */
	async function accept(candidate: unknown, requireVerified = false): Promise<'valid' | 'invalid' | 'unknown'> {
		if (!isObj(candidate) || !addr(candidate.address)) return 'invalid';
		const checked = await verify(candidate.token);
		const address = candidate.address.toLowerCase();
		if (checked.verdict === 'invalid' || checked.sub !== address) return 'invalid';
		if (requireVerified && checked.verdict !== 'valid') return 'invalid';
		if (current?.address !== address) access = null;
		const grant = grantOf(candidate, address);
		current = { address, token: candidate.token as string, expiresAt: checked.exp, verified: checked.verdict === 'valid', ...(grant ? { grant } : {}) };
		writePref('session', JSON.stringify({ address, token: current.token, expiresAt: current.expiresAt, ...(grant ? { grant } : {}) }));
		return checked.verdict;
	}

	function live(): typeof current {
		if (current && seconds() >= current.expiresAt) drop();
		return current;
	}
	function drop() {
		current = null;
		access = null;
		writePref('session', null);
		emit(SIGNED_OUT);
	}

	function judge(a: Access): Entitlement {
		// `active` is sub3's verdict at checkedAt; `end` also expires a cached answer locally (llms.txt §5).
		const member = a.active && a.end !== undefined && seconds() < a.end;
		return {
			status: member || a.lifetime.length > 0 ? 'active' : 'inactive',
			address: a.address,
			...(member && { tier: a.tier, level: a.level, end: a.end }),
			lifetime: [...a.lifetime],
			...(a.checkedAt !== undefined && { checkedAt: a.checkedAt }),
		};
	}
	function unknown(address: string, error: string): Entitlement {
		const last = access?.address === address ? judge(access) : undefined;
		return { status: 'unknown', address, lifetime: [], error, ...(last && { last }) };
	}
	function parseAccess(address: string, b: Json): Access | null {
		const { membership: m, lifetime } = b;
		if (!same(b.user, address) || !isOurs(b) || !Array.isArray(lifetime) || lifetime.length > MAX_ITEMS || !lifetime.every(itemRef)) return null;
		const base = { address, at: now(), lifetime: lifetime as string[], ...(num(b.checkedAt) && { checkedAt: b.checkedAt }) };
		if (m === null) return { ...base, active: false }; // never subscribed (§2.4)
		if (!isObj(m) || typeof m.active !== 'boolean' || !itemRef(m.tier) || !num(m.level) || !num(m.end)) return null;
		return { ...base, active: m.active, tier: m.tier, level: m.level, end: m.end };
	}

	async function readAccess(address: string): Promise<Entitlement> {
		if (product === undefined) return unknown(address, 'no_product'); // sign-in only
		const r = await get('/v1/access', { product, user: address });
		if (current?.address !== address) return entitlement(); // signed out or switched meanwhile
		if (r.status !== 200) return unknown(address, codeOf(r)); // 502, 429, offline: unknown, never "not paid" (§2)
		const parsed = parseAccess(address, r.body);
		if (!parsed) return unknown(address, 'invalid_response');
		access = parsed;
		return judge(parsed);
	}

	async function entitlement({ fresh = false } = {}): Promise<Entitlement> {
		const s = live();
		if (!s) return emit(SIGNED_OUT);
		if (!s.verified) {
			const verdict = await accept(s);
			if (verdict === 'invalid') {
				drop();
				return SIGNED_OUT;
			}
			if (verdict === 'unknown') return emit(unknown(s.address, 'unverified'));
		}
		if (!fresh && access?.address === s.address && now() - access.at < ACCESS_TTL) return emit(judge(access));
		if (!fresh && accessing?.address === s.address) return accessing.run;
		const run = readAccess(s.address).then(emit);
		const entry = { address: s.address, run };
		accessing = entry;
		void run.finally(() => accessing === entry && (accessing = null));
		return run;
	}

	// §3.1 popup: the page posts sub3:ready, we answer sub3:hello (it waits 4 s), then sub3:result or sub3:cancel.
	// Only messages from the origin of the environment that page belongs to count.
	function popup(url: string): Promise<unknown> | null {
		const siteOrigin = new URL(url).origin;
		const opened = openFn(url);
		if (!opened) return null;
		const win: WindowLike = opened;
		return new Promise((resolve, reject) => {
			const started = now();
			let closedOnce = false;
			let timer: unknown;
			const finish = (error: Sub3Error | null, value?: unknown) => {
				events.removeEventListener('message', receive);
				clearTimer(timer);
				if (!error) return resolve(value);
				try {
					win.close();
				} catch {
					// Already gone.
				}
				reject(error);
			};
			const tick = () => {
				// Closed twice in a row: a result posted just before the page closed itself is still delivered.
				if (win.closed && closedOnce) return finish(new Sub3Error('closed'));
				closedOnce = win.closed;
				if (now() - started > POPUP_TIMEOUT) return finish(new Sub3Error('timeout'));
				timer = setTimer(tick, 500);
			};
			function receive(event: MessageLike) {
				if (event.origin !== siteOrigin || event.source !== win || !isObj(event.data)) return;
				const { type } = event.data;
				if (type === 'sub3:ready') win.postMessage({ type: 'sub3:hello' }, siteOrigin);
				else if (type === 'sub3:result') finish(null, event.data.result);
				else if (type === 'sub3:cancel') finish(new Sub3Error('cancelled', reasonOf(event.data.reason)));
			}
			events.addEventListener('message', receive);
			timer = setTimer(tick, 500);
		});
	}

	// Popup first; a blocked popup (or mode 'redirect') navigates away with `return` (§3.1). A #sub3_error
	// fragment does not say which page it came from, so the flow is remembered for init(). A result is
	// told apart by its shape: a token is a sign-in (checked against the sign-in environment), an orderId
	// a checkout (confirmed in the product's environment).
	function open(url: URL, flow: Flow, mode?: 'popup' | 'popup-only' | 'redirect'): Promise<unknown> {
		const opened = mode === 'redirect' ? null : popup(url.href);
		if (opened) return opened;
		if (mode === 'popup-only') return Promise.reject(new Sub3Error('blocked'));
		const back = new URL(loc.href);
		back.hash = '';
		url.searchParams.set('return', back.href);
		writePref('flow', JSON.stringify({ flow, at: now() }));
		navigate(url.href);
		return new Promise(() => {}); // the page is leaving
	}

	function pageUrl(at: string, path: string, params: Record<string, string | undefined>): URL {
		const url = new URL(`${at}${path}`);
		for (const [name, value] of Object.entries({ ...params, lang })) if (value !== undefined) url.searchParams.set(name, value);
		return url;
	}

	async function login(options: { mode?: 'popup' | 'popup-only' | 'redirect'; key?: string } = {}): Promise<Sub3Session> {
		const key = options.key && /^[A-Za-z0-9_-]{43}$/.test(options.key) ? `ed25519:${options.key}` : undefined;
		// `merchant` only lets the page show this site's logo (§3.2): harmless where the merchant is not registered.
		const result = await open(pageUrl(signInSite, '/login', { merchant: handle, key }), 'login', options.mode);
		if ((await accept(result)) === 'invalid') throw new Sub3Error('invalid');
		void entitlement();
		return session()!;
	}

	/** The popup opens before anything is awaited (the click's user activation); the answer never
	 * touches `current` or the stored session: it is the program's, not this browser's. */
	function programGrant(key: string, days: number, device: string): Promise<ProgramGrant> {
		if (!/^[A-Za-z0-9_-]{43}$/.test(key) || !Number.isInteger(days) || days < 1 || days > 366 || !/^[a-z2-7]{24}$/.test(device)) return Promise.reject(new Sub3Error('bad_request'));
		// The label names the computer: the signed text binds the key to it (no other computer of the owner takes it).
		const use = `program-${device}`;
		const url = pageUrl(signInSite, '/login', { merchant: handle, key: `ed25519:${key}`, use, days: String(days) });
		const opened = popup(url.href);
		if (!opened) return Promise.reject(new Sub3Error('blocked'));
		return opened.then((result) => readProgramGrant(result, key, days, use));
	}

	/** A program grant's message, line by line: sub3's general "key with a use label" sign-in, with the
	 * label `program-<device id>` (statement and the three resources: the app, the key,
	 * `urn:sub3:key-use:<label>`), valid for the days asked. Two resources or no `keyUse`: a browser-key
	 * sign-in (sub3 knows no `use`). */
	function readProgramGrant(result: unknown, key: string, days: number, use: string): ProgramGrant {
		if (!isObj(result) || !addr(result.address) || !isObj(result.siwe)) throw new Sub3Error('invalid');
		if (result.keyUse === undefined) throw new Sub3Error('unsupported');
		if (result.keyUse !== use) throw new Sub3Error('invalid');
		const { message, signature } = result.siwe;
		if (!str(message, 4096) || !str(signature, 16_384) || !/^0x[0-9a-fA-F]+$/.test(signature)) throw new Sub3Error('invalid');
		const address = result.address.toLowerCase();
		const lines = message.split('\n');
		const at = lines.indexOf('Resources:');
		const resources = at < 0 ? [] : lines.slice(at + 1).map((l) => (l.startsWith('- ') ? l.slice(2) : '\u0000'));
		const field = (name: string) => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
		const signer = lines[1];
		if (!signer || signer.toLowerCase() !== address || !message.includes(` wants you to sign in with your Ethereum account:\n${signer}\n\n`)) throw new Sub3Error('invalid');
		// What sub3 wrote before keys with a use label (two resources, the browser statement): it does not know `use`.
		if (resources.length === 2 && resources[1] === `urn:sub3:key:ed25519:${key}`) throw new Sub3Error('unsupported');
		const expiration = field('Expiration Time');
		const until = expiration ? Date.parse(expiration) : NaN;
		const issued = Date.parse(field('Issued At') ?? '');
		const statement = `Sign in to ${origin} with sub3, and let its "${use}" key, which may be used outside this browser, act for you there until ${expiration}.`;
		const named = resources.length === 3 && resources[0] === origin && resources[1] === `urn:sub3:key:ed25519:${key}` && resources[2] === `urn:sub3:key-use:${use}`;
		// The days asked for, give or take a few minutes (sub3 rounds its times to the second).
		const lasts = Math.abs(until - issued - days * 86_400_000) <= 10 * 60_000;
		if (!named || !Number.isFinite(until) || !lasts || lines[3] !== statement || field('URI') !== `${signInSite}/login`) throw new Sub3Error('invalid');
		return { address, message, signature, expiresAt: Math.floor(until / 1000) };
	}

	async function checkout(item: string, options: { units?: number; mode?: 'popup' | 'redirect' } = {}): Promise<Entitlement> {
		const s = live();
		if (!s) throw new Sub3Error('signed_out');
		const { units } = options;
		if (product === undefined || !itemRef(item) || (units !== undefined && !(Number.isInteger(units) && units >= 1 && units <= MAX_UNITS)))
			throw new Sub3Error('bad_request');
		// In the product's environment, for the signed-in address: the page connects the paying wallet itself
		// there, and anyone may pay for `user` (§3.3), so no session of that environment is needed.
		const url = pageUrl(site, '/checkout', { product, item, units: units === undefined ? undefined : String(units), user: s.address });
		return confirm(await open(url, 'checkout', options.mode));
	}

	// §3.3: a checkout result is only a hint. Look the order up until it is confirmed, then read access again
	// from the default (confirmed) view, which is what access is granted from (llms.txt §10).
	async function confirm(result: unknown): Promise<Entitlement> {
		const s = live();
		if (!s) throw new Sub3Error('signed_out');
		if (!isObj(result) || !isOurs(result) || !same(result.user, s.address) || !addr(result.payer) || !str(result.orderId) || !BYTES32.test(result.orderId))
			throw new Sub3Error('invalid');
		const { payer, orderId } = result;
		const deadline = now() + CONFIRM_TIMEOUT;
		for (let delay = 1000; ; delay = Math.min(delay * 1.5, 5000)) {
			const r = await get(`/v1/orders/${payer}/${orderId}`);
			if (r.status === 200) {
				const o = r.body;
				if (!isOurs(o) || !same(o.user, s.address) || !same(o.payer, payer) || !same(o.orderId, orderId) || typeof o.confirmed !== 'boolean')
					throw new Sub3Error('invalid');
				if (o.confirmed) break;
			} else if (!(r.status === 404 && r.body.code === 'unknown_order') && !transient(r)) {
				throw new Sub3Error('invalid', codeOf(r)); // unknown_order only means "not visible yet" (§2.5)
			}
			const wait = Math.max(delay, r.retryAfter ?? 0);
			if (now() + wait > deadline) {
				await entitlement({ fresh: true });
				throw new Sub3Error('pending');
			}
			await sleep(wait);
		}
		return entitlement({ fresh: true });
	}

	type Fragment = { kind: 'none' } | { kind: 'error'; reason: string } | { kind: 'result'; value: unknown };
	function takeFragment(): Fragment {
		let url: URL;
		try {
			url = new URL(loc.href);
		} catch {
			return { kind: 'none' };
		}
		const raw = url.hash.slice(1);
		if (!/(?:^|&)sub3(?:_error)?=/.test(raw)) return { kind: 'none' };
		url.hash = ''; // the result replaced any fragment the page had (§3.1)
		try {
			hist.replaceState(hist.state, '', url.href);
		} catch {
			// No history API (sandboxed frame): nothing else to do.
		}
		if (raw.length > MAX_FRAGMENT) return { kind: 'error', reason: 'invalid_result' };
		const params = new URLSearchParams(raw);
		const error = params.get('sub3_error');
		if (error !== null) return { kind: 'error', reason: reasonOf(error) };
		try {
			return { kind: 'result', value: JSON.parse(utf8.decode(unb64url(params.get('sub3') ?? ''))) };
		} catch {
			return { kind: 'error', reason: 'invalid_result' };
		}
	}

	/** Earlier versions signed in at the product's environment and kept the session under its name. Such a
	 * session cannot serve the sign-in environment (another issuer): it is removed, once, and reported. */
	function dropLegacy(): boolean {
		if (signInSite === site) return false;
		const old = readPref('session', site);
		if (old === null) return false;
		writePref('session', null, site);
		return true;
	}

	async function restore() {
		let stored: unknown = null;
		try {
			stored = JSON.parse(readPref('session') ?? 'null');
		} catch {
			// Corrupt: dropped below.
		}
		if (stored !== null && (await accept(stored)) === 'invalid') drop();
	}

	async function init(): Promise<InitResult> {
		const fragment = takeFragment();
		let flow: Flow | undefined;
		try {
			const pending: unknown = JSON.parse(readPref('flow') ?? 'null');
			if (isObj(pending) && (pending.flow === 'login' || pending.flow === 'checkout') && num(pending.at) && now() - pending.at < FLOW_TTL)
				flow = pending.flow;
		} catch {
			// Ignored.
		}
		writePref('flow', null);
		const legacy = dropLegacy(); // before any await: stored() sees the state after it
		const value = fragment.kind === 'result' ? fragment.value : null;
		let out: InitResult = {};
		if (isObj(value) && 'token' in value) {
			out = (await accept(value, true)) === 'invalid' ? { returned: 'error', flow: 'login', error: 'invalid_result' } : { returned: 'login' };
			if (out.returned === 'error') await restore();
		} else {
			await restore();
			if (fragment.kind === 'error') out = { returned: 'error', error: fragment.reason, ...(flow && { flow }) };
			else if (isObj(value) && 'orderId' in value) {
				const confirmation = confirm(value);
				confirmation.catch(() => {}); // the caller may not await it; subscribers still hear the outcome
				out = { returned: 'checkout', confirmation };
			} else if (fragment.kind === 'result') out = { returned: 'error', error: 'invalid_result' };
		}
		// Only when it left the person signed out (a sign-in coming back in the address replaced it anyway).
		if (legacy && !current) out.signInAgain = true;
		void entitlement();
		return out;
	}

	function productInfo(): Promise<Product> {
		if (productCache && now() - productCache.at < PRODUCT_TTL) return productCache.value;
		const value = (async () => {
			if (product === undefined) throw new Sub3Error('unknown_product');
			const r = await get(`/v1/products/${product}`);
			if (r.status === 404) throw new Sub3Error('unknown_product');
			if (r.status !== 200) throw new Sub3Error(transient(r) ? 'unavailable' : 'invalid', codeOf(r));
			const parsed = parseProduct(r.body);
			if (!parsed) throw new Sub3Error('invalid');
			return parsed;
		})();
		const entry = { at: now(), value };
		productCache = entry;
		value.catch(() => productCache === entry && (productCache = null));
		return value;
	}
	function parseProduct(b: Json): Product | null {
		if (!isOurs(b) || !str(b.product) || !str(b.name) || !Array.isArray(b.items) || b.items.length > MAX_ITEMS) return null;
		const items: ProductItem[] = [];
		for (const i of b.items) {
			if (!isObj(i)) return null;
			if (i.kind !== 'tier' && i.kind !== 'lifetime' && i.kind !== 'pack') continue; // a kind added later (§0.4)
			const valid =
				str(i.key, 32) && KEY.test(i.key) && str(i.name, 64) && typeof i.active === 'boolean' && num(i.level) &&
				str(i.price, 64) && /^\d+(?:\.\d+)?$/.test(i.price) && str(i.credits, 80) && /^\d+$/.test(i.credits);
			if (!valid) return null;
			items.push({ key: i.key as string, kind: i.kind, name: i.name as string, active: i.active as boolean, level: i.level as number, price: i.price as string, credits: i.credits as string });
		}
		return { product: b.product, name: b.name, items };
	}

	function session(): Sub3Session | null {
		const s = live();
		return s && { address: s.address, token: s.token, expiresAt: s.expiresAt, ...(s.grant ? { grant: s.grant } : {}) };
	}

	function stored(): Sub3Session | null {
		if (current) return session();
		let s: unknown = null;
		try {
			s = JSON.parse(readPref('session') ?? 'null');
		} catch {
			return null;
		}
		if (!isObj(s) || !addr(s.address)) return null;
		const address = s.address.toLowerCase();
		const claims = claimsOf(s.token);
		const grant = grantOf(s, address);
		return claims && claims.sub === address ? { address, token: s.token as string, expiresAt: claims.exp, ...(grant ? { grant } : {}) } : null;
	}

	return {
		signInSite,
		productSite: site,
		init,
		session,
		stored,
		login,
		logout: () => drop(), // sub3 has no sign-out endpoint: the token stays valid until it expires (7 days)
		programGrant,
		product: productInfo,
		entitlement,
		checkout,
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}

function defaultPrefs(): PrefBackend | null {
	try {
		return globalThis.localStorage ?? null; // the getter itself throws in some sandboxes
	} catch {
		return null;
	}
}
