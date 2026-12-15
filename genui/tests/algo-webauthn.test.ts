// The `webauthn` sandbox library (src/algo/webauthn.ts). The fixtures are spec-shaped
// (WebAuthn §6.1, §6.5) and built by hand here (not with the library's own encoder):
// a WebCrypto P-256 key in a COSE_Key, inside authData, inside a CBOR attestationObject;
// assertions signed by WebCrypto over authData ‖ SHA-256(clientDataJSON).
import { describe, expect, test } from 'bun:test';
import { webauthn as wa } from '../src/algo/webauthn.ts';

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const sha256 = async (b: Uint8Array) => new Uint8Array(await subtle.digest('SHA-256', b));
const cat = (...parts: Uint8Array[]) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) out.set(p, at), (at += p.length);
	return out;
};
const u8 = (...b: number[]) => new Uint8Array(b);
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
/** CBOR head for major type `m` and length/value `n` (n < 65536). */
const head = (m: number, n: number) => (n < 24 ? u8((m << 5) | n) : n < 256 ? u8((m << 5) | 24, n) : u8((m << 5) | 25, n >> 8, n & 255));
const tstr = (s: string) => cat(head(3, enc.encode(s).length), enc.encode(s));
const bstr = (b: Uint8Array) => cat(head(2, b.length), b);

const RP = 'example.com';
const ORIGIN = 'https://example.com';

async function fixture() {
	const { privateKey, publicKey } = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const point = new Uint8Array(await subtle.exportKey('raw', publicKey));
	// COSE_Key {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}
	const cose = cat(u8(0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21), bstr(point.slice(1, 33)), u8(0x22), bstr(point.slice(33)));
	const credentialId = crypto.getRandomValues(new Uint8Array(20));
	const aaguid = Uint8Array.from({ length: 16 }, (_, i) => i);
	const rpIdHash = await sha256(enc.encode(RP));
	const regAuthData = cat(rpIdHash, u8(0x45), u8(0, 0, 0, 0), aaguid, u8(0, credentialId.length), credentialId, cose);
	const attestationObject = cat(u8(0xa3), tstr('fmt'), tstr('none'), tstr('attStmt'), u8(0xa0), tstr('authData'), bstr(regAuthData));

	const challenge = crypto.getRandomValues(new Uint8Array(32));
	const assert = async (o: { flags?: number; count?: number; type?: string; origin?: string; challenge?: Uint8Array } = {}) => {
		const authenticatorData = cat(rpIdHash, u8(o.flags ?? 0x05), u8(0, 0, 0, o.count ?? 7));
		const clientDataJSON = enc.encode(JSON.stringify({ type: o.type ?? 'webauthn.get', challenge: b64url(o.challenge ?? challenge), origin: o.origin ?? ORIGIN, crossOrigin: false }));
		const raw = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, cat(authenticatorData, await sha256(clientDataJSON))));
		return { authenticatorData, clientDataJSON, raw, signature: wa.rawToDer(raw) };
	};
	return { point, cose, credentialId, aaguid, rpIdHash, regAuthData, attestationObject, challenge, assert };
}

