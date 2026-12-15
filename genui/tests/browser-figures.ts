// Real-browser checks of the figures package: graph (sampling, implicit curves,
// discontinuities, pan / zoom / pinch / keyboard, sliders, reset, legend, errors),
// chart (tooltips, stacking, pie percentages, legend toggles, keyboard), calc bindings,
// cleanup and performance (numbers in window.__perf).
import { graphs } from '../src/components/figures-impl.ts';
import { hooks } from '../src/components/layout.ts';
import { assert, equal, frame, mount, test, until } from './harness.ts';

// Count live ResizeObservers to prove cleanup.
const live = new Set<ResizeObserver>();
const RO = window.ResizeObserver;
window.ResizeObserver = class extends RO {
	constructor(cb: ResizeObserverCallback) {
		super(cb);
		live.add(this);
	}
	disconnect() {
		live.delete(this);
		super.disconnect();
	}
};

const perf: Record<string, number> = {};
(window as unknown as { __perf: typeof perf }).__perf = perf;

const W = 600;
const H = 372; // clamp(600 × 0.62, 240, 380)

async function graph(props: Record<string, unknown>, state: Record<string, unknown> = {}) {
	const t = mount({ version: 1, id: 'g', revision: 1, state, root: { id: 'g', type: 'graph', ...props } });
	t.el.style.width = `${W + 2}px`; // + the plot border
	const svg = await until(() => {
		const s = t.$('g').querySelector('svg.g-graph-svg');
		return s?.getAttribute('width') === String(W) ? (s as SVGSVGElement) : null;
	}, 'graph sized to its container');
	const view = () => svg.dataset.view!.split(' ').map(Number);
	return { ...t, svg, plot: t.$('g').querySelector('.g-graph-plot') as HTMLElement, view };
}

/** Subpaths of an SVG path of M/L/Z commands with space-separated coordinates. */
function subpaths(d: string): { pts: [number, number][]; closed: boolean }[] {
	const out: { pts: [number, number][]; closed: boolean }[] = [];
	for (const m of d.matchAll(/([MLZ])(?:(-?[\d.]+) (-?[\d.]+))?/g)) {
		if (m[1] === 'M') out.push({ pts: [[+m[2], +m[3]]], closed: false });
		else if (m[1] === 'L') out[out.length - 1].pts.push([+m[2], +m[3]]);
		else out[out.length - 1].closed = true;
	}
	return out;
}
const toData = (view: number[], [px, py]: [number, number]) => [view[0] + (px / W) * (view[1] - view[0]), view[3] - (py / H) * (view[3] - view[2])];

