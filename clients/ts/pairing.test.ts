// Pairing, signed URLs, presence and the install commands (docs/PROTOCOL.md
// §2.2, §2.3, §2.7), against a stand-in fetch that records what it is asked.
import { describe, expect, test } from 'bun:test';
import { b64url, unb64url } from './base64url.ts';
import { installCommands, updateCommands } from './install.ts';
import { FakeDevice } from './fake-device.ts';
import { checkCode, commitment } from './keys.ts';
import { type Fetch, type PairingRequest, approvedDevice, connectUrl, httpBase, newPairing, pairingFetch, pairingStatus, presence, rejectionText, requestPairing, signedQuery } from './pairing.ts';

type Asked = { url: string; init?: RequestInit };

/** A fetch that answers `answer(url)` and records each call. */
function fakeFetch(answer: (url: string, init?: RequestInit) => Response | Promise<Response>): { fetch: Fetch; asked: Asked[] } {
	const asked: Asked[] = [];
	return {
		asked,
		fetch: async (url, init) => {
			asked.push({ url, init });
			return answer(url, init);
		},
	};
}

const reply = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });

describe('pairing (§2.2)', () => {
	test('the request names the app (at most 80 characters), commits to a secret nonce and carries an invite', async () => {
		const pairing = await newPairing('wss://relay.example.com/');
		const { fetch, asked } = fakeFetch(() => reply(200, { code: 'K7QM-2XPD', expires: 1234 }));
		const request = await requestPairing(fetch, pairing, 'Lesson app', 'INVITE-1', 'https://app.example');
		expect(request).toEqual({ code: 'K7QM-2XPD', expires: 1234, origin: 'https://app.example', nonce: request.nonce });
		expect(request.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(asked[0]!.url).toBe('https://relay.example.com/v1/pair');
		expect(asked[0]!.init?.method).toBe('POST');
		// The nonce itself does not go out, only its commitment.
		expect(asked[0]!.init?.body).toBe(JSON.stringify({ key: pairing.key, name: 'Lesson app', commit: await commitment(pairing.key, request.nonce), invite: 'INVITE-1' }));
		expect(String(asked[0]!.init?.body)).not.toContain(request.nonce);
		const second = await requestPairing(fetch, pairing, 'x'.repeat(100));
		expect(second.nonce).not.toBe(request.nonce);
		expect(second.origin).toBe(''); // no page here: as a program
		expect(JSON.parse(String(asked[1]!.init?.body))).toEqual({ key: pairing.key, name: 'x'.repeat(80), commit: await commitment(pairing.key, second.nonce) });
	});

	test("the relay's refusal is told in its own words", async () => {
		const pairing = await newPairing('wss://relay.example.com');
		await expect(requestPairing(fakeFetch(() => reply(429, { error: 'Too many pairing requests' })).fetch, pairing, 'App')).rejects.toThrow('Too many pairing requests');
		await expect(requestPairing(fakeFetch(() => new Response('<html>', { status: 502 })).fetch, pairing, 'App')).rejects.toThrow('The relay answered 502');
	});

	test('the local deadline caps a distant or missing expiry but respects an earlier one', async () => {
		const pairing = await newPairing('wss://relay.example');
		for (const expires of [undefined, Date.now() + 86_400_000, Date.now() + 5000]) {
			const before = Date.now();
			const { fetch } = fakeFetch(() => reply(200, { code: 'K7QM-2XPD', expires }));
			const request = await requestPairing(fetch, pairing, 'test');
			expect(request.expires).toBeGreaterThanOrEqual(Math.min(before + 600_000, expires ?? Infinity));
			expect(request.expires).toBeLessThanOrEqual(Math.min(Date.now() + 600_000, expires ?? Infinity));
		}
	});

	test('only failed polls get two retries; success resets the count and POST fails immediately', async () => {
		const statuses = [503, 429, 200, 503, 503, 503];
		const { fetch, asked } = fakeFetch(() => reply(statuses.shift()!, { status: 'check' }));
		const ask = pairingFetch(fetch, new AbortController().signal);
		for (const status of ['pending', 'pending', 'check', 'pending', 'pending']) {
			expect(await (await ask('/v1/pair/status')).json()).toEqual({ status });
		}
		await expect(ask('/v1/pair/status')).rejects.toThrow('503');
		expect(asked).toHaveLength(6);
		const post = pairingFetch(async () => reply(503), new AbortController().signal);
		await expect(post('/v1/pair/reveal', { method: 'POST' })).rejects.toThrow('503');
	});

	/** A relay and a device, as the protocol has them (§2.2): the device answers with its key and
	 * a nonce, the page reveals, the device checks the commitment and computes the same code. */
	async function honest(origin = 'https://app.example') {
		const pairing = await newPairing('ws://127.0.0.1:8787');
		const device = await FakeDevice.make();
		const deviceNonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
		let commit = '';
		let revealed: string | undefined;
		let stage: 'pending' | 'check' | 'approved' = 'pending';
		const { fetch, asked } = fakeFetch(async (url, init) => {
			if (url.endsWith('/v1/pair')) {
				commit = JSON.parse(String(init?.body)).commit;
				return reply(200, { code: 'K7QM-2XPD', expires: Date.now() + 600_000 });
			}
			if (url.endsWith('/v1/pair/reveal')) {
				const body = JSON.parse(String(init?.body));
				if (stage === 'pending') return reply(409, { error: 'The computer has not answered yet' });
				if ((await commitment(pairing.key, body.nonce)) !== commit) return reply(400, { error: 'does not match' });
				revealed = body.nonce;
				return reply(200, { ok: true });
			}
			if (stage === 'pending') return reply(200, { status: 'pending', expires: 1 });
			if (stage === 'check') return reply(200, { status: 'check', device: device.id, devicePub: device.pub, deviceName: 'mac', nonce: deviceNonce, revealed: !!revealed });
			return reply(200, { status: 'approved', device: device.id, devicePub: device.pub, deviceName: 'mac' });
		});
		const request = await requestPairing(fetch, pairing, 'App', undefined, origin);
		/** The code the device shows, once the page revealed (undefined before). */
		const deviceCode = async () => (revealed === undefined ? undefined : checkCode(origin, pairing.key, device.pub, revealed, deviceNonce));
		return { pairing, device, request, fetch, asked, deviceNonce, deviceCode, next: (s: typeof stage) => (stage = s) };
	}

	test('commit, then reveal: both sides show the same six digits, the nonce going out only after the computer answered', async () => {
		const world = await honest();
		expect(await pairingStatus(world.fetch, world.pairing, world.request)).toEqual({ status: 'pending' });
		expect(world.asked[1]!.url).toBe(`http://127.0.0.1:8787/v1/pair/status?code=K7QM-2XPD&key=${world.pairing.key}`);
		expect(world.asked.some((a) => a.url.endsWith('/reveal'))).toBe(false);
		expect(await world.deviceCode()).toBeUndefined();
		world.next('check');
		const checking = await pairingStatus(world.fetch, world.pairing, world.request);
		const code = await world.deviceCode();
		expect(code).toMatch(/^\d{3} \d{3}$/);
		expect(checking).toEqual({ status: 'check', device: world.device.id, devicePub: world.device.pub, deviceName: 'mac', checkCode: code! });
		// The computer's key and nonce were fixed before the reveal went out.
		const reveal = world.asked.findIndex((a) => a.url.endsWith('/v1/pair/reveal'));
		expect(reveal).toBeGreaterThan(0);
		expect(world.request.check).toEqual({ device: world.device.id, devicePub: world.device.pub, nonce: world.deviceNonce, code: code! });
		expect(JSON.parse(String(world.asked[reveal]!.init?.body))).toEqual({ code: 'K7QM-2XPD', key: world.pairing.key, nonce: world.request.nonce });
		// Revealed once: the next polls only read.
		await pairingStatus(world.fetch, world.pairing, world.request);
		expect(world.asked.filter((a) => a.url.endsWith('/reveal')).length).toBe(1);
		world.next('approved');
		const approved = await pairingStatus(world.fetch, world.pairing, world.request);
		expect(approved).toEqual({ status: 'approved', device: world.device.id, devicePub: world.device.pub, deviceName: 'mac', checkCode: code! });
		expect(await approvedDevice(approved as Extract<typeof approved, { status: 'approved' }>)).toEqual({ id: world.device.id, name: 'mac', pub: world.device.pub });
	});

	test('the code covers the origin: a page that is not what the computer was shown sees other digits', async () => {
		const world = await honest('https://app.example');
		world.next('check');
		const shown = await pairingStatus(world.fetch, world.pairing, world.request);
		const elsewhere = await checkCode('https://evil.example', world.pairing.key, world.device.pub, world.request.nonce, world.deviceNonce);
		expect(shown.status === 'check' && shown.checkCode).not.toBe(elsewhere);
	});

	test('a relay that changes the computer after the check, or approves another one, ends the pairing', async () => {
		const other = await FakeDevice.make();
		const nonce = b64url(new Uint8Array(32).fill(7));
		for (const [label, later] of [
			['another key', { status: 'check', device: other.id, devicePub: other.pub, nonce }],
			['another nonce', { status: 'check', nonce: b64url(new Uint8Array(32).fill(8)) }],
			['another approved key', { status: 'approved', device: other.id, devicePub: other.pub }],
		] as const) {
			const world = await honest();
			world.next('check');
			await pairingStatus(world.fetch, world.pairing, world.request);
			const changed = { device: world.device.id, devicePub: world.device.pub, ...later };
			const { fetch } = fakeFetch(() => reply(200, changed));
			expect(await pairingStatus(fetch, world.pairing, world.request), label).toEqual({ status: 'rejected', reason: 'changed' });
		}
		// A key that is not the device's own (its id is the key's hash), or a malformed nonce: not even shown.
		for (const body of [
			{ status: 'check', device: 'mzuhvlpymk6xo3epygfy5h4o', devicePub: other.pub, nonce },
			{ status: 'check', device: other.id, devicePub: other.pub, nonce: 'short' },
		]) {
			const pairing = await newPairing('wss://r');
			const request: PairingRequest = { code: 'K7QM-2XPD', expires: 1, origin: '', nonce };
			const { fetch, asked } = fakeFetch(() => reply(200, body));
			expect(await pairingStatus(fetch, pairing, request)).toEqual({ status: 'rejected', reason: 'changed' });
			expect(asked.some((a) => a.url.endsWith('/reveal'))).toBe(false);
		}
	});

	test('an approval without a check is an older computer; rejections say why; 404 is expired', async () => {
		const pairing = await newPairing('ws://127.0.0.1:8787');
		const request: PairingRequest = { code: 'K7QM-2XPD', expires: 1, origin: '', nonce: b64url(new Uint8Array(32)) };
		let next: Response = reply(200, { status: 'approved', device: 'ppsqvu', devicePub: 'PUB', deviceName: 'lins-mac' });
		const { fetch } = fakeFetch(() => next);
		expect(await pairingStatus(fetch, pairing, request)).toEqual({ status: 'rejected', reason: 'device_outdated' });
		next = reply(200, { status: 'rejected', reason: 'device_outdated' });
		expect(await pairingStatus(fetch, pairing, request)).toEqual({ status: 'rejected', reason: 'device_outdated' });
		next = reply(200, { status: 'rejected', reason: 'whatever' });
		expect(await pairingStatus(fetch, pairing, request)).toEqual({ status: 'rejected' });
		next = reply(200, { status: 'rejected' });
		expect(await pairingStatus(fetch, pairing, request)).toEqual({ status: 'rejected' });
		next = reply(404);
		expect(await pairingStatus(fetch, pairing, request)).toEqual({ status: 'expired' });
		expect(rejectionText('device_outdated')).toContain('webacp update');
		expect(rejectionText(undefined)).toBe('The computer declined the pairing.');
	});
});

describe('signed URLs (§2.3, §2.7)', () => {
	test("an approved device is kept only with its own key: none, or another device's, is refused", async () => {
		const device = await FakeDevice.make();
		const other = await FakeDevice.make();
		expect(await approvedDevice({ status: 'approved', device: device.id, devicePub: device.pub, deviceName: 'mac' })).toEqual({ id: device.id, name: 'mac', pub: device.pub });
		await expect(approvedDevice({ status: 'approved', device: device.id })).rejects.toThrow("The relay did not send the computer's key");
		await expect(approvedDevice({ status: 'approved', device: device.id, devicePub: other.pub })).rejects.toThrow('does not match its id');
		await expect(approvedDevice({ status: 'approved', device: device.id, devicePub: 'not base64url!' })).rejects.toThrow('does not match its id');
	});

	test('the connect URL is signed over the device and the time, with the page key', async () => {
		const pairing = await newPairing('wss://relay.example.com/');
		const url = new URL(await connectUrl(pairing, 'mzuhvlpymk6xo3epygfy5h4o', 'tok en'));
		expect(`${url.protocol}//${url.host}${url.pathname}`).toBe('wss://relay.example.com/v1/connect');
		const q = url.searchParams;
		expect([q.get('device'), q.get('key'), q.get('token')]).toEqual(['mzuhvlpymk6xo3epygfy5h4o', pairing.key, 'tok en']);
		expect(Math.abs(Number(q.get('ts')) - Date.now())).toBeLessThan(5000);
		const signed = new TextEncoder().encode(`webacp/connect/v1\nmzuhvlpymk6xo3epygfy5h4o\n${q.get('ts')}`);
		expect(await crypto.subtle.verify('Ed25519', pairing.keys.publicKey, unb64url(q.get('sig')!), signed)).toBe(true);
	});

	test('a signed query is exactly device, key, ts, sig', async () => {
		const pairing = await newPairing('wss://r');
		expect(await signedQuery(pairing, 'abc', 1000)).toMatch(new RegExp(`^device=abc&key=${pairing.key}&ts=1000&sig=[A-Za-z0-9_-]{86}$`));
	});

	test('presence: online, offline, or unknown when the relay will not say', async () => {
		const pairing = await newPairing('wss://relay.example.com');
		const { fetch, asked } = fakeFetch(() => reply(200, { online: true }));
		expect(await presence(fetch, pairing, 'dev')).toBe(true);
		expect(asked[0]!.url).toStartWith('https://relay.example.com/v1/presence?device=dev&key=');
		expect(await presence(fakeFetch(() => reply(200, { online: false })).fetch, pairing, 'dev')).toBe(false);
		expect(await presence(fakeFetch(() => reply(403)).fetch, pairing, 'dev')).toBeUndefined();
		expect(await presence(fakeFetch(() => Promise.reject(new TypeError('Failed to fetch'))).fetch, pairing, 'dev')).toBeUndefined();
	});

	test('httpBase', () => {
		expect(httpBase('wss://relay.webacp.dev/')).toBe('https://relay.webacp.dev');
		expect(httpBase('ws://localhost:8787')).toBe('http://localhost:8787');
	});
});

describe('install commands (§2.2)', () => {
	test('invalid relay data never reaches a terminal command', async () => {
		const pairing = await newPairing('wss://relay.example');
		for (const code of ['K7QM-2XPD extra', '1234', 'ABCD-EFGU', '1234-5678\n']) {
			await expect(requestPairing(fakeFetch(() => reply(200, { code })).fetch, pairing, 'test')).rejects.toThrow('invalid pairing code');
			expect(() => installCommands(pairing.relay, code)).toThrow();
		}
		for (const relay of ['wss://user@relay.example', 'wss://bad address', 'ws://localhost:99999', 'wss://relay.example?x=1']) {
			expect(() => installCommands(relay, 'K7QM-2XPD')).toThrow();
			expect(() => updateCommands(relay)).toThrow();
		}
	});

	test('the public relay', () => {
		expect(installCommands('wss://relay.webacp.dev', 'K7QM-2XPD')).toEqual({
			unix: 'curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD" | sh',
			windows: 'irm "https://webacp.dev/install.ps1?pair=K7QM-2XPD" | iex',
			installed: 'webacp pair K7QM-2XPD',
		});
	});

	test('another relay travels with the command', () => {
		const own = installCommands('wss://relay.example.com/', 'K7QM-2XPD');
		expect(own.unix).toBe('curl -fsSL "https://webacp.dev/install.sh?pair=K7QM-2XPD&relay=wss%3A%2F%2Frelay.example.com" | sh');
		expect(own.installed).toBe('webacp pair K7QM-2XPD --relay wss://relay.example.com');
	});

	test('a relay on this machine serves the installers itself', () => {
		const local = installCommands('ws://127.0.0.1:8787', 'K7QM-2XPD');
		expect(local.unix).toBe('curl -fsSL "http://127.0.0.1:8787/install.sh?pair=K7QM-2XPD" | sh');
		expect(local.installed).toBe('webacp pair K7QM-2XPD --relay ws://127.0.0.1:8787');
		expect(updateCommands('ws://localhost:8787/')).toEqual({ unix: 'curl -fsSL http://localhost:8787/install.sh | sh', windows: 'irm http://localhost:8787/install.ps1 | iex' });
		expect(updateCommands('wss://relay.webacp.dev').unix).toBe('curl -fsSL https://webacp.dev/install.sh | sh');
	});
});
