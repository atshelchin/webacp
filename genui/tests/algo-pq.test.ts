// The `pq` sandbox library (src/algo/pq.ts → @noble/post-quantum). The package ships no
// NIST vectors, so the known answers here come from an independent implementation:
// Bun's node:crypto (BoringSSL) ML-DSA-44/65 and ML-KEM-768. Its PKCS#8 keys hold the
// seed, so keygen(seed) must give byte-identical public keys, and signatures must verify
// across both implementations. SLH-DSA and Falcon (absent from BoringSSL) get round trips.
import { describe, expect, test } from 'bun:test';
import * as node from 'node:crypto';
import { pq } from '../src/algo/pq.ts';

const msg = new TextEncoder().encode('GenUI post-quantum test message');
const flip = (b: Uint8Array, i = 0) => {
	const c = b.slice();
	c[i] ^= 1;
	return c;
};
const der = (k: node.KeyObject, type: 'spki' | 'pkcs8') => new Uint8Array(k.export({ format: 'der', type }) as Buffer);

describe('ML-DSA (FIPS 204)', () => {
	for (const [name, lib, pkLen] of [
		['ml-dsa-44', pq.ml_dsa44, 1312],
		['ml-dsa-65', pq.ml_dsa65, 1952],
	] as const) {
		test(`${name}: keygen(seed) matches BoringSSL, signatures interoperate both ways`, () => {
			const ours = node.generateKeyPairSync(name as any);
			const spki = der(ours.publicKey, 'spki');
			const pkcs8 = der(ours.privateKey, 'pkcs8');
			const seed = pkcs8.slice(-32);
			const theirPk = spki.slice(-pkLen);
			const keys = lib.keygen(seed);
			expect(keys.publicKey).toEqual(theirPk);
			// BoringSSL signs → noble verifies
			const sig = new Uint8Array(node.sign(null, msg, ours.privateKey));
			expect(lib.verify(sig, msg, keys.publicKey)).toBe(true);
			expect(lib.verify(sig, flip(msg), keys.publicKey)).toBe(false);
			// noble signs → BoringSSL verifies
			const mine = lib.sign(msg, keys.secretKey);
			expect(node.verify(null, msg, ours.publicKey, mine)).toBe(true);
			expect(node.verify(null, flip(msg), ours.publicKey, mine)).toBe(false);
		});
	}

	test('ml-dsa-87 round trip, tamper, context and deterministic mode', () => {
		const k = pq.ml_dsa87.keygen();
		const sig = pq.ml_dsa87.sign(msg, k.secretKey);
		expect(sig.length).toBe(4627);
		expect(pq.ml_dsa87.verify(sig, msg, k.publicKey)).toBe(true);
		expect(pq.ml_dsa87.verify(flip(sig, 100), msg, k.publicKey)).toBe(false);
		expect(pq.ml_dsa87.verify(sig, msg, flip(k.publicKey, 5))).toBe(false);
		const context = new Uint8Array([1, 2, 3]);
		const withCtx = pq.ml_dsa87.sign(msg, k.secretKey, { context });
		expect(pq.ml_dsa87.verify(withCtx, msg, k.publicKey, { context })).toBe(true);
		expect(pq.ml_dsa87.verify(withCtx, msg, k.publicKey)).toBe(false);
		const det = (m: Uint8Array) => pq.ml_dsa87.sign(m, k.secretKey, { extraEntropy: false });
		expect(det(msg)).toEqual(det(msg));
	});
});

describe('ML-KEM (FIPS 203)', () => {
	test('ml-kem-768: keygen(d‖z) matches BoringSSL; encapsulate/decapsulate agree', () => {
		const theirs = node.generateKeyPairSync('ml-kem-768' as any);
		const seed = der(theirs.privateKey, 'pkcs8').slice(-64);
		const theirPk = der(theirs.publicKey, 'spki').slice(-1184);
		const k = pq.ml_kem768.keygen(seed);
		expect(k.publicKey).toEqual(theirPk);
		const { cipherText, sharedSecret } = pq.ml_kem768.encapsulate(k.publicKey);
		expect(pq.ml_kem768.decapsulate(cipherText, k.secretKey)).toEqual(sharedSecret);
		// Implicit rejection: a tampered ciphertext gives a different secret, not an error.
		expect(pq.ml_kem768.decapsulate(flip(cipherText), k.secretKey)).not.toEqual(sharedSecret);
	});
	test('ml-kem-512 and 1024 round trips', () => {
		for (const kem of [pq.ml_kem512, pq.ml_kem1024]) {
			const k = kem.keygen();
			const e = kem.encapsulate(k.publicKey);
			expect(kem.decapsulate(e.cipherText, k.secretKey)).toEqual(e.sharedSecret);
		}
	});
});

describe('SLH-DSA (FIPS 205)', () => {
	test('slh-dsa-sha2-128f: sign/verify, tamper, deterministic signing', () => {
		const k = pq.slh_dsa_sha2_128f.keygen();
		const sig = pq.slh_dsa_sha2_128f.sign(msg, k.secretKey, { extraEntropy: false });
		expect(sig.length).toBe(17088);
		expect(pq.slh_dsa_sha2_128f.verify(sig, msg, k.publicKey)).toBe(true);
		expect(pq.slh_dsa_sha2_128f.verify(flip(sig, 2000), msg, k.publicKey)).toBe(false);
		expect(pq.slh_dsa_sha2_128f.verify(sig, flip(msg), k.publicKey)).toBe(false);
		expect(pq.slh_dsa_sha2_128f.sign(msg, k.secretKey, { extraEntropy: false })).toEqual(sig);
	}, 30_000);
	test('slh-dsa-shake-128f: sign/verify', () => {
		const k = pq.slh_dsa_shake_128f.keygen();
		const sig = pq.slh_dsa_shake_128f.sign(msg, k.secretKey);
		expect(pq.slh_dsa_shake_128f.verify(sig, msg, k.publicKey)).toBe(true);
		expect(pq.slh_dsa_shake_128f.verify(sig, flip(msg), k.publicKey)).toBe(false);
	}, 30_000);
});

describe('Falcon (experimental, Round 3)', () => {
	test('falcon512: sign/verify, tamper', () => {
		const k = pq.falcon512.keygen();
		const sig = pq.falcon512.sign(msg, k.secretKey);
		expect(pq.falcon512.verify(sig, msg, k.publicKey)).toBe(true);
		expect(pq.falcon512.verify(sig, flip(msg), k.publicKey)).toBe(false);
		expect(pq.experimental).toContain('falcon512');
		expect(pq.audited).toBe(false);
	}, 30_000);
});
