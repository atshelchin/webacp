// Figures: `graph` (function plots: explicit and implicit curves, points, segments,
// parameter sliders; pan / zoom / trace) and `chart` (bar, line, area, pie, donut,
// scatter; several series, stacking, tooltips, keyboard, legend toggles).
// Everything is SVG built with createElementNS; agent text only ever reaches
// textContent; colors are palette slots (c1…c6) mapped to classes → CSS tokens.
// Formulas are compiled by mathexpr.ts (no eval / Function).
// The DOM side, loaded on first use; the specs are in figures.ts.
import { type Evaluator, compile, isReserved } from '../core/mathexpr.ts';
import { isPlainObject } from '../core/protocol.ts';
import type { ComponentImpl, Ctx, Props } from '../core/registry.ts';
import { toText } from '../core/store.ts';
import { h, hooks, setText, uid } from './layout.ts';

// ---- Shared helpers -------------------------------------------------------------

const NS = 'http://www.w3.org/2000/svg';

function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, parent?: Element): SVGElementTagNameMap[K] {
	const el = document.createElementNS(NS, tag);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
	parent?.appendChild(el);
	return el;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const SLOT_RE = /^(?:c|--c|var\(--c|chart-?)?([1-6])\)?$/i;
/** Palette slot 1…6 named by the agent ("c2", "2", 2, "var(--c2)"), else the i-th in order. */
export function colorSlot(given: unknown, i: number): number {
	const m = SLOT_RE.exec(String(given ?? '').trim());
	return m ? Number(m[1]) : (Math.max(0, i) % 6) + 1;
}

/** The smallest of 1, 2, 5 × 10ⁿ that is ≥ raw. */
export function niceStep(raw: number): number {
	if (!(raw > 0) || !Number.isFinite(raw)) return 1;
	const mag = 10 ** Math.floor(Math.log10(raw));
	for (const m of [1, 2, 5]) if (m * mag >= raw * (1 - 1e-9)) return m * mag;
	return 10 * mag;
}

const decimals = (step: number) => clamp(-Math.floor(Math.log10(step) + 1e-9), 0, 12);
const minus = (t: string) => t.replace(/^-/, '−');

function legendList(): HTMLUListElement {
	return h('ul', 'g-fig-legend');
}

// ---- graph ------------------------------------------------------------------------

interface View {
	x0: number;
	x1: number;
	y0: number;
	y1: number;
}

interface Curve {
	kind: 'fn' | 'implicit';
	source: string;
	label: string;
	slot: number;
	f?: Evaluator;
	/** Pixel points of the last drawing (implicit curves), for tracing. */
	pts?: number[];
}

interface Param {
	name: string;
	label: string;
	min: number;
	max: number;
	step: number;
	value: number;
}

type Coord = Evaluator;
interface PointDef {
	x: Coord;
	y: Coord;
	label: string;
	slot: number | null;
}
interface LineDef {
	from: [Coord, Coord];
	to: [Coord, Coord];
	label: string;
	slot: number | null;
	dashed: boolean;
}

const PARAM_RE = /^[A-Za-z_][A-Za-z0-9_]{0,15}$/;
const DEFAULT_RANGE: [number, number] = [-5, 5];

function range(v: unknown): [number, number] {
	if (Array.isArray(v) && v.length === 2 && finite(v[0]) && finite(v[1]) && v[0] !== v[1]) {
		const [a, b] = v[0] < v[1] ? [v[0], v[1]] : [v[1], v[0]];
		if (b - a > 1e-9 && b - a < 1e12) return [a, b];
	}
	return DEFAULT_RANGE;
}

/** `y = …` / `f(x) = …` → the right side. */
const explicitSource = (src: string) => src.replace(/^\s*(?:y|f\s*\(\s*x\s*\))\s*=(?!=)/, '');

/** `lhs = rhs` → `(lhs) - (rhs)`; a trailing `= 0` is dropped. */
function implicitSource(src: string): string {
	const eq = [...src.matchAll(/(?<![<>=!])=(?!=)/g)];
	if (eq.length !== 1) return src;
	const i = eq[0].index!;
	const [l, r] = [src.slice(0, i), src.slice(i + 1)];
	return /^\s*0\s*$/.test(r) ? l : `(${l})-(${r})`;
}

function readParams(v: unknown, errors: string[]): Param[] {
	if (!Array.isArray(v)) return [];
	const out: Param[] = [];
	v.slice(0, 8).forEach((p, i) => {
		if (!isPlainObject(p)) return void errors.push(`Parameter ${i + 1} must be an object {name, min, max}.`);
		const name = typeof p.name === 'string' ? p.name : '';
		if (!PARAM_RE.test(name) || isReserved(name) || name === 'x' || name === 'y' || out.some((o) => o.name === name)) {
			return void errors.push(`Parameter ${i + 1}: "${name.slice(0, 20)}" cannot be a parameter name (letters, digits, _; not x, y or a function).`);
		}
		if (!finite(p.min) || !finite(p.max) || p.min >= p.max) return void errors.push(`Parameter "${name}" needs numbers min < max.`);
		const step = finite(p.step) && p.step > 0 ? p.step : niceStep((p.max - p.min) / 100);
		const value = finite(p.value) ? clamp(p.value, p.min, p.max) : (p.min + p.max) / 2;
		out.push({ name, label: typeof p.label === 'string' && p.label ? p.label.slice(0, 40) : name, min: p.min, max: p.max, step, value });
	});
	return out;
}

/** A coordinate: a number, or a formula of the parameters ("a", "a^2"). */
function coord(v: unknown, names: string[], what: string, errors: string[]): Coord | null {
	if (finite(v)) return () => v;
	if (typeof v !== 'string') return null;
	const c = compile(v, names);
	if (!c.ok) return errors.push(`Could not place ${what}: ${c.error}`), null;
	if (c.used.includes('x') || c.used.includes('y')) return errors.push(`Could not place ${what}: coordinates may use parameters, not x or y.`), null;
	return c.fn;
}

function tickText(v: number, step: number): string {
	if (Math.abs(v) < step * 1e-6) return '0';
	const a = Math.abs(v);
	const t = a >= 1e6 || a < 1e-4 ? Number(v.toPrecision(6)).toExponential().replace('e+', 'e') : v.toFixed(decimals(step));
	return minus(t);
}

const shown = (v: number, step: number) => minus(String(+v.toFixed(Math.min(decimals(step) + 1, 10))));

/** SVG path of y = f(x) across the view: ≥ 600 samples, domain edges found by
 * bisection, jumps (tan x, 1/x, floor) detected by bisection and not bridged. */
function plotExplicit(f: Evaluator, vals: Float64Array, v: View, w: number, hh: number): string {
	const n = clamp(Math.ceil(w * 1.5), 600, 2400);
	const dx = (v.x1 - v.x0) / n;
	const kx = w / (v.x1 - v.x0);
	const ky = hh / (v.y1 - v.y0);
	const X = (x: number) => ((x - v.x0) * kx).toFixed(1);
	const Y = (y: number) => clamp(hh - (y - v.y0) * ky, -2 * hh, 3 * hh).toFixed(1);
	const at = (x: number) => ((vals[0] = x), f(vals));
	/** The finite point nearest the domain edge between `good` and `bad`. */
	const edge = (good: number, bad: number): [number, number] => {
		let gy = at(good);
		for (let k = 0; k < 16; k++) {
			const m = (good + bad) / 2;
			const fm = at(m);
			if (Number.isFinite(fm)) (good = m), (gy = fm);
			else bad = m;
		}
		return [good, gy];
	};
	/** null when f is continuous on [a, b], else the two sides of the jump. */
	const jump = (a: number, fa: number, b: number, fb: number): [number, number, number, number] | null => {
		const start = Math.abs(fb - fa);
		for (let k = 0; k < 14; k++) {
			const m = (a + b) / 2;
			const fm = at(m);
			if (!Number.isFinite(fm)) {
				const [l, fl] = edge(a, m);
				const [r, fr] = edge(b, m);
				return [l, fl, r, fr];
			}
			if (Math.abs(fm - fa) >= Math.abs(fb - fm)) (b = m), (fb = fm);
			else (a = m), (fa = fm);
		}
		// Continuous: the gap shrinks with the interval. A jump keeps (most of) it.
		const gap = Math.abs(fb - fa);
		return gap * ky > 2 && gap > start * 0.05 ? [a, fa, b, fb] : null;
	};
	const out: string[] = [];
	let pen = false;
	let px = NaN;
	let py = NaN;
	for (let i = 0; i <= n; i++) {
		const x = v.x0 + i * dx;
		const y = at(x);
		const ok = Number.isFinite(y);
		if (ok && pen) {
			if (Math.abs(y - py) * ky > 6) {
				const br = jump(px, py, x, y);
				if (br) out.push(`L${X(br[0])} ${Y(br[1])}M${X(br[2])} ${Y(br[3])}`);
			}
			out.push(`L${X(x)} ${Y(y)}`);
		} else if (ok) {
			const [ex, ey] = i > 0 ? edge(x, px) : [x, y];
			out.push(`M${X(ex)} ${Y(ey)}`);
			if (ex !== x) out.push(`L${X(x)} ${Y(y)}`);
			pen = true;
		} else if (pen) {
			const [ex, ey] = edge(px, x);
			out.push(`L${X(ex)} ${Y(ey)}`);
			pen = false;
		}
		px = x;
		py = y;
	}
	return out.join('');
}

/** Marching squares over a grid of ~4 px cells: f(x, y) = 0 as joined polylines
 * (closed loops end with Z). Crossings are interpolated along cell edges and refined
 * once (regula falsi); sign changes across poles (|f| grows) are rejected; saddles
 * are resolved by the cell's center value. */
export function plotImplicit(f: Evaluator, vals: Float64Array, v: View, w: number, hh: number, cell = 4): { d: string; pts: number[]; loops: number } {
	const nx = clamp(Math.ceil(w / cell), 8, 400);
	const ny = clamp(Math.ceil(hh / cell), 8, 300);
	const gx = (i: number) => v.x0 + (i / nx) * (v.x1 - v.x0);
	const gy = (j: number) => v.y1 - (j / ny) * (v.y1 - v.y0);
	const at = (x: number, y: number) => ((vals[0] = x), (vals[1] = y), f(vals));
	const W1 = nx + 1;
	const F = new Float64Array(W1 * (ny + 1));
	for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) F[j * W1 + i] = at(gx(i), gy(j));
	const HV = (ny + 1) * nx;
	const cache = new Map<number, number[] | null>();
	const cross = (id: number, i0: number, j0: number, i1: number, j1: number): number[] | null => {
		const hit = cache.get(id);
		if (hit !== undefined) return hit;
		const a = F[j0 * W1 + i0];
		const b = F[j1 * W1 + i1];
		let out: number[] | null = null;
		if (Number.isFinite(a) && Number.isFinite(b) && a > 0 !== b > 0) {
			let t = a / (a - b);
			const fp = at(gx(i0 + t * (i1 - i0)), gy(j0 + t * (j1 - j0)));
			if (Number.isFinite(fp) && Math.abs(fp) <= Math.max(Math.abs(a), Math.abs(b))) {
				if (fp !== 0) t = fp > 0 === a > 0 ? t + (1 - t) * (fp / (fp - b)) : t * (a / (a - fp));
				out = [((i0 + t * (i1 - i0)) * w) / nx, ((j0 + t * (j1 - j0)) * hh) / ny];
			}
		}
		cache.set(id, out);
		return out;
	};
	const adj = new Map<number, number[]>();
	const link = (a: number, b: number) => {
		(adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
		(adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
	};
	for (let j = 0; j < ny; j++) {
		for (let i = 0; i < nx; i++) {
			const tl = F[j * W1 + i];
			const tr = F[j * W1 + i + 1];
			const br = F[(j + 1) * W1 + i + 1];
			const bl = F[(j + 1) * W1 + i];
			if (!(Number.isFinite(tl) && Number.isFinite(tr) && Number.isFinite(br) && Number.isFinite(bl))) continue;
			const sTL = tl > 0;
			if (sTL === tr > 0 && sTL === br > 0 && sTL === bl > 0) continue;
			const top = j * nx + i;
			const bottom = (j + 1) * nx + i;
			const left = HV + j * W1 + i;
			const right = left + 1;
			const e: [number, number | null][] = [
				[top, cross(top, i, j, i + 1, j) ? top : null],
				[right, cross(right, i + 1, j, i + 1, j + 1) ? right : null],
				[bottom, cross(bottom, i, j + 1, i + 1, j + 1) ? bottom : null],
				[left, cross(left, i, j, i, j + 1) ? left : null],
			];
			const hits = e.filter(([, ok]) => ok !== null).map(([id]) => id);
			if (hits.length === 2) link(hits[0], hits[1]);
			else if (hits.length === 4) {
				const c = at(gx(i + 0.5), gy(j + 0.5));
				if (c > 0 === sTL) link(top, right), link(bottom, left);
				else link(left, top), link(right, bottom);
			}
		}
	}
	const seen = new Set<number>();
	const parts: string[] = [];
	const pts: number[] = [];
	let loops = 0;
	const P = (id: number) => cache.get(id)!;
	const walk = (start: number) => {
		let prev = -1;
		let cur = start;
		const chain: number[] = [];
		for (;;) {
			seen.add(cur);
			chain.push(cur);
			const next = (adj.get(cur) ?? []).find((n) => n !== prev && !seen.has(n));
			if (next === undefined) break;
			prev = cur;
			cur = next;
		}
		const closed = chain.length > 2 && (adj.get(cur) ?? []).includes(start);
		const d = chain.map((id, k) => {
			const [x, y] = P(id);
			pts.push(x, y);
			return `${k ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
		});
		if (closed) loops++;
		parts.push(d.join('') + (closed ? 'Z' : ''));
	};
	for (const [id, n] of adj) if (n.length === 1 && !seen.has(id)) walk(id);
	for (const id of adj.keys()) if (!seen.has(id)) walk(id);
	return { d: parts.join(''), pts, loops };
}

const ICON_PATHS: Record<string, string[]> = {
	in: ['M5 12h14', 'M12 5v14'],
	out: ['M5 12h14'],
	reset: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'],
};

function toolButton(kind: keyof typeof ICON_PATHS, label: string): HTMLButtonElement {
	const b = h('button', 'g-fig-tool');
	b.type = 'button';
	b.setAttribute('aria-label', label);
	b.title = label;
	const icon = s('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' }, b);
	for (const d of ICON_PATHS[kind]) s('path', { d }, icon);
	return b;
}

function graphCreate(ctx: Ctx): HTMLElement {
	const el = h('figure', 'g-graph');
	const plot = h('div', 'g-graph-plot');
	plot.tabIndex = 0;
	plot.setAttribute('role', 'group');
	plot.setAttribute('aria-roledescription', 'graph');
	const help = h('span', 'g-fig-sr', 'Drag or use the arrow keys to pan, + and − to zoom, 0 to reset.');
	help.id = uid('graph-help');
	plot.setAttribute('aria-describedby', help.id);
	const svg = s('svg', { class: 'g-graph-svg', role: 'img' });
	const clipId = uid('graph-clip');
	const clipRect = s('rect', { x: 0, y: 0, width: 0, height: 0 }, s('clipPath', { id: clipId }, s('defs', {}, svg)));
	const minor = s('path', { class: 'g-graph-minor' }, svg);
	const major = s('path', { class: 'g-graph-major' }, svg);
	const axes = s('path', { class: 'g-graph-axis' }, svg);
	const layer = s('g', { 'clip-path': `url(#${clipId})` }, svg);
	const curvesG = s('g', { class: 'g-graph-curves' }, layer);
	const linesG = s('g', { class: 'g-graph-lines' }, layer);
	const pointsG = s('g', { class: 'g-graph-points' }, layer);
	const ticksG = s('g', { class: 'g-graph-ticks', 'aria-hidden': 'true' }, svg);
	const labelsG = s('g', { class: 'g-graph-labels', 'aria-hidden': 'true' }, svg);
	const traceDot = s('circle', { class: 'g-graph-trace', r: 5, visibility: 'hidden' }, svg);
	const readout = h('div', 'g-graph-readout');
	readout.setAttribute('aria-hidden', 'true');
	readout.hidden = true;
	const hint = h('div', 'g-graph-hint', 'Click the graph, then scroll to zoom');
	hint.setAttribute('aria-hidden', 'true');
	hint.hidden = true;
	const tools = h('div', 'g-fig-tools');
	const zin = toolButton('in', 'Zoom in');
	const zout = toolButton('out', 'Zoom out');
	const zreset = toolButton('reset', 'Reset view');
	tools.append(zin, zout, zreset);
	plot.append(svg, readout, hint, tools, help);
	const paramsBox = h('div', 'g-graph-params');
	const errorBox = h('p', 'g-graph-error');
	const foot = h('figcaption', 'g-fig-foot');
	const legend = legendList();
	const caption = h('span', 'g-fig-caption');
	foot.append(legend, caption);
	el.append(plot, paramsBox, errorBox, foot);

	let W = 0;
	let home: View = { x0: -5, x1: 5, y0: -5, y1: 5 };
	let view: View = { ...home };
	let params: Param[] = [];
	let vals = new Float64Array(2);
	let curves: Curve[] = [];
	let points: PointDef[] = [];
	let lines: LineDef[] = [];
	let errors: string[] = [];
	const hidden = new Set<number>();
	let raf = 0;
	let hintTimer: ReturnType<typeof setTimeout> | undefined;
	const size = () => {
		const w = W || 560;
		return [w, Math.round(clamp(w * 0.62, 240, 380))] as const;
	};

	function compileAll(p: Props): void {
		errors = [];
		params = readParams(p.params, errors);
		const names = ['x', 'y', ...params.map((q) => q.name)];
		vals = new Float64Array(names.length);
		params.forEach((q, k) => (vals[k + 2] = q.value));
		curves = [];
		(Array.isArray(p.functions) ? p.functions.slice(0, 12) : []).forEach((item: unknown, i: number) => {
			const o: Record<string, unknown> = typeof item === 'string' ? { fn: item } : isPlainObject(item) ? item : {};
			const slot = colorSlot(o.color, i);
			const imp = typeof o.implicit === 'string' ? o.implicit : undefined;
			const fn = typeof o.fn === 'string' ? o.fn : undefined;
			const raw = imp ?? fn;
			if (raw === undefined) return void errors.push(`Function ${i + 1} needs "fn" (y in terms of x) or "implicit" (zero on the curve).`);
			const kind = imp !== undefined ? 'implicit' : 'fn';
			const source = kind === 'fn' ? explicitSource(raw) : implicitSource(raw);
			const label = typeof o.label === 'string' && o.label ? o.label.slice(0, 80) : kind === 'fn' ? `y = ${raw.trim()}` : /=/.test(raw) ? raw.trim() : `${raw.trim()} = 0`;
			const curve: Curve = { kind, source, label: label.slice(0, 80), slot };
			const c = compile(source, names);
			if (!c.ok) errors.push(`Could not draw ${label.slice(0, 60)}: ${c.error}`);
			else if (kind === 'fn' && c.used.includes('y')) errors.push(`Could not draw ${label.slice(0, 60)}: "fn" is y in terms of x; give an equation in x and y as "implicit".`);
			else curve.f = c.fn;
			curves.push(curve);
		});
		points = [];
		(Array.isArray(p.points) ? p.points.slice(0, 200) : []).forEach((q: unknown, i: number) => {
			if (!isPlainObject(q)) return;
			const what = typeof q.label === 'string' && q.label ? `point ${q.label.slice(0, 20)}` : `point ${i + 1}`;
			const x = coord(q.x, names, what, errors);
			const y = coord(q.y, names, what, errors);
			if (x && y) points.push({ x, y, label: typeof q.label === 'string' ? q.label.slice(0, 40) : '', slot: q.color === undefined || q.color === null ? null : colorSlot(q.color, i) });
		});
		lines = [];
		(Array.isArray(p.lines) ? p.lines.slice(0, 100) : []).forEach((q: unknown, i: number) => {
			if (!isPlainObject(q) || !Array.isArray(q.from) || !Array.isArray(q.to)) return;
			const what = `line ${i + 1}`;
			const c = [q.from[0], q.from[1], q.to[0], q.to[1]].map((v) => coord(v, names, what, errors));
			if (c.every(Boolean)) {
				lines.push({ from: [c[0]!, c[1]!], to: [c[2]!, c[3]!], label: typeof q.label === 'string' ? q.label.slice(0, 40) : '', slot: q.color === undefined || q.color === null ? null : colorSlot(q.color, i), dashed: q.dashed === true });
			}
		});
		errorBox.textContent = errors.slice(0, 6).join('\n');
		errorBox.hidden = !errors.length;
		buildLegend();
		buildParams();
	}

	function buildLegend(): void {
		legend.replaceChildren();
		curves.forEach((c, i) => {
			const li = h('li', 'g-fig-key');
			const b = h('button', 'g-fig-toggle');
			b.type = 'button';
			b.setAttribute('aria-pressed', String(!hidden.has(i)));
			b.append(h('span', `g-fig-swatch g-fig-line g-chart-c${c.slot}`), h('span', 'g-fig-key-label', c.label));
			b.addEventListener('click', () => {
				if (hidden.has(i)) hidden.delete(i);
				else hidden.add(i);
				b.setAttribute('aria-pressed', String(!hidden.has(i)));
				draw();
			});
			li.append(b);
			legend.append(li);
		});
		legend.hidden = !curves.length;
	}

	function buildParams(): void {
		paramsBox.replaceChildren();
		params.forEach((q, k) => {
			const row = h('label', 'g-graph-param');
			const r = h('input', 'g-slider');
			r.type = 'range';
			r.min = String(q.min);
			r.max = String(q.max);
			r.step = String(q.step);
			r.value = String(q.value);
			r.dataset.param = q.name;
			const out = h('output', 'g-graph-param-value');
			const sync = () => {
				vals[k + 2] = r.valueAsNumber;
				out.textContent = shown(r.valueAsNumber, q.step);
				r.style.setProperty('--g-fill', `${((r.valueAsNumber - q.min) / (q.max - q.min)) * 100}%`);
			};
			r.addEventListener('input', () => {
				sync();
				schedule();
			});
			sync();
			row.append(h('span', 'g-graph-param-name', q.label), r, out);
			paramsBox.append(row);
		});
		paramsBox.hidden = !params.length;
	}

	function describe(): string {
		const fmt = (n: number) => minus(String(+n.toPrecision(4)));
		const fs = curves.map((c) => c.label).join('; ');
		const ps = points.map((p) => `${p.label || 'point'} (${fmt(p.x(vals))}, ${fmt(p.y(vals))})`).join(', ');
		const ps2 = params.map((q, k) => `${q.label} = ${fmt(vals[k + 2])}`).join(', ');
		const cap = typeof ctx.props.caption === 'string' && ctx.props.caption ? `${ctx.props.caption}. ` : '';
		return `${cap}Graph of ${fs || 'nothing'}${ps ? `. Points: ${ps}` : ''}${ps2 ? `. Parameters: ${ps2}` : ''}. x from ${fmt(view.x0)} to ${fmt(view.x1)}, y from ${fmt(view.y0)} to ${fmt(view.y1)}.`;
	}

	function draw(): void {
		if (raf) cancelAnimationFrame(raf);
		raf = 0;
		const [w, hh] = size();
		// equal: one unit is as long on y as on x; y keeps its centre and follows the plot's shape.
		if (ctx.props.equal === true) {
			const cy = (view.y0 + view.y1) / 2;
			const half = ((view.x1 - view.x0) * hh) / w / 2;
			view = { ...view, y0: cy - half, y1: cy + half };
		}
		const v = view;
		svg.setAttribute('width', String(w));
		svg.setAttribute('height', String(hh));
		svg.setAttribute('viewBox', `0 0 ${w} ${hh}`);
		clipRect.setAttribute('width', String(w));
		clipRect.setAttribute('height', String(hh));
		svg.dataset.view = [v.x0, v.x1, v.y0, v.y1].map((n) => +n.toPrecision(6)).join(' ');
		const kx = w / (v.x1 - v.x0);
		const ky = hh / (v.y1 - v.y0);
		const X = (x: number) => (x - v.x0) * kx;
		const Y = (y: number) => hh - (y - v.y0) * ky;
		// Grid: major lines at 1/2/5 × 10ⁿ, minor subdivisions when they are far enough apart.
		const sx = niceStep((v.x1 - v.x0) / Math.max(2, w / 90));
		const sy = niceStep((v.y1 - v.y0) / Math.max(2, hh / 64));
		const lines_ = (step: number, axis: 'x' | 'y') => {
			const out: string[] = [];
			const [lo, hi] = axis === 'x' ? [v.x0, v.x1] : [v.y0, v.y1];
			for (let k = Math.ceil(lo / step), n = 0; k * step <= hi && n < 400; k++, n++) {
				if (axis === 'x') out.push(`M${X(k * step).toFixed(1)} 0V${hh}`);
				else out.push(`M0 ${Y(k * step).toFixed(1)}H${w}`);
			}
			return out.join('');
		};
		const sub = (step: number) => step / (Math.round(step / 10 ** Math.floor(Math.log10(step) + 1e-9)) === 2 ? 4 : 5);
		const [mx, my] = [sub(sx), sub(sy)];
		minor.setAttribute('d', (mx * kx >= 8 ? lines_(mx, 'x') : '') + (my * ky >= 8 ? lines_(my, 'y') : ''));
		major.setAttribute('d', lines_(sx, 'x') + lines_(sy, 'y'));
		const ax = X(0);
		const ay = Y(0);
		axes.setAttribute('d', `${ay >= 0 && ay <= hh ? `M0 ${ay.toFixed(1)}H${w}` : ''}${ax >= 0 && ax <= w ? `M${ax.toFixed(1)} 0V${hh}` : ''}`);
		// Tick labels along the axes (pinned to the edge when an axis is out of view).
		ticksG.replaceChildren();
		const ly = clamp(ay + 15, 14, hh - 5);
		for (let k = Math.ceil(v.x0 / sx), n = 0; k * sx <= v.x1 && n < 60; k++, n++) {
			const px = X(k * sx);
			if (k === 0 || px < 10 || px > w - 10) continue;
			s('text', { x: px.toFixed(1), y: ly.toFixed(1), 'text-anchor': 'middle', class: 'g-graph-tick' }, ticksG).textContent = tickText(k * sx, sx);
		}
		const left = ax < 34;
		const lx = left ? Math.max(ax, 0) + 5 : Math.min(ax, w) - 5;
		for (let k = Math.ceil(v.y0 / sy), n = 0; k * sy <= v.y1 && n < 60; k++, n++) {
			const py = Y(k * sy);
			if (k === 0 || py < 8 || py > hh - 8) continue;
			s('text', { x: lx.toFixed(1), y: py.toFixed(1), dy: '0.32em', 'text-anchor': left ? 'start' : 'end', class: 'g-graph-tick' }, ticksG).textContent = tickText(k * sy, sy);
		}
		if (ax >= 0 && ax <= w && ay >= 0 && ay <= hh) s('text', { x: (ax - 5).toFixed(1), y: (ay + 15).toFixed(1), 'text-anchor': 'end', class: 'g-graph-tick' }, ticksG).textContent = '0';
		// Curves.
		curvesG.replaceChildren();
		curves.forEach((c, i) => {
			c.pts = undefined;
			if (!c.f || hidden.has(i)) return;
			let d: string;
			if (c.kind === 'fn') d = plotExplicit(c.f, vals, v, w, hh);
			else {
				const r = plotImplicit(c.f, vals, v, w, hh);
				d = r.d;
				c.pts = r.pts;
			}
			const path = s('path', { d, class: `g-graph-curve g-chart-c${c.slot}`, 'data-curve': i }, curvesG);
			if (c.kind === 'implicit') path.dataset.kind = 'implicit';
		});
		// Segments, points and their labels (labels outside the clip, with a halo).
		linesG.replaceChildren();
		pointsG.replaceChildren();
		labelsG.replaceChildren();
		const label = (text: string, x: number, y: number, cls: string) => {
			if (!text || x < -20 || x > w + 20 || y < -20 || y > hh + 20) return;
			const right = x > w - 60;
			s('text', { x: (x + (right ? -8 : 8)).toFixed(1), y: (y < 18 ? y + 18 : y - 8).toFixed(1), 'text-anchor': right ? 'end' : 'start', class: `g-graph-label ${cls}` }, labelsG).textContent = text;
		};
		for (const l of lines) {
			const [x1, y1, x2, y2] = [X(l.from[0](vals)), Y(l.from[1](vals)), X(l.to[0](vals)), Y(l.to[1](vals))];
			if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
			const cls = l.slot === null ? 'g-graph-muted' : `g-chart-c${l.slot}`;
			const big = (n: number) => clamp(n, -1e5, 1e5).toFixed(1);
			const seg = s('line', { x1: big(x1), y1: big(y1), x2: big(x2), y2: big(y2), class: `g-graph-segment ${cls}` }, linesG);
			if (l.dashed) seg.setAttribute('stroke-dasharray', '6 5');
			label(l.label, (x1 + x2) / 2, (y1 + y2) / 2, cls);
		}
		for (const p of points) {
			const [x, y] = [X(p.x(vals)), Y(p.y(vals))];
			if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
			const cls = p.slot === null ? 'g-graph-ink' : `g-chart-c${p.slot}`;
			s('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: 5, class: `g-graph-point ${cls}` }, pointsG);
			label(p.label, x, y, cls);
		}
		svg.setAttribute('aria-label', describe());
	}

	function schedule(): void {
		if (!raf) raf = requestAnimationFrame(draw);
	}

	// ---- view changes ----
	const zoomAt = (factor: number, cx: number, cy: number) => {
		const [w, hh] = size();
		const v = view;
		const f = clamp(factor, 0.05, 20);
		const spanX = (v.x1 - v.x0) * f;
		const spanY = (v.y1 - v.y0) * f;
		if (spanX < 1e-7 || spanY < 1e-7 || spanX > 1e9 || spanY > 1e9) return;
		const ax = v.x0 + (cx / w) * (v.x1 - v.x0);
		const ay = v.y1 - (cy / hh) * (v.y1 - v.y0);
		view = { x0: ax - (ax - v.x0) * f, x1: ax + (v.x1 - ax) * f, y0: ay - (ay - v.y0) * f, y1: ay + (v.y1 - ay) * f };
	};
	const pan = (dxPx: number, dyPx: number) => {
		const [w, hh] = size();
		const kx = (view.x1 - view.x0) / w;
		const ky = (view.y1 - view.y0) / hh;
		view = { x0: view.x0 - dxPx * kx, x1: view.x1 - dxPx * kx, y0: view.y0 + dyPx * ky, y1: view.y1 + dyPx * ky };
	};
	const reset = () => {
		view = { ...home };
		const p = ctx.props;
		const fresh = readParams(p.params, []);
		params.forEach((q, k) => {
			const f = fresh.find((x) => x.name === q.name);
			if (f) q.value = f.value;
			vals[k + 2] = q.value;
		});
		buildParams();
		hideTrace();
		draw();
	};
	zin.addEventListener('click', () => (zoomAt(1 / 1.5, size()[0] / 2, size()[1] / 2), draw()));
	zout.addEventListener('click', () => (zoomAt(1.5, size()[0] / 2, size()[1] / 2), draw()));
	zreset.addEventListener('click', reset);

	// ---- pointer: drag to pan, two fingers to pinch, hover to trace ----
	const local = (e: { clientX: number; clientY: number }) => {
		const r = svg.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	};
	const ptrs = new Map<number, { x: number; y: number }>();
	const onUI = (e: Event) => !!(e.target as Element).closest?.('button, input');
	plot.addEventListener('pointerdown', (e) => {
		if (onUI(e) || (e.pointerType === 'mouse' && e.button !== 0)) return;
		ptrs.set(e.pointerId, local(e));
		try {
			plot.setPointerCapture(e.pointerId);
		} catch {
			/* synthetic pointers cannot be captured */
		}
		plot.dataset.dragging = '';
		plot.dataset.active = ''; // a tap focuses the graph: later touches pan it
		hideTrace();
	});
	plot.addEventListener('pointermove', (e) => {
		const p = local(e);
		const prev = ptrs.get(e.pointerId);
		if (!prev) {
			if (e.pointerType === 'mouse' && !onUI(e)) trace(p.x, p.y);
			return;
		}
		if (ptrs.size === 1) pan(p.x - prev.x, p.y - prev.y);
		else if (ptrs.size === 2) {
			const other = [...ptrs].find(([id]) => id !== e.pointerId)![1];
			const d0 = Math.hypot(prev.x - other.x, prev.y - other.y);
			const d1 = Math.hypot(p.x - other.x, p.y - other.y);
			const m0 = { x: (prev.x + other.x) / 2, y: (prev.y + other.y) / 2 };
			const m1 = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
			pan(m1.x - m0.x, m1.y - m0.y);
			if (d0 > 4 && d1 > 4) zoomAt(d0 / d1, m1.x, m1.y);
		}
		ptrs.set(e.pointerId, p);
		schedule();
	});
	const up = (e: PointerEvent) => {
		ptrs.delete(e.pointerId);
		if (!ptrs.size) delete plot.dataset.dragging;
	};
	plot.addEventListener('pointerup', up);
	plot.addEventListener('pointercancel', up);
	plot.addEventListener('pointerleave', (e) => {
		if (!ptrs.has(e.pointerId)) hideTrace();
	});
	plot.addEventListener('dblclick', (e) => {
		if (!onUI(e)) reset();
	});
	// Wheel zooms only once the graph has focus (a click or Tab), or with ctrl/⌘
	// (trackpad pinch): otherwise the page scrolls as usual and a hint says how.
	const active = () => plot.contains(document.activeElement);
	plot.addEventListener(
		'wheel',
		(e) => {
			if (!active() && !e.ctrlKey && !e.metaKey) {
				if (Math.abs(e.deltaY) > 2) {
					hint.hidden = false;
					clearTimeout(hintTimer);
					hintTimer = setTimeout(() => (hint.hidden = true), 1400);
				}
				return;
			}
			e.preventDefault();
			hint.hidden = true;
			const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size()[1] : 1;
			const p = local(e);
			zoomAt(Math.exp(clamp(e.deltaY * unit, -300, 300) * (e.ctrlKey ? 0.01 : 0.0018)), p.x, p.y);
			hideTrace();
			schedule();
		},
		{ passive: false },
	);
	plot.addEventListener('focusin', () => (plot.dataset.active = ''));
	plot.addEventListener('focusout', (e) => {
		if (!plot.contains(e.relatedTarget as Node | null)) delete plot.dataset.active;
	});
	plot.addEventListener('keydown', (e) => {
		if (e.target !== plot || e.altKey || e.ctrlKey || e.metaKey) return;
		const [w, hh] = size();
		const k = e.shiftKey ? 0.5 : 0.1;
		switch (e.key) {
			case 'ArrowLeft':
				pan(w * k, 0);
				break;
			case 'ArrowRight':
				pan(-w * k, 0);
				break;
			case 'ArrowUp':
				pan(0, hh * k);
				break;
			case 'ArrowDown':
				pan(0, -hh * k);
				break;
			case '+':
			case '=':
				zoomAt(1 / 1.25, w / 2, hh / 2);
				break;
			case '-':
			case '_':
				zoomAt(1.25, w / 2, hh / 2);
				break;
			case '0':
				return e.preventDefault(), reset();
			default:
				return;
		}
		e.preventDefault();
		draw();
	});

	// ---- tracing: the nearest point on the nearest curve under the mouse ----
	function hideTrace(): void {
		traceDot.setAttribute('visibility', 'hidden');
		readout.hidden = true;
	}
	function trace(cx: number, cy: number): void {
		const [w, hh] = size();
		const v = view;
		const x = v.x0 + (cx / w) * (v.x1 - v.x0);
		const y = v.y1 - (cy / hh) * (v.y1 - v.y0);
		let best = 24 * 24;
		let hit: { px: number; py: number; slot: number; label: string } | null = null;
		curves.forEach((c, i) => {
			if (!c.f || hidden.has(i)) return;
			if (c.kind === 'fn') {
				vals[0] = x;
				const fy = c.f(vals);
				if (!Number.isFinite(fy)) return;
				const py = hh - (fy - v.y0) * (hh / (v.y1 - v.y0));
				const d = (py - cy) ** 2;
				if (d < best) (best = d), (hit = { px: cx, py, slot: c.slot, label: c.label });
			} else if (c.pts) {
				const p = c.pts;
				for (let k = 0; k < p.length; k += 2) {
					const d = (p[k] - cx) ** 2 + (p[k + 1] - cy) ** 2;
					if (d < best) (best = d), (hit = { px: p[k], py: p[k + 1], slot: c.slot, label: c.label });
				}
			}
		});
		const step = niceStep((v.x1 - v.x0) / Math.max(2, w / 90)) / 10;
		const f = (n: number) => shown(n, step);
		const found = hit as { px: number; py: number; slot: number; label: string } | null;
		if (found) {
			traceDot.setAttribute('cx', found.px.toFixed(1));
			traceDot.setAttribute('cy', found.py.toFixed(1));
			traceDot.setAttribute('class', `g-graph-trace g-chart-c${found.slot}`);
			traceDot.setAttribute('visibility', 'visible');
			const tx = v.x0 + (found.px / w) * (v.x1 - v.x0);
			const ty = v.y1 - (found.py / hh) * (v.y1 - v.y0);
			readout.replaceChildren(h('span', `g-fig-swatch g-chart-c${found.slot}`), document.createTextNode(`(${f(tx)}, ${f(ty)})`));
		} else {
			traceDot.setAttribute('visibility', 'hidden');
			readout.replaceChildren(document.createTextNode(`(${f(x)}, ${f(y)})`));
		}
		readout.hidden = false;
	}

	const ro = new ResizeObserver(() => {
		const w = Math.round(plot.clientWidth);
		if (w > 0 && Math.abs(w - W) > 1) {
			W = w;
			draw();
		}
	});
	ro.observe(plot);
	ctx.onCleanup(() => {
		ro.disconnect();
		if (raf) cancelAnimationFrame(raf);
		raf = 0;
		clearTimeout(hintTimer);
	});
	hooks.set(el, () => {
		home = { x0: range(ctx.props.x)[0], x1: range(ctx.props.x)[1], y0: range(ctx.props.y)[0], y1: range(ctx.props.y)[1] };
		view = { ...home };
		compileAll(ctx.props);
		hidden.clear();
		buildLegend();
		draw();
	});
	graphs.set(el, { draw, view: () => ({ ...view }), compile: () => compileAll(ctx.props) });
	return el;
}

/** Test/inspection hooks per graph element (not part of the protocol). */
export const graphs = new WeakMap<Element, { draw(): void; view(): View; compile(): void }>();

// ---- chart --------------------------------------------------------------------------

interface CSeries {
	index: number;
	name: string;
	slot: number;
	values: (number | null)[];
	pairs: [number, number][];
}

interface CModel {
	kind: string;
	cats: string[];
	series: CSeries[];
	numericX: boolean;
	stacked: boolean;
	xLabel: string;
	yLabel: string;
	unit: string;
	yMin?: number;
	yMax?: number;
	legacy: boolean;
}

const fmtPlain = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const fmtSmall = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const PREFIX_UNITS = new Set(['$', '€', '£', '¥', '₹', '₩', '₽', '₺', '₫', '₦', '₱']);

/** Compact value text (B / M / k, decimals by size) with the unit attached. */
export function formatValue(v: number, unit = ''): string {
	const a = Math.abs(v);
	const num =
		a >= 1e9 ? `${+(v / 1e9).toFixed(1)}B` : a >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : a >= 1e4 ? `${+(v / 1e3).toFixed(1)}k` : fmtSmall.format(+v.toFixed(a < 1 ? 3 : a < 10 ? 2 : 1));
	if (!unit) return minus(num);
	if (PREFIX_UNITS.has(unit)) return minus(v < 0 ? `-${unit}${num.replace(/^-/, '')}` : `${unit}${num}`);
	return minus(unit === '%' ? `${num}%` : `${num} ${unit}`);
}

/** About `count` round ticks covering [lo, hi] (steps 1, 2, 2.5, 5 × 10ⁿ). */
export function chartTicks(lo: number, hi: number, count = 5): number[] {
	if (lo === hi) [lo, hi] = [lo - 1, hi + 1];
	const raw = (hi - lo) / count;
	const mag = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw * (1 - 1e-9)) ?? 10 * mag;
	const out: number[] = [];
	const top = Math.ceil(hi / step - 1e-9) * step;
	for (let v = Math.floor(lo / step + 1e-9) * step, n = 0; v <= top + step * 1e-9 && n < 40; v += step, n++) out.push(+v.toFixed(10));
	return out;
}

function chartModel(p: Props): CModel {
	const kind: string = p.kind ?? 'bar';
	const xo = isPlainObject(p.x) ? p.x : {};
	const yo = isPlainObject(p.y) ? p.y : {};
	let cats: string[] = [];
	let series: CSeries[] = [];
	let legacy = false;
	if (Array.isArray(p.series) && p.series.length) {
		series = p.series.slice(0, 12).flatMap((raw: unknown, i: number) => {
			if (!isPlainObject(raw)) return [];
			const values: (number | null)[] = [];
			const pairs: [number, number][] = [];
			for (const d of Array.isArray(raw.data) ? raw.data.slice(0, 2000) : []) {
				if (Array.isArray(d) && d.length === 2 && finite(d[0]) && finite(d[1])) {
					pairs.push([d[0], d[1]]);
					values.push(d[1]);
				} else values.push(finite(d) ? d : null);
			}
			return [{ index: i, name: typeof raw.name === 'string' && raw.name ? raw.name.slice(0, 60) : `Series ${i + 1}`, slot: colorSlot(raw.color, i), values, pairs }];
		});
		if (Array.isArray(p.categories)) cats = p.categories.slice(0, 500).map((c: unknown) => toText(c).slice(0, 60));
	} else if (Array.isArray(p.data)) {
		legacy = true;
		const values: number[] = [];
		for (const d of p.data.slice(0, 200)) {
			if (isPlainObject(d) && finite(d.value)) {
				cats.push(toText(d.label).slice(0, 40));
				values.push(d.value);
			}
		}
		if (values.length) series = [{ index: 0, name: typeof p.title === 'string' && p.title ? p.title.slice(0, 60) : 'Value', slot: 1, values, pairs: [] }];
	}
	const numericX = kind === 'scatter' || (kind !== 'bar' && kind !== 'pie' && kind !== 'donut' && series.some((x) => x.pairs.length));
	if (numericX) {
		for (const x of series) {
			if (!x.pairs.length) x.pairs = x.values.flatMap((v, j) => (v === null ? [] : [[finite(Number(cats[j])) && cats[j] !== '' ? Number(cats[j]) : j + 1, v] as [number, number]]));
		}
	}
	const longest = Math.max(0, ...series.map((x) => x.values.length));
	if (!numericX && cats.length < longest) for (let j = cats.length; j < longest; j++) cats.push(String(j + 1));
	return {
		kind,
		cats,
		series,
		numericX,
		stacked: p.stacked === true && kind !== 'scatter',
		xLabel: typeof xo.label === 'string' ? xo.label.slice(0, 60) : '',
		yLabel: typeof yo.label === 'string' ? yo.label.slice(0, 60) : '',
		unit: typeof yo.unit === 'string' ? yo.unit.slice(0, 12) : '',
		yMin: finite(yo.min) ? yo.min : undefined,
		yMax: finite(yo.max) ? yo.max : undefined,
		legacy,
	};
}

const HEIGHTS: Record<string, number> = { sm: 160, md: 240, lg: 320 };

interface Tip {
	title: string;
	rows: { slot: number; name: string; text: string }[];
	/** Anchor in plot pixels. */
	x: number;
	y: number;
}

function chartCreate(ctx: Ctx): HTMLElement {
	const el = h('figure', 'g-chart');
	const title = h('figcaption', 'g-chart-title');
	const plot = h('div', 'g-chart-plot');
	const canvas = h('div', 'g-chart-canvas');
	const tip = h('div', 'g-chart-tip');
	tip.setAttribute('aria-hidden', 'true');
	tip.hidden = true;
	const live = h('div', 'g-fig-sr');
	live.setAttribute('aria-live', 'polite');
	plot.append(canvas, tip, live);
	const legend = h('ul', 'g-chart-legend');
	const caption = h('p', 'g-chart-caption');
	const table = h('table', 'g-fig-sr');
	el.append(title, plot, legend, caption, table);

	let W = 0;
	let model: CModel = chartModel({});
	const hidden = new Set<number>();
	let hover: number | null = null;
	/** Per hover target: tooltip content and highlight. */
	let targets: { tip: Tip; marks: Element[]; band?: [number, number] }[] = [];
	let pick: (x: number, y: number) => number | null = () => null;
	let band: SVGRectElement | null = null;
	let hoverDots: SVGGElement | null = null;
	let svgEl: SVGSVGElement | null = null;
	let dotFor: (t: number) => { x: number; y: number; slot: number }[] = () => [];

	function draw(): void {
		const p = ctx.props;
		model = chartModel(p);
		const width = W || 560;
		const height = HEIGHTS[p.height] ?? Math.round(clamp(width * 0.55, 220, 340));
		const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', class: 'g-chart-svg' });
		svgEl = svg;
		targets = [];
		pick = () => null;
		band = null;
		hoverDots = null;
		dotFor = () => [];
		hover = null;
		hideTip();
		const m = model;
		const name = (typeof p.title === 'string' && p.title) || (typeof p.caption === 'string' && p.caption) || `${m.kind} chart`;
		const sum = m.series.length === 1 || m.legacy ? summary(m.series[0], m) : m.series.map((x) => `${x.name}: ${summary(x, m)}`).join('; ');
		svg.setAttribute('aria-label', `${name}: ${m.series.length ? sum : 'no data'}`);
		const has = m.series.some((x) => x.values.some((v) => v !== null));
		buildLegend(has);
		if (!has) {
			s('text', { x: width / 2, y: height / 2, 'text-anchor': 'middle', class: 'g-chart-axis' }, svg).textContent = 'No data';
		} else if (m.kind === 'pie' || m.kind === 'donut') drawPie(svg, width, height);
		else drawXY(svg, width, height);
		canvas.replaceChildren(svg);
		plot.tabIndex = has ? 0 : -1;
		buildTable(has);
	}

	function summary(x: CSeries | undefined, m: CModel): string {
		if (!x) return 'no data';
		if (m.numericX) return x.pairs.slice(0, 30).map(([a, b]) => `(${fmtPlain.format(a)}, ${fmtPlain.format(b)})`).join(', ');
		return x.values.slice(0, 30).flatMap((v, j) => (v === null ? [] : [`${m.cats[j] ?? j + 1} ${fmtPlain.format(v)}${m.unit === '%' ? '%' : ''}`])).join(', ');
	}

	function buildLegend(has: boolean): void {
		legend.replaceChildren();
		const m = model;
		const round = m.kind === 'pie' || m.kind === 'donut';
		if (!has || round || m.series.length < 2) {
			legend.hidden = !round || !has;
			return; // the pie legend is built by drawPie
		}
		legend.hidden = false;
		for (const x of m.series) {
			const li = h('li', 'g-chart-key');
			const b = h('button', 'g-fig-toggle');
			b.type = 'button';
			b.setAttribute('aria-pressed', String(!hidden.has(x.index)));
			b.append(h('span', `g-chart-swatch g-chart-c${x.slot}`), h('span', 'g-chart-key-label', x.name));
			b.addEventListener('click', () => {
				if (hidden.has(x.index)) hidden.delete(x.index);
				else hidden.add(x.index);
				draw();
				(legend.querySelectorAll('button')[m.series.indexOf(x)] as HTMLButtonElement | undefined)?.focus();
			});
			li.append(b);
			legend.append(li);
		}
	}

	function buildTable(has: boolean): void {
		table.replaceChildren();
		if (!has) return;
		const m = model;
		const t = typeof ctx.props.title === 'string' ? ctx.props.title : '';
		if (t) table.append(h('caption', '', t));
		const row = (cells: string[], head = false) => {
			const tr = document.createElement('tr');
			cells.forEach((c, i) => {
				const cell = h(head || i === 0 ? 'th' : 'td', '', c);
				if (head) (cell as HTMLTableCellElement).scope = 'col';
				else if (i === 0) (cell as HTMLTableCellElement).scope = 'row';
				tr.append(cell);
			});
			return tr;
		};
		const thead = document.createElement('thead');
		const tbody = document.createElement('tbody');
		if (m.numericX) {
			thead.append(row(['Series', m.xLabel || 'x', m.yLabel || 'y'], true));
			for (const x of m.series) for (const [a, b] of x.pairs.slice(0, 200)) tbody.append(row([x.name, fmtPlain.format(a), formatValue(b, m.unit)]));
		} else {
			thead.append(row([m.xLabel || 'Category', ...m.series.map((x) => x.name)], true));
			m.cats.slice(0, 200).forEach((c, j) => tbody.append(row([c, ...m.series.map((x) => (x.values[j] === null || x.values[j] === undefined ? '—' : formatValue(x.values[j]!, m.unit)))])));
		}
		table.append(thead, tbody);
	}

	function drawXY(svg: SVGSVGElement, width: number, height: number): void {
		const m = model;
		const vis = m.series.filter((x) => !hidden.has(x.index));
		const kind = m.kind;
		const stackable = m.stacked && !m.numericX;
		// Value range (stacks: positives and negatives separately).
		let lo = Infinity;
		let hi = -Infinity;
		const stacks: { pos: number[]; neg: number[] } = { pos: [], neg: [] };
		if (stackable) {
			m.cats.forEach((_, j) => {
				let pos = 0;
				let neg = 0;
				for (const x of vis) {
					const v = x.values[j] ?? 0;
					if (v >= 0) pos += v;
					else neg += v;
				}
				stacks.pos[j] = pos;
				stacks.neg[j] = neg;
				hi = Math.max(hi, pos);
				lo = Math.min(lo, neg);
			});
		} else {
			for (const x of vis) for (const v of m.numericX ? x.pairs.map((q) => q[1]) : x.values) if (v !== null) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
		}
		if (!Number.isFinite(lo)) [lo, hi] = [0, 1];
		if (kind === 'bar' || kind === 'area') (lo = Math.min(lo, 0)), (hi = Math.max(hi, 0));
		const yCount = clamp(Math.round(height / 60), 3, 6);
		let yt = chartTicks(m.yMin ?? lo, m.yMax ?? hi, yCount);
		const ylo = m.yMin ?? yt[0];
		const yhi = m.yMax ?? yt[yt.length - 1];
		yt = yt.filter((t) => t >= ylo - 1e-9 && t <= yhi + 1e-9);
		const yText = yt.map((t) => formatValue(t, m.unit));
		let xt: number[] = [];
		let xlo = 0;
		let xhi = 1;
		if (m.numericX) {
			const xs = vis.flatMap((x) => x.pairs.map((q) => q[0]));
			if (xs.length) {
				xt = chartTicks(Math.min(...xs), Math.max(...xs), clamp(Math.round(width / 90), 3, 8));
				[xlo, xhi] = [xt[0], xt[xt.length - 1]];
			}
		}
		const pad = {
			top: m.yLabel ? 26 : 12,
			right: m.numericX ? 18 : 10,
			bottom: m.xLabel ? 44 : 26,
			left: Math.max(24, Math.max(...yText.map((t) => t.length)) * 6.6 + 14),
		};
		const plotW = Math.max(10, width - pad.left - pad.right);
		const plotH = Math.max(10, height - pad.top - pad.bottom);
		const sy = (v: number) => pad.top + plotH - ((v - ylo) / (yhi - ylo || 1)) * plotH;
		const sx = (v: number) => pad.left + ((v - xlo) / (xhi - xlo || 1)) * plotW;
		const n = Math.max(1, m.cats.length);
		const bw = plotW / n;
		const cx = (j: number) => pad.left + bw * (j + 0.5);
		// Grid, zero line, y ticks.
		yt.forEach((t, k) => {
			s('line', { x1: pad.left, x2: width - pad.right, y1: sy(t), y2: sy(t), class: t === 0 ? 'g-chart-zero' : 'g-chart-grid' }, svg);
			s('text', { x: pad.left - 8, y: sy(t), dy: '0.32em', 'text-anchor': 'end', class: 'g-chart-axis' }, svg).textContent = yText[k];
		});
		if (ylo < 0 && yhi > 0 && !yt.includes(0)) s('line', { x1: pad.left, x2: width - pad.right, y1: sy(0), y2: sy(0), class: 'g-chart-zero' }, svg);
		// X labels.
		const xl = pad.top + plotH + 17;
		if (m.numericX) {
			for (const t of xt) s('text', { x: sx(t), y: xl, 'text-anchor': 'middle', class: 'g-chart-axis' }, svg).textContent = minus(fmtPlain.format(t));
		} else {
			const widest = Math.max(1, ...m.cats.map((c) => Math.min(c.length, 14))) * 6.6 + 12;
			const every = Math.max(1, Math.ceil(widest / bw));
			m.cats.forEach((c, j) => {
				if (j % every) return;
				s('text', { x: cx(j), y: xl, 'text-anchor': 'middle', class: 'g-chart-axis' }, svg).textContent = c.length > 14 ? `${c.slice(0, 13)}…` : c;
			});
		}
		if (m.xLabel) s('text', { x: pad.left + plotW / 2, y: height - 8, 'text-anchor': 'middle', class: 'g-chart-axis g-chart-axis-title' }, svg).textContent = m.xLabel;
		if (m.yLabel) s('text', { x: pad.left - 8, y: 13, 'text-anchor': 'start', class: 'g-chart-axis g-chart-axis-title' }, svg).textContent = m.yLabel;
		band = s('rect', { x: 0, y: pad.top, width: 0, height: plotH, class: 'g-chart-band', visibility: 'hidden' }, svg);
		const marks = s('g', { class: 'g-chart-marks' }, svg);
		const value = (x: CSeries, j: number) => x.values[j] ?? null;
		const tipFor = (j: number): Tip => {
			const rows = vis.map((x) => ({ slot: x.slot, name: x.name, text: value(x, j) === null ? '—' : formatValue(value(x, j)!, m.unit) }));
			if (stackable && vis.length > 1) rows.push({ slot: 0, name: 'Total', text: formatValue(stacks.pos[j] + stacks.neg[j], m.unit) });
			return { title: m.cats[j] ?? '', rows, x: cx(j), y: pad.top };
		};
		const title = (x: CSeries, label: string, v: number) => (m.series.length > 1 ? `${x.name}, ${label}: ${fmtPlain.format(v)}` : `${label}: ${fmtPlain.format(v)}`);
		const mark = (tag: 'rect' | 'circle', attrs: Record<string, string | number>, tooltip: string) => {
			const e = s(tag, attrs, marks);
			s('title', {}, e).textContent = tooltip;
			return e;
		};
		if (m.numericX) {
			// Scatter, or lines over a numeric x axis.
			const list: { k: CSeries; x: number; y: number; px: number; py: number }[] = [];
			for (const x of vis) {
				const pts = x.pairs.map(([a, b]) => ({ k: x, x: a, y: b, px: sx(a), py: sy(b) }));
				if (kind !== 'scatter' && pts.length > 1) {
					const sorted = [...pts].sort((a, b) => a.x - b.x);
					const d = sorted.map((q, i) => `${i ? 'L' : 'M'}${q.px.toFixed(1)},${q.py.toFixed(1)}`).join('');
					if (kind === 'area') s('path', { d: `${d}L${sorted[sorted.length - 1].px.toFixed(1)},${sy(Math.max(ylo, 0)).toFixed(1)}L${sorted[0].px.toFixed(1)},${sy(Math.max(ylo, 0)).toFixed(1)}Z`, class: `g-chart-fill g-chart-c${x.slot}` }, marks);
					s('path', { d, class: `g-chart-path g-chart-c${x.slot}` }, marks);
				}
				for (const q of pts) {
					if (kind === 'scatter' || pts.length <= 40) mark('circle', { cx: q.px.toFixed(1), cy: q.py.toFixed(1), r: kind === 'scatter' ? 4.5 : 3, class: `g-chart-mark g-chart-point g-chart-c${x.slot}${kind === 'scatter' ? ' g-chart-scatter' : ''}` }, `${x.name}: (${fmtPlain.format(q.x)}, ${fmtPlain.format(q.y)})`);
					list.push(q);
				}
			}
			targets = list.map((q) => ({
				tip: { title: q.k.name, rows: [{ slot: q.k.slot, name: m.xLabel || 'x', text: minus(fmtPlain.format(q.x)) }, { slot: q.k.slot, name: m.yLabel || 'y', text: formatValue(q.y, m.unit) }], x: q.px, y: q.py },
				marks: [],
			}));
			dotFor = (t) => [{ x: list[t].px, y: list[t].py, slot: list[t].k.slot }];
			pick = (x, y) => {
				let best = 30 * 30;
				let found: number | null = null;
				list.forEach((q, i) => {
					const d = (q.px - x) ** 2 + (q.py - y) ** 2;
					if (d < best) (best = d), (found = i);
				});
				return found;
			};
		} else if (kind === 'bar') {
			const group = Math.min(bw * 0.72, vis.length * (stackable ? 44 : 30) + 14, stackable ? 56 : Infinity);
			const perCat: Element[][] = m.cats.map(() => []);
			m.cats.forEach((c, j) => {
				let pos = 0;
				let neg = 0;
				vis.forEach((x, k) => {
					const v = value(x, j);
					if (v === null) return;
					let r: Element;
					if (stackable) {
						const base = v >= 0 ? pos : neg;
						const top = base + v;
						if (v >= 0) pos = top;
						else neg = top;
						r = mark('rect', { x: cx(j) - group / 2, y: Math.min(sy(top), sy(base)), width: group, height: Math.max(1, Math.abs(sy(top) - sy(base))), rx: 2, class: `g-chart-mark g-chart-bar g-chart-stacked g-chart-c${x.slot}` }, title(x, c, v));
					} else {
						const bwid = group / vis.length;
						const wid = Math.max(2, bwid - (vis.length > 1 ? 2 : 0));
						r = mark('rect', { x: cx(j) - group / 2 + k * bwid + (vis.length > 1 ? 1 : 0), y: Math.min(sy(v), sy(0)), width: wid, height: Math.max(1, Math.abs(sy(v) - sy(0))), rx: Math.min(3, wid / 4), class: `g-chart-mark g-chart-bar g-chart-c${x.slot}` }, title(x, c, v));
					}
					perCat[j].push(r);
				});
			});
			targets = m.cats.map((_, j) => ({ tip: tipFor(j), marks: perCat[j], band: [cx(j) - bw / 2, bw] }));
		} else {
			// line / area over categories (stacked: cumulative, nulls count as 0)
			const acc = m.cats.map(() => 0);
			const ys = new Map<CSeries, (number | null)[]>();
			for (const x of vis) {
				const base = acc.slice();
				const top = m.cats.map((_, j) => {
					const v = value(x, j);
					if (!stackable) return v;
					acc[j] += v ?? 0;
					return acc[j];
				});
				ys.set(x, top);
				const segs: string[] = [];
				const fill: string[] = [];
				let run: number[] = [];
				const flush = () => {
					if (!run.length) return;
					segs.push(run.map((j, i) => `${i ? 'L' : 'M'}${cx(j).toFixed(1)},${sy(top[j]!).toFixed(1)}`).join(''));
					if (kind === 'area') {
						const b = stackable ? run.map((j) => sy(base[j])) : run.map(() => sy(clamp(0, ylo, yhi)));
						const back = run.map((j, i) => `L${cx(j).toFixed(1)},${b[i].toFixed(1)}`).reverse().join('');
						fill.push(`${segs[segs.length - 1]}${back}Z`);
					}
					run = [];
				};
				top.forEach((v, j) => (v === null ? flush() : run.push(j)));
				flush();
				if (kind === 'area') s('path', { d: fill.join(''), class: `g-chart-fill g-chart-c${x.slot}` }, marks);
				s('path', { d: segs.join(''), class: `g-chart-path g-chart-c${x.slot}` }, marks);
			}
			for (const x of vis) {
				const top = ys.get(x)!;
				if (top.filter((v) => v !== null).length > 40) continue;
				top.forEach((v, j) => {
					if (v !== null) mark('circle', { cx: cx(j).toFixed(1), cy: sy(v).toFixed(1), r: 3.5, class: `g-chart-mark g-chart-point g-chart-c${x.slot}` }, title(x, m.cats[j], value(x, j) ?? 0));
				});
			}
			targets = m.cats.map((_, j) => ({ tip: tipFor(j), marks: [], band: [cx(j) - bw / 2, bw] }));
			dotFor = (j) => vis.flatMap((x) => (ys.get(x)![j] === null ? [] : [{ x: cx(j), y: sy(ys.get(x)![j]!), slot: x.slot }]));
		}
		hoverDots = s('g', { class: 'g-chart-hoverdots' }, svg);
		if (!m.numericX) pick = (x) => (x < pad.left || x > pad.left + plotW ? null : clamp(Math.floor((x - pad.left) / bw), 0, n - 1));
		s('rect', { x: 0, y: 0, width, height, class: 'g-chart-hit' }, svg);
	}

	function drawPie(svg: SVGSVGElement, width: number, height: number): void {
		const m = model;
		const first = m.series[0];
		let slices = first.values.map((v, j) => ({ label: m.cats[j] ?? String(j + 1), value: v ?? 0, j })).filter((d) => d.value > 0);
		if (m.legacy) slices.sort((a, b) => b.value - a.value);
		if (slices.length > 8) {
			const keep = new Set([...slices].sort((a, b) => b.value - a.value).slice(0, 7));
			const rest = slices.filter((d) => !keep.has(d));
			slices = [...slices.filter((d) => keep.has(d)), { label: 'Other', value: rest.reduce((t, d) => t + d.value, 0), j: -1 }];
		}
		const total = slices.reduce((t, d) => t + d.value, 0);
		const cx = width / 2;
		const cy = height / 2;
		const R = Math.min(width, height) / 2 - 8;
		const r0 = m.kind === 'donut' ? R * 0.6 : 0;
		const marks = s('g', { class: 'g-chart-marks' }, svg);
		const pct = (v: number) => `${fmtPlain.format(+((v / total) * 100).toFixed(1))}%`;
		let a = -Math.PI / 2;
		const spans: [number, number][] = [];
		const els: Element[] = [];
		slices.forEach((d, i) => {
			const slot = (i % 6) + 1;
			const b = a + (d.value / total) * Math.PI * 2;
			const pt = (rad: number, ang: number) => `${(cx + rad * Math.cos(ang)).toFixed(2)},${(cy + rad * Math.sin(ang)).toFixed(2)}`;
			let path: string;
			if (slices.length === 1) {
				const ring = (rad: number, sweep: number) => `M${cx},${cy - rad}A${rad},${rad} 0 1 ${sweep} ${cx},${cy + rad}A${rad},${rad} 0 1 ${sweep} ${cx},${cy - rad}Z`;
				path = ring(R, 1) + (r0 ? ring(r0, 0) : '');
			} else {
				const big = b - a > Math.PI ? 1 : 0;
				path = r0 ? `M${pt(R, a)}A${R},${R} 0 ${big} 1 ${pt(R, b)}L${pt(r0, b)}A${r0},${r0} 0 ${big} 0 ${pt(r0, a)}Z` : `M${cx},${cy}L${pt(R, a)}A${R},${R} 0 ${big} 1 ${pt(R, b)}Z`;
			}
			const e = s('path', { d: path, 'fill-rule': 'evenodd', class: `g-chart-mark g-chart-slice g-chart-c${slot}` }, marks);
			s('title', {}, e).textContent = `${d.label}: ${fmtPlain.format(d.value)} (${pct(d.value)})`;
			els.push(e);
			spans.push([a, b]);
			if (d.value / total > 0.06) {
				const mid = (a + b) / 2;
				const lr = r0 ? (R + r0) / 2 : R * 0.64;
				s('text', { x: (cx + Math.cos(mid) * lr).toFixed(1), y: (cy + Math.sin(mid) * lr).toFixed(1), dy: '0.35em', 'text-anchor': 'middle', class: 'g-chart-slice-label' }, svg).textContent = `${Math.round((d.value / total) * 100)}%`;
			}
			a = b;
			const li = h('li', 'g-chart-key');
			li.append(h('span', `g-chart-swatch g-chart-c${slot}`), h('span', 'g-chart-key-label', d.label), h('span', 'g-chart-key-value', pct(d.value)));
			legend.append(li);
		});
		if (r0) {
			s('text', { x: cx, y: cy - 2, 'text-anchor': 'middle', class: 'g-chart-center' }, svg).textContent = formatValue(total, m.unit);
			s('text', { x: cx, y: cy + 16, 'text-anchor': 'middle', class: 'g-chart-axis' }, svg).textContent = 'Total';
		}
		targets = slices.map((d, i) => {
			const mid = (spans[i][0] + spans[i][1]) / 2;
			return { tip: { title: d.label, rows: [{ slot: (i % 6) + 1, name: first.name, text: `${formatValue(d.value, m.unit)} · ${pct(d.value)}` }], x: cx + Math.cos(mid) * R * 0.8, y: cy + Math.sin(mid) * R * 0.8 }, marks: [els[i]] };
		});
		pick = (x, y) => {
			const r = Math.hypot(x - cx, y - cy);
			if (r > R || r < r0) return null;
			let ang = Math.atan2(y - cy, x - cx);
			if (ang < -Math.PI / 2) ang += Math.PI * 2;
			const i = spans.findIndex(([s0, s1]) => ang >= s0 && ang < s1);
			return i < 0 ? null : i;
		};
		s('rect', { x: 0, y: 0, width, height, class: 'g-chart-hit' }, svg);
	}

	// ---- hover, tap and keyboard ----
	function hideTip(): void {
		tip.hidden = true;
		tip.replaceChildren();
		svgEl?.removeAttribute('data-hover');
		for (const t of targets) for (const e of t.marks) e.removeAttribute('data-on');
		band?.setAttribute('visibility', 'hidden');
		hoverDots?.replaceChildren();
	}
	function show(i: number | null, at?: { x: number; y: number }, announce = false): void {
		hideTip();
		hover = i;
		if (i === null || !targets[i]) return void (hover = null);
		const t = targets[i];
		svgEl?.setAttribute('data-hover', '');
		for (const e of t.marks) e.setAttribute('data-on', '');
		if (band && t.band) {
			band.setAttribute('x', t.band[0].toFixed(1));
			band.setAttribute('width', t.band[1].toFixed(1));
			band.setAttribute('visibility', 'visible');
		}
		if (hoverDots) for (const d of dotFor(i)) s('circle', { cx: d.x.toFixed(1), cy: d.y.toFixed(1), r: 4.5, class: `g-chart-hoverdot g-chart-c${d.slot}` }, hoverDots);
		tip.append(h('div', 'g-chart-tip-title', t.tip.title));
		for (const r of t.tip.rows) {
			const row = h('div', 'g-chart-tip-row');
			row.append(h('span', r.slot ? `g-chart-swatch g-chart-c${r.slot}` : 'g-chart-swatch g-chart-swatch-none'), h('span', 'g-chart-tip-name', r.name), h('b', 'g-chart-tip-value', r.text));
			tip.append(row);
		}
		tip.hidden = false;
		const pw = plot.clientWidth || W || 560;
		const tw = tip.offsetWidth;
		const th = tip.offsetHeight;
		const ax = at?.x ?? t.tip.x;
		const ay = at?.y ?? t.tip.y;
		let x = ax + 14;
		if (x + tw > pw) x = ax - 14 - tw;
		tip.style.left = `${Math.round(clamp(x, 0, Math.max(0, pw - tw)))}px`;
		tip.style.top = `${Math.round(clamp(ay - 10, 0, Math.max(0, (svgEl?.height.baseVal.value ?? 300) - th)))}px`;
		if (announce) live.textContent = `${t.tip.title}: ${t.tip.rows.map((r) => `${r.name} ${r.text}`).join(', ')}`;
	}
	const pos = (e: PointerEvent) => {
		const r = canvas.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	};
	plot.addEventListener('pointermove', (e) => {
		const p = pos(e);
		const i = pick(p.x, p.y);
		if (i === null) {
			if (hover !== null) show(null);
		} else show(i, p);
	});
	plot.addEventListener('pointerdown', (e) => {
		const p = pos(e);
		show(pick(p.x, p.y), p);
	});
	plot.addEventListener('pointerleave', (e) => {
		if (e.pointerType === 'mouse') show(null);
	});
	plot.addEventListener('focus', () => {
		if (hover === null && targets.length && plot.matches(':focus-visible')) show(0, undefined, true);
	});
	plot.addEventListener('blur', () => show(null));
	plot.addEventListener('keydown', (e) => {
		if (!targets.length) return;
		const last = targets.length - 1;
		const cur = hover ?? -1;
		const next = { ArrowRight: cur + 1, ArrowDown: cur + 1, ArrowLeft: cur - 1, ArrowUp: cur - 1, Home: 0, End: last }[e.key];
		if (e.key === 'Escape') return show(null);
		if (next === undefined) return;
		e.preventDefault();
		show(clamp(next < 0 ? last : next > last ? 0 : next, 0, last), undefined, true);
	});

	const ro = new ResizeObserver(() => {
		const w = Math.round(canvas.clientWidth);
		if (w > 0 && Math.abs(w - W) > 1) {
			W = w;
			draw();
		}
	});
	ro.observe(canvas);
	ctx.onCleanup(() => ro.disconnect());
	hooks.set(el, draw);
	return el;
}

// ---- the DOM side of the definitions in figures.ts -------------------------------------

export const graph: ComponentImpl = {
	create: graphCreate,
	update(el, p, changed) {
		const foot = el.querySelector('.g-fig-foot') as HTMLElement;
		if (changed.has('caption')) setText(foot.querySelector('.g-fig-caption') as HTMLElement, p.caption);
		if (changed.has('x') || changed.has('y') || changed.has('equal') || changed.has('params') || changed.has('functions') || changed.has('points') || changed.has('lines')) {
			const g = graphs.get(el)!;
			if (changed.has('x') || changed.has('y') || changed.has('equal') || changed.has('params')) hooks.get(el)!();
			else (g.compile(), g.draw());
		} else graphs.get(el)!.draw();
	},
};

export const chart: ComponentImpl = {
	create: chartCreate,
	update(el, p, changed) {
		if (changed.has('title')) setText(el.firstElementChild as HTMLElement, p.title);
		if (changed.has('caption')) setText(el.querySelector('.g-chart-caption') as HTMLElement, p.caption);
		hooks.get(el)!();
	},
};
