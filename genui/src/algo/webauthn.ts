// The `webauthn` sandbox library: passkey data parsing and assertion verification.
// CBOR, COSE keys, DER signatures and P-256 come from `ox` (the version viem uses) and
// noble; this file only parses the WebAuthn byte layouts (bounds-checked, never
// trusting a length from the input) and wires the checks together.
import { Base64, Cbor, CoseKey, P256, PublicKey, Signature } from 'ox';
import { Authentication, Registration } from 'ox/webauthn';
import { equalBytes } from '@noble/curves/abstract/utils';
import { p256 } from '@noble/curves/nist';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { base64urlnopad } from '@scure/base';

const KiB = 1024;
const MAX_ATTESTATION = 256 * KiB;
const MAX_AUTH_DATA = 64 * KiB;
const MAX_CLIENT_DATA = 64 * KiB;
const MAX_CBOR_DEPTH = 32;
const MAX_CREDENTIAL_ID = 1023; // WebAuthn §6.5.1

export class WebAuthnError extends Error {
	override name = 'WebAuthnError';
}
const fail = (m: string): never => {
	throw new WebAuthnError(m);
};

type BytesLike = Uint8Array | ArrayBuffer | string;

/** Bytes from a Uint8Array/ArrayBuffer/DataView, a 0x-hex string, or base64url text. */
function bytes(v: unknown, what: string): Uint8Array {
	if (v instanceof Uint8Array) return v;
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
	if (typeof v === 'string') {
		if (/^0x([0-9a-fA-F]{2})*$/.test(v)) return hexToBytes(v.slice(2));
		return fromBase64url(v);
	}
	return fail(`${what}: expected bytes, hex (0x…) or base64url`);
}

/** Strict base64url decode (padding optional). */
function fromBase64url(text: string): Uint8Array {
	try {
		return base64urlnopad.decode(text.replace(/={1,2}$/, ''));
	} catch {
		return fail('invalid base64url');
	}
}

const toBase64url = (b: Uint8Array) => base64urlnopad.encode(b);

/** End offset of the CBOR data item at `at` (structure only; depth- and bounds-checked). */
function cborEnd(b: Uint8Array, at: number, depth = 0): number {
	if (depth > MAX_CBOR_DEPTH) fail('CBOR nested too deeply');
	if (at >= b.length) fail('CBOR truncated');
	const major = b[at] >> 5;
	const info = b[at] & 31;
	let p = at + 1;
	let arg = info;
	if (info >= 24 && info <= 27) {
		const n = 1 << (info - 24);
		if (p + n > b.length) fail('CBOR truncated');
		arg = 0;
		for (let i = 0; i < n; i++) arg = arg * 256 + b[p + i];
		if (!Number.isSafeInteger(arg)) fail('CBOR length too large');
		p += n;
	} else if (info === 31) {
		if (major === 0 || major === 1 || major === 6) fail('CBOR invalid indefinite length');
		if (major === 7) fail('CBOR unexpected break');
		for (;;) {
			if (p >= b.length) fail('CBOR truncated');
			if (b[p] === 0xff) return p + 1;
			p = cborEnd(b, p, depth + 1);
		}
	} else if (info > 27) fail('CBOR reserved additional info');
	switch (major) {
		case 2:
		case 3:
			if (p + arg > b.length) fail('CBOR string runs past the end');
			return p + arg;
		case 4:
			for (let i = 0; i < arg; i++) p = cborEnd(b, p, depth + 1);
			return p;
		case 5:
			for (let i = 0; i < 2 * arg; i++) p = cborEnd(b, p, depth + 1);
			return p;
		case 6:
			return cborEnd(b, p, depth + 1);
		default:
			return p;
	}
}

/** Decodes exactly one CBOR item (trailing bytes, excessive depth or truncation throw).
 * Maps come back as objects with string keys ("1", "-2"…); byte strings as Uint8Array. */
