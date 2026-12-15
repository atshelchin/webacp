// The conversation list, per device, shared by every tab of the app: a write
// in one tab shows in the others without a reload. The PrefStore
// (localStorage) is the durable copy; a BroadcastChannel carries changes
// between live tabs, the `storage` event is the fallback. Every change goes
// through a common merge, subject to the list and tombstone limits.
import { historyEntries, isUserTitle, resolveHistoryEntry } from '../../../clients/ts/history.ts';
import { HistoryChannel, type HistoryState, type IncomingHistory } from '../../../clients/ts/history-sync.ts';
import type { BroadcastLike, HistoryEntry, PrefStore } from './types.ts';
import { isObject, readJson, readText, str, writeText } from './util.ts';

export type SyncState = HistoryState<HistoryEntry>;

export { cleanTitle, groupHistory, laterTitle, resolveHistoryEntry as resolveEntry } from '../../../clients/ts/history.ts';

/** A stored or broadcast entry, checked (other tabs are ours, but old pages wrote other shapes). */
export function cleanEntry(v: unknown): HistoryEntry | null {
	if (!isObject(v) || typeof v.sessionId !== 'string' || !v.sessionId || typeof v.updated !== 'number' || !Number.isFinite(v.updated)) return null;
	const e: HistoryEntry = {
		sessionId: str(v.sessionId, 200),
		agent: str(v.agent, 64),
		agentName: str(v.agentName, 120),
		cwd: str(v.cwd, 4096),
		title: str(v.title, 200),
		updated: v.updated,
	};
	if (typeof v.record === 'string') e.record = str(v.record, 300);
	if (Array.isArray(v.segments)) e.segments = v.segments.filter((s: unknown): s is string => typeof s === 'string').slice(0, 200);
	if (v.titleBy === 'agent' || v.titleBy === 'user') e.titleBy = v.titleBy;
	if (typeof v.titleAt === 'number' && Number.isFinite(v.titleAt)) e.titleAt = v.titleAt;
	if (typeof v.task === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v.task)) e.task = v.task;
	return e;
}

// GenUI has always kept the last 500 tombstones in lexical order.
export function mergeHistory(entries: unknown[], forgotten: unknown[]): SyncState {
	const gone = new Set(forgotten.filter((f): f is string => typeof f === 'string'));
	const kept = historyEntries(entries.map(cleanEntry), gone, { resolve: resolveHistoryEntry, keep: isUserTitle });
	return { entries: kept, forgotten: [...gone].sort().slice(-500) };
}

export interface HistorySyncOptions {
	prefs: PrefStore;
	/** Key prefix, e.g. `genui:app:chat.` → `…history.<device>` and `…forgotten.<device>`. */
	prefix: string;
	channel: BroadcastLike | null;
	onStorage(listener: (key: string | null) => void): () => void;
}

export class HistorySync extends HistoryChannel<HistoryEntry> {
	readonly #prefs: PrefStore;

	constructor(o: HistorySyncOptions) {
		super(o.prefix, o.channel);
		this.#prefs = o.prefs;
		this.listen((listener) => o.onStorage(listener));
	}

	/** A local change: merged with the stored state, written back if it changed, and broadcast. */
	publish(device: string, entries: HistoryEntry[], forgotten: string[] = []): SyncState {
		const local = this.initial(device);
		const cached = this.cache.get(device);
		const merged = mergeHistory([...local.entries, ...(cached?.entries ?? []), ...entries], [...local.forgotten, ...(cached?.forgotten ?? []), ...forgotten]);
		this.#write(device, merged);
		this.cache.set(device, merged);
		this.send(device, merged);
		this.#notify(device, merged);
		return merged;
	}

	/** The current state (cached, else stored). */
	state(device: string): SyncState {
		return this.cache.get(device) ?? this.initial(device);
	}

	protected initial(device: string): SyncState {
		const entries = readJson<unknown[]>(this.#prefs, this.historyKey(device), [], Array.isArray);
		const forgotten = readJson<unknown[]>(this.#prefs, this.forgottenKey(device), [], Array.isArray);
		return mergeHistory(entries, forgotten);
	}

	#write(device: string, state: SyncState) {
		const save = (key: string, json: string) => {
			if (readText(this.#prefs, key) !== json) writeText(this.#prefs, key, json);
		};
		save(this.historyKey(device), JSON.stringify(state.entries));
		save(this.forgottenKey(device), JSON.stringify(state.forgotten));
	}

	protected receive(device: string, incoming: IncomingHistory = this.initial(device)) {
		const cached = this.state(device);
		const merged = mergeHistory([...cached.entries, ...incoming.entries], [...cached.forgotten, ...incoming.forgotten]);
		this.#write(device, merged);
		this.cache.set(device, merged);
		this.#notify(device, merged);
	}

	protected override send(key: string, state?: SyncState) {
		try {
			super.send(key, state);
		} catch {
			// a closed channel
		}
	}

	#notify(device: string, state: SyncState) {
		for (const cb of [...(this.listeners.get(device) ?? [])]) {
			try {
				cb(state);
			} catch {
				// a listener's bug must not stop the others
			}
		}
	}
}

/** One line of at most 60 characters from a message (the first-prompt title). */
export const titleFrom = (text: string, max = 60) => text.replace(/\s+/g, ' ').trim().slice(0, max);