function pointer(target: Element, type: string, x: number, y: number, o: PointerEventInit = {}) {
	const r = (target.closest('.g-graph-plot, .g-chart-plot')!.querySelector('svg') as SVGSVGElement).getBoundingClientRect();
	target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, pointerId: 1, pointerType: 'mouse', button: 0, isPrimary: true, ...o }));
}
function wheel(target: Element, x: number, y: number, deltaY: number, o: WheelEventInit = {}) {
	const r = (target.querySelector('svg') as SVGSVGElement).getBoundingClientRect();
	const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: r.left + x, clientY: r.top + y, deltaY, ...o });
	target.dispatchEvent(e);
	return e;
}
const key = (target: Element, k: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

// ---- graph ---------------------------------------------------------------------------

test('graph: y = x² is one curve of ≥ 600 samples that lies on the parabola', async () => {
	const g = await graph({ functions: [{ fn: 'x^2', label: 'parabola' }] });
	const paths = g.svg.querySelectorAll('path.g-graph-curve');
	equal(paths.length, 1, 'curves');
	const sp = subpaths(paths[0].getAttribute('d')!);
	assert(sp.length === 1, `one subpath, got ${sp.length}`);
	assert(sp[0].pts.length >= 600, `≥ 600 samples, got ${sp[0].pts.length}`);
	let worst = 0;
	for (const p of sp[0].pts) {
		if (p[1] < 0 || p[1] > H) continue;
		const [x, y] = toData(g.view(), p);
		worst = Math.max(worst, Math.abs(y - x * x));
	}
	assert(worst < 0.05, `points on y = x² (worst error ${worst})`);
	assert(paths[0].classList.contains('g-chart-c1') && getComputedStyle(paths[0]).stroke !== 'none', 'palette color c1');
	equal(g.svg.getAttribute('role'), 'img', 'svg role');
	assert(g.svg.getAttribute('aria-label')!.includes('parabola'), 'aria-label lists the function');
	equal(g.$('g').querySelector('.g-fig-key-label')!.textContent, 'parabola', 'legend');
	g.done();
});

test('graph: an implicit circle x^2 + y^2 - 4 is a closed path at radius 2', async () => {
	const g = await graph({ functions: [{ implicit: 'x^2 + y^2 - 4', color: 'c3' }], x: [-3, 3], y: [-3, 3] });
	const path = g.svg.querySelector('path[data-kind="implicit"]')!;
	assert(path.classList.contains('g-chart-c3'), 'color slot c3');
	const sp = subpaths(path.getAttribute('d')!);
	equal([sp.length, sp[0].closed], [1, true], 'one closed loop');
	let worst = 0;
	for (const p of sp[0].pts) worst = Math.max(worst, Math.abs(Math.hypot(...toData(g.view(), p)) - 2));
	assert(worst < 0.02, `radius 2 (worst ${worst})`);
	assert(sp[0].pts.length > 100, 'smooth');
	equal(g.$('g').querySelector('.g-fig-key-label')!.textContent, 'x^2 + y^2 - 4 = 0', 'legend falls back to the equation');
	g.done();
});

test('graph: equal scale — one unit is as long on y as on x, the y range follows the plot', async () => {
	const g = await graph({ functions: [{ implicit: 'x^2 + y^2 = 4' }], x: [-5, 5], y: [-1, 3], equal: true });
	// 600 × 372 px: x spans 10, so y spans 6.2 around the centre of [-1, 3].
	const v = g.view();
	assert(Math.abs(v[0] + 5) < 1e-9 && Math.abs(v[1] - 5) < 1e-9, `x kept: ${v}`);
	assert(Math.abs(v[2] + 2.1) < 1e-6 && Math.abs(v[3] - 4.1) < 1e-6, `y follows the shape: ${v}`);
	const box = (g.svg.querySelector('path[data-kind="implicit"]') as SVGPathElement).getBBox();
	assert(Math.abs(box.width - box.height) < 2 && Math.abs(box.width - 240) < 3, `the circle (radius 2 = 120 px) is round: ${box.width} × ${box.height}`);
	// Zooming keeps it square; so does a narrower plot.
	pointer(g.plot, 'pointerdown', 300, 186);
	pointer(g.plot, 'pointerup', 300, 186);
	g.plot.focus();
	g.plot.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
	await raf();
	const z = g.view();
	assert(Math.abs((z[3] - z[2]) / (z[1] - z[0]) - 372 / 600) < 1e-6, `zoomed, still square: ${z}`);
	g.el.style.width = '402px'; // 400 px plot: 400 × 248
	await until(() => g.svg.getAttribute('width') === '400', 'resized');
	const r = g.view();
	assert(Math.abs((r[3] - r[2]) / (r[1] - r[0]) - 248 / 400) < 1e-6, `resized, still square: ${r}`);
	// Off again: the given y range is back.
	g.runtime.host.applyPatch({ type: 'patch', document: 'g', baseRevision: 1, operations: [{ op: 'setProps', id: 'g', props: { equal: false } }] });
	await frame();
	equal(g.view().slice(2), [-1, 3], 'y range as given');
	g.done();
});

test('graph: discontinuities are not bridged (tan x, 1/x); domain edges are reached (√(4 − x²))', async () => {
	const g = await graph({ functions: [{ fn: 'tan(x)' }, { fn: '1/x' }, { fn: 'sqrt(4 - x^2)' }] });
	const [tan, inv, semi] = [...g.svg.querySelectorAll('path.g-graph-curve')].map((p) => subpaths(p.getAttribute('d')!));
	equal([tan.length, inv.length, semi.length], [4 + 1, 2, 1], 'subpaths: tan has 4 poles in [-5, 5], 1/x one, the semicircle none');
	for (const curve of [tan, inv]) {
		for (const s of curve) {
			for (let i = 1; i < s.pts.length; i++) {
				const [a, b] = [s.pts[i - 1][1], s.pts[i][1]];
				assert(!((a < 0 && b > H) || (b < 0 && a > H)), 'no segment crosses the whole plot');
			}
		}
	}
	const pts = semi[0].pts.map((p) => toData(g.view(), p));
	assert(Math.abs(pts[0][0] + 2) < 0.01 && Math.abs(pts[pts.length - 1][0] - 2) < 0.01, `semicircle from -2 to 2 (${pts[0][0]}, ${pts[pts.length - 1][0]})`);
	assert(Math.abs(pts[0][1]) < 0.05, 'and down to y ≈ 0');
	g.done();
});

test('graph: drag pans, pinch zooms, wheel zooms only when focused or with ctrl, keys pan/zoom/reset', async () => {
	const g = await graph({ functions: [{ fn: 'x' }] });
	equal(g.view(), [-5, 5, -5, 5], 'initial view');
	pointer(g.plot, 'pointerdown', 300, 186);
	pointer(g.plot, 'pointermove', 360, 186);
	pointer(g.plot, 'pointerup', 360, 186);
	await raf();
	equal(g.view(), [-6, 4, -5, 5], 'dragged 60 px right = 1 unit');
	// Not focused: the page scrolls, a hint explains.
	const before = g.view();
	const e1 = wheel(g.plot, 300, 186, -200);
	await raf();
	equal([g.view(), e1.defaultPrevented, (g.plot.querySelector('.g-graph-hint') as HTMLElement).hidden], [before, false, false], 'wheel ignored without focus, hint shown');
	const e2 = wheel(g.plot, 300, 186, -50, { ctrlKey: true });
	await raf();
	assert(e2.defaultPrevented && g.view()[1] - g.view()[0] < 10, 'ctrl + wheel (trackpad pinch) zooms');
	g.plot.focus();
	equal(document.activeElement, g.plot, 'focused');
	const span = g.view()[1] - g.view()[0];
	wheel(g.plot, 300, 186, 200);
	await raf();
	assert(g.view()[1] - g.view()[0] > span, 'focused: wheel down zooms out');
	key(g.plot, '0');
	equal(g.view(), [-5, 5, -5, 5], '0 resets');
	key(g.plot, 'ArrowRight');
	equal(g.view(), [-4, 6, -5, 5], 'ArrowRight pans 10 %');
	key(g.plot, '+');
	assert(Math.abs(g.view()[1] - g.view()[0] - 8) < 1e-9, '+ zooms in 1.25×');
	key(g.plot, '0');
	// Pinch: two touch pointers moving apart double the zoom.
	pointer(g.plot, 'pointerdown', 250, 186, { pointerId: 11, pointerType: 'touch' });
	pointer(g.plot, 'pointerdown', 350, 186, { pointerId: 12, pointerType: 'touch' });
	pointer(g.plot, 'pointermove', 450, 186, { pointerId: 12, pointerType: 'touch' });
	pointer(g.plot, 'pointerup', 450, 186, { pointerId: 12, pointerType: 'touch' });
	pointer(g.plot, 'pointerup', 250, 186, { pointerId: 11, pointerType: 'touch' });
	await raf();
	assert(Math.abs(g.view()[1] - g.view()[0] - 5) < 1e-6, `pinch to twice the distance halves the span (${g.view()})`);
	assert(g.plot.hasAttribute('data-active'), 'after a touch the graph takes one-finger gestures');
	g.plot.dispatchEvent(new FocusEvent('focusout', { relatedTarget: document.body }));
	assert(!g.plot.hasAttribute('data-active'), 'leaving gives touch scrolling back to the page');
	// Double-click resets too.
	g.plot.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
	equal(g.view(), [-5, 5, -5, 5], 'double-click resets');
	g.done();
});

test('graph: hovering traces the nearest curve and shows its coordinates', async () => {
	const g = await graph({ functions: [{ fn: 'x^2', color: 'c2' }] });
	// x = 1 → px 360; y = 1 → py = 372 - 6/10 × 372 = 148.8
	pointer(g.plot, 'pointermove', 360, 155);
	const dot = g.svg.querySelector('.g-graph-trace')!;
	equal([dot.getAttribute('visibility'), Math.round(+dot.getAttribute('cy')!)], ['visible', 149], 'trace dot on the curve');
	equal(g.$('g').querySelector('.g-graph-readout')!.textContent, '(1, 1)', 'readout');
	pointer(g.plot, 'pointerleave', 360, 155);
	assert((g.$('g').querySelector('.g-graph-readout') as HTMLElement).hidden, 'hidden on leave');
	g.done();
});

test('graph: sliders move curves and points live; reset restores view and values', async () => {
	const g = await graph({ functions: [{ fn: 'a*x' }], points: [{ x: 1, y: 'a', label: 'P' }], params: [{ name: 'a', min: 0, max: 2, value: 1 }, { name: 'b', min: -5, max: 5 }] });
	const sliders = g.$('g').querySelectorAll<HTMLInputElement>('.g-graph-param input');
	equal([sliders.length, sliders[0].step, sliders[1].value, sliders[1].step], [2, '0.02', '0', '0.1'], 'nice steps, midpoint default');
	const cy = () => +g.svg.querySelector('.g-graph-point')!.getAttribute('cy')!;
	const d0 = g.svg.querySelector('.g-graph-curve')!.getAttribute('d');
	equal(Math.round(cy()), Math.round(H - (6 / 10) * H), 'P at (1, 1)');
	sliders[0].value = '2';
	sliders[0].dispatchEvent(new Event('input', { bubbles: true }));
	await raf();
	equal(Math.round(cy()), Math.round(H - (7 / 10) * H), 'P follows a = 2');
	assert(g.svg.querySelector('.g-graph-curve')!.getAttribute('d') !== d0, 'curve redrawn');
	equal(g.$('g').querySelector('.g-graph-param-value')!.textContent, '2', 'value shown');
	assert(g.svg.getAttribute('aria-label')!.includes('a = 2'), 'text alternative follows');
	pointer(g.plot, 'pointerdown', 300, 186);
	pointer(g.plot, 'pointermove', 400, 186);
	pointer(g.plot, 'pointerup', 400, 186);
	g.$('g').querySelector<HTMLButtonElement>('button[aria-label="Reset view"]')!.click();
	equal([g.view(), g.$('g').querySelector<HTMLInputElement>('.g-graph-param input')!.value, Math.round(cy())], [[-5, 5, -5, 5], '1', Math.round(H - (6 / 10) * H)], 'reset');
	g.done();
});

test('graph: legend hides a curve; bad formulas show an error and the rest still draws', async () => {
	const g = await graph({ functions: [{ fn: 'foo(x)' }, { fn: 'x', label: 'line' }, { fn: 'x + y' }], params: [{ name: 'sin', min: 0, max: 1 }] });
	const err = g.$('g').querySelector('.g-graph-error')!.textContent!;
	assert(err.includes('Could not draw y = foo(x): unknown function "foo"'), err);
	assert(err.includes('give an equation in x and y as "implicit"'), 'y in fn');
	assert(err.includes('"sin" cannot be a parameter name'), 'bad param');
	equal(g.svg.querySelectorAll('.g-graph-curve').length, 1, 'the valid one is drawn');
	const toggle = g.$('g').querySelectorAll<HTMLButtonElement>('.g-fig-toggle')[1];
	toggle.click();
	equal([g.svg.querySelectorAll('.g-graph-curve').length, toggle.getAttribute('aria-pressed')], [0, 'false'], 'hidden');
	toggle.click();
	equal(g.svg.querySelectorAll('.g-graph-curve').length, 1, 'shown again');
	equal(g.errors, [], 'no runtime errors');
	g.done();
});

test('graph: functions bound to state update with setState; no agent HTML reaches the DOM', async () => {
	const g = await graph({ functions: { bind: 'fs' }, points: [{ x: 0, y: 0, label: '<img src=x onerror=alert(1)>' }] }, { fs: [{ fn: 'x' }] });
	g.runtime.host.applyPatch({ type: 'patch', document: 'g', baseRevision: 1, operations: [{ op: 'setState', path: 'fs', value: [{ fn: 'x' }, { fn: '-x' }] }] });
	await frame();
	equal(g.svg.querySelectorAll('.g-graph-curve').length, 2, 'two curves');
	equal([g.$('g').querySelectorAll('img').length, g.svg.querySelector('.g-graph-label')!.textContent], [0, '<img src=x onerror=alert(1)>'], 'labels are text');
	g.done();
});

// ---- chart ---------------------------------------------------------------------------

async function chart(props: Record<string, unknown>) {
	const t = mount({ version: 1, id: 'c', revision: 1, root: { id: 'c', type: 'chart', ...props } });
	t.el.style.width = `${W}px`;
	const svg = await until(() => {
		const s = t.$('c').querySelector('svg');
		return s?.getAttribute('width') === String(W) ? (s as SVGSVGElement) : null;
	}, 'chart sized');
	const plot = t.$('c').querySelector('.g-chart-plot') as HTMLElement;
	const tip = () => (plot.querySelector('.g-chart-tip') as HTMLElement).hidden ? '' : plot.querySelector('.g-chart-tip')!.textContent;
	/** x of the category label `c`. */
	const catX = (c: string) => +[...t.$('c').querySelectorAll('svg text')].find((x) => x.textContent === c)!.getAttribute('x')!;
	return { ...t, svg, plot, tip, catX };
}

test('chart: hover shows every series for the category, tap does too, the band highlights', async () => {
	const c = await chart({ kind: 'bar', categories: ['A', 'B', 'C'], series: [{ name: 'S1', data: [1, 2, 3] }, { name: 'S2', data: [4, 5, 6], color: 'c4' }], y: { unit: '%' } });
	equal(c.svg.querySelectorAll('.g-chart-bar').length, 6, 'grouped bars');
	const hit = c.svg.querySelector('.g-chart-hit')!;
	pointer(hit, 'pointermove', c.catX('B'), 150);
	equal(c.tip(), 'BS12%S25%', 'tooltip');
	equal(c.svg.querySelectorAll('[data-on]').length, 2, 'the category is highlighted');
	equal(c.svg.querySelector('.g-chart-band')!.getAttribute('visibility'), 'visible', 'band');
	pointer(hit, 'pointerleave', 0, 0);
	equal(c.tip(), '', 'hidden on leave');
	pointer(hit, 'pointerdown', c.catX('C'), 150, { pointerType: 'touch' });
	equal(c.tip(), 'CS13%S26%', 'tap');
	assert(c.$('c').querySelector('.g-chart-bar.g-chart-c4'), 'series color slot');
	equal(c.$('c').querySelectorAll('table th[scope="col"]').length, 3, 'data table for assistive tech');
	c.done();
});

test('chart: stacked bars stack positives up and negatives down; the tooltip has the total', async () => {
	const c = await chart({ kind: 'bar', stacked: true, categories: ['A', 'B'], series: [{ name: 'In', data: [3, 4] }, { name: 'Out', data: [-1, -2] }, { name: 'More', data: [2, 1] }] });
	const zero = +c.svg.querySelector('.g-chart-zero')!.getAttribute('y1')!;
	const bars = [...c.svg.querySelectorAll('.g-chart-bar')].map((r) => ({ y: +r.getAttribute('y')!, h: +r.getAttribute('height')! }));
	equal(bars.length, 6, 'segments');
	assert(Math.abs(bars[1].y - zero) < 0.5, 'the negative segment hangs from the zero line');
	assert(Math.abs(bars[2].y + bars[2].h - bars[0].y) < 0.5, 'the third positive sits on the first');
	pointer(c.svg.querySelector('.g-chart-hit')!, 'pointermove', c.catX('A'), 100);
	assert(c.tip()!.endsWith('Total4'), `total 3 − 1 + 2 = 4: ${c.tip()}`);
	c.done();
});

test('chart: pie and donut percentages sum to 100; slices have tooltips', async () => {
	for (const kind of ['pie', 'donut']) {
		const c = await chart({ kind, categories: ['a', 'b', 'c'], series: [{ name: 'n', data: [1, 1, 1] }] });
		const pcts = [...c.$('c').querySelectorAll('.g-chart-key-value')].map((e) => parseFloat(e.textContent!));
		assert(Math.abs(pcts.reduce((a, b) => a + b, 0) - 100) < 0.2, `${kind}: ${pcts}`);
		equal(c.svg.querySelectorAll('.g-chart-slice').length, 3, `${kind} slices`);
		// The first slice spans 12 to 4 o'clock: aim at 2 o'clock.
		const r = (Math.min(W, +c.svg.getAttribute('height')!) / 2 - 8) * 0.8;
		pointer(c.svg.querySelector('.g-chart-hit')!, 'pointermove', W / 2 + r * Math.cos(-Math.PI / 6), +c.svg.getAttribute('height')! / 2 + r * Math.sin(-Math.PI / 6));
		assert(c.tip()!.startsWith('a') && c.tip()!.includes('33.3%'), `${kind} tooltip: ${c.tip()}`);
		if (kind === 'donut') assert(c.svg.querySelector('.g-chart-center')!.textContent === '3', 'donut total');
		c.done();
	}
});

test('chart: the legend hides and shows a series and rescales; arrow keys walk the categories', async () => {
	const c = await chart({ kind: 'line', categories: ['A', 'B', 'C'], series: [{ name: 'Small', data: [1, 2, 3] }, { name: 'Big', data: [100, 200, 300] }] });
	equal(c.svg.querySelectorAll('.g-chart-point').length, 6, 'dots');
	const big = c.$('c').querySelectorAll<HTMLButtonElement>('.g-fig-toggle')[1];
	big.click();
	const svg = c.$('c').querySelector('svg')!;
	equal([svg.querySelectorAll('.g-chart-point').length, c.$('c').querySelectorAll('.g-fig-toggle')[1].getAttribute('aria-pressed')], [3, 'false'], 'hidden');
	equal(document.activeElement, c.$('c').querySelectorAll('.g-fig-toggle')[1], 'focus stays on the toggle');
	assert(![...svg.querySelectorAll('text')].some((x) => x.textContent === '300'), 'y axis rescaled to the visible series');
	c.$('c').querySelectorAll<HTMLButtonElement>('.g-fig-toggle')[1].click();
	equal(c.$('c').querySelectorAll('svg .g-chart-point').length, 6, 'shown');
	c.plot.focus();
	key(c.plot, 'Home');
	equal(c.plot.querySelector('[aria-live]')!.textContent, 'A: Small 1, Big 100', 'announced');
	key(c.plot, 'ArrowRight');
	equal([c.plot.querySelector('[aria-live]')!.textContent, c.tip()], ['B: Small 2, Big 200', 'BSmall2Big200'], 'next category, tooltip shown too');
	key(c.plot, 'End');
	equal(c.plot.querySelector('[aria-live]')!.textContent, 'C: Small 3, Big 300', 'End');
	c.done();
});

test('chart: scatter shows the nearest point; old {label,value} data still works', async () => {
	const c = await chart({ kind: 'scatter', series: [{ name: 'S', data: [[1, 1], [2, 4], [3, 9]] }], x: { label: 'x' }, y: { label: 'y' } });
	const p = c.svg.querySelectorAll('.g-chart-point')[1];
	pointer(c.svg.querySelector('.g-chart-hit')!, 'pointermove', +p.getAttribute('cx')! + 3, +p.getAttribute('cy')! - 2);
	equal(c.tip(), 'Sx2y4', 'nearest point');
	c.done();
	const old = await chart({ kind: 'bar', data: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }], title: 'Old' });
	equal([old.svg.querySelectorAll('.g-chart-mark').length, old.$('c').querySelector('.g-chart-title')!.textContent], [2, 'Old'], 'legacy shape');
	old.done();
});

