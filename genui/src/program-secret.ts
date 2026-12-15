// The secret string of a program key (docs/programs.md §3): what the page shows once and a
// program takes as its only input. `wacp_sk_1_` then the base64url (no padding) of a UTF-8
// JSON object: the relay, the computer and its public key, the key's 32-byte Ed25519 seed and
// public key, the app's origin, the key's name and when it expires (Unix ms).
//
// Pure and DOM-free: the page builds it (src/chat/program-keys.ts) and the headless client
// (headless/client.ts) reads it. Nothing here ever puts the secret, or a part of it, into an
// error message: errors name the field that is wrong, never its value.
import { b64url, unb64url } from '../../clients/ts/base64url.ts';
import { deviceIdOf } from '../../clients/ts/keys.ts';

export const SECRET_PREFIX = 'wacp_sk_1_';

/** An Ed25519 private key as PKCS#8 (RFC 8410) is these 16 bytes, then the 32-byte seed. */
export const PKCS8_ED25519_HEADER = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export interface ProgramSecret {
	/** The relay, `wss://host` (or `ws://` on this machine). */
	relay: string;
	/** The computer's id and its Ed25519 public key (base64url); the id is checked against the key. */
	device: string;
	devicePub: string;
	/** The key's private seed (32 bytes, base64url). The only secret part. */
	seed: string;
	/** The key's public key (32 bytes, base64url). */
	key: string;
	/** The app the program acts as (the page's origin). */
	origin: string;
	/** The key's label, as the person named it. */
	name: string;
	/** Unix ms. */
	expires: number;
}

/** What is wrong with a secret string; the message names the field, never its value. */
export type SecretProblem = 'empty' | 'prefix' | 'encoding' | 'json' | 'fields' | 'relay' | 'device' | 'devicePub' | 'seed' | 'key' | 'origin' | 'name' | 'expires' | 'expired';

export class SecretError extends Error {
	readonly problem: SecretProblem;
	constructor(problem: SecretProblem, message: string) {
		super(message);
		this.problem = problem;
		this.name = 'SecretError';
	}
}

const FIELDS = ['relay', 'device', 'devicePub', 'seed', 'key', 'origin', 'name', 'expires'] as const;
const B64_32 = /^[A-Za-z0-9_-]{43}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The string, fields in a fixed order. */
export function encodeSecret(s: ProgramSecret): string {
	const ordered: Record<string, unknown> = {};
	for (const f of FIELDS) ordered[f] = s[f];
	return SECRET_PREFIX + b64url(new TextEncoder().encode(JSON.stringify(ordered)));
}

/** A relay the secret may name: `wss://host[:port]`, or `ws://` only on this machine (as clients/ts/invitation.ts `validRelay`). */
export function relayOk(relay: string): boolean {
	return /^wss:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(relay) || /^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(relay);
}

/** An app origin: https, or http on this machine; exactly an origin (no path). */
export function originOk(origin: string): boolean {
	try {
		const u = new URL(origin);
		if (u.origin !== origin) return false;
		return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
	} catch {
		return false;
	}
}

/** A key name as the computer keeps it: trimmed, control characters removed, 1..80 characters. Null when nothing is left or it is too long. */
export function cleanKeyName(name: string): string | null {
	const clean = [...name].filter((c) => !CONTROL.test(c)).join('').trim();
	const n = [...clean].length;
	return n >= 1 && n <= 80 ? clean : null;
}

/** The 32-byte seed of an Ed25519 private key exported as PKCS#8. */
export function seedOfPkcs8(pkcs8: ArrayBuffer | Uint8Array): Uint8Array {
	const bytes = pkcs8 instanceof Uint8Array ? pkcs8 : new Uint8Array(pkcs8);
	if (bytes.length !== 48 || PKCS8_ED25519_HEADER.some((b, i) => bytes[i] !== b)) throw new SecretError('seed', 'not an Ed25519 private key in PKCS#8');
	return bytes.slice(16);
}

/** A seed as PKCS#8, for `crypto.subtle.importKey('pkcs8', …)`. */
export function pkcs8OfSeed(seed: Uint8Array): Uint8Array<ArrayBuffer> {
	if (seed.length !== 32) throw new SecretError('seed', 'the seed is not 32 bytes');
	const out = new Uint8Array(48);
	out.set(PKCS8_ED25519_HEADER, 0);
	out.set(seed, 16);
	return out;
}