describe('attestation parsing', () => {
	test('attestationObject → authData → COSE key → the WebCrypto public key', async () => {
		const f = await fixture();
		const att = wa.parseAttestationObject(f.attestationObject);
		expect(att.fmt).toBe('none');
		expect(att.attStmt).toEqual({});
		const ad = att.authenticatorData;
		expect(ad.rpIdHash).toEqual(f.rpIdHash);
		expect(ad.flags).toMatchObject({ up: true, uv: true, at: true, ed: false, be: false, bs: false });
		expect(ad.signCount).toBe(0);
		expect(ad.attestedCredential!.aaguid).toBe('00010203-0405-0607-0809-0a0b0c0d0e0f');
		expect(ad.attestedCredential!.credentialId).toEqual(f.credentialId);
		expect(ad.attestedCredential!.key).toMatchObject({ kty: 2, alg: -7, crv: 1 });
		expect(ad.attestedCredential!.key.publicKey).toEqual(f.point);
		// The same input as base64url text and as 0x-hex.
		expect(wa.parseAttestationObject(b64url(f.attestationObject)).authenticatorData.signCount).toBe(0);
		expect(wa.parseAuthenticatorData(`0x${Buffer.from(f.regAuthData).toString('hex')}`).attestedCredential!.credentialIdBase64url).toBe(b64url(f.credentialId));
	});

	test('extensions after the COSE key (ED flag) are parsed, not mistaken for key bytes', async () => {
		const f = await fixture();
		const ext = cat(u8(0xa1), tstr('credProtect'), u8(0x02));
		const withExt = cat(f.regAuthData, ext);
		withExt[32] |= 0x80;
		const ad = wa.parseAuthenticatorData(withExt);
		expect(ad.extensions).toEqual({ credProtect: 2 });
		expect(ad.attestedCredential!.key.publicKey).toEqual(f.point);
	});

	test('clientDataJSON parsing', () => {
		expect(wa.parseClientDataJSON('{"type":"webauthn.get","challenge":"AA","origin":"https://a.b"}')).toMatchObject({ type: 'webauthn.get', origin: 'https://a.b' });
		for (const bad of ['', 'null', '[]', '{"type":1,"challenge":"","origin":""}', '{"type":"x","challenge":"y"}', '{"type":"x","challenge":"y","origin":"z","crossOrigin":"no"}']) {
			expect(() => wa.parseClientDataJSON(bad), bad).toThrow(wa.WebAuthnError);
		}
		expect(() => wa.parseClientDataJSON(u8(0xff, 0xfe))).toThrow();
	});
});

describe('assertion verification', () => {
	test('valid assertion verifies (DER and raw signature; COSE or SEC1 key)', async () => {
		const f = await fixture();
		const a = await f.assert();
		const base = { authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, challenge: f.challenge, origin: ORIGIN, rpId: RP };
		const r = wa.verifyAssertion({ ...base, publicKey: f.cose, signature: a.signature });
		expect(r).toMatchObject({ ok: true, signCount: 7 });
		expect(wa.verifyAssertion({ ...base, publicKey: f.point, signature: a.raw }).ok).toBe(true);
		expect(wa.verifyAssertion({ ...base, publicKey: f.point, signature: a.signature, challenge: b64url(f.challenge), requireUserVerification: true }).ok).toBe(true);
	});

	test('high-S signatures verify (WebAuthn does not require low-S); ox Authentication.verify rejects them', async () => {
		const f = await fixture();
		const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
		for (let i = 0; i < 40; i++) {
			const a = await f.assert();
			const s = BigInt(`0x${Buffer.from(a.raw.slice(32)).toString('hex')}`);
			if (s <= n / 2n) continue;
			expect(wa.verifyAssertion({ publicKey: f.point, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature, challenge: f.challenge }).ok).toBe(true);
			const ox = wa.Authentication.verify({
				challenge: `0x${Buffer.from(f.challenge).toString('hex')}`,
				publicKey: wa.PublicKey.from(f.point),
				signature: wa.Signature.fromDerBytes(a.signature),
				metadata: { authenticatorData: `0x${Buffer.from(a.authenticatorData).toString('hex')}`, clientDataJSON: new TextDecoder().decode(a.clientDataJSON) } as any,
			});
			expect(ox).toBe(false); // documents the upstream behaviour our verifyAssertion avoids
			return;
		}
		throw new Error('no high-S signature in 40 tries');
	});

	test('every check fails with a reason, never throws', async () => {
		const f = await fixture();
		const a = await f.assert();
		const ok = { publicKey: f.point, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature, challenge: f.challenge, origin: ORIGIN, rpId: RP };
		const tampered = a.authenticatorData.slice();
		tampered[36] ^= 1;
		const cases: [string, object, RegExp][] = [
			['tampered authData', { authenticatorData: tampered }, /does not verify/],
			['wrong challenge', { challenge: new Uint8Array(32) }, /challenge/],
			['wrong origin', { origin: 'https://evil.example' }, /origin/],
			['wrong rpId', { rpId: 'evil.example' }, /rpIdHash/],
			['other key', { publicKey: (await fixture()).point }, /does not verify/],
			['garbage signature', { signature: u8(1, 2, 3) }, /DER/],
			['truncated authData', { authenticatorData: a.authenticatorData.slice(0, 30) }, /37 bytes/],
			['garbage key', { publicKey: u8(0xa0) }, /COSE|kty/],
		];
		for (const [what, change, reason] of cases) {
			const r = wa.verifyAssertion({ ...ok, ...change } as any);
			expect(r.ok, what).toBe(false);
			expect(r.reason, what).toMatch(reason);
		}
		const create = await f.assert({ type: 'webauthn.create' });
		expect(wa.verifyAssertion({ ...ok, ...create }).reason).toMatch(/webauthn.get/);
		const noUp = await f.assert({ flags: 0x04 });
		expect(wa.verifyAssertion({ ...ok, ...noUp }).reason).toMatch(/UP/);
		const noUv = await f.assert({ flags: 0x01 });
		expect(wa.verifyAssertion({ ...ok, ...noUv }).ok).toBe(true);
		expect(wa.verifyAssertion({ ...ok, ...noUv, requireUserVerification: true }).reason).toMatch(/UV/);
		expect(wa.verifyAssertion(null as any).ok).toBe(false);
	});
});

