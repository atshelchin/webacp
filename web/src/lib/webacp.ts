// A minimal webacp client: one WebSocket to the relay, JSON-RPC 2.0 both
// ways, optionally end-to-end encrypted. It is the demo's own code, written
// to be read next to docs/PROTOCOL.md; it is not a published SDK.

import { type Session, finish, makeOffer } from './e2e.ts';

export type DeviceStatus = 'connecting' | 'online' | 'offline' | 'closed';

export class RpcError extends Error {
	code: number;
	data?: unknown;
	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.code = code;
		this.data = data;
	}
}

/** Answers a request the device or the agent sends to the page. */
export type RequestHandler = (method: string, params: any, id: number | string) => Promise<unknown>;
export type NotificationHandler = (method: string, params: any) => void;

export interface ConnectOptions {
	/** The signed connection URL (pairing.ts `connectUrl`). */
	url: string;
	/** Encrypt end to end (docs/PROTOCOL.md §2.5). A page that came in as
	 * a wallet sign-in shows the owner's permission with its offer (§2.8). */
	e2e?: { signingKey: CryptoKey; device: string; devicePub: string; grant?: { message: string; signature: string }; label?: string };
	/** `closed` comes with the close code and reason when there is one. */
	onStatus: (status: DeviceStatus, detail?: { code: number; reason: string }) => void;
	onRequest: RequestHandler;
	onNotification: NotificationHandler;
}

/** The close code the page gives a refused encryption offer. */
export const REFUSED = 4006;

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

// Ids never repeat within a page load, nor (in practice) across loads: after
// `_webacp/resume`, answers to requests of an earlier connection may arrive.
let nextId = Date.now();

export class WebAcp {
	#ws: WebSocket;
	#closed = false;
	#pending = new Map<number, Pending>();
	#opts: ConnectOptions;
	#session: Session | null = null;
	/** Resolves when messages may be sent (keys agreed, if encrypting). */
	#ready: Promise<void> = Promise.resolve();
	#readyNow: (() => void) | null = null;
	#accept: ((params: { pub: string; sig: string }) => void) | null = null;
	#sendChain: Promise<unknown> = Promise.resolve();

	constructor(opts: ConnectOptions) {
		this.#opts = opts;
		if (opts.e2e) this.#hold();
		this.#ws = new WebSocket(opts.url);
		// Reported after the constructor returns, so the caller holds the
		// connection by the time its handler runs.
		queueMicrotask(() => opts.onStatus('connecting'));
		this.#ws.onmessage = (event) => this.#receive(String(event.data));
		this.#ws.onclose = (event) => this.#end(event.code, event.reason);
	}

	/** Whether messages are end-to-end encrypted right now. */
	get encrypted() {
		return this.#session !== null;
	}