/** The private key of a seed (not extractable), and the public key it belongs to. */
export async function keyOfSeed(seed: string): Promise<{ privateKey: CryptoKey; key: string }> {
	let raw: Uint8Array;
	try {
		raw = unb64url(seed);
	} catch {
		throw new SecretError('seed', 'the seed is not base64url');
	}
	const der = pkcs8OfSeed(raw);
	try {
		// Imported once extractable, only to read its public half (a JWK's `x`), then dropped.
		const probe = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, true, ['sign']);
		const jwk = await crypto.subtle.exportKey('jwk', probe);
		const privateKey = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
		if (typeof jwk.x !== 'string') throw new Error('no public half');
		return { privateKey, key: jwk.x };
	} catch {
		throw new SecretError('seed', 'the seed is not an Ed25519 key');
	} finally {
		der.fill(0);
		raw.fill(0);
	}
}

/**
 * Reads and checks a secret string: the prefix, the JSON's exact fields and their shapes,
 * the computer's id against its public key (PROTOCOL §2.3), the seed against the key it
 * names, and (unless `allowExpired`) that it has not expired. Throws SecretError.
 */
export async function readSecret(text: string, o: { now?: number; allowExpired?: boolean } = {}): Promise<ProgramSecret> {
	const trimmed = String(text ?? '').trim();
	if (!trimmed) throw new SecretError('empty', 'no key was given');
	if (!trimmed.startsWith(SECRET_PREFIX)) throw new SecretError('prefix', `a program key starts with ${SECRET_PREFIX}`);
	const body = trimmed.slice(SECRET_PREFIX.length);
	let decoded: string;
	try {
		if (!/^[A-Za-z0-9_-]+$/.test(body)) throw new Error('alphabet');
		decoded = new TextDecoder('utf-8', { fatal: true }).decode(unb64url(body));
	} catch {
		throw new SecretError('encoding', 'the key is not base64url text (was it cut or wrapped when copied?)');
	}
	let value: unknown;
	try {
		value = JSON.parse(decoded);
	} catch {
		throw new SecretError('json', 'the key does not hold the expected data (was it cut when copied?)');
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SecretError('json', 'the key does not hold the expected data');
	const v = value as Record<string, unknown>;
	const keys = Object.keys(v);
	const missing = FIELDS.filter((f) => !(f in v));
	const extra = keys.filter((k) => !(FIELDS as readonly string[]).includes(k));
	if (missing.length || extra.length) throw new SecretError('fields', `the key's fields are not the expected ones${missing.length ? ` (missing: ${missing.join(', ')})` : ''}${extra.length ? ` (unknown: ${extra.map((k) => k.slice(0, 20)).join(', ')})` : ''}`);
	const { relay, device, devicePub, seed, key, origin, name, expires } = v;
	if (typeof relay !== 'string' || !relayOk(relay)) throw new SecretError('relay', 'relay: not a WebSocket relay address (wss://…)');
	if (typeof device !== 'string' || !/^[a-z2-7]{24}$/.test(device)) throw new SecretError('device', 'device: not a WebACP computer id');
	if (typeof devicePub !== 'string' || !B64_32.test(devicePub)) throw new SecretError('devicePub', 'devicePub: not an Ed25519 public key');
	if ((await deviceIdOf(devicePub).catch(() => '')) !== device) throw new SecretError('devicePub', 'devicePub does not belong to the computer id (the key was altered)');
	if (typeof seed !== 'string' || !B64_32.test(seed)) throw new SecretError('seed', 'seed: not a 32-byte key');
	if (typeof key !== 'string' || !B64_32.test(key)) throw new SecretError('key', 'key: not an Ed25519 public key');
	if ((await keyOfSeed(seed)).key !== key) throw new SecretError('key', 'the seed does not belong to the public key it names (the key was altered)');
	if (typeof origin !== 'string' || !originOk(origin)) throw new SecretError('origin', 'origin: not a web app origin (https://…)');
	if (typeof name !== 'string' || cleanKeyName(name) !== name) throw new SecretError('name', 'name: not a key name (1 to 80 characters, no control characters)');
	if (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= 0) throw new SecretError('expires', 'expires: not a time');
	if (!o.allowExpired && expires <= (o.now ?? Date.now())) throw new SecretError('expired', `this key expired on ${new Date(expires).toISOString()}`);
	return { relay, device, devicePub, seed, key, origin, name, expires };
}
