// The conversation list, per device, shared by every tab of the app: a write
// in one tab shows in the others without a reload. The PrefStore
// (localStorage) is the durable copy; a BroadcastChannel carries changes
// between live tabs, the `storage` event is the fallback. Every change goes
// through one deterministic merge, so two tabs writing at once converge.
import type { BroadcastLike, HistoryEntry, HistoryGroup, PrefStore } from './types.ts';
import type { ChatStrings } from './strings.ts';
import { isObject, readJson, str, writeJson } from './util.ts';

export type SyncState = { entries: HistoryEntry[]; forgotten: string[] };

const MAX = 100;
/** The person's own titles are kept a little past MAX. */
const MAX_KEPT = 120;
const MAX_FORGOTTEN = 500;

/** The title's claim as a total order: the person's title beats an agent's,
 * which beats the first-prompt one; within a rank the newer wins, then the
 * text (a deterministic tiebreak). The max keeps the person's title whichever
 * order two tabs merge in. */
const titleRank = (e: HistoryEntry) => (e.titleBy === 'user' ? 2 : e.titleBy === 'agent' ? 1 : 0);
export function laterTitle(a: HistoryEntry, b: HistoryEntry): HistoryEntry {
	if (titleRank(a) !== titleRank(b)) return titleRank(a) > titleRank(b) ? a : b;
	if ((a.titleAt ?? 0) !== (b.titleAt ?? 0)) return (a.titleAt ?? 0) > (b.titleAt ?? 0) ? a : b;
	return a.title >= b.title ? a : b;
}

const tie = (e: HistoryEntry) => JSON.stringify(e);

/** Two states of one conversation, field by field: the newer state for the rest,
 * the stronger claim for the title. Commutative, associative and idempotent. */
export function resolveEntry(a: HistoryEntry, b: HistoryEntry): HistoryEntry {
	const newer = b.updated > a.updated || (b.updated === a.updated && tie(b) > tie(a)) ? b : a;
	const titled = laterTitle(a, b);
	const out: HistoryEntry = { ...newer, title: titled.title };
	delete out.titleBy;
	delete out.titleAt;
	if (titled.titleBy) out.titleBy = titled.titleBy;
	if (titled.titleAt !== undefined) out.titleAt = titled.titleAt;
	return out;
}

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

/** The merge: the same changes in any order, any number of times, give the same list.
 * Forgetting is a tombstone, so a peer's older list cannot bring an entry back. */
export function mergeHistory(entries: unknown[], forgotten: unknown[]): SyncState {
	const gone = new Set(forgotten.filter((f): f is string => typeof f === 'string'));
	const byId = new Map<string, HistoryEntry>();
	for (const raw of entries) {
		const e = cleanEntry(raw);
		if (!e || gone.has(e.sessionId)) continue;
		const prev = byId.get(e.sessionId);
		byId.set(e.sessionId, prev ? resolveEntry(prev, e) : e);
	}
	// A conversation continued with another agent lists its earlier sessions as
	// segments: those earlier entries leave the list (a function of the whole
	// union, so the merge stays order-independent).
	const earlier = new Set<string>();
	for (const e of byId.values()) for (const s of e.segments ?? []) if (s !== e.sessionId) earlier.add(s);
	// A total order (the session id breaks ties), so the cut below is the same everywhere.
	const order = (a: HistoryEntry, b: HistoryEntry) => b.updated - a.updated || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);
	const sorted = [...byId.values()].filter((e) => !earlier.has(e.sessionId)).sort(order);
	const kept = sorted.slice(0, MAX);
	for (const e of sorted.slice(MAX)) if (kept.length < MAX_KEPT && e.titleBy === 'user') kept.push(e);
	return { entries: kept.sort(order), forgotten: [...gone].sort().slice(-MAX_FORGOTTEN) };
}

type Message = { kind: 'state'; key: string; from: string; entries: unknown[]; forgotten: unknown[] } | { kind: 'request'; key: string; from: string };

export interface HistorySyncOptions {
	prefs: PrefStore;
	/** Key prefix, e.g. `genui:app:chat.` → `…history.<device>` and `…forgotten.<device>`. */
	prefix: string;
	channel: BroadcastLike | null;
	onStorage(listener: (key: string | null) => void): () => void;
}

export class HistorySync {
	#cache = new Map<string, SyncState>();
	#listeners = new Map<string, Set<(state: SyncState) => void>>();
	#self = Math.random().toString(36).slice(2);
	#o: HistorySyncOptions;
	#unlisten: () => void;

