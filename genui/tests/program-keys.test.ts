// Keys for programs, the page's side (src/chat/program-keys.ts through the hub) against the fake
// device with program keys (tests/fake-relay.ts `programKeys`): making one (sub3's grant played by
// tests/program-kit.ts with the owner's real signature), every "why not", the secret never kept,
// the list, revoking, the browsers' list without program keys, and the device's refusals of
// `_webacp/account/keys/add` (the contract's §3).
import { afterEach, describe, expect, test } from 'bun:test';
import { privateKeyToAccount } from 'viem/accounts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { AccountLink } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { SECRET_PREFIX, readSecret } from '../src/program-secret.ts';
import { memoryBackend } from '../src/storage.ts';
import { b64url } from '../../clients/ts/base64url.ts';
import { page } from './chat-kit.ts';
import { type World, fakeToken, signGrant, signKeyGrant } from './fake-relay.ts';
import { OTHER, WALLET, ownerPage, ready, until, world } from './program-kit.ts';

let stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

async function owner(o: Parameters<typeof world>[0] = {}, p: Parameters<typeof ownerPage>[1] = {}) {
	const { world: w, state } = await world(o);
	const a = await ownerPage(w, p);
	stops.push(() => a.hub.stop());
	w.own(a.address);
	return { w, state, a };
}

/** Every string the page keeps anywhere, for "the secret is nowhere". */
async function everythingKept(a: Awaited<ReturnType<typeof ownerPage>>): Promise<string> {
	const prefs = [...a.prefs.data.entries()].flat().join('\n');
	const kv = [...a.kv.data.entries()].map(([k, v]) => `${k}${JSON.stringify(v)}`);
	const session = [...(a.env.session as unknown as { data: Map<string, string> }).data.entries()].flat();
	const transcripts = (await a.transcripts.list('')).map(([k, v]) => `${k}${JSON.stringify(v)}`).join('\n');
	return [prefs, kv.join('\n'), session.join('\n'), transcripts].join('\n');
}

