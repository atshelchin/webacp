import { writable } from 'svelte/store';

const STORAGE_KEY = 'webacp.pinned.v1';

type PinnedMap = Record<string, string[]>;

function loadPinned(): PinnedMap {
	try {
		const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object') return {};
		const clean: PinnedMap = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (Array.isArray(v)) clean[k] = v.filter((id): id is string => typeof id === 'string');
		}
		return clean;
	} catch {
		return {};
	}
}

function savePinned(map: PinnedMap): void {
	try {
		globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(map));
	} catch {
		// ignore storage errors
	}
}

export const pinnedMap = writable<PinnedMap>(loadPinned());

if (typeof window !== 'undefined') {
	window.addEventListener('storage', (event) => {
		if (event.key === STORAGE_KEY) pinnedMap.set(loadPinned());
	});
}

export function isPinned(map: PinnedMap, deviceId: string, sessionId: string): boolean {
	return (map[deviceId] ?? []).includes(sessionId);
}

export function togglePin(deviceId: string, sessionId: string): boolean {
	let nowPinned = false;
	pinnedMap.update((map) => {
		const list = map[deviceId] ?? [];
		const next = list.includes(sessionId) ? list.filter((id) => id !== sessionId) : ((nowPinned = true), [sessionId, ...list]);
		const updated = { ...map, [deviceId]: next };
		savePinned(updated);
		return updated;
	});
	return nowPinned;
}

export function unpin(deviceId: string, sessionId: string): void {
	pinnedMap.update((map) => {
		const list = map[deviceId];
		if (!list?.includes(sessionId)) return map;
		const updated = { ...map, [deviceId]: list.filter((id) => id !== sessionId) };
		savePinned(updated);
		return updated;
	});
}

/** Splits conversation entries into pinned (ordered by pinnedIds) and unpinned rest. */
export function splitPinnedHistory<T extends { sessionId: string }>(entries: T[], pinnedIds: string[]): { pinned: T[]; rest: T[] } {
	if (!pinnedIds.length) return { pinned: [], rest: entries };
	const byId = new Map<string, T>();
	const rest: T[] = [];
	const pinSet = new Set(pinnedIds);
	for (const entry of entries) {
		if (pinSet.has(entry.sessionId)) byId.set(entry.sessionId, entry);
		else rest.push(entry);
	}
	const pinned: T[] = [];
	for (const id of pinnedIds) {
		const found = byId.get(id);
		if (found) pinned.push(found);
	}
	return { pinned, rest };
}
