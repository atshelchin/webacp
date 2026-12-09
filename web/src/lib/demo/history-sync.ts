// The conversation list is shared by every tab of the same app: write in one
// tab, and the others show it without a reload. localStorage stays the
// durable store (old pages read it too); BroadcastChannel carries changes
// between live tabs, with the `storage` event as a fallback for browsers
// without it and for tabs that missed a broadcast. All changes go through
// one deterministic merge, so two tabs writing at the same instant end up
// with the same list.

const CHANNEL = 'webacp-history';
/** One id per page load: a tab never mistakes its own broadcast for a peer's. */
const self = Math.random().toString(36).slice(2);

/** Only what the merge needs; the full entry is carried through unchanged. */
export type SyncEntry = { sessionId: string; updated: number };
export type SyncState<E extends SyncEntry> = { entries: E[]; forgotten: string[] };

type Message<E extends SyncEntry> =
	| { kind: 'state'; key: string; from: string; entries: E[]; forgotten: string[] }
	| { kind: 'request'; key: string; from: string };

const read = <T>(key: string, fallback: T): T => {
	try {
		return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
	} catch {
		return fallback;
	}
};

/** The merge is commutative, associative and idempotent: whichever order
 * two tabs apply the same changes in, they converge. `updated` decides the
 * winner for one session; the JSON tiebreak decides same-millisecond writes.
 * Forgetting a conversation is a tombstone, so a peer's older list cannot
 * bring it back (the device's recorded list is filtered by it too). */
export function mergeHistory<E extends SyncEntry>(entries: E[], forgotten: string[]): SyncState<E> {
	const gone = new Set(forgotten);
	const byId = new Map<string, E>();
	const tie = (e: E) => JSON.stringify(e);
	for (const e of entries) {
		if (gone.has(e.sessionId)) continue;
		const prev = byId.get(e.sessionId);
		if (!prev || e.updated > prev.updated || (e.updated === prev.updated && tie(e) > tie(prev))) byId.set(e.sessionId, e);
	}
	return {
		entries: [...byId.values()].sort((a, b) => b.updated - a.updated).slice(0, 100),
		forgotten: [...gone].slice(-500)
	};
}

export class HistorySync<E extends SyncEntry = SyncEntry> {
	#cache = new Map<string, SyncState<E>>();
	#listeners = new Map<string, Set<(state: SyncState<E>) => void>>();
	#bc: BroadcastChannel | null = null;

	constructor() {
		if (typeof BroadcastChannel !== 'undefined') {
			this.#bc = new BroadcastChannel(CHANNEL);
			this.#bc.onmessage = (event: MessageEvent<Message<E>>) => this.#onMessage(event.data);
		}
		// The storage event never fires in the tab that wrote, so it only
		// brings in other tabs' changes; no echo back to them.
		if (typeof window !== 'undefined') {
			window.addEventListener('storage', (event) => {
				for (const prefix of ['webacp.history.', 'webacp.forgotten.']) {
					if (!event.key?.startsWith(prefix)) continue;
					const key = event.key.slice(prefix.length);
					const local = this.#read(key);
					const cached = this.#cache.get(key) ?? local;
					const merged = mergeHistory<E>([...cached.entries, ...local.entries], [...cached.forgotten, ...local.forgotten]);
					this.#writeIfChanged(key, merged);
					this.#cache.set(key, merged);
					this.#notify(key, merged);
				}
			});
		}
	}

	/** Listen to one device's list. Calls back immediately with what is in
	 * localStorage, then asks live tabs for anything newer. Returns unsubscribe. */
	watch(key: string, cb: (state: SyncState<E>) => void): () => void {
		let set = this.#listeners.get(key);
		if (!set) {
			set = new Set();
			this.#listeners.set(key, set);
		}
		set.add(cb);
		const state = this.#read(key);
		this.#cache.set(key, state);
		cb(state);
		this.#post({ kind: 'request', key, from: self });
		return () => {
			set!.delete(cb);
			if (!set!.size) this.#listeners.delete(key);
		};
	}

	/** Publish a local change: merge with the durable state and any peer's
	 * pending state, write back only if it changed, and tell the other tabs. */
	publish(key: string, entries: E[], forgotten: string[]): SyncState<E> {
		const local = this.#read(key);
		const merged = mergeHistory<E>([...local.entries, ...entries], [...local.forgotten, ...forgotten]);
		this.#writeIfChanged(key, merged);
		this.#cache.set(key, merged);
		this.#post({ kind: 'state', key, from: self, entries: merged.entries, forgotten: merged.forgotten });
		return merged;
	}

	#read(key: string): SyncState<E> {
		return { entries: read<E[]>(`webacp.history.${key}`, []), forgotten: read<string[]>(`webacp.forgotten.${key}`, []) };
	}

	#writeIfChanged(key: string, state: SyncState<E>) {
		const entries = JSON.stringify(state.entries);
		const forgotten = JSON.stringify(state.forgotten);
		if (localStorage.getItem(`webacp.history.${key}`) !== entries) localStorage.setItem(`webacp.history.${key}`, entries);
		if (localStorage.getItem(`webacp.forgotten.${key}`) !== forgotten) localStorage.setItem(`webacp.forgotten.${key}`, forgotten);
	}

	#post(message: Message<E>) {
		if (!this.#bc) return;
		// The page's list is `$state`: its entries are proxies, which the
		// structured clone BroadcastChannel uses refuses. Send plain copies.
		this.#bc.postMessage(JSON.parse(JSON.stringify(message)) as Message<E>);
	}

	#notify(key: string, state: SyncState<E>) {
		for (const cb of this.#listeners.get(key) ?? []) cb(state);
	}

	#onMessage(message: Message<E>) {
		if (message.from === self) return;
		if (message.kind === 'request') {
			// A new tab asked for the current list: answer from our cache.
			const cached = this.#cache.get(message.key);
			if (cached) this.#post({ kind: 'state', key: message.key, from: self, entries: cached.entries, forgotten: cached.forgotten });
			return;
		}
		const cached = this.#cache.get(message.key) ?? this.#read(message.key);
		const merged = mergeHistory<E>([...cached.entries, ...message.entries], [...cached.forgotten, ...message.forgotten]);
		this.#writeIfChanged(message.key, merged);
		this.#cache.set(message.key, merged);
		// Do not re-broadcast: peers already have this state, and an echo
		// loop would keep every tab posting forever.
		this.#notify(message.key, merged);
	}
}