describe('making a key', () => {
	test('a signed-in owner makes a key: sub3 asked with the key and the days, the computer holds it, the secret is right and kept nowhere', async () => {
		const { w, a } = await owner();
		const keys = await ready(a);
		expect(keys.state.peek()).toEqual({ can: true });
		await keys.prepare();
		const secret = await keys.create('  Nightly report\u0007 ', 90);
		expect(secret.startsWith(SECRET_PREFIX)).toBe(true);
		const s = await readSecret(secret);
		expect(a.play.calls).toEqual([{ key: s.key, days: 90, device: w.device.id }]);
		expect(s).toMatchObject({ relay: w.relay, device: w.device.id, devicePub: w.device.pub, origin: w.pageOrigin, name: 'Nightly report' });
		expect(Math.abs(s.expires - (Date.now() + 90 * 86_400_000))).toBeLessThan(120_000);
		// The computer: grants.json with kind program, a registration at the relay without Origin, its notice.
		const grant = w.deviceGrants.get(w.device.id)!.find((g) => g.key === s.key)!;
		expect(grant).toMatchObject({ kind: 'program', name: 'Nightly report', origin: w.pageOrigin, owner: a.address });
		expect(w.pairs.get(`${s.key}|${w.device.id}`)).toBeNull();
		expect(w.notices).toEqual([`${w.pageOrigin} made a key for programs: Nightly report`]);
		// Before making it, the app's rules went to the computer (a program's sessions get the same persona).
		expect(w.chat!.appSetup.get(w.chat!.workspace!)?.rules).toBe('DOMAIN RULES');
		// Nowhere: storage, the session store, transcripts, the engine's signals.
		const seed = s.seed;
		expect(await everythingKept(a)).not.toContain(seed);
		expect(await everythingKept(a)).not.toContain(secret.slice(SECRET_PREFIX.length, SECRET_PREFIX.length + 40));
		expect(JSON.stringify({ state: keys.state.peek(), changed: keys.changed.peek(), info: a.hub.info.peek(), view: a.hub.accountView.peek() })).not.toContain(seed);
		const list = await keys.list();
		expect(list).toEqual([expect.objectContaining({ key: s.key, name: 'Nightly report', origin: w.pageOrigin, firstUsed: 0, lastUsed: 0 })]);
	});

	test('the list of signed-in browsers shows only browsers once the computer says `kind`', async () => {
		const { a } = await owner();
		const keys = await ready(a);
		await keys.create('bot', 30);
		const browsers = await a.hub.signedInBrowsers();
		expect(browsers?.map((b) => b.label)).toEqual(['Chrome on macOS']);
		expect(await a.hub.revokeOtherBrowsers()).toBe(0); // never a program key
	});

	test('without a prepared pair the click still works (made then); each attempt uses a new key', async () => {
		const { a } = await owner();
		const keys = await ready(a);
		const one = await readSecret(await keys.create('one', 30));
		const two = await readSecret(await keys.create('two', 365));
		expect(one.key).not.toBe(two.key);
		expect(a.play.calls.map((c) => c.days)).toEqual([30, 365]);
	});

	const errors: [string, Parameters<typeof ownerPage>[1], (a: Awaited<ReturnType<typeof ownerPage>>) => void, string, string][] = [
		['a blocked popup', {}, (a) => (a.play.mode = 'blocked'), 'blocked', ''],
		['nothing signed', {}, (a) => (a.play.mode = 'cancelled'), 'cancelled', ''],
		['signed with another wallet', {}, (a) => (a.play.mode = 'other-wallet'), 'wallet', ''],
		['a key message with another label: the computer refuses it', {}, (a) => (a.play.mode = 'other-label'), 'refused', 'not for a program on this computer'],
		['the label plain "program" (no computer named): refused', {}, (a) => (a.play.mode = 'plain-program'), 'refused', 'not for a program on this computer'],
		["the label of another computer's id: refused", {}, (a) => (a.play.mode = 'other-device'), 'refused', 'not for a program on this computer'],
	];
	for (const [name, opts, arrange, code, detail] of errors)
		test(`refused: ${name} (no key on the computer)`, async () => {
			const { w, a } = await owner({}, opts);
			const keys = await ready(a);
			arrange(a);
			const error: any = await keys.create('bot', 30).catch((e) => e);
			expect(error.code).toBe(code);
			if (detail) expect(error.detail).toContain(detail);
			expect((w.deviceGrants.get(w.device.id) ?? []).some((g) => g.kind === 'program')).toBe(false);
			expect(String(error.message)).not.toContain(SECRET_PREFIX);
		});

	test('a name that is empty or too long, days that are not offered: refused before sub3', async () => {
		const { a } = await owner();
		const keys = await ready(a);
		expect(((await keys.create('   ', 30).catch((e) => e)) as any).code).toBe('name');
		expect(((await keys.create('x'.repeat(81), 30).catch((e) => e)) as any).code).toBe('name');
		expect(((await keys.create('ok', 7 as 30).catch((e) => e)) as any).code).toBe('days');
		expect(a.play.calls).toEqual([]);
	});

	test('the relay cannot be reached: nothing is stored, the call fails', async () => {
		const { w, a } = await owner();
		const keys = await ready(a);
		w.relayRefusesPrograms = true;
		const error: any = await keys.create('bot', 30).catch((e) => e);
		expect(error.code).toBe('refused');
		expect(w.deviceGrants.get(w.device.id)!.some((g) => g.kind === 'program')).toBe(false);
	});
});

