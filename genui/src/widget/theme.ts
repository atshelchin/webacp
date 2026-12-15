// The design tokens a widget frame gets, read from the page where the widget sits
// (so brand colors and the light/dark scheme carry over), and a shared watcher that
// tells live frames when they change (scheme switch, brand change, OS setting).
import type { WidgetTheme } from './messages.ts';

const SAFE = /^[^;{}<>\\]{1,300}$/;

function hex(v: string): [number, number, number] | null {
	const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v.trim());
	if (!m) return null;
	const s = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
	return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)) as [number, number, number];
}

/** `a` mixed toward `b` by `t` when both are hex colors, else a CSS color-mix(). */
export function mixColor(a: string, b: string, t: number): string {
	const x = hex(a);
	const y = hex(b);
	if (!x || !y) return `color-mix(in srgb, ${b} ${Math.round(t * 100)}%, ${a})`;
	return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;
}

/** The kit's variables from the page tokens in effect at `el`. */
export function readTheme(el: Element): WidgetTheme {
	const cs = getComputedStyle(el);
	const get = (name: string, fallback: string) => {
		const v = cs.getPropertyValue(name).trim();
		return v && SAFE.test(v) ? v : fallback;
	};
	const surface = get('--color-surface', '#ffffff');
	const text = get('--color-foreground', '#18181b');
	const primary = get('--color-primary', '#2563eb');
	const border = get('--color-border', '#e4e4e7');
	const scheme = /dark/.test(cs.colorScheme) && !/light/.test(cs.colorScheme) ? 'dark' : 'light';
	const vars: Record<string, string> = {
		'--bg': get('--color-field', surface),
		'--surface': surface,
		'--panel': mixColor(surface, text, scheme === 'dark' ? 0.07 : 0.045),
		'--hover': get('--color-hover', mixColor(surface, primary, 0.08)),
		'--text': text,
		'--muted': get('--color-muted', '#63636e'),
		'--faint': get('--color-disabled', '#a1a1aa'),
		'--line': border,
		'--accent': primary,
		'--accent-fg': get('--color-primary-foreground', '#ffffff'),
		'--accent-soft': mixColor(surface, primary, scheme === 'dark' ? 0.22 : 0.12),
		'--accent-line': mixColor(border, primary, 0.5),
		'--focus': get('--color-focus', primary),
		'--link': get('--color-link', primary),
		'--ok': get('--color-success', '#15803d'),
		'--warn': get('--color-warning', '#b45309'),
		'--bad': get('--color-error', '#c81e1e'),
		'--font': get('--font-family', 'system-ui, sans-serif'),
		'--mono': get('--font-mono', 'ui-monospace, monospace'),
		'--r': get('--radius-sm', '8px'),
		'--r-lg': get('--radius', '12px'),
	};
	for (let i = 1; i <= 6; i++) vars[`--c${i}`] = get(`--color-chart-${i}`, primary);
	return { scheme, vars };
}

const subscribers = new Set<() => void>();
let stop: (() => void) | null = null;

/** Calls `fn` (batched to a frame) whenever the page's theme may have changed. */
export function watchTheme(fn: () => void): () => void {
	subscribers.add(fn);
	if (!stop) {
		let queued = false;
		const fire = () => {
			if (queued) return;
			queued = true;
			requestAnimationFrame(() => {
				queued = false;
				for (const s of [...subscribers]) s();
			});
		};
		// applyTheme / setAppearance always (re)write data-theme on <html>, even to the same value.
		const mo = new MutationObserver(fire);
		mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
		const mq = matchMedia('(prefers-color-scheme: dark)');
		mq.addEventListener('change', fire);
		stop = () => (mo.disconnect(), mq.removeEventListener('change', fire));
	}
	return () => {
		subscribers.delete(fn);
		if (!subscribers.size && stop) stop(), (stop = null);
	};
}
