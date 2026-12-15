// The secret string of a program key (src/program-secret.ts): a round trip, every malformed case
// (each named by its field, never echoing a value), the PKCS#8 form of the seed, key names.
import { describe, expect, test } from 'bun:test';
import { PKCS8_ED25519_HEADER, SECRET_PREFIX, SecretError, cleanKeyName, encodeSecret, keyOfSeed, pkcs8OfSeed, readSecret, seedOfPkcs8, type ProgramSecret } from '../src/program-secret.ts';
import { b64url } from '../../clients/ts/base64url.ts';
import { deviceIdOf } from '../../clients/ts/keys.ts';

const enc = new TextEncoder();
const pair = async () => (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;

async function sample(): Promise<ProgramSecret> {
	const device = await pair();
	const devicePub = b64url(await crypto.subtle.exportKey('raw', device.publicKey));
	const key = await pair();
	const seed = seedOfPkcs8(await crypto.subtle.exportKey('pkcs8', key.privateKey));
	return { relay: 'wss://relay.webacp.dev', device: await deviceIdOf(devicePub), devicePub, seed: b64url(seed), key: b64url(await crypto.subtle.exportKey('raw', key.publicKey)), origin: 'https://app.example', name: 'Nightly report', expires: Date.now() + 30 * 86_400_000 };
}

/** The string for a JSON body as given (no checks). */
const raw = (body: unknown) => SECRET_PREFIX + b64url(enc.encode(typeof body === 'string' ? body : JSON.stringify(body)));

async function problem(text: string, o?: Parameters<typeof readSecret>[1]) {
	try {
		await readSecret(text, o);
		return 'accepted';
	} catch (e) {
		expect(e).toBeInstanceOf(SecretError);
		return (e as SecretError).problem;
	}
}

describe('the secret string', () => {
	test('round trip: what was encoded comes back, the fields in the contract\'s order', async () => {
		const s = await sample();
		const text = encodeSecret(s);
		expect(text.startsWith('wacp_sk_1_')).toBe(true);
		expect(/^wacp_sk_1_[A-Za-z0-9_-]+$/.test(text)).toBe(true); // no padding, nothing to escape in a shell
		expect(await readSecret(text)).toEqual(s);
		expect(await readSecret(`  ${text}\n`)).toEqual(s); // pasted with spaces and a newline
		const json = new TextDecoder().decode(Uint8Array.from(atob(text.slice(10).replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - ((text.length - 10) % 4)) % 4)), (c) => c.charCodeAt(0)));
		expect(Object.keys(JSON.parse(json))).toEqual(['relay', 'device', 'devicePub', 'seed', 'key', 'origin', 'name', 'expires']);
	});

	test('the seed as PKCS#8: the 16 bytes of the contract, then the seed; signs as the key it names', async () => {
		expect(Buffer.from(PKCS8_ED25519_HEADER).toString('hex')).toBe('302e020100300506032b657004220420');
		const s = await sample();
		const { privateKey, key } = await keyOfSeed(s.seed);
		expect(key).toBe(s.key);
		expect(privateKey.extractable).toBe(false);
		const signature = await crypto.subtle.sign('Ed25519', privateKey, enc.encode('webacp/connect/v1\nx\n1'));
		const verify = await crypto.subtle.importKey('raw', Uint8Array.from(atob(s.key.replace(/-/g, '+').replace(/_/g, '/') + '='), (c) => c.charCodeAt(0)), { name: 'Ed25519' }, false, ['verify']);
		expect(await crypto.subtle.verify('Ed25519', verify, signature, enc.encode('webacp/connect/v1\nx\n1'))).toBe(true);
		expect(() => seedOfPkcs8(new Uint8Array(48))).toThrow(SecretError);
		expect(() => pkcs8OfSeed(new Uint8Array(31))).toThrow(SecretError);
	});

	test('every malformed case is refused, naming the field and never its value', async () => {
		const s = await sample();
		const other = await sample();
		const cases: [string, string, Parameters<typeof readSecret>[1]?][] = [
			['', 'empty'],
			['   ', 'empty'],
			[`wacp_sk_2_${encodeSecret(s).slice(10)}`, 'prefix'],
			[encodeSecret(s).slice(10), 'prefix'],
			[`${SECRET_PREFIX}not base64!`, 'encoding'],
			[`${SECRET_PREFIX}${b64url(Uint8Array.from([0xff, 0xfe, 0xfd]))}`, 'encoding'],
			[raw('{"relay":'), 'json'],
			[raw('[1,2]'), 'json'],
			[raw('"text"'), 'json'],
			[encodeSecret(s).slice(0, -6), 'json'], // cut when copied
			[raw({ ...s, extra: 1 }), 'fields'],
			[raw((({ seed: _s, ...rest }) => rest)(s)), 'fields'],
			[raw({ ...s, relay: 'https://relay.webacp.dev' }), 'relay'],
			[raw({ ...s, relay: 'ws://relay.example' }), 'relay'], // plain ws only on this machine
			[raw({ ...s, relay: 'wss://relay.example/path?x' }), 'relay'],
			[raw({ ...s, device: 'NOT-AN-ID' }), 'device'],
			[raw({ ...s, devicePub: 'short' }), 'devicePub'],
			[raw({ ...s, devicePub: other.devicePub }), 'devicePub'], // the computer's key does not match its id
			[raw({ ...s, seed: 'x'.repeat(42) }), 'seed'],
			[raw({ ...s, seed: other.seed }), 'key'], // the seed of another key
			[raw({ ...s, key: other.key }), 'key'],
			[raw({ ...s, origin: 'http://app.example' }), 'origin'],
			[raw({ ...s, origin: 'https://app.example/app' }), 'origin'],
			[raw({ ...s, name: '' }), 'name'],
			[raw({ ...s, name: 'x'.repeat(81) }), 'name'],
			[raw({ ...s, name: 'bell\u0007' }), 'name'],
			[raw({ ...s, expires: '2027-01-01' }), 'expires'],
			[raw({ ...s, expires: 1.5 }), 'expires'],
			[raw({ ...s, expires: Date.now() - 1 }), 'expired'],
		];
		for (const [text, wanted, o] of cases) {
			expect([text.slice(0, 30), await problem(text, o)]).toEqual([text.slice(0, 30), wanted]);
			try {
				await readSecret(text);
			} catch (e) {
				expect((e as Error).message).not.toContain(s.seed);
				expect((e as Error).message).not.toContain(other.seed);
			}
		}
		// Expired keys can still be read when asked (the CLI's `whoami`).
		expect((await readSecret(raw({ ...s, expires: Date.now() - 1 }), { allowExpired: true })).name).toBe('Nightly report');
		expect(await problem(encodeSecret({ ...s, relay: 'ws://localhost:48877' }))).toBe('accepted');
		expect(await problem(encodeSecret({ ...s, origin: 'http://localhost:4100' }))).toBe('accepted');
	});

	test("docs/programs.md's test vectors", async () => {
		const seed = b64url(new Uint8Array(32).fill(1));
		const { privateKey, key } = await keyOfSeed(seed);
		expect(key).toBe('iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w');
		expect(await deviceIdOf('A'.repeat(43))).toBe('mzuhvlpymk6xo3epygfy5h4o');
		const s = { relay: 'wss://relay.webacp.dev', device: 'mzuhvlpymk6xo3epygfy5h4o', devicePub: 'A'.repeat(43), seed, key, origin: 'https://app.example', name: 'Nightly report', expires: 1_800_000_000_000 };
		const text = encodeSecret(s);
		expect(text).toBe(
			'wacp_sk_1_eyJyZWxheSI6IndzczovL3JlbGF5LndlYmFjcC5kZXYiLCJkZXZpY2UiOiJtenVodmxweW1rNnhvM2VweWdmeTVoNG8iLCJkZXZpY2VQdWIiOiJBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBIiwic2VlZCI6IkFRRUJBUUVCQVFFQkFRRUJBUUVCQVFFQkFRRUJBUUVCQVFFQkFRRUJBUUUiLCJrZXkiOiJpb2pqM1hRSjhaWDlVdHN0UExwZGNzcG5DYjhkbEJJYjgzU0lBYlFQYjF3Iiwib3JpZ2luIjoiaHR0cHM6Ly9hcHAuZXhhbXBsZSIsIm5hbWUiOiJOaWdodGx5IHJlcG9ydCIsImV4cGlyZXMiOjE4MDAwMDAwMDAwMDB9',
		);
		expect(await readSecret(text, { now: 1_700_000_000_000 })).toEqual(s);
		const sig = b64url(await crypto.subtle.sign('Ed25519', privateKey, enc.encode('webacp/connect/v1\nmzuhvlpymk6xo3epygfy5h4o\n1797000000000')));
		expect(sig).toBe('S3jz73CCwKIgFbJD9Dy070vEhDBlBcoQefW1qalEsgBBi4YNNHejULj0edznRI8v_MVqOqVjyjwmuRyl2_3EDg');
	});

	test('key names as the computer keeps them: trimmed, control characters out, 1..80 characters', () => {
		expect(cleanKeyName('  Nightly\u0000 report\u009b ')).toBe('Nightly report');
		expect(cleanKeyName('   ')).toBeNull();
		expect(cleanKeyName('字'.repeat(80))).toBe('字'.repeat(80));
		expect(cleanKeyName('字'.repeat(81))).toBeNull();
	});
});
