// The encoding, the page's key and the device's identity, with the test
// vectors of docs/PROTOCOL.md §2.2.
import { describe, expect, test } from 'bun:test';
import { b64url, unb64url } from './base64url.ts';
import { checkCode, deviceIdOf, newPageKey } from './keys.ts';

describe('base64url', () => {
	test('round trip, without padding, URL-safe alphabet', () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
		const text = b64url(bytes);
		expect(text).not.toMatch(/[+/=]/);
		expect([...unb64url(text)]).toEqual([...bytes]);
		expect(b64url(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
		expect(b64url(new Uint8Array([0xfb, 0xff]).buffer)).toBe('-_8');
		expect(unb64url('')).toEqual(new Uint8Array(0));
	});

	test('anything else is refused, not guessed at', () => {
		expect(() => unb64url('+/8=')).toThrow('not base64url');
		expect(() => unb64url('ab cd')).toThrow('not base64url');
	});
});

describe('identities (§2.2)', () => {
	test('the spec test vectors', async () => {
		expect(await checkCode('A'.repeat(43), 'B'.repeat(43))).toBe('580 944');
		expect(await deviceIdOf('A'.repeat(43))).toBe('mzuhvlpymk6xo3epygfy5h4o');
	});

	test('a device id is 24 characters of lowercase base32', async () => {
		const { key } = await newPageKey();
		expect(await deviceIdOf(key)).toMatch(/^[a-z2-7]{24}$/);
	});

	test('a check code is six digits, small numbers padded', async () => {
		for (let i = 0; i < 20; i++) expect(await checkCode(`k${i}`, 'd')).toMatch(/^\d{3} \d{3}$/);
	});

	test("the page's key cannot be exported, and its public half is 43 characters", async () => {
		const { keys, key } = await newPageKey();
		expect(keys.privateKey.extractable).toBe(false);
		expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(b64url(await crypto.subtle.exportKey('raw', keys.publicKey))).toBe(key);
		await expect(crypto.subtle.exportKey('pkcs8', keys.privateKey)).rejects.toThrow();
	});
});
