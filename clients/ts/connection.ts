// One connection to a device: a WebSocket to the relay, JSON-RPC 2.0 both
// ways (docs/PROTOCOL.md §2.3, §3), end-to-end encrypted after the offer the
// page signs (§2.5). Written to be read next to the protocol; it is the
// apps' shared code, not a published SDK.

import type { AccountGrant } from './accounts.ts';
import { finishOffer, makeOffer, type E2eSession } from './e2e.ts';
import { CLOSE_ACCOUNT_REFUSED, CLOSE_E2E_FAILED, MAX_MESSAGE, NO_REPLY, RpcError, type RpcId, errorText } from './rpc.ts';

export type ConnectionStatus = 'online' | 'offline' | 'closed';

/** What the connection needs of a WebSocket: a browser's, or a stand-in (tests, programs). */
export type WebSocketLike = Pick<WebSocket, 'readyState' | 'send' | 'close'> & {
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number; reason: string }) => void) | null;
};
export type WebSocketFactory = (url: string) => WebSocketLike;

export interface ConnectionOptions {
	/** The signed connection URL (pairing.ts `connectUrl`). */
	url: string;
	/** End-to-end encryption (§2.5), which every device requires of every page: the page's
	 * signing key and the device's key, checked against its id. `account`: a page that came in as
	 * the computer's owner shows the owner's permission in its offer (§2.8); `send: false` leaves
	 * it out while the device is believed to remember this key (offered again, once, if the
	 * device refuses). */
	e2e: { signingKey: CryptoKey; device: string; devicePub: string; account?: { grant: AccountGrant | null; label: string; send: boolean; onAccepted?(withGrant: boolean): void } };
	socket?: WebSocketFactory;
	/** How long the device has to answer an encryption offer; then the connection is lost (1006), to be tried again. */
	handshakeTimeout?: number;
	/** `online` comes after the handshake when encrypting; `closed` with the close code and reason. */
	onStatus(status: ConnectionStatus, detail?: { code: number; reason: string }): void;
	/** A request from the agent or the device; resolve with the result, or throw (an RpcError keeps its code). */
	onRequest(method: string, params: unknown, id: RpcId): Promise<unknown>;
	onNotification(method: string, params: unknown): void;
	/** A response to a request this connection did not send (an earlier connection's, after a resume, §3.7). */
	onStrayResponse?(id: RpcId, outcome: { result?: unknown; error?: RpcError }): void;
}

// Ids never repeat within a page load, nor (in practice) across loads: after
// `_webacp/resume`, answers to requests of an earlier connection may arrive (§3.7).
let nextId = Date.now();
const utf8 = new TextEncoder();

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (id: unknown): id is RpcId => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

export class WebAcpConnection {
	#ws: WebSocketLike;
	#opts: ConnectionOptions;
	#closed = false;
	/** The socket is closed; what had arrived is still being read. Nothing more can be sent. */
	#closing = false;
	#pending = new Map<RpcId, Pending>();
	/** The keys messages are sealed with: none while a handshake is due (sends wait for it). */
	#session: E2eSession | null = null;
	/** The keys messages are opened with: the last agreed ones, until a new accept replaces them. The
	 * device may still send frames sealed with them after a short drop (it queued them meanwhile, §2.3):
	 * they come before its answer to the new offer, and are still the device's. */
	#recvSession: E2eSession | null = null;
	/** Resolves when messages may be sent (keys agreed, if encrypting). */
	#ready: Promise<void> = Promise.resolve();
	#release: (() => void) | null = null;
	#accept: ((params: unknown) => Promise<void>) | null = null;
	#handshakes = 0;
	/** The current offer carries the owner's grant; a refused offer without it is retried once with it. */
	#offeredGrant = false;
	#grantRetry = false;
	/** Settles when the current handshake does: frames after the accept wait for the keys. */
	#handshaking: Promise<void> = Promise.resolve();
	#sendChain: Promise<unknown> = Promise.resolve();
	#recvChain: Promise<unknown> = Promise.resolve();

