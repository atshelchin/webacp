// Which external origins a widget may load from. Nothing is allowlisted in config:
// each origin needs the person's consent, either for one widget run ("Allow once",
// kept in memory by that widget) or for good ("Always allow", stored here per app,
// listed and revocable from the settings).
import { createStorage } from '../storage.ts';
import { LOOPBACK_RE, ORIGIN_RE } from './policy.ts';

export interface WidgetPrefs {
	getPref(key: string): string | null;
	setPref(key: string, value: string | null): void;
}

const KEY = 'widget.allowedOrigins';
const MAX_EXTERNAL = 5;
let prefs: WidgetPrefs | null = null;
const listeners = new Set<() => void>();
/** Loopback origins the browser tests may declare (never set by the app). */
const testOrigins = new Set<string>();

/** Use the app's storage (storage.ts prefs, namespaced by app id) for "Always allow".
 * Call once at start-up; until then a default namespace on this origin is used. */
export function useWidgetPrefs(p: WidgetPrefs): void {
	prefs = p;
	notify();
}

const store = () => (prefs ??= createStorage('widgets'));

function notify(): void {
	for (const fn of [...listeners]) fn();
}

/** Called when the stored list changes. Returns the unsubscribe function. */
export function onAllowedDomainsChange(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/** True when `o` is an origin a widget may declare in `external`. */
export function isWidgetOrigin(o: unknown): o is string {
	return typeof o === 'string' && (ORIGIN_RE.test(o) || (LOOPBACK_RE.test(o) && testOrigins.has(o)));
}

/** Validates a widget's `external` prop: an error for the agent, or null. */
export function checkExternal(v: unknown): string | null {
	if (!Array.isArray(v)) return 'must be an array of origins like "https://cdn.example.com"';
	if (v.length > MAX_EXTERNAL) return `lists more than ${MAX_EXTERNAL} origins`;
	for (const o of v) {
		if (!isWidgetOrigin(o)) return `${JSON.stringify(o).slice(0, 80)} is not an https origin (https://host or https://host:port, lower case, no path, no wildcard)`;
	}
	if (new Set(v).size !== v.length) return 'lists an origin twice';
	return null;
}

/** Origins the person chose "Always allow" for, sorted. */
export function listAllowedDomains(): string[] {
	let list: unknown;
	try {
		list = JSON.parse(store().getPref(KEY) ?? '[]');
	} catch {
		list = [];
	}
	return Array.isArray(list) ? [...new Set(list.filter(isWidgetOrigin))].sort() : [];
}

export function isDomainAllowed(origin: string): boolean {
	return listAllowedDomains().includes(origin);
}

/** Remembers "Always allow" for `origins` (only valid origins are kept). */
export function allowDomains(origins: readonly string[]): void {
	const next = new Set(listAllowedDomains());
	for (const o of origins) if (isWidgetOrigin(o)) next.add(o);
	store().setPref(KEY, JSON.stringify([...next].sort()));
	notify();
}

/** Forgets "Always allow" for `origin`; widgets ask again next time. False when it was not stored. */
export function revokeDomain(origin: string): boolean {
	const list = listAllowedDomains();
	if (!list.includes(origin)) return false;
	const next = list.filter((o) => o !== origin);
	store().setPref(KEY, next.length ? JSON.stringify(next) : null);
	notify();
	return true;
}

/** TESTS ONLY: lets widgets declare these http://127.0.0.1:<port> origins (the matching
 * test build of widget.html must also allow them, see csp.ts widgetTestOrigins). */
export function allowTestOrigins(origins: readonly string[]): void {
	for (const o of origins) if (LOOPBACK_RE.test(o)) testOrigins.add(o);
}
