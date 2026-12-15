// Pairing, signed URLs, presence and the install commands (docs/PROTOCOL.md
// §2.2, §2.3, §2.7), against a stand-in fetch that records what it is asked.
import { describe, expect, test } from 'bun:test';
import { unb64url } from './base64url.ts';
import { installCommands, updateCommands } from './install.ts';
import { FakeDevice } from './fake-device.ts';
import { type Fetch, approvedDevice, connectUrl, httpBase, newPairing, pairingStatus, presence, requestPairing, signedQuery } from './pairing.ts';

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
	test('the request names the app (at most 80 characters) and carries an invite', async () => {
		const pairing = await newPairing('wss://relay.example.com/');
		const { fetch, asked } = fakeFetch(() => reply(200, { code: 'K7QM-2XPD', expires: 1234 }));
		expect(await requestPairing(fetch, pairing, 'Lesson app', 'INVITE-1')).toEqual({ code: 'K7QM-2XPD', expires: 1234 });
		expect(asked[0]!.url).toBe('https://relay.example.com/v1/pair');
		expect(asked[0]!.init?.method).toBe('POST');
		expect(asked[0]!.init?.body).toBe(JSON.stringify({ key: pairing.key, name: 'Lesson app', invite: 'INVITE-1' }));
		await requestPairing(fetch, pairing, 'x'.repeat(100));
		expect(JSON.parse(String(asked[1]!.init?.body))).toEqual({ key: pairing.key, name: 'x'.repeat(80) });
	});

	test("the relay's refusal is told in its own words", async () => {
		const pairing = await newPairing('wss://relay.example.com');
		await expect(requestPairing(fakeFetch(() => reply(429, { error: 'Too many pairing requests' })).fetch, pairing, 'App')).rejects.toThrow('Too many pairing requests');
		await expect(requestPairing(fakeFetch(() => new Response('<html>', { status: 502 })).fetch, pairing, 'App')).rejects.toThrow('The relay answered 502');
	});

	test('the status: pending, approved (with the device), rejected, expired (404)', async () => {
		const pairing = await newPairing('ws://127.0.0.1:8787');
		let next: Response = reply(200, { status: 'pending', expires: 1 });
		const { fetch, asked } = fakeFetch(() => next);
		expect(await pairingStatus(fetch, pairing, 'K7QM-2XPD')).toEqual({ status: 'pending' });
		expect(asked[0]!.url).toBe(`http://127.0.0.1:8787/v1/pair/status?code=K7QM-2XPD&key=${pairing.key}`);
		next = reply(200, { status: 'approved', device: 'ppsqvu', devicePub: 'PUB', deviceName: 'lins-mac' });
		expect(await pairingStatus(fetch, pairing, 'K7QM-2XPD')).toEqual({ status: 'approved', device: 'ppsqvu', devicePub: 'PUB', deviceName: 'lins-mac' });
		next = reply(200, { status: 'rejected' });
		expect(await pairingStatus(fetch, pairing, 'K7QM-2XPD')).toEqual({ status: 'rejected' });
		next = reply(404);
		expect(await pairingStatus(fetch, pairing, 'K7QM-2XPD')).toEqual({ status: 'expired' });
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
