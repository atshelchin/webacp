// The page's key and the device's identity (docs/PROTOCOL.md §2.1, §2.2): the
// Ed25519 key a page signs with, the device id a device key stands for, and
// the six digits both sides show after pairing.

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

/** The six digits both sides show after pairing, `"123 456"` (§2.2): when
 * they match, nobody (the relay included) swapped keys on the way. */
export async function checkCode(pageKey: string, devicePub: string): Promise<string> {
	const digest = await sha256(enc.encode(`webacp/pair-check/v1\n${pageKey}\n${devicePub}`));
	const n = new DataView(digest.buffer).getUint32(0) % 1_000_000;
	const six = String(n).padStart(6, '0');
	return `${six.slice(0, 3)} ${six.slice(3)}`;
}
