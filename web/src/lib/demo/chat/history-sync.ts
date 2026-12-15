// The conversation list is shared by every tab of the same app: write in one
// tab, and the others show it without a reload. localStorage stays the
// durable store (old pages read it too); BroadcastChannel carries changes
// between live tabs, with the `storage` event as a fallback for browsers
// without it and for tabs that missed a broadcast. Concurrent writes
// merge per session, subject to the retention limits below.

import { historyEntries, type HistoryOptions, type SyncEntry } from '../../../../../clients/ts/history.ts';
import { loadJson, saveJson } from './util.ts';

const CHANNEL = 'webacp-history';
/** One id per page load: a tab never mistakes its own broadcast for a peer's. */
const self = Math.random().toString(36).slice(2);

export type { SyncEntry };
export type SyncState<E extends SyncEntry> = { entries: E[]; forgotten: string[] };

export type { Resolve, HistoryOptions } from '../../../../../clients/ts/history.ts';

type SyncOptions<E> = HistoryOptions<E> & { valid?: (entry: E) => boolean };

type Message<E extends SyncEntry> =
	| { kind: 'state'; key: string; from: string; entries: E[]; forgotten: string[] }
	| { kind: 'request'; key: string; from: string };

/** Per-session winners converge for a join resolver. The whole list is
 * bounded: an evicted entry cannot fill a later vacancy, and a forgotten
 * id only suppresses stale copies while its tombstone is retained. */
export function mergeHistory<E extends SyncEntry>(entries: E[], forgotten: string[], options: HistoryOptions<E> = {}): SyncState<E> {
	// Keep the last occurrence. A peer's older cache must not rotate an
	// evicted id back into a full list on every storage event.
	const gone = new Set(forgotten.slice().reverse());
	const kept = historyEntries(entries, gone, options);
	return { entries: kept, forgotten: [...gone].slice(0, 500).reverse() };
}

export class HistorySync<E extends SyncEntry = SyncEntry> {
	#cache = new Map<string, SyncState<E>>();
	#listeners = new Map<string, Set<(state: SyncState<E>) => void>>();
	#bc: BroadcastChannel | null = null;
	#options: SyncOptions<E>;
	readonly #events = new AbortController();

	constructor(options: SyncOptions<E> = {}) {
		this.#options = options;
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
					this.#notify(key, this.#merge(key));
				}
			}, { signal: this.#events.signal });
		}
	}

	close() {
		this.#events.abort();
		this.#bc?.close();
		this.#bc = null;
		this.#listeners.clear();
		this.#cache.clear();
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
		const state = this.#cache.has(key) ? this.#merge(key) : this.read(key);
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
		const merged = this.#merge(key, { entries, forgotten });
		this.#post({ kind: 'state', key, from: self, ...merged });
		return merged;
	}

	#merge(key: string, incoming?: SyncState<E>) {
		const local = this.read(key);
		const cached = this.#cache.get(key);
		const merged = mergeHistory(
			[...local.entries, ...(cached?.entries ?? []), ...(incoming?.entries ?? [])],
			[...(cached?.forgotten ?? []), ...local.forgotten, ...(incoming?.forgotten ?? [])],
			this.#options
		);
		saveJson(`webacp.history.${key}`, merged.entries);
		saveJson(`webacp.forgotten.${key}`, merged.forgotten);
		this.#cache.set(key, merged);
		return merged;
	}

	read(key: string): SyncState<E> {
		return this.#checked(loadJson<E[]>(`webacp.history.${key}`, []), loadJson<string[]>(`webacp.forgotten.${key}`, []));
	}

	// Older tabs can still broadcast the same bad rows that were on disk.
	#checked(entries: E[], forgotten: string[]): SyncState<E> {
		return {
			entries: entries.filter((e) =>
				typeof e?.sessionId === 'string' && Number.isFinite(e.updated) &&
				(e.segments === undefined || (Array.isArray(e.segments) && e.segments.every((id) => typeof id === 'string'))) &&
				(!this.#options.valid || this.#options.valid(e))),
			forgotten: forgotten.filter((id) => typeof id === 'string')
		};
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
		if (typeof message?.key !== 'string' || message.from === self) return;
		if (message.kind === 'request') {
			// A new tab asked for the current list: answer from our cache.
			const cached = this.#cache.get(message.key);
			if (cached) this.#post({ kind: 'state', key: message.key, from: self, entries: cached.entries, forgotten: cached.forgotten });
			return;
		}
		// Never echo a peer's broadcast.
		if (message.kind !== 'state' || !Array.isArray(message.entries) || !Array.isArray(message.forgotten)) return;
		this.#notify(message.key, this.#merge(message.key, this.#checked(message.entries, message.forgotten)));
	}
}
