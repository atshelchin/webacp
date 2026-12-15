// Live conversation lists shared by tabs of one app, one list per device.
// Each app checks incoming rows and merges them with its own durable store.
export type HistoryState<E> = { entries: E[]; forgotten: string[] };
export type IncomingHistory = { entries: unknown[]; forgotten: unknown[] };
type Listener<E> = (state: HistoryState<E>) => void;
type Channel = Pick<BroadcastChannel, 'onmessage' | 'postMessage' | 'close'>;

export abstract class HistoryChannel<E> {
	protected readonly cache = new Map<string, HistoryState<E>>();
	protected readonly listeners = new Map<string, Set<Listener<E>>>();
	readonly #prefix: string;
	readonly #self: string;
	#channel: Channel | null;
	#unlisten?: () => void;

	protected constructor(prefix: string, channel: Channel | null, sender = Math.random().toString(36).slice(2)) {
		this.#prefix = prefix;
		this.#self = sender;
		this.#channel = channel;
		if (channel) channel.onmessage = (event) => this.#onMessage(event.data);
	}

	historyKey = (device: string) => `${this.#prefix}history.${device}`;
	forgottenKey = (device: string) => `${this.#prefix}forgotten.${device}`;

	// The storage event never fires in the tab that wrote, so it only
	// brings in other tabs' changes. No echo back to them.
	protected listen(onStorage: (listener: (key: string | null) => void) => () => void) {
		const prefixes = [this.historyKey(''), this.forgottenKey('')];
		this.#unlisten = onStorage((key) => {
			for (const prefix of prefixes) {
				if (key?.startsWith(prefix)) this.receive(key.slice(prefix.length));
			}
		});
	}

	protected abstract initial(device: string): HistoryState<E>;
	protected abstract receive(device: string, incoming?: IncomingHistory): void;

	/** Listen to one device's list. Calls back immediately with the stored
	 * list, then asks live tabs for anything newer. Returns unsubscribe. */
	watch(key: string, cb: Listener<E>): () => void {
		const set = this.listeners.get(key) ?? new Set<Listener<E>>();
		this.listeners.set(key, set);
		set.add(cb);
		const state = this.initial(key);
		this.cache.set(key, state);
		cb(state);
		this.send(key);
		return () => {
			set.delete(cb);
			if (!set.size && this.listeners.get(key) === set) this.listeners.delete(key);
		};
	}

	protected send(key: string, state?: HistoryState<E>) {
		if (!this.#channel) return;
		const message = state
			? { kind: 'state', key, from: this.#self, entries: state.entries, forgotten: state.forgotten }
			: { kind: 'request', key, from: this.#self };
		// The demo's list is `$state`: its entries are proxies, which the
		// structured clone BroadcastChannel uses refuses. Send plain copies.
		this.#channel.postMessage(JSON.parse(JSON.stringify(message)));
	}

	#onMessage(data: unknown) {
		if (!data || typeof data !== 'object' || Array.isArray(data)) return;
		const { kind, key, from, entries, forgotten } = data as Record<string, unknown>;
		if (typeof key !== 'string' || from === this.#self) return;
		if (kind === 'request') {
			// A new tab asks for the current list: answer from the cache.
			const cached = this.cache.get(key);
			if (cached) this.send(key, cached);
		} else if (kind === 'state' && Array.isArray(entries) && Array.isArray(forgotten)) {
			// Not re-broadcast: an echo loop would keep every tab posting forever.
			this.receive(key, { entries, forgotten });
		}
	}

	close() {
		this.#unlisten?.();
		if (this.#channel) this.#channel.onmessage = null;
		this.#channel?.close();
		this.#channel = null;
	}
}
