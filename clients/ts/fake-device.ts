// For the tests only: a device's side of the protocol (docs/PROTOCOL.md §2.2,
// §2.5), written from the text rather than from ./e2e.ts so a test can catch
// the page and the device drifting apart, and a socket that stands in for the
// relay. Nothing the apps import uses this file.

import { b64url, unb64url } from './base64url.ts';
import { deviceIdOf } from './keys.ts';
import type { WebSocketLike } from './connection.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const AAD = enc.encode('webacp/e2e/v1');

const nonce = (n: number) => {
	const iv = new Uint8Array(12);
	new DataView(iv.buffer).setBigUint64(4, BigInt(n));
	return iv;
};

export class FakeDevice {
	id = '';
	pub = '';
	#keys: CryptoKeyPair | null = null;
	#send: CryptoKey | null = null;
	#recv: CryptoKey | null = null;
	sendN = 0;
	recvN = 0;
	/** The offers it was sent, as they came. */
	offers: Record<string, unknown>[] = [];

	static async make(): Promise<FakeDevice> {
		const device = new FakeDevice();
		device.#keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
		device.pub = b64url(await crypto.subtle.exportKey('raw', device.#keys.publicKey));
		device.id = await deviceIdOf(device.pub);
		return device;
	}

	/** Checks the page's offer (signed with `pageKey`) and answers it; from then on frames use the new keys. */
	async accept(params: { pub: string; sig: string }, pageKey: string, signAs?: CryptoKey): Promise<{ pub: string; sig: string }> {
		this.offers.push(params);
		const verify = await crypto.subtle.importKey('raw', unb64url(pageKey), { name: 'Ed25519' }, false, ['verify']);
		if (!(await crypto.subtle.verify('Ed25519', verify, unb64url(params.sig), enc.encode(`webacp/e2e-offer/v1\n${this.id}\n${params.pub}`)))) {
			throw new Error('the offer is not signed by the page');
		}
		const mine = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
		const pub = b64url(await crypto.subtle.exportKey('raw', mine.publicKey));
		const pagePublic = await crypto.subtle.importKey('raw', unb64url(params.pub), { name: 'X25519' }, false, []);
		const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: pagePublic }, mine.privateKey, 256);
		const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
		const salt = new Uint8Array([...unb64url(params.pub), ...unb64url(pub)]);
		const key = (info: string, usage: KeyUsage) =>
			crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, hkdf, { name: 'AES-GCM', length: 256 }, false, [usage]);
		this.#send = await key('webacp/e2e/v1 device>page', 'encrypt');
		this.#recv = await key('webacp/e2e/v1 page>device', 'decrypt');
		this.sendN = 0;
		this.recvN = 0;
		const sig = b64url(await crypto.subtle.sign('Ed25519', signAs ?? this.#keys!.privateKey, enc.encode(`webacp/e2e-accept/v1\n${this.id}\n${params.pub}\n${pub}`)));
		return { pub, sig };
	}

	/** `text` as an `_webacp/e2e` frame numbered `n` (the next one by default). */
	async seal(text: string, n = this.sendN++): Promise<string> {
		const c = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(n), additionalData: AAD }, this.#send!, enc.encode(text));
		return JSON.stringify({ jsonrpc: '2.0', method: '_webacp/e2e', params: { n, c: b64url(c) } });
	}

	async open(params: { n: number; c: string }): Promise<string> {
		if (params.n !== this.recvN) throw new Error(`frame ${params.n} out of order`);
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(params.n), additionalData: AAD }, this.#recv!, unb64url(params.c));
		this.recvN++;
		return dec.decode(plain);
	}
}

/** The relay and the device behind one page connection: what the page sends
 * is kept (`frames`) and, opened when encrypted, handed to `onMessage`. */
export class FakeSocket implements WebSocketLike {
	readyState: 0 | 1 | 2 | 3 = 1;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	/** Every frame the page sent, as it went on the wire. */
	frames: string[] = [];
	/** The messages the device received (opened, if encrypted). */
	received: any[] = [];
	closedWith: number | undefined | null = null;
	/** What the device does with a message from the page (other than the handshake). */
	onMessage: (message: any) => void | Promise<void> = () => {};
	/** Answer offers (else leave the page waiting). */
	answerOffers = true;
	readonly device: FakeDevice;
	readonly pageKey: string;
	#chain: Promise<unknown> = Promise.resolve();

	constructor(device: FakeDevice, pageKey: string) {
		this.device = device;
		this.pageKey = pageKey;
	}

	send(data: string) {
		this.frames.push(data);
		this.#chain = this.#chain.then(() => this.#handle(data)).catch((error) => console.error(error));
	}

	close(code?: number) {
		this.closedWith = code;
		this.readyState = 3;
	}

	async #handle(data: string) {
		const message = JSON.parse(data);
		if (message.method === '_webacp/e2e/offer') {
			if (!this.answerOffers) return;
			this.plain({ jsonrpc: '2.0', method: '_webacp/e2e/accept', params: await this.device.accept(message.params, this.pageKey) });
			return;
		}
		const inner = message.method === '_webacp/e2e' ? JSON.parse(await this.device.open(message.params)) : message;
		this.received.push(inner);
		await this.onMessage(inner);
	}

	/** A frame to the page, as it is. */
	deliver(data: string) {
		this.onmessage?.({ data });
	}

	/** A plaintext message to the page (the relay's notices, the handshake). */
	plain(message: unknown) {
		this.deliver(JSON.stringify(message));
	}

	/** A message to the page from the device, encrypted. */
	async sealed(message: unknown) {
		this.deliver(await this.device.seal(JSON.stringify(message)));
	}

	/** Every message the device received, settled. */
	settled() {
		return this.#chain;
	}
}

/** Waits until `check` holds (polling), or fails after `ms`. */
export async function until(check: () => unknown, ms = 2000) {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${check.toString()}`);
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}
