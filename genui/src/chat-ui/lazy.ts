// Surfaces whose code is a chunk of its own (dialogs, pickers, secondary views), so the
// page's first load does not carry them. `lazy(() => import('./x.ts'))` once per module;
// a trigger calls `open(ctx, trigger, (m) => m.openX(…))`:
// - loaded already: the surface opens at once, in the same task (a click stays a click);
// - else it opens as soon as the chunk arrives; after 150 ms the trigger says it is busy
//   (aria-busy); further calls meanwhile are ignored (no second dialog from a double click);
// - the chunk fails: a toast says so, and using the trigger again retries.
// `warm(el)` starts loading on hover / pointerdown / focus of a trigger, so a click
// usually finds the module there.

/** How long a load may take before the trigger shows it is busy. */
export const BUSY_MS = 150;

export interface Lazy<M> {
	/** The module, once loaded (for state checks that must not load it). */
	now(): M | null;
	/** Loads it (once; again after a failure). */
	load(): Promise<M>;
	/** Uses the module: at once when it is there, else when it arrives (see the header). */
	open(ctx: LazyCtx, trigger: HTMLElement | null | undefined, use: (m: M) => void): void;
	/** Starts loading when the pointer comes near `el` or it gets focus. */
	warm(el: HTMLElement): void;
}

export interface LazyCtx {
	s: { lazyFailed: string };
	toast(text: string, tone?: string): void;
}

export function lazy<M>(importer: () => Promise<M>): Lazy<M> {
	let mod: M | null = null;
	let loading: Promise<M> | null = null;
	let pending = false;
	const load = () =>
		(loading ??= importer().then(
			(m) => (mod = m),
			(e) => {
				loading = null;
				throw e;
			},
		));
	return {
		now: () => mod,
		load,
		open(ctx, trigger, use) {
			if (mod) return use(mod);
			if (pending) return;
			pending = true;
			const busy = setTimeout(() => trigger?.setAttribute('aria-busy', 'true'), BUSY_MS);
			load().then(
				(m) => {
					done();
					use(m);
				},
				(e) => {
					done();
					console.warn('[lazy] a chunk did not load', e);
					ctx.toast(ctx.s.lazyFailed, 'error');
				},
			);
			function done() {
				pending = false;
				clearTimeout(busy);
				trigger?.removeAttribute('aria-busy');
			}
		},
		warm(el) {
			const go = () => void load().catch(() => {});
			for (const type of ['pointerenter', 'pointerdown', 'focus', 'touchstart'] as const) el.addEventListener(type, go, { once: true, passive: true });
		},
	};
}
