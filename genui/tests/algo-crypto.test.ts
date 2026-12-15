// The `crypto` sandbox library (src/algo/crypto.ts): known answers, WebCrypto interop for
// P-256 (an independent implementation), DER edge cases, public-key recovery, encodings.
import { describe, expect, test } from 'bun:test';
import { crypto as nc } from '../src/algo/crypto.ts';

const subtle = globalThis.crypto.subtle;
const hex = (b: Uint8Array) => nc.bytesToHex(b);
const utf8 = (s: string) => new TextEncoder().encode(s);

describe('hashes', () => {
	test('SHA-2 / SHA-3 / Keccak / RIPEMD-160 known answers ("abc" and "")', () => {
		expect(hex(nc.sha256('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
		expect(hex(nc.sha256(''))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
		expect(hex(nc.sha512('abc'))).toBe(
			'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
		);
		expect(hex(nc.sha3_256(''))).toBe('a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a');
		expect(hex(nc.keccak_256(''))).toBe('c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
		expect(hex(nc.ripemd160('abc'))).toBe('8eb208f7e05d987a9b044a8e98c6b087f15a0bfc');
	});
	test('agree with the platform (Bun CryptoHasher) on random input', () => {
		const data = nc.randomBytes(1000);
		for (const [ours, theirs] of [
			[nc.sha256, 'sha256'],
			[nc.sha384, 'sha384'],
			[nc.sha512, 'sha512'],
			[nc.sha3_256, 'sha3-256'],
			[nc.sha1, 'sha1'],
		] as const) {
			expect(hex(ours(data))).toBe(new Bun.CryptoHasher(theirs).update(data).digest('hex'));
		}
	});
	test('HMAC-SHA256 (RFC 4231 case 2) and HKDF (RFC 5869 case 1)', () => {
		expect(hex(nc.hmac(nc.sha256, utf8('Jefe'), utf8('what do ya want for nothing?')))).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
		const okm = nc.hkdf(nc.sha256, nc.hexToBytes('0b'.repeat(22)), nc.hexToBytes('000102030405060708090a0b0c'), nc.hexToBytes('f0f1f2f3f4f5f6f7f8f9'), 42);
		expect(hex(okm)).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
	});
	test('PBKDF2-HMAC-SHA256 agrees with WebCrypto', async () => {
		const key = await subtle.importKey('raw', utf8('password'), 'PBKDF2', false, ['deriveBits']);
		const theirs = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: utf8('salt'), iterations: 1000 }, key, 256));
		expect(hex(nc.pbkdf2(nc.sha256, 'password', 'salt', { c: 1000, dkLen: 32 }))).toBe(hex(theirs));
	});
});

describe('P-256 with WebCrypto', () => {
	const keyPair = () => subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;

	test('WebCrypto signs → noble verifies (raw and DER); tampered message fails', async () => {
		for (let i = 0; i < 8; i++) {
			const { privateKey, publicKey } = await keyPair();
			const pub = new Uint8Array(await subtle.exportKey('raw', publicKey));
			const msg = nc.randomBytes(1 + i * 37);
			const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, msg));
			expect(sig.length).toBe(64);
			// WebCrypto does not normalise S; P-256 verification must accept high-S.
			expect(nc.p256.verify(sig, nc.sha256(msg), pub)).toBe(true);
			expect(nc.p256.verify(nc.rawToDer(sig), nc.sha256(msg), pub)).toBe(true);
			const other = msg.slice();
			other[0] ^= 1;
			expect(nc.p256.verify(sig, nc.sha256(other), pub)).toBe(false);
		}
	});

	test('noble signs → WebCrypto verifies', async () => {
		const priv = nc.p256.utils.randomPrivateKey();
		const pub = nc.p256.getPublicKey(priv, false);
		const key = await subtle.importKey('raw', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
		const msg = utf8('signed by noble');
		const sig = nc.p256.sign(nc.sha256(msg), priv).toCompactRawBytes();
		expect(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, msg)).toBe(true);
	});

	test('public-key recovery returns the real key for exactly one recovery bit', async () => {
		let seenBoth = new Set<number>();
		for (let i = 0; i < 12; i++) {
			const { privateKey, publicKey } = await keyPair();
			const pub = new Uint8Array(await subtle.exportKey('raw', publicKey));
			const msg = nc.randomBytes(32);
			const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, msg));
			const [a, b] = nc.p256RecoverPublicKeys(sig, nc.sha256(msg));
			const matches = [a, b].map((k) => !!k && nc.equalBytes(k, pub));
			expect(matches.filter(Boolean).length).toBe(1);
			seenBoth.add(matches.indexOf(true));
			// Same result from DER input.
			expect(nc.p256RecoverPublicKeys(nc.rawToDer(sig), nc.sha256(msg))).toEqual([a, b]);
		}
		expect(seenBoth.size).toBe(2); // both recovery ids occur (probability of failure 2^-11)
		seenBoth = new Set();
	});

	test('compressed and uncompressed points convert both ways', () => {
		const priv = nc.p256.utils.randomPrivateKey();
		const full = nc.p256.getPublicKey(priv, false);
		const short = nc.p256.getPublicKey(priv, true);
		expect(full.length).toBe(65);
		expect(short.length).toBe(33);
		expect(nc.p256.ProjectivePoint.fromHex(short).toRawBytes(false)).toEqual(full);
	});
});

