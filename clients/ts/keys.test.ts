// The encoding, the page's key and the device's identity, with the test
// vectors of docs/PROTOCOL.md §2.2.
import { describe, expect, test } from 'bun:test';
import { b64url, unb64, unb64url } from './base64url.ts';
import { checkCode, commitment, deviceIdOf, newNonce, newPageKey, validNonce } from './keys.ts';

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
		expect(() => unb64url('-_8=')).toThrow('not base64url');
		expect(() => unb64url('abcde')).toThrow('not base64url');
	});

	// The browser's Uint8Array.toBase64 / fromBase64 where it has them (Bun does), a loop
	// where not: both must write and read the same.
	test('the same with and without the platform encoder', () => {
		const lengths = [0, 1, 2, 3, 4, 5, 31, 32, 33, 0x8000 - 1, 0x8000, 0x8000 + 1, 100_000];
		const samples = lengths.map((n) => crypto.getRandomValues(new Uint8Array(n)));
		const written = samples.map((bytes) => b64url(bytes));
		const plain = samples.map((bytes) => Buffer.from(bytes).toString('base64'));
		const from = (Uint8Array as any).fromBase64;
		const to = (Uint8Array.prototype as any).toBase64;
		expect(typeof from).toBe('function');
		try {
			delete (Uint8Array as any).fromBase64;
			delete (Uint8Array.prototype as any).toBase64;
			samples.forEach((bytes, i) => {
				expect(b64url(bytes)).toBe(written[i]);
				expect([...unb64url(written[i])]).toEqual([...bytes]);
				expect([...unb64(plain[i])]).toEqual([...bytes]);
			});
			expect(() => unb64url('-_8=')).toThrow('not base64url');
			expect(() => unb64url('abcde')).toThrow('not base64url');
		} finally {
			(Uint8Array as any).fromBase64 = from;
			(Uint8Array.prototype as any).toBase64 = to;
		}
		samples.forEach((bytes, i) => {
			expect([...unb64url(written[i])]).toEqual([...bytes]);
			expect([...unb64(plain[i])]).toEqual([...bytes]);
		});
		expect(written[1]).toBe(Buffer.from(samples[1]).toString('base64url'));
		expect([...unb64('+/8=')]).toEqual([0xfb, 0xff]);
		expect([...unb64('+/8')]).toEqual([0xfb, 0xff]);
	});
});

describe('identities (§2.2)', () => {
	test('the spec test vectors', async () => {
		const [key, dev] = ['A'.repeat(43), 'B'.repeat(43)];
		const np = b64url(new Uint8Array(32).fill(1));
		const nd = b64url(new Uint8Array(32).fill(2));
		expect(np).toBe('AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE');
		expect(nd).toBe('AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI');
		expect(await commitment(key, np)).toBe('ZHkJNo1_r4wGY8pUxqVkyWFQVQvapFpJ4yHxTP1_7p8');
		expect(await checkCode('https://app.example', key, dev, np, nd)).toBe('550 485');
		expect(await checkCode('', key, dev, np, nd)).toBe('562 546');
		expect(await deviceIdOf('A'.repeat(43))).toBe('mzuhvlpymk6xo3epygfy5h4o');
	});

	test('every input counts in the code; nonces are 32 random bytes', async () => {
		const [key, dev, np, nd] = [newNonce(), newNonce(), newNonce(), newNonce()];
		const code = await checkCode('https://a.example', key, dev, np, nd);
		for (const other of [
			checkCode('https://b.example', key, dev, np, nd),
			checkCode('https://a.example', dev, key, np, nd),
			checkCode('https://a.example', key, dev, nd, np),
			checkCode('https://a.example', key, dev, np, newNonce()),
		]) {
			expect(await other).not.toBe(code);
		}
		expect(validNonce(np)).toBe(true);
		expect(np).not.toBe(newNonce());
		expect(validNonce('short')).toBe(false);
		expect(validNonce('+'.repeat(43))).toBe(false);
		expect(validNonce(7)).toBe(false);
	});

	test('a device id is 24 characters of lowercase base32', async () => {
		const { key } = await newPageKey();
		expect(await deviceIdOf(key)).toMatch(/^[a-z2-7]{24}$/);
	});

	test('a check code is six digits, small numbers padded', async () => {
		for (let i = 0; i < 20; i++) expect(await checkCode('', `k${i}`, 'd', 'n', 'm')).toMatch(/^\d{3} \d{3}$/);
	});

	test("the page's key cannot be exported, and its public half is 43 characters", async () => {
		const { keys, key } = await newPageKey();
		expect(keys.privateKey.extractable).toBe(false);
		expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(b64url(await crypto.subtle.exportKey('raw', keys.publicKey))).toBe(key);
		await expect(crypto.subtle.exportKey('pkcs8', keys.privateKey)).rejects.toThrow();
	});
});
