// The WebACP connection (docs/PROTOCOL.md of webacp 0.8.0): JSON-RPC 2.0 over the relay's
// WebSocket, encrypted end to end (§2.5) after the offer this page signs. Split from
// ./webacp.ts (pairing, accounts, URLs) so the page's first script does not carry it: the
// build preloads this chunk next to the entry, and a conversation imports it to connect.
import {
	type AccountGrant,
	CLOSE_ACCOUNT_REFUSED,
	CLOSE_E2E_FAILED,
	type ConnectionOptions,
	MAX_MESSAGE,
	NO_REPLY,
	type Offer,
	RpcError,
	type RpcId,
	type WebSocketLike,
	b64url,
	deviceIdOf,
	errorText,
	unb64url,
} from './webacp.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const AAD = enc.encode('webacp/e2e/v1');

export async function makeOffer(signingKey: CryptoKey, device: string, extra?: { grant?: AccountGrant; label?: string }): Promise<Offer> {
	const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
	const pub = b64url(await crypto.subtle.exportKey('raw', pair.publicKey));
	const sig = b64url(await crypto.subtle.sign('Ed25519', signingKey, enc.encode(`webacp/e2e-offer/v1\n${device}\n${pub}`)));
	const params: Offer['params'] = { pub, sig };
	if (extra?.grant) params.grant = { message: extra.grant.message, signature: extra.grant.signature };
	if (extra?.label) params.label = extra.label.slice(0, 80);
	return { secret: pair.privateKey, pub, params };
}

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
	// WebCrypto is async: chained so frame numbers follow call order.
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
		this.#sendChain = sealed.catch(() => {});
		return sealed;
	}

	/** Rejects a frame out of order, replayed or tampered with. */
	open(params: unknown): Promise<string> {
		const opened = this.#recvChain.then(async () => {
			const { n, c } = (params ?? {}) as { n?: unknown; c?: unknown };
			if (n !== this.#recvN || typeof c !== 'string') throw new Error(`frame ${String(n)} out of order (expected ${this.#recvN})`);
			const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(n), additionalData: AAD }, this.#recv, unb64url(c));
			this.#recvN++;
			return dec.decode(plain);
		});
		this.#recvChain = opened.catch(() => {});
		return opened;
	}
}

/** Check the device's accept (signed with `devicePub`, the key of `device`) and derive the keys. */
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

// ---- JSON-RPC connection ------------------------------------------------------

// Never repeated, also across connections and (in practice) page loads (§3.7).
let nextId = Date.now();

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (id: unknown): id is RpcId => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

export class WebAcpConnection {
	#ws: WebSocketLike;
	#opts: ConnectionOptions;
	#closed = false;
	#pending = new Map<RpcId, Pending>();
	#session: E2eSession | null = null;
	#ready: Promise<void> = Promise.resolve();
	#release: (() => void) | null = null;
	#accept: ((params: unknown) => void) | null = null;
	#handshakes = 0;
	/** The current offer carries the owner's grant; a refused offer without it is retried once with it. */
	#offeredGrant = false;
	#grantRetry = false;
	/** Settles when the current handshake does: frames after the accept wait for the keys. */
	#handshaking: Promise<void> = Promise.resolve();
	#sendChain: Promise<unknown> = Promise.resolve();
	#recvChain: Promise<unknown> = Promise.resolve();