describe('why a key cannot be made', () => {
	test('sub3 answers with a browser sign-in: "sub3 cannot", remembered; Try again clears it', async () => {
		const { a } = await owner();
		const keys = await ready(a);
		a.play.mode = 'browser-form';
		expect(((await keys.create('bot', 30).catch((e) => e)) as any).code).toBe('sub3');
		expect(keys.state.peek()).toEqual({ can: false, why: 'sub3' });
		keys.retrySub3();
		expect(keys.state.peek()).toEqual({ can: true });
	});

	test('this computer\'s WebACP is too old (a 0.9.0 device: no programKeys in its info)', async () => {
		const { a } = await owner({ programKeys: false });
		const keys = await ready(a);
		expect(a.hub.info.peek()?.programKeys).toBeUndefined();
		expect(keys.state.peek()).toEqual({ can: false, why: 'old-device' });
		expect(((await keys.create('bot', 30).catch((e) => e)) as any).code).toBe('not-allowed');
	});

	test('offline: the computer goes away', async () => {
		const { w, a } = await owner();
		const keys = await ready(a);
		w.setOnline(false);
		await until(() => !keys.state.peek().can, 'not online');
		expect(keys.state.peek()).toEqual({ can: false, why: 'offline' });
	});

	test('an app without a link to sub3 (no programGrant): sub3 cannot', async () => {
		const { a } = await owner({}, { noGrantFn: true });
		const keys = await ready(a);
		expect(keys.state.peek()).toEqual({ can: false, why: 'sub3' });
	});

	test('connected by a pairing code without an account; signed out; a paired computer of another wallet', async () => {
		const { world: w } = await world();
		w.own(privateKeyAddress(WALLET));
		// No account at all (the app has no sign-in): pairing.
		const kv = memoryBackend();
		await w.paired(kv);
		const plain = page(w, kv, { e2e: true });
		stops.push(() => plain.hub.stop());
		await plain.hub.start();
		await until(() => plain.hub.current.peek().status.peek() === 'online', 'paired online');
		expect((await plain.hub.programKeys())!.state.peek()).toEqual({ can: false, why: 'pairing' });
		// Signed in with another wallet than the computer's owner, connected by pairing.
		const other = await signedInPaired(w, OTHER);
		const keys = (await other.hub.programKeys())!;
		await keys.list();
		expect(keys.state.peek()).toEqual({ can: false, why: 'not-owner' });
		// Signed out (the link says no session), still paired.
		other.signOut();
		other.hub.accountChanged();
		await until(() => !keys.state.peek().can && (keys.state.peek() as any).why === 'signed-out', 'signed out');
	});

	test('chat.programKeys false: the engine part is not there at all', async () => {
		const { a } = await owner({}, { programKeys: false });
		await a.hub.start();
		expect(await a.hub.programKeys()).toBeNull();
	});
});

describe('listing and revoking', () => {
	test('revoke: gone on the computer and at the relay; a program channel on it is closed; an expired key stays listed until removed', async () => {
		const { w, state, a } = await owner();
		const keys = await ready(a);
		const s = await readSecret(await keys.create('bot', 30));
		const t = await readSecret(await keys.create('old', 30));
		w.deviceGrants.get(w.device.id)!.find((g) => g.key === t.key)!.expires = Date.now() - 1000;
		const list = (await keys.list())!;
		expect(list.map((k) => [k.name, k.expires < Date.now()])).toEqual([
			['bot', false],
			['old', true],
		]);
		await keys.revoke(s.key);
		expect(state.revokes).toContainEqual({ key: s.key });
		expect(w.accountCalls.some((c) => c.path === '/v1/account/revoke' && c.body.key === s.key)).toBe(true);
		await until(() => !w.pairs.has(`${s.key}|${w.device.id}`), 'unregistered at the relay');
		expect((await keys.list())!.map((k) => k.name)).toEqual(['old']);
		await keys.revoke(t.key);
		expect(await keys.list()).toEqual([]);
	});
});