	constructor(opts: ConnectionOptions) {
		if (!opts.e2e) throw new Error("Every connection is encrypted end to end: the computer's key is needed (pair it again)");
		this.#opts = opts;
		this.#hold();
		this.#ws = (opts.socket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike))(opts.url);
		this.#ws.onmessage = (event) => {
			if (typeof event.data !== 'string') return;
			const data = event.data;
			// Handled one at a time: e2e frames must be opened in order.
			this.#recvChain = this.#recvChain.then(() => this.#receive(data)).catch(() => {});
		};
		// In order too: opening a frame takes a moment, and what had arrived comes only once (after a drop
		// the device sends again only what it had not sent yet, §3.7).
		this.#ws.onclose = (event) => {
			this.#closing = true;
			this.#recvChain = this.#recvChain.then(() => this.#end(event.code, event.reason));
		};
	}

	/** Whether messages are end-to-end encrypted right now. */
	get encrypted() {
		return this.#session !== null;
	}

	get closed() {
		return this.#closed;
	}

	/** Send a request; resolves with `result`, rejects with an RpcError. `sent`: called with the
	 * request's id as it goes out (a prompt the device queues names it, §3.13). */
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

	/** Over, by the page: `closed` (code 1000) is reported before this returns. */
	close() {
		this.#end(1000, 'closed by the page');
	}

	#hold() {
		if (!this.#release) this.#ready = new Promise((resolve) => (this.#release = resolve));
	}

	#send(message: unknown, onError?: (error: Error) => void) {
		let text: string;
		try {
			text = JSON.stringify(message);
			// UTF-8 takes at most three bytes per UTF-16 unit. Avoid allocating
			// a second buffer for the common case.
			if (text.length > MAX_MESSAGE || (text.length > MAX_MESSAGE / 3 && utf8.encode(text).length > MAX_MESSAGE)) {
				throw new RpcError(-32600, 'The message is too large to send');
			}
		} catch (error) {
			if (onError) onError(error instanceof Error ? error : new Error(errorText(error)));
			else this.#end(1009, 'Cannot encode an outgoing message');
			return;
		}
		// In order, after the keys, each sealed in turn; never in the clear. Keys replaced while
		// sealing (the device came back): sealed again with the new ones.
		this.#sendChain = this.#sendChain
			.then(async () => {
				for (;;) {
					await this.#ready;
					if (this.#closed || this.#closing) return; // the end rejects what waits for an answer
					const session = this.#session;
					if (!session) {
						if (!this.#release) return; // no keys and none coming
						continue;
					}
					const frame = await session.seal(text);
					if (this.#session !== session) continue;
					if (this.#closed || this.#closing) return;
					if (this.#ws.readyState !== 1) throw new Error('Socket is not open');
					this.#ws.send(frame);
					return;
				}
			})
			// A failed seal or write may have consumed a nonce. Never reuse it
			// or continue after a gap. Reject all pending RPCs on this socket.
			.catch(() => this.#end(1006, 'Could not send the encrypted message'));
	}

	/** The handshake's own messages: plaintext, never held back (§2.5). */
	#sendPlain(message: unknown) {
		if (!this.#closed && this.#ws.readyState === 1) this.#ws.send(JSON.stringify(message));
	}

	/** Agree on keys, every time the device comes online (it may have restarted). */
	async #handshake() {
		const e2e = this.#opts.e2e!;
		const attempt = ++this.#handshakes;
		this.#accept = null;
		this.#hold();
		this.#session = null;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let late = false;
		let done = () => {};
		const handshaking = new Promise<void>((resolve) => (done = resolve));
		this.#handshaking = handshaking;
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
					return handshaking;
				};
				timer = setTimeout(() => {
					late = true;
					reject(new Error('the device did not answer the encryption offer'));
				}, this.#opts.handshakeTimeout ?? 10_000);
			});
			this.#sendPlain({ jsonrpc: '2.0', method: '_webacp/e2e/offer', params: offer.params });
			const session = await finishOffer(offer, await accepted, e2e.device, e2e.devicePub);
			if (attempt !== this.#handshakes || this.#closed) return; // a newer offer replaced this one
			this.#session = session;
			this.#recvSession = session;
			this.#release?.();
			this.#release = null;
			account?.onAccepted?.(withGrant);
			this.#opts.onStatus('online');
		} catch (error) {
			// No answer yet is no wrong answer: webacp is at the relay before it can serve (it reads the login shell's
			// environment first, seconds on a busy computer). A lost connection then, to try again; never plaintext.
			if (attempt === this.#handshakes) this.#end(late ? 1006 : CLOSE_E2E_FAILED, late ? errorText(error) : `End-to-end encryption failed: ${errorText(error)}`);
		} finally {
			clearTimeout(timer);
			done();
		}
	}

	/** Over: by `_webacp/closed` (the close event may come late or never, §2.4), the close event, or the page. */
	#end(code: number, reason: string) {
		if (this.#closed) return;
		this.#closed = true;
		this.#release?.();
		this.#release = null;
		this.#session = this.#recvSession = null;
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
					void this.#handshake();
				} else if (params?.device === 'offline') {
					// Sends wait for the next handshake: the device may come back with new keys.
					this.#handshakes++;
					this.#accept = null;
					this.#session = null;
					this.#hold();
					this.#opts.onStatus('offline');
				}
				return;
			case '_webacp/e2e/accept': {
				if (!this.#accept) return;
				const finishing = this.#accept(params);
				await finishing;
				return;
			}
			case '_webacp/e2e/refused': {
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
				// Never fall back to plaintext (§2.5).
				this.#end(CLOSE_E2E_FAILED, `The device refused end-to-end encryption: ${reason}`);
				return;
			}
			case '_webacp/e2e': {
				if (!this.#recvSession) return; // from before any keys: ignore
				try {
					message = JSON.parse(await this.#recvSession.open(params));
				} catch (error) {
					this.#end(CLOSE_E2E_FAILED, `End-to-end encryption failed: ${errorText(error)}`);
					return;
				}
				if (!isObject(message)) return;
				break;
			}
			default:
				// Only the relay's own notices travel in plaintext; anything
				// else could have been written by the relay.
				return;
		}
		this.#dispatch(message);
	}

	async #dispatch(message: Record<string, any>) {
		const { id, method } = message;

		// A response to one of our requests (or to one of an earlier connection's, after a resume).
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

		// A notification.
		if (id === undefined) {
			if (method === '_webacp/agent_exited') {
				// No request to the agent will be answered any more (§4).
				for (const pending of this.#pending.values()) pending.reject(new RpcError(-32002, 'The agent exited'));
				this.#pending.clear();
			} else if (method === '_webacp/message_dropped' && isId(message.params?.id)) {
				const pending = this.#pending.get(message.params.id);
				this.#pending.delete(message.params.id);
				const bytes = typeof message.params.bytes === 'number' ? ` (${message.params.bytes} bytes)` : '';
				pending?.reject(new RpcError(-32003, `The answer was too large${bytes}`));
			}
			try {
				this.#opts.onNotification(method, message.params);
			} catch {
				// a handler bug must not wedge the connection
			}
			return;
		}

		// A request from the agent or the device: always answered (null when the handler gave nothing).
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
