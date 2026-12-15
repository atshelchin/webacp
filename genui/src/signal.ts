// A minimal reactive core for the chat shell: signals, lazy computeds and
// effects with automatic dependency tracking. Effects are queued and run once
// per batch (every `set` is its own batch), so a diamond of computeds never
// shows an effect a half-updated state. A computed nobody observes holds no
// subscriptions, so dropping every reference to it frees it.

export interface ReadonlySignal<T> {
	/** The value; inside a computed or an effect it becomes a dependency. */
	get(): T;
	/** The value, without becoming a dependency. */
	peek(): T;
}

export interface Signal<T> extends ReadonlySignal<T> {
	set(value: T): void;
	update(fn: (value: T) => T): void;
}

interface Source {
	subs: Set<Subscriber>;
	/** The last subscriber left. */
	unobserved?(): void;
}
interface Subscriber {
	sources: Set<Source>;
	notify(): void;
}

let tracking: Subscriber | null = null;
let depth = 0;
const queue = new Set<() => void>();

function track(src: Source): void {
	if (tracking) (src.subs.add(tracking), tracking.sources.add(src));
}

/** Runs `fn` with `sub` collecting its sources; sources no longer read are left afterwards
 * (not before, so a still-used computed is not torn down and recomputed). */
function tracked<T>(sub: Subscriber, fn: () => T): T {
	const old = sub.sources;
	sub.sources = new Set();
	const prev = tracking;
	tracking = sub;
	try {
		return fn();
	} finally {
		tracking = prev;
		for (const src of old) if (!sub.sources.has(src) && src.subs.delete(sub) && !src.subs.size) src.unobserved?.();
	}
}
const untrack = (sub: Subscriber) => tracked(sub, () => {});

/** Runs `fn`; effects triggered inside run once, when the outermost batch ends. */
export function batch<T>(fn: () => T): T {
	depth++;
	try {
		return fn();
	} finally {
		if (--depth === 0) flush();
	}
}

/** Runs queued effects until none are left; the first error is rethrown once all ran. */
function flush(): void {
	let error: { e: unknown } | null = null;
	depth++;
	try {
		for (let rounds = 0; queue.size; rounds++) {
			if (rounds > 100) throw (queue.clear(), new Error('signal: effects keep triggering each other'));
			const run = [...queue];
			queue.clear();
			for (const fn of run) {
				try {
					fn();
				} catch (e) {
					error ??= { e };
				}
			}
		}
	} finally {
		depth--;
	}
	if (error) throw error.e;
}

export function signal<T>(value: T): Signal<T> {
	const src: Source = { subs: new Set() };
	const s: Signal<T> = {
		get: () => (track(src), value),
		peek: () => value,
		set(next) {
			if (Object.is(next, value)) return;
			value = next;
			batch(() => [...src.subs].forEach((sub) => sub.notify()));
		},
		update: (fn) => s.set(fn(value)),
	};
	return s;
}

export function computed<T>(fn: () => T): ReadonlySignal<T> {
	let value: T;
	let stale = true;
	const node: Source & Subscriber = {
		subs: new Set(),
		sources: new Set(),
		notify() {
			if (stale) return;
			stale = true;
			[...node.subs].forEach((sub) => sub.notify());
		},
		unobserved() {
			untrack(node);
			stale = true;
		},
	};
	const read = () => {
		if (stale) {
			value = tracked(node, fn);
			stale = false;
		}
		if (!node.subs.size) node.unobserved!(); // nobody keeps it current: hold no subscriptions
		return value;
	};
	return { get: () => (track(node), read()), peek: read };
}

/** Runs `fn` now and whenever what it read changes. `fn` may return a cleanup, called
 * before each re-run and on dispose. Returns dispose. */
export function effect(fn: () => void | (() => void)): () => void {
	let cleanup: void | (() => void);
	let disposed = false;
	const run = () => {
		if (disposed) return;
		cleanup?.();
		cleanup = tracked(node, fn);
	};
	const node: Subscriber = { sources: new Set(), notify: () => void queue.add(run) };
	batch(run);
	return () => {
		if (disposed) return;
		disposed = true;
		queue.delete(run);
		untrack(node);
		cleanup?.();
		cleanup = undefined;
	};
}
