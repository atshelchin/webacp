// End-to-end encryption between the page and the device (docs/PROTOCOL.md
// §2.5), with WebCrypto only: the relay forwards ciphertext. Erasable
// TypeScript only, like every file here: tests/e2e/*.mjs import it straight
// into Node.

import { b64url, unb64url } from './base64url.ts';
import type { AccountGrant } from './accounts.ts';
import { deviceIdOf } from './keys.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const AAD = enc.encode('webacp/e2e/v1');

export interface Offer {
	secret: CryptoKey;
	pub: string;
	/** The params of `_webacp/e2e/offer`. */
	params: { pub: string; sig: string; grant?: AccountGrant; label?: string };
}

/** A fresh X25519 key, signed with the page's Ed25519 key. A page that comes
 * in as the computer's owner shows the owner's permission with it (§2.8). */
export async function makeOffer(signingKey: CryptoKey, device: string, extra?: { grant?: AccountGrant; label?: string }): Promise<Offer> {
	const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
	const pub = b64url(await crypto.subtle.exportKey('raw', pair.publicKey));
	const sig = b64url(await crypto.subtle.sign('Ed25519', signingKey, enc.encode(`webacp/e2e-offer/v1\n${device}\n${pub}`)));
	const params: Offer['params'] = { pub, sig };
	if (extra?.grant) params.grant = { message: extra.grant.message, signature: extra.grant.signature };
	if (extra?.label) params.label = extra.label.slice(0, 80);
	return { secret: pair.privateKey, pub, params };
}

/** 4 zero bytes, then `n` as 8 bytes big-endian. */
const nonce = (n: number) => {
	const iv = new Uint8Array(12);
	new DataView(iv.buffer).setBigUint64(4, BigInt(n));
	return iv;
};

export class E2eSession {
	#send: CryptoKey;
	#recv: CryptoKey;
	#sendN = 0;
	#recvN = 0;
	// WebCrypto is asynchronous: frames are sealed and opened one after the
	// other, so their numbers follow the order of the calls.
	#sendChain: Promise<unknown> = Promise.resolve();
	#recvChain: Promise<unknown> = Promise.resolve();

	constructor(send: CryptoKey, recv: CryptoKey) {
		this.#send = send;
		this.#recv = recv;
	}

	/** `message` as the text of an `_webacp/e2e` notification. */
	seal(message: string): Promise<string> {
		const n = this.#sendN++;
		const sealed = this.#sendChain.then(async () => {
			if (n >= 0xffff_ffff) throw new Error('encryption frame counter exhausted');
			const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(n), additionalData: AAD }, this.#send, enc.encode(message));
			return JSON.stringify({ jsonrpc: '2.0', method: '_webacp/e2e', params: { n, c: b64url(cipher) } });
		});
		this.#sendChain = sealed.catch(() => {});
		return sealed;
	}

	/** The message inside an `_webacp/e2e` notification's params. Rejects a
	 * frame out of order, replayed or tampered with: the connection is then
	 * broken (§2.5). */
	open(params: unknown): Promise<string> {
		const opened = this.#recvChain.then(async () => {
			const { n, c } = (params ?? {}) as { n?: unknown; c?: unknown };
			if (n !== this.#recvN || typeof c !== 'string' || n >= 0xffff_ffff) throw new Error(`frame ${String(n)} out of order (expected ${this.#recvN})`);
			const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(n), additionalData: AAD }, this.#recv, unb64url(c));
			this.#recvN++;
			return dec.decode(plain);
		});
		this.#recvChain = opened.catch(() => {});
		return opened;
	}
}

/** Check the device's `_webacp/e2e/accept` (signed with `devicePub`, the key
 * of `device`) and derive the session's keys. */
export async function finishOffer(offer: Offer, accept: unknown, device: string, devicePub: string): Promise<E2eSession> {
	const { pub, sig } = (accept ?? {}) as { pub?: unknown; sig?: unknown };
	if (typeof pub !== 'string' || typeof sig !== 'string') throw new Error('malformed answer');
	if ((await deviceIdOf(devicePub)) !== device) throw new Error('the device key does not match the device id');
	const verifyKey = await crypto.subtle.importKey('raw', unb64url(devicePub), { name: 'Ed25519' }, false, ['verify']);
	const signed = enc.encode(`webacp/e2e-accept/v1\n${device}\n${offer.pub}\n${pub}`);
	if (!(await crypto.subtle.verify('Ed25519', verifyKey, unb64url(sig), signed))) throw new Error('the answer is not signed by the device');
	const devicePublic = await crypto.subtle.importKey('raw', unb64url(pub), { name: 'X25519' }, false, []);
	const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: devicePublic }, offer.secret, 256);
	const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
	const salt = new Uint8Array(64);
	salt.set(unb64url(offer.pub), 0);
	salt.set(unb64url(pub), 32);
	const key = (info: string, usage: KeyUsage) =>
		crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, hkdf, { name: 'AES-GCM', length: 256 }, false, [usage]);
	return new E2eSession(await key('webacp/e2e/v1 page>device', 'encrypt'), await key('webacp/e2e/v1 device>page', 'decrypt'));
}