	constructor(opts: ConnectionOptions) {
		this.#opts = opts;
		if (opts.e2e) this.#hold();
		this.#ws = (opts.socket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike))(opts.url);
		this.#ws.onmessage = (event) => {
			if (typeof event.data !== 'string') return;
			const data = event.data;
			// Handled one at a time: e2e frames must be opened in order.
			this.#recvChain = this.#recvChain.then(() => this.#receive(data)).catch(() => {});
		};
		this.#ws.onclose = (event) => this.#end(event.code, event.reason);
	}

	get encrypted() {
		return this.#session !== null;
	}

	get closed() {
		return this.#closed;
	}

	/** `sent`: called with the request's id as it goes out (a prompt the device queues names it, §3.13). */
	request<T = any>(method: string, params: unknown = {}, sent?: (id: RpcId) => void): Promise<T> {
		if (this.#closed) return Promise.reject(new RpcError(-32000, 'Not connected'));
		const id = nextId++;
		sent?.(id);
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			this.#send({ jsonrpc: '2.0', id, method, params }, (error) => {
				this.#pending.delete(id);
				reject(error);
			});
		});
	}

	notify(method: string, params: unknown = {}) {
		if (!this.#closed) this.#send({ jsonrpc: '2.0', method, params });
	}

	/** Answer a request later (its handler returned NO_REPLY), possibly one an earlier connection received. */
	respond(id: RpcId, result: unknown) {
		if (!this.#closed) this.#send({ jsonrpc: '2.0', id, result });
	}

	close() {
		this.#end(1000, 'closed by the page');
	}

	#hold() {
		if (!this.#release) this.#ready = new Promise((resolve) => (this.#release = resolve));
	}

	#send(message: unknown, onError?: (error: Error) => void) {
		const text = JSON.stringify(message);
		if (text.length > MAX_MESSAGE) {
			onError?.(new RpcError(-32600, 'The message is too large to send'));
			return;
		}
		// In order, after the keys (if any), each sealed in turn.
		this.#sendChain = this.#sendChain
			.then(() => this.#ready)
			.then(async () => {
				const frame = this.#session ? await this.#session.seal(text) : text;
				if (!this.#closed && this.#ws.readyState === 1) this.#ws.send(frame);
			})
			.catch(() => {});
	}

	#sendPlain(message: unknown) {
		if (!this.#closed && this.#ws.readyState === 1) this.#ws.send(JSON.stringify(message));
	}

	/** Agree on keys, every time the device comes online (it may have restarted). */
	async #handshake() {
		const e2e = this.#opts.e2e!;
		const attempt = ++this.#handshakes;
		this.#hold();
		this.#session = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let done = () => {};
		this.#handshaking = new Promise<void>((resolve) => (done = resolve));
		const account = e2e.account;
		const withGrant = !!account?.grant && (account.send || this.#grantRetry);
		this.#offeredGrant = withGrant;
		try {
			const offer = await makeOffer(e2e.signingKey, e2e.device, account ? { grant: withGrant ? account.grant! : undefined, label: account.label } : undefined);
			if (attempt !== this.#handshakes || this.#closed) return;
			const accepted = new Promise<unknown>((resolve, reject) => {
				this.#accept = (params) => {
					this.#accept = null;
					resolve(params);
				};
				timer = setTimeout(() => reject(new Error('the device did not answer the encryption offer')), this.#opts.handshakeTimeout ?? 10_000);
			});
			this.#sendPlain({ jsonrpc: '2.0', method: '_webacp/e2e/offer', params: offer.params });
			const session = await finishOffer(offer, await accepted, e2e.device, e2e.devicePub);
			if (attempt !== this.#handshakes || this.#closed) return; // a newer offer replaced this one
			this.#session = session;
			this.#release?.();
			this.#release = null;
			account?.onAccepted?.(withGrant);
			this.#opts.onStatus('online');
		} catch (error) {
			if (attempt === this.#handshakes) this.#end(CLOSE_E2E_FAILED, `End-to-end encryption failed: ${errorText(error)}`);
		} finally {
			clearTimeout(timer);
			done();
		}
	}

	/** Over: by `_webacp/closed` (the close event may never come, §2.4), the close event, or the page. */
	#end(code: number, reason: string) {
		if (this.#closed) return;
		this.#closed = true;
		for (const pending of this.#pending.values()) pending.reject(new RpcError(-32000, `Connection closed (${code}${reason ? `: ${reason}` : ''})`));
		this.#pending.clear();
		this.#accept = null;
		try {
			this.#ws.close(code === 1000 ? 1000 : undefined);
		} catch {
			// already closing
		}
		this.#opts.onStatus('closed', { code, reason });
	}

	async #receive(data: string) {
		if (this.#closed) return;
		let message: any;
		try {
			message = JSON.parse(data);
		} catch {
			return;
		}
		if (!isObject(message)) return;
		const params = message.params;
		switch (message.method) {
			case '_webacp/closed':
				this.#end(typeof params?.code === 'number' ? params.code : 1006, typeof params?.reason === 'string' ? params.reason : '');
				return;
			case '_webacp/status':
				if (params?.device === 'online') {
					if (this.#opts.e2e) void this.#handshake();
					else this.#opts.onStatus('online');
				} else if (params?.device === 'offline') {
					// Sends wait for the next handshake: the device may come back with new keys.
					if (this.#opts.e2e) {
						this.#handshakes++;
						this.#session = null;
						this.#hold();
					}
					this.#opts.onStatus('offline');
				}
				return;
			case '_webacp/e2e/accept':
				if (!this.#accept) return;
				this.#accept(params);
				await this.#handshaking;
				return;
			case '_webacp/e2e/refused': {
				if (!this.#opts.e2e) return;
				const reason = typeof params?.reason === 'string' ? params.reason.slice(0, 300) : '';
				const account = this.#opts.e2e.account;
				if (account) {
					// Offered without the grant (the device was thought to remember this key): once more, with it.
					if (!this.#offeredGrant && account.grant && !this.#grantRetry) {
						this.#grantRetry = true;
						void this.#handshake();
						return;
					}
					this.#end(CLOSE_ACCOUNT_REFUSED, reason);
					return;
				}
				this.#end(CLOSE_E2E_FAILED, `The device refused end-to-end encryption: ${reason}`);
				return;
			}
			case '_webacp/e2e': {
				if (!this.#session) return; // before the keys
				try {
					message = JSON.parse(await this.#session.open(params));
				} catch (error) {
					this.#end(CLOSE_E2E_FAILED, `End-to-end encryption failed: ${errorText(error)}`);
					return;
				}
				if (!isObject(message)) return;
				break;
			}
			default:
				// Encrypting: only the relay's own notices travel in plaintext;
				// anything else could have been written by the relay.
				if (this.#opts.e2e) return;
		}
		this.#dispatch(message);
	}

	async #dispatch(message: Record<string, any>) {
		const { id, method } = message;
		if (method === undefined) {
			if (!isId(id)) return;
			const error = isObject(message.error)
				? new RpcError(typeof message.error.code === 'number' ? message.error.code : -32603, String(message.error.message ?? 'error'), message.error.data)
				: undefined;
			const pending = this.#pending.get(id);
			if (!pending) {
				this.#opts.onStrayResponse?.(id, error ? { error } : { result: message.result });
				return;
			}
			this.#pending.delete(id);
			if (error) pending.reject(error);
			else pending.resolve(message.result);
			return;
		}
		if (typeof method !== 'string') return;
		if (id === undefined) {
			if (method === '_webacp/agent_exited') {
				// No request to the agent will be answered any more (§4).
				for (const pending of this.#pending.values()) pending.reject(new RpcError(-32002, 'The agent exited'));
				this.#pending.clear();
			} else if (method === '_webacp/message_dropped' && isId(message.params?.id)) {
				const pending = this.#pending.get(message.params.id);
				this.#pending.delete(message.params.id);
				pending?.reject(new RpcError(-32003, 'The answer was too large'));
			}
			try {
				this.#opts.onNotification(method, message.params);
			} catch {
				// a handler bug must not wedge the connection
			}
			return;
		}
		if (!isId(id)) return;
		try {
			const result = await this.#opts.onRequest(method, message.params, id);
			if (result !== NO_REPLY) this.#send({ jsonrpc: '2.0', id, result: result ?? null });
		} catch (error) {
			const code = error instanceof RpcError ? error.code : -32603;
			this.#send({ jsonrpc: '2.0', id, error: { code, message: errorText(error) } });
		}
	}
}
