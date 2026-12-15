// Read-along joins each reply's view through here. Its code (./read-along.ts: sentence
// ranges, the highlights, the player) is a chunk, loaded when something is read aloud,
// when a voice conversation starts, or when the pointer nears a button that does that;
// the replies painted before it came are joined then, with what they show.
import type { Conversation, Hub } from '../chat/types.ts';
import { effect } from '../signal.ts';
import type { Ctx } from './context.ts';
import { BUSY_MS } from './lazy.ts';
import type { ReadAlongHook } from './read-along.ts';

type Module = typeof import('./read-along.ts');

let mod: Module | null = null;
let loading: Promise<Module> | null = null;

const load = () =>
	(loading ??= import('./read-along.ts').then(
		(m) => (mod = m),
		(e) => {
			loading = null;
			throw e;
		},
	));

interface Waiting {
	ctx: Ctx;
	id: number;
	el: HTMLElement;
	body: HTMLElement;
	painted: { text: string; streaming: boolean } | null;
	real: ReadAlongHook | null;
}

/** Reply views shown before the code came, per page. */
const waiting = new Map<Hub, Set<Waiting>>();
const joined = new WeakSet<Hub>();
/** Buttons whose read waits for the code (a second tap meanwhile is ignored, not a "stop"). */
const pending = new WeakSet<HTMLElement>();

/** Loads read-along (and the voice chunk it reads with) and joins the replies on screen. */
export function readAlongReady(ctx: Ctx): Promise<void> {
	return Promise.all([load(), ctx.hub.speech()]).then(([m]) => {
		joined.add(ctx.hub);
		const list = waiting.get(ctx.hub);
		waiting.delete(ctx.hub);
		for (const w of list ?? []) {
			w.real = m.attachReadAlong(w.ctx, w.id, w.el, w.body);
			if (w.painted) w.real.painted(w.painted.text, w.painted.streaming);
		}
	});
}

/** Starts loading read-along and the voice chunk when the pointer comes near `el` or it gets focus. */
export function warmReadAlong(el: HTMLElement, hub: Hub): void {
	const go = () => void Promise.all([load(), hub.speech()]).catch(() => {});
	for (const type of ['pointerenter', 'pointerdown', 'focus', 'touchstart'] as const) el.addEventListener(type, go, { once: true, passive: true });
}

/** Joins one agent reply's view to the page's read-along (see ./read-along.ts). */
export function attachReadAlong(ctx: Ctx, id: number, el: HTMLElement, body: HTMLElement): ReadAlongHook {
	if (mod && joined.has(ctx.hub)) return mod.attachReadAlong(ctx, id, el, body);
	let list = waiting.get(ctx.hub);
	if (!list) {
		waiting.set(ctx.hub, (list = new Set()));
		// Reading may start elsewhere (a voice conversation, another tab of the engine): join then.
		const stop = effect(() => {
			if (!ctx.hub.speakingId.get()) return;
			queueMicrotask(() => stop());
			void readAlongReady(ctx).catch(() => {});
		});
	}
	const w: Waiting = { ctx, id, el, body, painted: null, real: null };
	list.add(w);
	return {
		painted(text, streaming) {
			if (w.real) w.real.painted(text, streaming);
			else w.painted = { text, streaming };
		},
		dispose() {
			waiting.get(ctx.hub)?.delete(w);
			w.real?.dispose();
		},
	};
}

/** "Read aloud" on a reply (a tap): at once when read-along is there; else audio is unlocked
 * now (in the tap) and the reading starts when its code has come (the button busy after 150 ms). */
export function readAloud(ctx: Ctx, c: Conversation, id: number, trigger: HTMLElement): void {
	if (mod && joined.has(ctx.hub)) return c.readAloud(id);
	ctx.hub.readAlong.speaker.unlock();
	if (pending.has(trigger)) return;
	pending.add(trigger);
	const busy = setTimeout(() => trigger.setAttribute('aria-busy', 'true'), BUSY_MS);
	const done = () => {
		pending.delete(trigger);
		clearTimeout(busy);
		trigger.removeAttribute('aria-busy');
	};
	readAlongReady(ctx).then(
		() => (done(), c.readAloud(id)),
		() => (done(), ctx.toast(ctx.s.lazyFailed, 'error')),
	);
}
