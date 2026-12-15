// UI state: path get/set, batched change notification, and the expression
// interpreter (a pure function: no eval, no Function constructor).
import { type Json, type JsonObject, LIMITS, TEMPLATE_RE, checkPath, isExpr, isPlainObject, truthy } from './protocol.ts';
import { evaluateCalc } from './calc.ts';

/** Receives the set of changed paths ('' = everything). */
export type Listener = (changed: ReadonlySet<string>) => void;
export type Scheduler = (flush: () => void) => void;

const own = (o: object, k: string): unknown => (Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined);
const isIndex = (s: string) => /^(0|[1-9]\d{0,8})$/.test(s);

export function clone<T extends Json | undefined>(v: T): T {
	return v === undefined || v === null || typeof v !== 'object' ? v : JSON.parse(JSON.stringify(v));
}

export function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const ka = Object.keys(a);
	if (ka.length !== Object.keys(b).length) return false;
	return ka.every((k) => Object.hasOwn(b, k) && deepEqual((a as never)[k], (b as never)[k]));
}

/** Two paths are related when one is the other or a prefix of it. */
export function related(a: string, b: string): boolean {
	return a === b || a === '' || b === '' || a.startsWith(b + '.') || b.startsWith(a + '.');
}

export class Store {
	#state: JsonObject;
	#changed = new Set<string>();
	#listeners = new Set<Listener>();
	#scheduled = false;
	#schedule: Scheduler;

	constructor(state: JsonObject = {}, schedule: Scheduler = (fn) => queueMicrotask(fn)) {
		this.#state = clone(state);
		this.#schedule = schedule;
	}

	get(path: string): Json | undefined {
		let cur: unknown = this.#state;
		for (const seg of path.split('.')) {
			if (typeof cur !== 'object' || cur === null) return undefined;
			if (Array.isArray(cur) && !isIndex(seg)) return undefined;
			cur = own(cur, seg);
		}
		return cur as Json | undefined;
	}

	/** Sets a value (copy-on-write along the path, so previously read values never
	 * change under a reader). `$` keys are allowed here: protocol-level callers check
	 * writability first. Returns false when the path cannot be set. */
	set(path: string, value: Json): boolean {
		if (checkPath(path.startsWith('$') ? path.slice(1) : path, true)) return false;
		const segs = path.split('.');
		const next = write(this.#state, segs, 0, clone(value));
		if (next === UNSETTABLE) return false;
		if (next !== this.#state) {
			this.#state = next as JsonObject;
			this.#mark(path);
		}
		return true;
	}

	/** Replaces all user-visible state, keeping runtime (`$`) keys. */
	replace(state: JsonObject): void {
		const next: JsonObject = clone(state);
		for (const k of Object.keys(this.#state)) if (k.startsWith('$')) next[k] = this.#state[k];
		this.#state = next;
		this.#mark('');
	}

	/** Deep copy of the user-visible state (no `$` keys). */
	snapshot(): JsonObject {
		const out: JsonObject = {};
		for (const k of Object.keys(this.#state)) if (!k.startsWith('$')) out[k] = clone(this.#state[k]);
		return out;
	}

	subscribe(fn: Listener): () => void {
		this.#listeners.add(fn);
		return () => this.#listeners.delete(fn);
	}

	/** Delivers pending change notifications now. */
	flush(): void {
		this.#scheduled = false;
		if (!this.#changed.size) return;
		const changed = this.#changed;
		this.#changed = new Set();
		for (const fn of [...this.#listeners]) fn(changed);
	}

	#mark(path: string): void {
		this.#changed.add(path);
		if (!this.#scheduled) {
			this.#scheduled = true;
			this.#schedule(() => this.flush());
		}
	}
}

// Failure must not be a JSON value: `null` is a legal state value (an emptied number field).
const UNSETTABLE: unique symbol = Symbol('unsettable');

/** Returns the updated container (a new object when anything changed), the same
 * container when the value is already equal, or UNSETTABLE when the path is not settable. */
function write(cur: unknown, segs: string[], i: number, value: Json): unknown {
	const seg = segs[i];
	const arr = Array.isArray(cur);
	if (arr ? !isIndex(seg) || Number(seg) > cur.length : !isPlainObject(cur)) return UNSETTABLE; // no sparse arrays
	const exists = Object.hasOwn(cur as object, seg);
	const prev = exists ? (cur as Record<string, Json>)[seg] : undefined;
	// A missing or null intermediate becomes an object, as a missing one always did.
	const child = i === segs.length - 1 ? value : write(prev ?? {}, segs, i + 1, value);
	if (child === UNSETTABLE) return UNSETTABLE;
	if (exists && (child === prev || (i === segs.length - 1 && deepEqual(prev, child)))) return cur;
	if (arr) {
		const copy = (cur as Json[]).slice();
		copy[Number(seg)] = child as Json;
		return copy;
	}
	return { ...(cur as JsonObject), [seg]: child as Json };
}

/** Evaluates an expression against `read`. Paths read are appended to `deps`,
 * so bindings re-evaluate only when a related path changes. */
export function evaluate(expr: unknown, read: (path: string) => Json | undefined, deps?: string[], depth = 1): Json {
	if (!isExpr(expr)) return (expr ?? null) as Json;
	if (depth > LIMITS.exprDepth) return null;
	const ev = (x: unknown) => evaluate(x, read, deps, depth + 1);
	const get = (p: unknown): Json => {
		if (typeof p !== 'string' || checkPath(p, false)) return null;
		deps?.push(p);
		return read(p) ?? null;
	};
	const e = expr as Record<string, unknown>;
	if ('if' in e) return truthy(ev(e.if)) ? ev(e.then) : ev(e.else ?? null);
	if ('bind' in e) return get(e.bind);
	if ('calc' in e) return evaluateCalc(e, ev, get);
	if ('text' in e) return typeof e.text === 'string' ? e.text.replace(TEMPLATE_RE, (_, p: string) => toText(get(p))) : '';
	if ('not' in e) return !truthy(ev(e.not));
	if ('and' in e) return Array.isArray(e.and) && e.and.every((x) => truthy(ev(x)));
	if ('or' in e) return Array.isArray(e.or) && e.or.some((x) => truthy(ev(x)));
	for (const op of ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'] as const) {
		const args = e[op];
		if (!Array.isArray(args) || args.length !== 2) continue;
		const a = ev(args[0]);
		const b = ev(args[1]);
		if (op === 'eq') return deepEqual(a, b);
		if (op === 'ne') return !deepEqual(a, b);
		if (!((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string'))) return false;
		return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
	}
	return null;
}

export function toText(v: unknown): string {
	if (v === null || v === undefined) return '';
	return typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
}
