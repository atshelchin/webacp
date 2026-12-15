// Math in messages: the KaTeX chunk is loaded on demand (when a text looks like it has
// math); formulas are rendered with katex.render() — DOM built by KaTeX through the DOM
// API, never an HTML string — and cached per (formula, mode).

type MathChunk = typeof import('./math-chunk.ts');

let chunk: MathChunk | null = null;
let loading: Promise<MathChunk | null> | null = null;
const waiting = new Set<() => void>();

/** The loaded chunk, or null while it is not loaded. */
export const mathLoaded = (): MathChunk | null => chunk;

/** Loads KaTeX (once); `ready` runs when it is available (now, if it already is). */
export function loadMath(ready?: () => void): void {
	if (chunk) return void ready?.();
	if (ready) waiting.add(ready);
	loading ??= import('./math-chunk.ts').then(
		(m) => {
			m.install();
			chunk = m;
			const fns = [...waiting];
			waiting.clear();
			for (const fn of fns) fn();
			return m;
		},
		(e) => {
			console.warn('[rich] KaTeX failed to load', e);
			loading = null;
			waiting.clear();
			return null;
		},
	);
}

/** Forget a pending `ready` callback (the container went away). */
export const cancelMath = (ready: () => void) => void waiting.delete(ready);

const cache = new Map<string, HTMLElement>();
const MAX_TEX = 10_000;

/** A typeset formula: `span.g-math` (inline) or `div.g-math-display` (display). Errors
 * are shown in place (the source with the reason as its title), never thrown. */
export function renderMath(tex: string, display: boolean, eqno = ''): HTMLElement {
	const key = `${display ? 'D' : 'I'}${eqno}\n${tex}`;
	const hit = cache.get(key);
	if (hit) return hit.cloneNode(true) as HTMLElement;
	const el = document.createElement(display ? 'div' : 'span');
	el.className = display ? 'g-math-display' : 'g-math';
	const target = display ? document.createElement('div') : el;
	if (display) {
		target.className = 'g-math-body';
		el.append(target);
		el.tabIndex = 0; // wide formulas scroll; keyboard users can too
	}
	let ok = false;
	if (chunk && tex.length <= MAX_TEX) {
		try {
			chunk.katex.render(tex, target, { displayMode: display, throwOnError: false, trust: false, strict: 'ignore', output: 'htmlAndMathml', maxSize: 50, maxExpand: 1000 });
			ok = !target.querySelector('.katex-error');
		} catch (e) {
			target.replaceChildren();
			el.title = e instanceof Error ? e.message.slice(0, 300) : 'Invalid formula';
		}
	}
	if (!target.firstChild) {
		const code = document.createElement('code');
		code.className = 'g-math-source';
		code.textContent = display ? `$$${tex}$$` : `$${tex}$`;
		target.append(code);
	}
	if (!ok) el.classList.add('g-math-error');
	if (display && eqno) {
		const n = document.createElement('span');
		n.className = 'g-math-eqno';
		n.textContent = `(${eqno})`;
		el.append(n);
	}
	if (ok) {
		if (cache.size >= 300) cache.delete(cache.keys().next().value!);
		cache.set(key, el.cloneNode(true) as HTMLElement);
	}
	return el;
}
