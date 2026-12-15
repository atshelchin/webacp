// The page's key and the device's identity (docs/PROTOCOL.md §2.1, §2.2): the
// Ed25519 key a page signs with, the device id a device key stands for, and
// the six digits both sides show while pairing (commit, then reveal).

import { b64url, unb64url } from './base64url.ts';

const enc = new TextEncoder();

const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));

/** An Ed25519 key pair and its public key, base64url (43 characters). */
export interface PageKey {
	keys: CryptoKeyPair;
	key: string;
}

/** A fresh Ed25519 pair whose private key cannot be exported (§2.1): scripts
 * on the page can sign with it, nobody can copy it. Kept whole in IndexedDB
 * (a CryptoKeyPair can be structured-cloned); where is up to the app. */
export async function newPageKey(): Promise<PageKey> {
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	return { keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)) };
}

/** The device id a device public key stands for (§2.2): SHA-256 of the raw
 * key, first 15 bytes, lowercase base32. A page checks every key it is given
 * against the id: a relay must not be able to slip in a key of its own. */
export async function deviceIdOf(devicePub: string): Promise<string> {
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
	let out = '';
	let buffer = 0;
	let bits = 0;
	for (const byte of (await sha256(unb64url(devicePub))).slice(0, 15)) {
		buffer = ((buffer << 8) | byte) & 0xffff;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			out += alphabet[(buffer >> bits) & 31];
		}
	}
	return out;
}

/** A fresh nonce for the pairing check: 32 random bytes, base64url. */
export const newNonce = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

/** Whether `nonce` is 32 bytes of base64url. */
export const validNonce = (nonce: unknown): nonce is string => {
	if (typeof nonce !== 'string' || nonce.length !== 43) return false;
	try {
		return unb64url(nonce).length === 32;
	} catch {
		return false;
	}
};

/** The page's commitment to its nonce (§2.2), sent with `POST /v1/pair`:
 * base64url of SHA-256(`webacp/pair-commit/v2\n<page key>\n<page nonce>`). */
export async function commitment(pageKey: string, pageNonce: string): Promise<string> {
	return b64url(await sha256(enc.encode(`webacp/pair-commit/v2\n${pageKey}\n${pageNonce}`)));
}

/** The six digits both sides show while pairing, `"123 456"` (§2.2): over
 * the origin (`''` for a program), both keys and both nonces. The page's
 * nonce was committed to before the device sent its own, and revealed
 * after: a relay that swapped keys gets one guess at these, not a search. */
export async function checkCode(origin: string, pageKey: string, devicePub: string, pageNonce: string, deviceNonce: string): Promise<string> {
	const digest = await sha256(enc.encode(`webacp/pair-check/v2\n${origin}\n${pageKey}\n${devicePub}\n${pageNonce}\n${deviceNonce}`));
	const n = new DataView(digest.buffer).getUint32(0) % 1_000_000;
	const six = String(n).padStart(6, '0');
	return `${six.slice(0, 3)} ${six.slice(3)}`;
}