	/** Send a request; resolves with `result`, rejects with an RpcError. */
	request<T = any>(method: string, params: unknown = {}): Promise<T> {
		const id = nextId++;
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			this.#send({ jsonrpc: '2.0', id, method, params });
		});
	}

	notify(method: string, params: unknown = {}) {
		this.#send({ jsonrpc: '2.0', method, params });
	}

	close() {
		this.#ws.close(1000, 'closed by the page');
	}

	#hold() {
		this.#ready = new Promise((resolve) => (this.#readyNow = resolve));
	}

	#send(message: unknown) {
		const text = JSON.stringify(message);
		// In order, after the keys (if any), each sealed in turn.
		this.#sendChain = this.#sendChain
			.then(() => this.#ready)
			.then(async () => {
				const frame = this.#session ? await this.#session.seal(text) : text;
				if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(frame);
			})
			.catch(() => {});
	}

	/** Agree on keys with the device (every time it comes online: it may
	 * have restarted). */
	async #handshake() {
		const e2e = this.#opts.e2e!;
		if (!this.#readyNow) this.#hold();
		this.#session = null;
		try {
			const offer = await makeOffer(e2e.signingKey, e2e.device);
			const accepted = new Promise<{ pub: string; sig: string }>((resolve, reject) => {
				this.#accept = resolve;
				setTimeout(() => reject(new Error('The device did not answer the encryption offer')), 10_000);
			});
			const params = e2e.grant ? { ...offer.params, grant: e2e.grant, label: e2e.label } : offer.params;
			this.#ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_webacp/e2e/offer', params }));
			this.#session = await finish(offer, await accepted, e2e.device, e2e.devicePub);
			this.#readyNow?.();
			this.#readyNow = null;
			this.#opts.onStatus('online');
		} catch (error) {
			this.#end(4005, `End-to-end encryption failed: ${error instanceof Error ? error.message : error}`);
		}
	}

	/** The connection is over: by the relay's `_webacp/closed` notice (which
	 * may arrive without a close event ever following), or the close event. */
	#end(code: number, reason: string) {
		if (this.#closed) return;
		this.#closed = true;
		for (const pending of this.#pending.values()) {
			pending.reject(new RpcError(-32000, `Connection closed (${code}${reason ? `: ${reason}` : ''})`));
		}
		this.#pending.clear();
		this.#opts.onStatus('closed', { code, reason });
		if (this.#ws.readyState === WebSocket.OPEN) this.#ws.close();
	}

	async #receive(data: string) {
		let message: any;
		try {
			message = JSON.parse(data);
		} catch {
			return;
		}
		switch (message.method) {
			case '_webacp/e2e': {
				if (!this.#session) return; // from before the keys: ignore
				try {
					message = JSON.parse(await this.#session.open(message.params));
				} catch (error) {
					this.#end(4005, `End-to-end encryption failed: ${error instanceof Error ? error.message : error}`);
					return;
				}
				break;
			}
			case '_webacp/e2e/accept':
				this.#accept?.(message.params);
				return;
			case '_webacp/e2e/refused':
				// The device would not take this page (for a sign-in: the permission did not check out).
				this.#end(REFUSED, message.params?.reason ?? 'The device refused this page');
				return;
			case '_webacp/closed':
				this.#end(message.params.code, message.params.reason);
				return;
			case '_webacp/status':
				if (message.params.device === 'online') {
					if (this.#opts.e2e) this.#handshake();
					else this.#opts.onStatus('online');
				} else {
					if (this.#opts.e2e && !this.#readyNow) this.#hold();
					this.#opts.onStatus('offline');
				}
				return;
		}
		this.#dispatch(message);
	}

	async #dispatch(message: any) {
		const { id, method } = message;

		// A response to one of our requests (or to one of an earlier
		// connection's, after a resume: ignored).
		if (method === undefined) {
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			if (message.error) pending.reject(new RpcError(message.error.code, message.error.message, message.error.data));
			else pending.resolve(message.result);
			return;
		}

		// A notification.
		if (id === undefined) {
			if (method === '_webacp/agent_exited') {
				for (const pending of this.#pending.values()) pending.reject(new RpcError(-32002, 'The agent exited'));
				this.#pending.clear();
			} else if (method === '_webacp/message_dropped' && message.params?.id !== undefined) {
				const pending = this.#pending.get(message.params.id);
				this.#pending.delete(message.params.id);
				pending?.reject(new RpcError(-32003, `The reply was too large (${message.params.bytes} bytes)`));
			}
			this.#opts.onNotification(method, message.params);
			return;
		}

		// A request from the agent or the device: always answer it.
		try {
			const result = await this.#opts.onRequest(method, message.params, id);
			this.#send({ jsonrpc: '2.0', id, result });
		} catch (error) {
			const code = error instanceof RpcError ? error.code : -32603;
			const text = error instanceof Error ? error.message : String(error);
			this.#send({ jsonrpc: '2.0', id, error: { code, message: text } });
		}
	}
}
