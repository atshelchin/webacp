// The conversation list is shared by every tab of the same app: write in one
// tab, and the others show it without a reload. localStorage stays the
// durable store (old pages read it too); BroadcastChannel carries changes
// between live tabs, with the `storage` event as a fallback for browsers
// without it and for tabs that missed a broadcast. Concurrent writes
// merge per session, subject to the retention limits below.

import { historyEntries, type HistoryOptions, type SyncEntry } from '../../../../../clients/ts/history.ts';
import { HistoryChannel, type HistoryState, type IncomingHistory } from '../../../../../clients/ts/history-sync.ts';
import { loadJson, saveJson } from './util.ts';

const CHANNEL = 'webacp-history';
/** One id per page load: a tab never mistakes its own broadcast for a peer's. */
const self = Math.random().toString(36).slice(2);

export type { SyncEntry };
export type SyncState<E extends SyncEntry> = HistoryState<E>;

export type { Resolve, HistoryOptions } from '../../../../../clients/ts/history.ts';

type SyncOptions<E> = HistoryOptions<E> & { valid?: (entry: E) => boolean };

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

export class HistorySync<E extends SyncEntry = SyncEntry> extends HistoryChannel<E> {
	#options: SyncOptions<E>;

	constructor(options: SyncOptions<E> = {}) {
		super('webacp.', typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL), self);
		this.#options = options;
		if (typeof window !== 'undefined') {
			this.listen((listener) => {
				const events = new AbortController();
				window.addEventListener('storage', (event) => listener(event.key), { signal: events.signal });
				return () => events.abort();
			});
		}
	}

	override close() {
		super.close();
		this.listeners.clear();
		this.cache.clear();
	}

	protected initial(key: string) {
		return this.cache.has(key) ? this.#merge(key) : this.read(key);
	}

	protected receive(key: string, incoming?: IncomingHistory) {
		const state = this.#merge(key, incoming && this.#checked(incoming.entries, incoming.forgotten));
		for (const cb of this.listeners.get(key) ?? []) cb(state);
	}

	/** Publish a local change: merge with the durable state and any peer's
	 * pending state, write back only if it changed, and tell the other tabs. */
	publish(key: string, entries: E[], forgotten: string[]): SyncState<E> {
		const merged = this.#merge(key, { entries, forgotten });
		this.send(key, merged);
		return merged;
	}

	#merge(key: string, incoming?: SyncState<E>) {
		const local = this.read(key);
		const cached = this.cache.get(key);
		const merged = mergeHistory(
			[...local.entries, ...(cached?.entries ?? []), ...(incoming?.entries ?? [])],
			[...(cached?.forgotten ?? []), ...local.forgotten, ...(incoming?.forgotten ?? [])],
			this.#options
		);
		saveJson(this.historyKey(key), merged.entries);
		saveJson(this.forgottenKey(key), merged.forgotten);
		this.cache.set(key, merged);
		return merged;
	}

	read(key: string): SyncState<E> {
		return this.#checked(loadJson<E[]>(this.historyKey(key), []), loadJson<string[]>(this.forgottenKey(key), []));
	}

	// Older tabs can still broadcast the same bad rows that were on disk.
	#checked(entries: unknown[], forgotten: unknown[]): SyncState<E> {
		return {
			entries: (entries as E[]).filter((e) =>
				typeof e?.sessionId === 'string' && Number.isFinite(e.updated) &&
				(e.segments === undefined || (Array.isArray(e.segments) && e.segments.every((id) => typeof id === 'string'))) &&
				(!this.#options.valid || this.#options.valid(e))),
			forgotten: forgotten.filter((id) => typeof id === 'string')
		};
	}
}
