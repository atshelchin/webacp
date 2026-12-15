// Small helpers shared by the chat modules.
import type { PrefStore } from './types.ts';

export const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
export const str = (value: unknown, max = 10_000): string => (typeof value === 'string' ? (value.length > max ? value.slice(0, max) : value) : '');
export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const num = (value: unknown, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

/** `version` ≥ `min` (dotted numbers, missing parts are 0). */
export function atLeast(version: string | undefined, min: string): boolean {
	const parts = (v: string) => v.split('.').map((n) => parseInt(n, 10) || 0);
	const [a, b] = [parts(version ?? '0'), parts(min)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return true;
}

/** The file the device records a session in (`.webacp/conversations/`, §3.11). */
export const recordFile = (sessionId: string) => `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')}.jsonl`;

/** JSON in a PrefStore; the fallback for anything missing, unreadable or of another type. */
export function readJson<T>(store: PrefStore, key: string, fallback: T, check?: (v: unknown) => boolean): T {
	try {
		const value = JSON.parse(store.getItem(key) ?? 'null');
		if (value === null || value === undefined) return fallback;
		return !check || check(value) ? (value as T) : fallback;
	} catch {
		return fallback;
	}
}

export function writeJson(store: PrefStore, key: string, value: unknown) {
	try {
		store.setItem(key, JSON.stringify(value));
	} catch {
		// quota or a sandbox: kept for this page's life only
	}
}

export function writeText(store: PrefStore, key: string, value: string | null) {
	try {
		if (value === null) store.removeItem(key);
		else store.setItem(key, value);
	} catch {
		// see writeJson
	}
}

export function readText(store: PrefStore, key: string): string | null {
	try {
		return store.getItem(key);
	} catch {
		return null;
	}
}

/** A memory PrefStore (no localStorage, tests). */
export function memoryPrefs(): PrefStore & { data: Map<string, string> } {
	const data = new Map<string, string>();
	return {
		data,
		getItem: (k) => data.get(k) ?? null,
		setItem: (k, v) => void data.set(k, String(v)),
		removeItem: (k) => void data.delete(k),
	};
}

export const stringList = (v: unknown, max = 1000, each = 2000): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max).map((x) => str(x, each)) : []);

let nextId = 1;
/** Ids for items, queued messages and attachments: unique for the page's life. */
export const newId = () => nextId++;
