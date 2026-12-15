// The demo and GenUI share title precedence, session grouping and list limits.
// Each app validates its storage format and retains its own deletion order.
export interface HistoryEntry {
	sessionId: string;
	agent: string;
	agentName: string;
	cwd: string;
	title: string;
	/** ms since the epoch. */
	updated: number;
	/** The device's record file of it (`.webacp/conversations/`). */
	record?: string;
	/** Its segments' session ids, oldest first (conversations continued with another agent). */
	segments?: string[];
	/** Who set the title: absent = first prompt / device record; `agent` = set_conversation_title; `user` = renamed (locked). */
	titleBy?: 'agent' | 'user';
	titleAt?: number;
	/** The scheduled task whose run this conversation is. */
	task?: string;
}

/** Only what the merge needs; the full entry is carried through unchanged. */
export type SyncEntry = { sessionId: string; updated: number; segments?: string[] };

export type Resolve<E> = (a: E, b: E) => E;
export type HistoryOptions<E> = {
	/** How two states of one session combine. It must be a commutative,
	 * associative join: the same states merge the same way in any order, any
	 * number of times. The default keeps the newer one. */
	resolve?: Resolve<E>;
	/** Entries kept beyond the newest 100 (the person's own titles). */
	keep?: (e: E) => boolean;
};

/** The title's claim as a total order: the person's own title beats an
 * agent's, which beats the first-prompt one; within a rank the newer wins,
 * then the text (a deterministic tiebreak). Taking the max keeps the
 * person's title whichever order two tabs merge in. */
const titleRank = (e: HistoryEntry) => (e.titleBy === 'user' ? 2 : e.titleBy === 'agent' ? 1 : 0);
export function laterTitle(a: HistoryEntry, b: HistoryEntry): HistoryEntry {
	if (titleRank(a) !== titleRank(b)) return titleRank(a) > titleRank(b) ? a : b;
	if ((a.titleAt ?? 0) !== (b.titleAt ?? 0)) return (a.titleAt ?? 0) > (b.titleAt ?? 0) ? a : b;
	if (a.title !== b.title) return a.title > b.title ? a : b;
	return a.titleAt === undefined ? b : a;
}
/** Two states of one conversation combine field by field: the other fields
 * take the newer state, the title takes the stronger claim. Commutative and
 * idempotent, so every tab converges on the person's title. */
export function resolveHistoryEntry(a: HistoryEntry, b: HistoryEntry): HistoryEntry {
	// A title can be from a third tab. It must never break a tie for the
	// rest of the entry. Prefer the more complete record on a tie.
	const body = (e: HistoryEntry) => JSON.stringify([e.record, e.segments, e.cwd, e.agent, e.agentName, e.task ?? '']);
	const order = b.updated - a.updated || Number(!!b.record) - Number(!!a.record)
		|| (b.segments?.length ?? 0) - (a.segments?.length ?? 0);
	const newer = order > 0 || (!order && body(b) > body(a)) ? b : a;
	const titled = laterTitle(a, b);
	if (titled.title === newer.title && titled.titleAt === newer.titleAt && titled.titleBy === newer.titleBy) return newer;
	const result = { ...newer, title: titled.title };
	if (titled.titleBy) result.titleBy = titled.titleBy;
	else delete result.titleBy;
	if (titled.titleAt !== undefined) result.titleAt = titled.titleAt;
	else delete result.titleAt;
	return result;
}
export const isUserTitle = (e: HistoryEntry) => e.titleBy === 'user';

export function historyEntries<E extends SyncEntry>(entries: Iterable<E | null>, gone: ReadonlySet<string>, options: HistoryOptions<E>): E[] {
	const byId = new Map<string, E>();
	const tie = (e: E) => JSON.stringify(e);
	const resolve = options.resolve ?? ((a: E, b: E) => (b.updated > a.updated || (b.updated === a.updated && tie(b) > tie(a)) ? b : a));
	for (const e of entries) {
		if (!e || gone.has(e.sessionId)) continue;
		const prev = byId.get(e.sessionId);
		byId.set(e.sessionId, prev ? resolve(prev, e) : e);
	}
	// A stored list or a stale peer can still contain a conversation's
	// previous session. Only its latest segment belongs in the list.
	const earlier = new Set<string>();
	for (const e of byId.values()) {
		for (const id of e.segments ?? []) if (id !== e.sessionId) earlier.add(id);
	}
	for (const id of earlier) byId.delete(id);
	const sorted = [...byId.values()].sort((a, b) => b.updated - a.updated || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
	const kept = sorted.slice(0, 100);
	if (options.keep) {
		for (let i = 100; i < sorted.length && kept.length < 120; i++) {
			if (options.keep(sorted[i])) kept.push(sorted[i]);
		}
	}
	return kept;
}

export interface HistoryGroup {
	/** today | week (previous 7 days) | older */
	key: 'today' | 'week' | 'older';
	label: string;
	entries: HistoryEntry[];
}

/** Today / Previous 7 days / Older, by `updated`, in local time. */
export function groupHistory(entries: HistoryEntry[], now: number, s: Record<HistoryGroup['key'], string>): HistoryGroup[] {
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

/** A title the agent or the person gave: one line, no control characters, ≤ 80 chars. */
export const cleanTitle = (value: unknown) =>
	String(value ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80);

/** The file the device records a session in (`.webacp/conversations/`, §3.11). */
export const recordFile = (sessionId: string) => `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')}.jsonl`;