function decodeCbor<T = unknown>(data: BytesLike, max = MAX_ATTESTATION): T {
	const b = bytes(data, 'decodeCbor');
	if (b.length > max) fail(`CBOR input larger than ${max} bytes`);
	if (cborEnd(b, 0) !== b.length) fail('CBOR has trailing bytes');
	try {
		return Cbor.decode<T>(b);
	} catch (e) {
		return fail(`CBOR: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
	}
}

function encodeCbor(value: unknown): Uint8Array {
	return Cbor.encode(value, { as: 'Bytes' });
}

export interface CoseInfo {
	/** The COSE_Key bytes as found in authenticator data. */
	cose: Uint8Array;
	kty: number;
	alg: number;
	crv?: number;
	/** Uncompressed SEC1 point (0x04‖x‖y, 65 bytes) for EC2 P-256 keys. */
	publicKey?: Uint8Array;
}

/** COSE_Key → info; `publicKey` is set for EC2 / P-256 (kty 2, crv 1). */
function parseCoseKey(data: BytesLike): CoseInfo {
	const cose = bytes(data, 'COSE key');
	const m = decodeCbor<Record<string, unknown>>(cose, 4 * KiB);
	if (typeof m !== 'object' || m === null || Array.isArray(m) || m instanceof Uint8Array) fail('COSE key is not a map');
	const kty = m['1'];
	const alg = m['3'];
	if (typeof kty !== 'number' || typeof alg !== 'number') fail('COSE key lacks kty/alg');
	const info: CoseInfo = { cose, kty: kty as number, alg: alg as number };
	if (typeof m['-1'] === 'number') info.crv = m['-1'] as number;
	if (kty === 2 && info.crv === 1) {
		const [x, y] = [m['-2'], m['-3']];
		if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) fail('COSE EC2 key has bad coordinates');
		const point = new Uint8Array(65);
		point[0] = 4;
		point.set(x as Uint8Array, 1);
		point.set(y as Uint8Array, 33);
		try {
			p256.ProjectivePoint.fromHex(point).assertValidity();
		} catch {
			fail('COSE key is not a point on P-256');
		}
		info.publicKey = point;
	}
	return info;
}

export interface AuthenticatorData {
	rpIdHash: Uint8Array;
	flags: { value: number; up: boolean; uv: boolean; be: boolean; bs: boolean; at: boolean; ed: boolean };
	signCount: number;
	/** Present when flags.at (registration). */
	attestedCredential?: { aaguid: string; credentialId: Uint8Array; credentialIdBase64url: string; key: CoseInfo };
	/** Present when flags.ed. */
	extensions?: unknown;
}

function uuid(b: Uint8Array): string {
	const h = bytesToHex(b);
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Parses authenticator data (WebAuthn §6.1). */
function parseAuthenticatorData(data: BytesLike): AuthenticatorData {
	const b = bytes(data, 'authenticatorData');
	if (b.length > MAX_AUTH_DATA) fail('authenticatorData too large');
	if (b.length < 37) fail('authenticatorData shorter than 37 bytes');
	const f = b[32];
	const flags = { value: f, up: !!(f & 1), uv: !!(f & 4), be: !!(f & 8), bs: !!(f & 16), at: !!(f & 64), ed: !!(f & 128) };
	const out: AuthenticatorData = {
		rpIdHash: b.slice(0, 32),
		flags,
		signCount: ((b[33] << 24) | (b[34] << 16) | (b[35] << 8) | b[36]) >>> 0,
	};
	let p = 37;
	if (flags.at) {
		if (p + 18 > b.length) fail('attested credential data truncated');
		const aaguid = uuid(b.subarray(p, p + 16));
		const idLen = (b[p + 16] << 8) | b[p + 17];
		p += 18;
		if (idLen > MAX_CREDENTIAL_ID) fail('credential id longer than 1023 bytes');
		if (p + idLen > b.length) fail('credential id runs past the end');
		const credentialId = b.slice(p, p + idLen);
		p += idLen;
		const end = cborEnd(b, p);
		out.attestedCredential = { aaguid, credentialId, credentialIdBase64url: toBase64url(credentialId), key: parseCoseKey(b.slice(p, end)) };
		p = end;
	}
	if (flags.ed) {
		const end = cborEnd(b, p);
		out.extensions = decodeCbor(b.subarray(p, end));
		p = end;
	}
	if (p !== b.length) fail('authenticatorData has trailing bytes');
	return out;
}

/** Parses an attestationObject (CBOR {fmt, attStmt, authData}) and its authData.
 * Does not verify the attestation statement (see Registration.verify for "none"/self). */
function parseAttestationObject(data: BytesLike) {
	const o = decodeCbor<Record<string, unknown>>(data, MAX_ATTESTATION);
	if (typeof o !== 'object' || o === null || Array.isArray(o)) fail('attestationObject is not a map');
	const { fmt, attStmt, authData } = o;
	if (typeof fmt !== 'string') fail('attestationObject.fmt missing');
	if (typeof attStmt !== 'object' || attStmt === null) fail('attestationObject.attStmt missing');
	if (!(authData instanceof Uint8Array)) fail('attestationObject.authData missing');
	const parsed = parseAuthenticatorData(authData as Uint8Array);
	if (!parsed.attestedCredential) fail('authData of an attestation has no attested credential');
	return { fmt: fmt as string, attStmt: attStmt as Record<string, unknown>, authData: authData as Uint8Array, authenticatorData: parsed };
}

export interface ClientData {
	type: string;
	challenge: string;
	origin: string;
	crossOrigin?: boolean;
	topOrigin?: string;
}

/** Parses clientDataJSON (bytes or string); checks the field types. */
function parseClientDataJSON(data: Uint8Array | ArrayBuffer | string): ClientData {
	const text = typeof data === 'string' ? data : new TextDecoder('utf-8', { fatal: true }).decode(bytes(data, 'clientDataJSON'));
	if (text.length > MAX_CLIENT_DATA) fail('clientDataJSON too large');
	let v: unknown;
	try {
		v = JSON.parse(text);
	} catch {
		fail('clientDataJSON is not JSON');
	}
	const c = v as Record<string, unknown>;
	if (typeof c !== 'object' || c === null || Array.isArray(c)) fail('clientDataJSON is not an object');
	for (const k of ['type', 'challenge', 'origin']) if (typeof c[k] !== 'string') fail(`clientDataJSON.${k} missing`);
	if (c.crossOrigin !== undefined && typeof c.crossOrigin !== 'boolean') fail('clientDataJSON.crossOrigin is not a boolean');
	return c as unknown as ClientData;
}

function parseSignature(sig: BytesLike) {
	const b = bytes(sig, 'signature');
	try {
		return b.length === 64 ? p256.Signature.fromCompact(b) : p256.Signature.fromDER(b);
	} catch {
		return fail(b.length === 64 ? 'signature r/s out of range' : 'signature is not valid DER');
	}
}

/** ECDSA P-256 signature: DER → 64-byte r‖s. */
function derToRaw(der: BytesLike): Uint8Array {
	const b = bytes(der, 'signature');
	if (b.length === 64) fail('signature is raw already (64 bytes), not DER');
	return parseSignature(b).toCompactRawBytes();
}

/** ECDSA P-256 signature: 64-byte r‖s → DER. */
function rawToDer(raw: BytesLike): Uint8Array {
	const b = bytes(raw, 'signature');
	if (b.length !== 64) fail('raw signature must be 64 bytes');
	return parseSignature(b).toDERRawBytes();
}

export interface VerifyAssertionOptions {
	/** The credential's public key: COSE_Key bytes, or an uncompressed/compressed SEC1 P-256 point. */
	publicKey: BytesLike;
	authenticatorData: BytesLike;
	clientDataJSON: Uint8Array | ArrayBuffer | string;
	/** The assertion signature as returned by the authenticator (DER), or raw r‖s (64 bytes). */
	signature: BytesLike;
	/** Expected challenge: the bytes, or the base64url text. Omit only when checked elsewhere. */
	challenge?: Uint8Array | ArrayBuffer | string;
	/** Expected origin(s), e.g. "https://example.com". */
	origin?: string | string[];
	/** Expected relying-party id, e.g. "example.com" (checked against rpIdHash). */
	rpId?: string;
	/** Require the UV flag (default false; UP is always required). */
	requireUserVerification?: boolean;
}

export interface VerifyResult {
	ok: boolean;
	/** Why it failed (also for malformed input; this function does not throw). */
	reason?: string;
	signCount?: number;
	flags?: AuthenticatorData['flags'];
	clientData?: ClientData;
}

function p256Point(key: BytesLike): Uint8Array {
	const b = bytes(key, 'publicKey');
	if ((b.length === 65 && b[0] === 4) || (b.length === 33 && (b[0] === 2 || b[0] === 3))) return b;
	const cose = parseCoseKey(b);
	if (!cose.publicKey) fail(`unsupported COSE key (kty ${cose.kty}, alg ${cose.alg}); only ES256 / P-256`);
	return cose.publicKey as Uint8Array;
}

/** Verifies a WebAuthn assertion (navigator.credentials.get response) with a P-256
 * (ES256) key: clientData type/challenge/origin, rpIdHash, UP (and UV if required), then
 * ECDSA over authenticatorData ‖ SHA-256(clientDataJSON). Never throws. */
function verifyAssertion(o: VerifyAssertionOptions): VerifyResult {
	try {
		const authData = bytes(o.authenticatorData, 'authenticatorData');
		const ad = parseAuthenticatorData(authData);
		const clientBytes = typeof o.clientDataJSON === 'string' ? new TextEncoder().encode(o.clientDataJSON) : bytes(o.clientDataJSON, 'clientDataJSON');
		const cd = parseClientDataJSON(clientBytes);
		const base = { signCount: ad.signCount, flags: ad.flags, clientData: cd };
		const no = (reason: string): VerifyResult => ({ ok: false, reason, ...base });
		if (cd.type !== 'webauthn.get') return no(`clientData.type is "${cd.type}", expected "webauthn.get"`);
		if (o.challenge !== undefined) {
			const want = typeof o.challenge === 'string' ? fromBase64url(o.challenge) : bytes(o.challenge, 'challenge');
			if (!equalBytes(fromBase64url(cd.challenge), want)) return no('challenge mismatch');
		}
		if (o.origin !== undefined && !(Array.isArray(o.origin) ? o.origin : [o.origin]).includes(cd.origin)) return no(`origin "${cd.origin}" not expected`);
		if (o.rpId !== undefined && !equalBytes(ad.rpIdHash, sha256(o.rpId))) return no('rpIdHash does not match rpId');
		if (!ad.flags.up) return no('user presence (UP) flag not set');
		if (o.requireUserVerification && !ad.flags.uv) return no('user verification (UV) flag not set');
		if (!ad.flags.be && ad.flags.bs) return no('backup state set without backup eligibility');
		const sig = parseSignature(o.signature);
		const payload = new Uint8Array(authData.length + 32);
		payload.set(authData);
		payload.set(sha256(clientBytes), authData.length);
		// WebAuthn does not require low-S (authenticators emit both halves); ox's P256.verify does.
		const ok = p256.verify(sig, sha256(payload), p256Point(o.publicKey), { lowS: false });
		return ok ? { ok: true, ...base } : no('signature does not verify');
	} catch (e) {
		return { ok: false, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) };
	}
}

export const webauthn = {
	parseAttestationObject,
	parseAuthenticatorData,
	parseClientDataJSON,
	parseCoseKey,
	verifyAssertion,
	derToRaw,
	rawToDer,
	decodeCbor,
	encodeCbor,
	fromBase64url,
	toBase64url,
	sha256,
	// ox namespaces (ox 0.14 API): full registration/authentication checks and primitives
	Registration,
	Authentication,
	Cbor,
	CoseKey,
	Signature,
	PublicKey,
	P256,
	Base64,
	WebAuthnError,
};
