// What changed in a document's state since the agent last saw it: events carry this
// instead of the whole state. The page tracks what the agent saw (surfaces.ts) and a
// recorded conversation folds the same deltas back into states (chat/record.ts), so
// both follow one rule set: a render sets the state, a patch's setState operations
// apply to it, an event's delta (or full state) folds into it.
import { type Json, type JsonObject, type Patch, checkPath, isPlainObject } from './protocol.ts';
import { Store, clone, deepEqual } from './store.ts';

export interface StateDelta {
	/** Dot paths → their new value (a whole subtree when that is shorter). */
	changed?: JsonObject;
	/** Paths that no longer exist. */
	removed?: string[];
	/** Paths whose new value was too long to include (the agent reads them with ui_get). */
	omitted?: string[];
}

/** Characters of changed values an event carries at most; longer ones are omitted, longest first. */
export const DELTA_MAX = 8000;
const MAX_DEPTH = 6;

const size = (v: unknown) => JSON.stringify(v)?.length ?? 4;
/** Keys usable as one segment of a state path. */
const pathable = (o: Record<string, unknown>) => Object.keys(o).every((k) => !checkPath(k, true));

function diff(a: JsonObject, b: JsonObject, prefix: string, depth: number, changed: JsonObject, removed: string[]): void {
	for (const [key, next] of Object.entries(b)) {
		const path = prefix + key;
		if (!Object.hasOwn(a, key)) {
			changed[path] = next;
			continue;
		}
		const prev = a[key];
		if (deepEqual(prev, next)) continue;
		if (depth < MAX_DEPTH && isPlainObject(prev) && isPlainObject(next) && pathable(prev) && pathable(next)) {
			const subChanged: JsonObject = {};
			const subRemoved: string[] = [];
			diff(prev as JsonObject, next as JsonObject, `${path}.`, depth + 1, subChanged, subRemoved);
			// Paths are only worth it while they are shorter than the whole value.
			if (size(subChanged) + size(subRemoved) < size(next)) {
				Object.assign(changed, subChanged);
				removed.push(...subRemoved);
				continue;
			}
		}
		changed[path] = next;
	}
	for (const key of Object.keys(a)) if (!Object.hasOwn(b, key)) removed.push(prefix + key);
}

/** The delta from `before` to `after`; null when nothing changed. */
export function stateDelta(before: JsonObject, after: JsonObject): StateDelta | null {
	const changed: JsonObject = {};
	const removed: string[] = [];
	diff(before, after, '', 1, changed, removed);
	const out = capped(changed);
	if (removed.length) out.removed = removed;
	return out.changed || out.removed || out.omitted ? out : null;
}

/** `changed` within DELTA_MAX characters: the longest values are left out (named in `omitted`). */
export function capped(changed: JsonObject): StateDelta {
	const out: StateDelta = {};
	const entries = Object.entries(changed).map(([path, value]) => ({ path, value, n: size(value) + path.length + 4 }));
	let total = entries.reduce((t, e) => t + e.n, 0);
	const omitted = new Set<string>();
	for (const e of [...entries].sort((x, y) => y.n - x.n)) {
		if (total <= DELTA_MAX) break;
		omitted.add(e.path);
		total -= e.n;
	}
	const kept = entries.filter((e) => !omitted.has(e.path));
	if (kept.length) out.changed = Object.fromEntries(kept.map((e) => [e.path, e.value]));
	if (omitted.size) out.omitted = entries.filter((e) => omitted.has(e.path)).map((e) => e.path);
	return out;
}

/** `state` with `delta` folded in (omitted paths keep their old value). Never throws. */
export function applyDelta(state: JsonObject, delta: StateDelta): JsonObject {
	let out = state;
	for (const path of delta.removed ?? []) if (typeof path === 'string') out = removePath(out, path);
	if (!isPlainObject(delta.changed)) return out;
	const store = new Store(out, () => {});
	for (const [path, value] of Object.entries(delta.changed)) {
		if (checkPath(path, true)) continue;
		store.set(path, value as Json);
	}
	return store.snapshot();
}

/** `state` with a patch's setState operations applied in order (ones that cannot apply are skipped). */
export function applySetStates(state: JsonObject, patch: Pick<Patch, 'operations'>): JsonObject {
	const ops = Array.isArray(patch.operations) ? patch.operations : [];
	if (!ops.some((op) => isPlainObject(op) && op.op === 'setState')) return state;
	const store = new Store(state, () => {});
	for (const op of ops) {
		if (!isPlainObject(op) || op.op !== 'setState' || typeof op.path !== 'string' || checkPath(op.path, true)) continue;
		store.set(op.path, (op.value ?? null) as Json);
	}
	return store.snapshot();
}

function removePath(state: JsonObject, path: string): JsonObject {
	if (checkPath(path, true)) return state;
	const segs = path.split('.');
	const out = clone(state);
	let cur: unknown = out;
	for (const seg of segs.slice(0, -1)) {
		if (!isPlainObject(cur) || !Object.hasOwn(cur, seg)) return state;
		cur = cur[seg];
	}
	const last = segs.at(-1)!;
	if (!isPlainObject(cur) || !Object.hasOwn(cur, last)) return state;
	delete cur[last];
	return out;
}

/** A delta read from untrusted text (a recorded event): its well-formed parts, or null. */
export function readDelta(v: Record<string, unknown>): StateDelta | null {
	const out: StateDelta = {};
	if (isPlainObject(v.changed)) out.changed = v.changed as JsonObject;
	const paths = (x: unknown) => (Array.isArray(x) ? x.filter((p): p is string => typeof p === 'string').slice(0, 1000) : []);
	if (paths(v.removed).length) out.removed = paths(v.removed);
	if (paths(v.omitted).length) out.omitted = paths(v.omitted);
	return out.changed || out.removed || out.omitted ? out : null;
}