describe('the computer refuses keys/add (contract §3)', () => {
	/** A grant message for `key`, signed by `wallet`, with the given changes. */
	async function grant(w: World, o: { wallet?: `0x${string}`; key?: string; origin?: string; issued?: number; days?: number; use?: string; sub3?: string } = {}) {
		const key = o.key ?? b64url(crypto.getRandomValues(new Uint8Array(32)));
		const k = await signKeyGrant({ privateKey: o.wallet ?? WALLET, origin: o.origin ?? w.pageOrigin, key, sub3: o.sub3 ?? w.sub3Issuer, chainId: w.sub3Chain, use: o.use ?? `program-${w.device.id}`, ...(o.issued ? { issued: o.issued } : {}), ...(o.days ? { days: o.days } : {}) });
		return { key, message: k.message, signature: k.signature };
	}
	test('each rule has its plain reason; a valid one passes', async () => {
		const { w, a } = await owner();
		await ready(a);
		const conn = a.hub.onlineConnection()!;
		const add = (name: unknown, g: { message: string; signature: string }) => conn.request('_webacp/account/keys/add', { name, grant: { message: g.message, signature: g.signature } }).then(() => 'ok', (e: Error) => e.message);
		const pub = async () => b64url(await crypto.subtle.exportKey('raw', ((await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign'])) as CryptoKeyPair).publicKey));
		const browser = await signGrant({ privateKey: WALLET, origin: w.pageOrigin, key: await pub(), sub3: w.sub3Issuer, chainId: w.sub3Chain });
		expect(await add('x', browser)).toContain('not a sub3 key message'); // the browser-key form
		expect(await add('x', await grant(w, { key: await pub(), use: 'backup' }))).toContain('not for a program');
		expect(await add('x', await grant(w, { key: await pub(), use: 'program' }))).toContain('not for a program on this computer');
		expect(await add('x', await grant(w, { key: await pub(), use: `program-${'a'.repeat(24)}` }))).toContain('not for a program on this computer');
		expect(await add('x', await grant(w, { key: await pub(), wallet: OTHER }))).toContain("not from this computer's owner");
		expect(await add('x', await grant(w, { key: await pub(), origin: 'https://other.example' }))).toContain('another website');
		expect(await add('x', await grant(w, { key: await pub(), sub3: 'https://evil.example' }))).toContain('not from');
		expect(await add('x', await grant(w, { key: await pub(), issued: Date.now() - 11 * 60_000 }))).toContain('too old');
		expect(await add('x', await grant(w, { key: await pub(), days: 367 }))).toContain('at most 366 days');
		expect(await add('x', await grant(w, { key: a.hub.options.account!.session()!.grant!.key }))).toContain('cannot be used'); // a browser grant's key
		const tampered = await grant(w, { key: await pub() });
		expect(await add('x', { ...tampered, message: tampered.message.replace('Version: 1', 'Version:  1') })).toContain('not a sub3 key message');
		expect(await add('', await grant(w, { key: await pub() }))).toContain('1 to 80');
		expect(await add('x'.repeat(81), await grant(w, { key: await pub() }))).toContain('1 to 80');
		const good = await grant(w, { key: await pub() });
		expect(await add('fine', good)).toBe('ok');
		expect(await add('again', good)).toContain('cannot be used'); // already a key here
		// At most 20 live program keys per origin.
		for (let i = 0; i < 19; i++) expect(await add(`k${i}`, await grant(w, { key: await pub() }))).toBe('ok');
		expect(await add('one too many', await grant(w, { key: await pub() }))).toContain('20 program keys');
	});

	test('a paired page without end-to-end encryption, and a computer without an owner', async () => {
		const { world: w } = await world();
		const kv = memoryBackend();
		await w.paired(kv);
		const plain = page(w, kv, { e2e: false });
		stops.push(() => plain.hub.stop());
		await plain.hub.start();
		await until(() => plain.hub.current.peek().status.peek() === 'online', 'paired online');
		const conn = plain.hub.onlineConnection()!;
		const g = await signKeyGrant({ privateKey: WALLET, origin: w.pageOrigin, key: b64url(crypto.getRandomValues(new Uint8Array(32))), sub3: w.sub3Issuer, chainId: w.sub3Chain, use: `program-${w.device.id}` });
		const add = () => conn.request('_webacp/account/keys/add', { name: 'x', grant: { message: g.message, signature: g.signature } }).then(() => 'ok', (e: Error) => e.message);
		expect(await add()).toContain('end-to-end');
		const encrypted = page(w, kv, { e2e: true });
		stops.push(() => encrypted.hub.stop());
		await encrypted.hub.start();
		await until(() => encrypted.hub.current.peek().status.peek() === 'online' && encrypted.hub.current.peek().encrypted.peek(), 'encrypted');
		const conn2 = encrypted.hub.onlineConnection()!;
		expect(await conn2.request('_webacp/account/keys/add', { name: 'x', grant: { message: g.message, signature: g.signature } }).then(() => 'ok', (e: Error) => e.message)).toContain('no owner');
	});
});

function privateKeyAddress(key: `0x${string}`) {
	return privateKeyToAccount(key).address.toLowerCase();
}

/** A page signed in with `wallet` and paired with the computer (pairing comes first, §2.8). */
async function signedInPaired(w: World, wallet: `0x${string}`) {
	const kv = memoryBackend();
	await w.paired(kv);
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	const browser = { keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)) };
	const g = await signGrant({ privateKey: wallet, origin: w.pageOrigin, key: browser.key, sub3: w.sub3Issuer, chainId: w.sub3Chain });
	const token = fakeToken({ address: g.address, iss: w.sub3Issuer, aud: w.pageOrigin });
	let on = true;
	const link: AccountLink = {
		session: () => (on ? { address: g.address, token, grant: null } : null),
		mismatch: () => null,
		browserKey: async () => browser,
		label: 'Firefox',
		signIn: () => {},
		revoked: () => {},
		programGrant: async () => {
			throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
		},
	};
	const p = page(w, kv, { e2e: true, account: link, prefs: memoryPrefs(), transcripts: memoryTranscripts() });
	stops.push(() => p.hub.stop());
	await p.hub.start();
	await until(() => p.hub.current.peek().status.peek() === 'online', 'online by pairing');
	return { ...p, signOut: () => (on = false) };
}
