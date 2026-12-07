// End-to-end encryption between this page and the device
// (docs/PROTOCOL.md §2.5), with WebCrypto only. The relay forwards
// ciphertext. Erasable TypeScript only: the repository's tests import this
// file straight into Node.

const enc = new TextEncoder();
const dec = new TextDecoder();
const AAD = enc.encode('webacp/e2e/v1');

export const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let text = '';
	for (const b of view) text += String.fromCharCode(b);
	return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const unb64url = (text: string): Uint8Array<ArrayBuffer> => {
	const base = text.replace(/-/g, '+').replace(/_/g, '/');
	const raw = atob(base + '='.repeat((4 - (base.length % 4)) % 4));
	return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));

/** The device id a device public key stands for: SHA-256, first 15 bytes,
 * lowercase base32. A page checks the key it was given against the id. */
export async function deviceIdOf(devicePub: string): Promise<string> {
	const digest = (await sha256(unb64url(devicePub))).slice(0, 15);
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
	let out = '';
	let buffer = 0;
	let bits = 0;
	for (const byte of digest) {
		buffer = (buffer << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			out += alphabet[(buffer >> bits) & 31];
		}
	}
	return out;
}

/** The six digits both sides show after pairing (`123 456`). */
export async function checkCode(browserKey: string, devicePub: string): Promise<string> {
	const digest = await sha256(enc.encode(`webacp/pair-check/v1\n${browserKey}\n${devicePub}`));
	const n = new DataView(digest.buffer).getUint32(0) % 1_000_000;
	return `${String(Math.floor(n / 1000)).padStart(3, '0')} ${String(n % 1000).padStart(3, '0')}`;
}

export interface Offer {
	secret: CryptoKey;
	pub: string;
	/** The params of `_webacp/e2e/offer`. */
	params: { pub: string; sig: string };
}

/** A fresh X25519 key, signed with the page's paired Ed25519 key. */
export async function makeOffer(signingKey: CryptoKey, device: string): Promise<Offer> {
	const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
	const pub = b64url(await crypto.subtle.exportKey('raw', pair.publicKey));
	const sig = b64url(await crypto.subtle.sign('Ed25519', signingKey, enc.encode(`webacp/e2e-offer/v1\n${device}\n${pub}`)));
	return { secret: pair.privateKey, pub, params: { pub, sig } };
}

const nonce = (n: number) => {
	const iv = new Uint8Array(12);
	new DataView(iv.buffer).setBigUint64(4, BigInt(n));
	return iv;
};

export class Session {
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
			const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(n), additionalData: AAD }, this.#send, enc.encode(message));
			return JSON.stringify({ jsonrpc: '2.0', method: '_webacp/e2e', params: { n, c: b64url(cipher) } });
		});
		this.#sendChain = sealed;
		return sealed;
	}

	/** The message inside an `_webacp/e2e` notification's params. Rejects a
	 * frame out of order or tampered with. */
	open(params: { n: number; c: string }): Promise<string> {
		const opened = this.#recvChain.then(async () => {
			if (params.n !== this.#recvN) throw new Error(`frame ${params.n} out of order (expected ${this.#recvN})`);
			const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(params.n), additionalData: AAD }, this.#recv, unb64url(params.c));
			this.#recvN++;
			return dec.decode(plain);
		});
		this.#recvChain = opened.catch(() => {});
		return opened;
	}
}

/** Check the device's `_webacp/e2e/accept` (signed with `devicePub`, the key
 * of `device`) and derive the session. */
export async function finish(offer: Offer, accept: { pub: string; sig: string }, device: string, devicePub: string): Promise<Session> {
	if ((await deviceIdOf(devicePub)) !== device) throw new Error('The device key does not match the device id');
	const verifyKey = await crypto.subtle.importKey('raw', unb64url(devicePub), { name: 'Ed25519' }, false, ['verify']);
	const signed = enc.encode(`webacp/e2e-accept/v1\n${device}\n${offer.pub}\n${accept.pub}`);
	if (!(await crypto.subtle.verify('Ed25519', verifyKey, unb64url(accept.sig), signed))) {
		throw new Error('The answer is not signed by the device');
	}
	const devicePublic = await crypto.subtle.importKey('raw', unb64url(accept.pub), { name: 'X25519' }, false, []);
	const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: devicePublic }, offer.secret, 256);
	const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
	const salt = new Uint8Array(64);
	salt.set(unb64url(offer.pub), 0);
	salt.set(unb64url(accept.pub), 32);
	const key = (info: string, usage: KeyUsage) =>
		crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, hkdf, { name: 'AES-GCM', length: 256 }, false, [usage]);
	return new Session(await key('webacp/e2e/v1 page>device', 'encrypt'), await key('webacp/e2e/v1 device>page', 'decrypt'));
}
