// The page's colors as values (for SVG, canvas and libraries that cannot
// read CSS variables): the data palette --c1 … --c6 and the theme tokens.

export function token(name: string): string {
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function palette(): string[] {
	return [1, 2, 3, 4, 5, 6].map((n) => token(`--c${n}`));
}

/** A series' color: the palette slot the agent named ("c2", "--c2",
 * "var(--c2)", 2), else the next one in order; never a color of its own. */
export function slotColor(given: unknown, i: number, colors = palette()): string {
	const slot = /^(?:c|--c|var\(--c)?([1-6])\)?$/.exec(String(given ?? '').trim());
	return colors[(slot ? Number(slot[1]) - 1 : i) % colors.length];
}

/** `a` mixed with `b` (both #rrggbb), `t` of the way to `b`. */
export function mix(a: string, b: string, t: number): string {
	const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
	const [x, y] = [p(a), p(b)];
	if (x.some(Number.isNaN) || y.some(Number.isNaN)) return a;
	return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;
}

/** Calls `fn` when the color scheme flips; returns the unsubscribe. */
export function onSchemeChange(fn: () => void): () => void {
	const query = matchMedia('(prefers-color-scheme: dark)');
	query.addEventListener('change', fn);
	return () => query.removeEventListener('change', fn);
}