describe('malformed and hostile input', () => {
	test('truncated or inconsistent authenticator data is rejected with WebAuthnError', async () => {
		const f = await fixture();
		const ad = f.regAuthData;
		const bad: [string, Uint8Array][] = [
			['short', ad.slice(0, 36)],
			['AT flag, no credential data', ad.slice(0, 40)],
			['credential id past the end', cat(ad.slice(0, 53), u8(0xff, 0xff), ad.slice(55, 60))],
			['COSE key truncated', ad.slice(0, ad.length - 5)],
			['trailing bytes', cat(ad, u8(0))],
			['flags say no AT but data follows', (() => {
				const x = ad.slice();
				x[32] = 0x05;
				return x;
			})()],
		];
		for (const [what, b] of bad) expect(() => wa.parseAuthenticatorData(b), what).toThrow(wa.WebAuthnError);
	});

	test('CBOR: depth bomb, huge declared lengths, trailing bytes, oversized input', () => {
		const deep = new Uint8Array(100_000).fill(0x81);
		expect(() => wa.decodeCbor(deep)).toThrow(/deeply/);
		expect(() => wa.decodeCbor(u8(0x5b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff))).toThrow(wa.WebAuthnError);
		expect(() => wa.decodeCbor(u8(0x9a, 0xff, 0xff, 0xff, 0xff))).toThrow(/truncated/);
		expect(() => wa.decodeCbor(u8(0x01, 0x02))).toThrow(/trailing/);
		expect(() => wa.decodeCbor(new Uint8Array(300 * 1024))).toThrow(/larger/);
		expect(() => wa.parseAttestationObject(u8(0xa0))).toThrow(/fmt/);
		expect(() => wa.parseAttestationObject('not base64url!')).toThrow(/base64url/);
		expect(wa.decodeCbor(wa.encodeCbor({ a: [1, 'x', true] }))).toEqual({ a: [1, 'x', true] });
	});

	test('a COSE point that is not on P-256 is refused', async () => {
		const f = await fixture();
		const cose = f.cose.slice();
		cose[cose.length - 1] ^= 1; // flip a bit of y
		expect(() => wa.parseCoseKey(cose)).toThrow(/P-256/);
	});

	test('DER ↔ raw helpers', () => {
		const raw = new Uint8Array(64).fill(0x11);
		expect(wa.derToRaw(wa.rawToDer(raw))).toEqual(raw);
		expect(() => wa.derToRaw(u8(0x30, 0x00))).toThrow(wa.WebAuthnError);
		expect(() => wa.rawToDer(u8(1, 2))).toThrow(/64/);
	});
});
