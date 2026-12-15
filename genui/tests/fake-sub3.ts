// A fake sub3 site for the browser end-to-end test: the API the client reads
// (JWKS, /v1/products, /v1/access, /v1/orders, with CORS) and the /login and
// /checkout pages, which complete by themselves: popup mode answers the
// sub3:ready → sub3:hello handshake, redirect mode goes back with #sub3=….
// Session tokens are real EdDSA JWTs (iss = this site, aud = the app's origin).
// Nothing here talks to the real sub3; no wallet, chain or money is involved.
import { privateKeyToAccount } from 'viem/accounts';
import { b64url } from '../../clients/ts/base64url.ts';
import { signGrant, signKeyGrant } from './fake-relay.ts';

export const USER = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const enc = new TextEncoder();
const json = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
const hex = (bytes: number) => `0x${Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')}`;
const CORS = { 'access-control-allow-origin': '*' };

export interface FakeSub3Options {
	port: number;
	/** The app's exact origin: the token audience. */
	audience: string;
	product: string;
	/** A test wallet's key: its address signs in, and a `/login?key=` sign-in carries its real signature (§2.8, §3.2). */
	privateKey?: `0x${string}`;
	/** The chain the sign-in messages name (Arc: 5042). */
	chainId?: number;
}

export async function startFakeSub3({ port, audience, product, privateKey, chainId = 5042 }: FakeSub3Options) {
	const site = `http://localhost:${port}`;
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'fake-1', alg: 'EdDSA', use: 'sig' };
	const items = [
		{ key: 'basic', kind: 'tier', name: 'Basic', level: 1, price: '5.00', credits: '0', active: true },
		{ key: 'pro', kind: 'tier', name: 'Pro', level: 2, price: '12.00', credits: '0', active: true },
		{ key: 'forever', kind: 'lifetime', name: 'Lifetime', level: 0, price: '99.00', credits: '0', active: true },
	];
	const state = {
		access: new Map<string, { membership: unknown; lifetime: string[] }>(),
		orders: new Map<string, { lookups: number; body: Record<string, unknown> }>(),
		calls: [] as string[],
		/** How each sub3 page was opened: 'popup', or 'redirect' when it got a return URL. */
		modes: [] as string[],
		/** The wallet the next /login signs in (tests switch accounts with it). */
		wallet: privateKey ? privateKeyToAccount(privateKey).address : USER,
		/** Added to every answer (ms): a slow network. */
		latency: 0,
		/** The browser key each /login named (null: none). */
		keys: [] as (string | null)[],
		/** The `use` label each /login named (null: none). */
		uses: [] as (string | null)[],
		/** false: a sub3 from before keys with a use label (it answers the browser-key sign-in, ignoring `use` and `days`). */
		knowsUse: true,
	};
	const now = () => Math.floor(Date.now() / 1000);

	async function token(address: string) {
		const h = json({ alg: 'EdDSA', typ: 'JWT', kid: 'fake-1' });
		const p = json({ sub: address.toLowerCase(), iss: site, aud: audience, iat: now(), exp: now() + 7 * 86400 });
		return `${h}.${p}.${b64url(await crypto.subtle.sign({ name: 'Ed25519' }, keys.privateKey, enc.encode(`${h}.${p}`)))}`;
	}

	/** The page sub3 shows; here it completes at once with `result`. */
	const page = (result: unknown) =>
		new Response(
			`<!doctype html><meta charset="utf-8"><title>fake sub3</title><p>fake sub3: done</p><script>
const result = ${JSON.stringify(result).replace(/</g, '\\u003c')};
const back = new URLSearchParams(location.search).get('return');
if (back) location.replace(back.split('#')[0] + '#sub3=' + ${JSON.stringify(json(result))});
else if (window.opener) {
	let hello = false;
	addEventListener('message', (e) => {
		if (e.data && e.data.type === 'sub3:hello' && !hello) {
			hello = true;
			e.source.postMessage({ type: 'sub3:result', result }, e.origin);
			setTimeout(() => close(), 200);
		}
	});
	(function ready() { if (!hello) { opener.postMessage({ type: 'sub3:ready' }, '*'); setTimeout(ready, 150); } })();
}
</script>`,
			{ headers: { 'content-type': 'text/html; charset=utf-8' } },
		);

	const server = Bun.serve({
		port,
		hostname: 'localhost',
		async fetch(req) {
			if (state.latency) await Bun.sleep(state.latency);
			const url = new URL(req.url);
			const q = url.searchParams;
			state.calls.push(url.pathname);
			const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: CORS });
			if (url.pathname === '/.well-known/jwks.json') return reply({ keys: [jwk] });
			if (url.pathname === `/v1/products/${product}`) return reply({ product, productId: hex(32), name: 'Coach', items });
			if (url.pathname === '/v1/access') {
				const user = (q.get('user') ?? '').toLowerCase();
				const a = state.access.get(user) ?? { membership: null, lifetime: [] };
				return reply({ product, productId: hex(32), user, ...a, chainId: 5042002, contract: hex(20), blockNumber: 1, confirmed: true, checkedAt: now() });
			}
			const order = url.pathname.match(/^\/v1\/orders\/(0x[0-9a-fA-F]{40})\/(0x[0-9a-fA-F]{64})$/);
			if (order) {
				const o = state.orders.get(order[2]);
				if (!o) return reply({ error: 'Not found', code: 'unknown_order' }, 404);
				o.lookups++;
				return reply({ ...o.body, confirmations: o.lookups > 1 ? 1 : 0, requiredConfirmations: 1, confirmed: o.lookups > 1 });
			}
			if (url.pathname === '/login' || url.pathname === '/checkout') state.modes.push(q.has('return') ? 'redirect' : 'popup');
			if (url.pathname === '/login') {
				const key = /^ed25519:([A-Za-z0-9_-]{43})$/.exec(q.get('key') ?? '')?.[1];
				state.keys.push(key ?? null);
				const use = q.get('use');
				state.uses.push(use);
				// A key with a use label (the program-keys contract §2), for `days` (1..366, default 30) — unless
				// this sub3 is one from before it (then it answers the browser-key sign-in, as below).
				if (use !== null && state.knowsUse && key && privateKey && state.wallet === privateKeyToAccount(privateKey).address) {
					const days = q.has('days') ? Number(q.get('days')) : 30;
					if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(use) || !Number.isInteger(days) || days < 1 || days > 366) return new Response('bad use or days', { status: 400 });
					const g = await signKeyGrant({ privateKey, origin: audience, key, sub3: site, chainId, use, days });
					return page({ address: state.wallet, token: await token(state.wallet), expiresAt: now() + 7 * 86400, siwe: { message: g.message, signature: g.signature }, keyExpiresAt: g.keyExpiresAt, keyUse: use });
				}
				// With a key: the message that lets it act for the person here, signed by the test wallet.
				if (key && privateKey && state.wallet === privateKeyToAccount(privateKey).address) {
					const g = await signGrant({ privateKey, origin: audience, key, sub3: site, chainId });
					return page({ address: state.wallet, token: await token(state.wallet), expiresAt: now() + 7 * 86400, siwe: { message: g.message, signature: g.signature }, keyExpiresAt: g.keyExpiresAt });
				}
				return page({ address: state.wallet, token: await token(state.wallet), expiresAt: now() + 7 * 86400, siwe: { message: 'fake', signature: '0x00' } });
			}
			if (url.pathname === '/checkout') {
				const item = items.find((i) => i.key === q.get('item'));
				const user = (q.get('user') ?? USER).toLowerCase();
				if (!item || q.get('product') !== product) return new Response('unknown item', { status: 400 });
				const units = Number(q.get('units') ?? 1);
				const prev = state.access.get(user) ?? { membership: null, lifetime: [] };
				if (item.kind === 'tier') {
					const start = now();
					prev.membership = { active: true, tier: item.key, tierId: hex(32), level: item.level, start, end: start + units * 30 * 86400, generation: '1', revision: '1', cycle: null };
				} else prev.lifetime = [...prev.lifetime, item.key];
				state.access.set(user, prev);
				const orderId = hex(32);
				const body = { type: item.kind, action: 'purchase', product, productId: hex(32), item: item.key, itemId: hex(32), user, payer: user, orderId, units, txHash: hex(32), chainId: 5042002, contract: hex(20) };
				state.orders.set(orderId, { lookups: 0, body: { ...body, kind: item.kind, paidAt: now() } });
				return page(body);
			}
			return reply({ error: 'Not found', code: 'not_found' }, 404);
		},
	});
	return { site, state, stop: () => server.stop(true) };
}
