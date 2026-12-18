// Motion: short, decelerating on the way in, quicker on the way out, and none at all when the person asks
// their system for less motion. Svelte transitions, to use as `in:`/`out:`/`transition:`.
import { cubicOut, cubicIn } from 'svelte/easing';
import type { TransitionConfig } from 'svelte/transition';

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const none: TransitionConfig = { duration: 0 };

/** Coming in: 220 ms; going out: 150 ms. */
export const IN_MS = 220;
export const OUT_MS = 150;

type Opts = { on?: boolean; out?: boolean };

/** A drawer from the left (or the right) edge. */
export function drawer(_: Element, { on = true, out = false, from = 'left' }: Opts & { from?: 'left' | 'right' } = {}): TransitionConfig {
	if (!on || reduced()) return none;
	const sign = from === 'left' ? -1 : 1;
	return { duration: out ? 190 : 260, easing: out ? cubicIn : cubicOut, css: (_t, u) => `transform: translateX(${sign * u * 100}%)` };
}

/** A sheet from the bottom edge. */
export function sheet(_: Element, { on = true, out = false }: Opts = {}): TransitionConfig {
	if (!on || reduced()) return none;
	return { duration: out ? 190 : 280, easing: out ? cubicIn : cubicOut, css: (_t, u) => `transform: translateY(${u * 100}%)` };
}

/** A dialog: fades in and settles from a little smaller and lower. */
export function pop(_: Element, { on = true, out = false }: Opts = {}): TransitionConfig {
	if (!on || reduced()) return none;
	return {
		duration: out ? OUT_MS : IN_MS,
		easing: out ? cubicIn : cubicOut,
		css: (t, u) => `opacity: ${t}; transform: translateY(${u * 8}px) scale(${1 - u * 0.03})`
	};
}

/** A scrim or anything that only fades. */
export function fade(_: Element, { on = true, out = false }: Opts = {}): TransitionConfig {
	if (!on || reduced()) return none;
	return { duration: out ? OUT_MS : 180, easing: cubicOut, css: (t) => `opacity: ${t}` };
}

/** A new line in a list or a thread: rises a few pixels as it fades in. */
export function rise(_: Element, { on = true }: Opts = {}): TransitionConfig {
	if (!on || reduced()) return none;
	return { duration: IN_MS, easing: cubicOut, css: (t, u) => `opacity: ${t}; transform: translateY(${u * 6}px)` };
}

/** Opening or closing in place: the height follows, the content fades. */
export function fold(node: Element, { on = true, out = false }: Opts = {}): TransitionConfig {
	if (!on || reduced()) return none;
	const style = getComputedStyle(node);
	const height = parseFloat(style.height);
	const pt = parseFloat(style.paddingTop);
	const pb = parseFloat(style.paddingBottom);
	const mt = parseFloat(style.marginTop);
	const mb = parseFloat(style.marginBottom);
	return {
		duration: out ? 170 : IN_MS,
		easing: out ? cubicIn : cubicOut,
		css: (t) =>
			`overflow: hidden; opacity: ${Math.min(1, t * 1.5)}; height: ${t * height}px; padding-top: ${t * pt}px; padding-bottom: ${t * pb}px; margin-top: ${t * mt}px; margin-bottom: ${t * mb}px`
	};
}