	constructor(o: HistorySyncOptions) {
		this.#o = o;
		if (o.channel) o.channel.onmessage = (event) => this.#onMessage(event.data);
		// The storage event never fires in the tab that wrote: only other tabs' changes.
		this.#unlisten = o.onStorage((key) => {
			for (const kind of ['history.', 'forgotten.']) {
				const prefix = this.#o.prefix + kind;
				if (!key?.startsWith(prefix)) continue;
				this.#absorb(key.slice(prefix.length), this.#read(key.slice(prefix.length)));
			}
		});
	}

	historyKey = (device: string) => `${this.#o.prefix}history.${device}`;
	forgottenKey = (device: string) => `${this.#o.prefix}forgotten.${device}`;

	/** Listen to one device's list: called at once with the stored list, then on every change. */
	watch(device: string, cb: (state: SyncState) => void): () => void {
		let set = this.#listeners.get(device);
		if (!set) this.#listeners.set(device, (set = new Set()));
		set.add(cb);
		const state = this.#read(device);
		this.#cache.set(device, state);
		cb(state);
		this.#post({ kind: 'request', key: device, from: this.#self });
		return () => {
			set!.delete(cb);
			if (!set!.size) this.#listeners.delete(device);
		};
	}

	/** A local change: merged with the stored state, written back if it changed, and broadcast. */
	publish(device: string, entries: HistoryEntry[], forgotten: string[] = []): SyncState {
		const local = this.#read(device);
		const cached = this.#cache.get(device);
		const merged = mergeHistory([...local.entries, ...(cached?.entries ?? []), ...entries], [...local.forgotten, ...(cached?.forgotten ?? []), ...forgotten]);
		this.#write(device, merged);
		this.#cache.set(device, merged);
		this.#post({ kind: 'state', key: device, from: this.#self, entries: merged.entries, forgotten: merged.forgotten });
		this.#notify(device, merged);
		return merged;
	}

	/** The current state (cached, else stored). */
	state(device: string): SyncState {
		return this.#cache.get(device) ?? this.#read(device);
	}

	close() {
		this.#unlisten();
		if (this.#o.channel) this.#o.channel.onmessage = null;
		this.#o.channel?.close();
	}

	#read(device: string): SyncState {
		const entries = readJson<unknown[]>(this.#o.prefs, this.historyKey(device), [], Array.isArray);
		const forgotten = readJson<unknown[]>(this.#o.prefs, this.forgottenKey(device), [], Array.isArray);
		return mergeHistory(entries, forgotten);
	}

	#write(device: string, state: SyncState) {
		const entries = JSON.stringify(state.entries);
		const forgotten = JSON.stringify(state.forgotten);
		if (this.#o.prefs.getItem(this.historyKey(device)) !== entries) writeJson(this.#o.prefs, this.historyKey(device), state.entries);
		if (this.#o.prefs.getItem(this.forgottenKey(device)) !== forgotten) writeJson(this.#o.prefs, this.forgottenKey(device), state.forgotten);
	}

	#absorb(device: string, incoming: { entries: unknown[]; forgotten: unknown[] }) {
		const cached = this.#cache.get(device) ?? this.#read(device);
		const merged = mergeHistory([...cached.entries, ...incoming.entries], [...cached.forgotten, ...incoming.forgotten]);
		this.#write(device, merged);
		this.#cache.set(device, merged);
		this.#notify(device, merged);
	}

	#post(message: Message) {
		try {
			this.#o.channel?.postMessage(JSON.parse(JSON.stringify(message)));
		} catch {
			// a closed channel
		}
	}

	#notify(device: string, state: SyncState) {
		for (const cb of [...(this.#listeners.get(device) ?? [])]) {
			try {
				cb(state);
			} catch {
				// a listener's bug must not stop the others
			}
		}
	}

	#onMessage(data: unknown) {
		if (!isObject(data) || data.from === this.#self || typeof data.key !== 'string') return;
		const message = data as Message;
		if (message.kind === 'request') {
			// A new tab asks for the current list: answer from the cache.
			const cached = this.#cache.get(message.key);
			if (cached) this.#post({ kind: 'state', key: message.key, from: this.#self, entries: cached.entries, forgotten: cached.forgotten });
			return;
		}
		if (message.kind !== 'state' || !Array.isArray(message.entries) || !Array.isArray(message.forgotten)) return;
		// Not re-broadcast: an echo loop would keep every tab posting forever.
		this.#absorb(message.key, message);
	}
}

/** Today / Previous 7 days / Older, by `updated`, in local time. */
export function groupHistory(entries: HistoryEntry[], now: number, s: Pick<ChatStrings, 'today' | 'week' | 'older'>): HistoryGroup[] {
	const startOfDay = new Date(now).setHours(0, 0, 0, 0);
	const week = startOfDay - 6 * 86_400_000;
	const groups: HistoryGroup[] = [
		{ key: 'today', label: s.today, entries: [] },
		{ key: 'week', label: s.week, entries: [] },
		{ key: 'older', label: s.older, entries: [] },
	];
	for (const h of entries) groups[h.updated >= startOfDay ? 0 : h.updated >= week ? 1 : 2].entries.push(h);
	return groups.filter((g) => g.entries.length);
}

/** One line of at most 60 characters from a message (the first-prompt title). */
export const titleFrom = (text: string, max = 60) => text.replace(/\s+/g, ' ').trim().slice(0, max);

/** A title the agent or the person gave: one line, no control characters, ≤ 80 chars. */
export const cleanTitle = (value: unknown) =>
	String(value ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80);