// ---- calc ----------------------------------------------------------------------------

test('calc: a statistic bound to a formula follows an input without the agent', async () => {
	const t = mount({
		version: 1,
		id: 'k',
		revision: 1,
		state: { price: 10, qty: 2, form: { tax: 20 } },
		root: {
			id: 'root',
			type: 'column',
			children: [
				{ id: 'qty', type: 'input', bind: 'qty' }, // text: "5" is coerced like a calculator
				{ id: 'total', type: 'statistic', label: 'Total', value: { calc: 'price * qty * (1 + t / 100)', with: { t: { bind: 'form.tax' } }, digits: 2 } },
				{ id: 'raw', type: 'text', text: { calc: 'price * qty' } },
			],
		},
	});
	const value = () => t.$('total').querySelector('.g-stat-value')!.textContent;
	const fmt = (n: number) => new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
	equal([value(), t.$('raw').textContent], [fmt(24), '20'], 'initial');
	const input = t.$('qty').querySelector('input')!;
	input.value = '5';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await frame();
	equal([value(), t.$('raw').textContent, t.sent.length], [fmt(60), '50', 0], 'updated locally');
	input.value = '';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	await frame();
	equal(value(), fmt(0), 'empty counts as 0');
	t.runtime.host.applyPatch({ type: 'patch', document: 'k', baseRevision: 1, operations: [{ op: 'setState', path: 'form.tax', value: 0 }, { op: 'setState', path: 'qty', value: 1 }] });
	equal(value(), fmt(10), 'dotted path bound through "with"');
	t.done();
});