describe('DER signatures', () => {
	const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
	const raw = (r: bigint, s: bigint) => nc.hexToBytes(r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0'));

	test('high bit gets a 0x00 pad, small values are minimal, round trips', () => {
		const high = raw(0x80n << 248n, 1n);
		expect(hex(nc.rawToDer(high))).toBe(`3026022100${'80'.padEnd(64, '0')}020101`);
		expect(nc.derToRaw(nc.rawToDer(high))).toEqual(high);
		const small = raw(0x7fn, 0x0100n); // leading zero bytes dropped
		expect(hex(nc.rawToDer(small))).toBe('300702017f02020100');
		expect(nc.derToRaw(nc.rawToDer(small))).toEqual(small);
		for (let i = 0; i < 50; i++) {
			const r = nc.randomBytes(64);
			r[0] &= 0x7f; // stay below n
			r[32] &= 0x7f;
			expect(nc.derToRaw(nc.rawToDer(r))).toEqual(r);
		}
		expect(nc.p256.Signature.fromCompact(raw(n - 1n, n - 1n)).hasHighS()).toBe(true);
		expect(nc.p256.Signature.fromCompact(raw(n - 1n, n - 1n)).normalizeS().s).toBe(1n);
	});

	test('malformed DER is rejected', () => {
		const bad = [
			'', // empty
			'3106020101020101', // wrong tag
			'3007020101020101', // length mismatch
			'300702020001020101', // unnecessary leading zero
			'3006020180020101', // negative r
			'30060201010201010000', // trailing bytes
			'30060200020101', // empty integer
			'3006020101030101', // s not an INTEGER
		];
		for (const b of bad) expect(() => nc.derToRaw(b), b).toThrow();
	});
});

describe('secp256k1 and ed25519', () => {
	test('secp256k1 sign/verify; ed25519 RFC 8032 test 1', () => {
		const priv = nc.secp256k1.utils.randomPrivateKey();
		const h = nc.keccak_256('x');
		const sig = nc.secp256k1.sign(h, priv);
		expect(nc.secp256k1.verify(sig, h, nc.secp256k1.getPublicKey(priv))).toBe(true);
		expect(sig.recoverPublicKey(h).toRawBytes(true)).toEqual(nc.secp256k1.getPublicKey(priv));
		const sk = nc.hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
		expect(hex(nc.ed25519.getPublicKey(sk))).toBe('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
		expect(hex(nc.ed25519.sign(new Uint8Array(), sk))).toBe(
			'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
		);
	});
});

describe('encodings (RFC 4648 vectors)', () => {
	const vectors: [string, string][] = [
		['', ''],
		['f', 'Zg=='],
		['fo', 'Zm8='],
		['foo', 'Zm9v'],
		['foob', 'Zm9vYg=='],
		['fooba', 'Zm9vYmE='],
		['foobar', 'Zm9vYmFy'],
	];
	test('base64 / base64url, padded and not', () => {
		for (const [plain, b64] of vectors) {
			expect(nc.base64.encode(utf8(plain))).toBe(b64);
			expect(nc.bytesToUtf8(nc.base64.decode(b64))).toBe(plain);
			expect(nc.base64nopad.encode(utf8(plain))).toBe(b64.replace(/=+$/, ''));
		}
		const bin = new Uint8Array([0xfb, 0xff, 0xbf]);
		expect(nc.base64.encode(bin)).toBe('+/+/');
		expect(nc.base64url.encode(bin)).toBe('-_-_');
		expect(nc.base64urlnopad.decode('-_8')).toEqual(new Uint8Array([0xfb, 0xff]));
	});
	test('invalid input is rejected', () => {
		for (const s of ['@@@@', 'Zg=', 'Zg', 'Z===', 'Zm9v Yg==', '-_-_']) expect(() => nc.base64.decode(s), s).toThrow();
		for (const s of ['+/+/', 'Zg==', 'a']) expect(() => nc.base64urlnopad.decode(s), s).toThrow();
		expect(() => nc.hex.decode('abc')).toThrow();
		expect(() => nc.hexToBytes('zz')).toThrow();
	});
	test('base58check and bech32 (BIP-173 vector)', () => {
		const payload = nc.hexToBytes('00010966776006953d5567439e5e39f86a0d273bee');
		expect(nc.base58check.encode(payload)).toBe('16UwLL9Risc3QfPqBUvKofHmBQ7wMtjvM');
		expect(() => nc.base58check.decode('16UwLL9Risc3QfPqBUvKofHmBQ7wMtjvN')).toThrow();
		const { prefix, words } = nc.bech32.decode('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
		expect(prefix).toBe('bc');
		expect(hex(nc.bech32.fromWords(words.slice(1)))).toBe('751e76e8199196d454941c45d1b3a323f1433bd6');
	});
});