// ---- cleanup & performance -----------------------------------------------------------

test('removal disconnects observers and cancels pending frames', async () => {
	const before = live.size;
	const t = mount({
		version: 1,
		id: 'r',
		revision: 1,
		root: { id: 'root', type: 'column', children: [
			{ id: 'g', type: 'graph', functions: [{ fn: 'a*x' }], params: [{ name: 'a', min: 0, max: 1 }] },
			{ id: 'c', type: 'chart', series: [{ data: [1, 2] }] },
		] },
	});
	await frame();
	equal(live.size - before, 2, 'one observer each');
	const slider = t.$('g').querySelector('input')!;
	slider.value = '1';
	slider.dispatchEvent(new Event('input', { bubbles: true })); // schedules a frame
	const g = t.$('g');
	const d = g.querySelector('.g-graph-curve')!.getAttribute('d');
	t.runtime.host.applyPatch({ type: 'patch', document: 'r', baseRevision: 1, operations: [{ op: 'remove', id: 'g' }, { op: 'remove', id: 'c' }] });
	await raf();
	equal([live.size - before, g.querySelector('.g-graph-curve')?.getAttribute('d') === d, t.errors], [0, true, []], 'observers gone, no redraw after removal');
	t.done();
});

test('performance: redraws during drag and implicit curves fit in a frame', async () => {
	const g = await graph({
		functions: [{ fn: 'sin(3x) * a + x^3 / 10' }, { fn: 'tan(x)' }, { fn: 'sqrt(abs(x)) * cos(x^2)' }, { implicit: 'x^4 + y^4 - 3x y - 4' }],
		params: [{ name: 'a', min: 0, max: 2 }],
	});
	const api = graphs.get(g.$('g'))!;
	const t0 = performance.now();
	for (let i = 0; i < 50; i++) api.draw();
	perf.graphRedrawMs = +((performance.now() - t0) / 50).toFixed(2);
	const g2 = await graph({ functions: [{ fn: 'x^2' }, { fn: 'sin(x)' }, { fn: 'x^3 - 2x' }] });
	const api2 = graphs.get(g2.$('g'))!;
	const t1 = performance.now();
	for (let i = 0; i < 100; i++) api2.draw();
	perf.threeExplicitCurvesMs = +((performance.now() - t1) / 100).toFixed(2);
	const g3 = await graph({ functions: [{ implicit: 'y^2 - x^3 + x - 1' }] });
	const api3 = graphs.get(g3.$('g'))!;
	const t2 = performance.now();
	for (let i = 0; i < 50; i++) api3.draw();
	perf.implicitCurveMs = +((performance.now() - t2) / 50).toFixed(2);
	const c = await chart({ kind: 'line', categories: Array.from({ length: 365 }, (_, i) => `d${i}`), series: [0, 1, 2].map((k) => ({ name: `s${k}`, data: Array.from({ length: 365 }, (_, i) => Math.sin(i / 20 + k) * 100) })) });
	const t3 = performance.now();
	for (let i = 0; i < 20; i++) hooks.get(c.$('c'))!();
	perf.chart3x365Ms = +((performance.now() - t3) / 20).toFixed(2);
	perf.samplesPerCurve = subpaths(g2.svg.querySelector('.g-graph-curve')!.getAttribute('d')!)[0].pts.length;
	console.log('[perf]', JSON.stringify(perf));
	assert(perf.threeExplicitCurvesMs < 16, `3 curves: ${perf.threeExplicitCurvesMs} ms`);
	assert(perf.implicitCurveMs < 16, `implicit: ${perf.implicitCurveMs} ms`);
	assert(perf.graphRedrawMs < 33, `mixed: ${perf.graphRedrawMs} ms`);
	[g, g2, g3, c].forEach((x) => x.done());
});
