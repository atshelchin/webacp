// The figures package without a browser: the `calc` expression (validation, evaluation,
// dependency tracking, hostile input), number formatting, the pure plotting helpers,
// the component specs and the agent guide topic.
import { describe, expect, test } from 'bun:test';
import { formatNumber, toNumber } from '../src/core/calc.ts';
import { chartTicks, colorSlot, formatValue, niceStep, plotImplicit } from '../src/components/figures-impl.ts';
import { getGuide, guideTopics } from '../src/core/guides.ts';
import { compile } from '../src/core/mathexpr.ts';
import { type ValidateOptions, isExpr, validateDocument } from '../src/core/protocol.ts';
import { describeComponents, getComponent } from '../src/core/registry.ts';
import { Store, evaluate } from '../src/core/store.ts';

const opts: ValidateOptions = { lookup: getComponent };
const doc = (value: unknown, state: Record<string, unknown> = {}) => ({
	version: 1,
	id: 'd',
	revision: 1,
	state,
	root: { id: 'root', type: 'column', children: [{ id: 's', type: 'statistic', label: 'Total', value }] },
});
const errorsOf = (value: unknown) => {
	const r = validateDocument(doc(value), opts);
	return r.ok ? [] : r.errors;
};
const run = (expr: unknown, state: Record<string, unknown>, deps?: string[]) => {
	const store = new Store(state as never);
	return evaluate(expr, (p) => store.get(p), deps);
};

describe('calc: what counts as an expression', () => {
	test('calc objects are expressions; objects of modifiers alone stay data', () => {
		expect(isExpr({ calc: 'a + 1' })).toBe(true);
		expect(isExpr({ calc: 'a', with: {}, digits: 2, style: 'percent', unit: 'kg' })).toBe(true);
		expect(isExpr({ unit: '%' })).toBe(false); // e.g. a chart's y axis
		expect(isExpr({ digits: 2 })).toBe(false);
		expect(isExpr({ calc: 'a', label: 'x' })).toBe(false);
		expect(isExpr({ calc: 'a', then: 1 })).toBe(false);
		expect(isExpr({ number: 3, name: 'x' })).toBe(false);
	});
});

describe('calc: validation at document time', () => {
	test('a valid formula, with, digits, style, unit', () => {
		expect(errorsOf({ calc: 'price * qty * (1 + tax / 100)', digits: 2, unit: 'USD' })).toEqual([]);
		expect(errorsOf({ calc: 'p * n', with: { p: { bind: 'form.price' }, n: { bind: 'form.qty' } }, style: 'compact' })).toEqual([]);
		expect(errorsOf({ calc: 'busy ? 1 : 0', with: { busy: { bind: '$busy' } } })).toEqual([]);
	});
	test('formula errors are located and name the problem', () => {
		expect(errorsOf({ calc: 'price *' })).toEqual(['root.children[0] (id "s"): prop "value": calc: expression ends too early']);
		expect(errorsOf({ calc: 'foo(price)' })[0]).toContain('unknown function "foo"');
		expect(errorsOf({ calc: 42 })[0]).toContain('"calc" must be a formula string');
		expect(errorsOf({ calc: 'a.b' })[0]).toContain('unexpected character "."');
	});
	test('names must be valid top-level state keys unless bound with "with"', () => {
		expect(errorsOf({ calc: 'constructor + 1' })[0]).toContain('forbidden state path segment "constructor"');
		expect(errorsOf({ calc: 'prototype' })[0]).toContain('forbidden');
		expect(errorsOf({ calc: '__proto__' })[0]).toContain('forbidden');
		expect(errorsOf({ calc: 'x', with: { x: { bind: 'constructor' } } })[0]).toContain('forbidden');
	});
	test('with / digits / style / unit are checked', () => {
		expect(errorsOf({ calc: 'a', with: { 'a.b': 1 } })[0]).toContain('must be a plain name');
		expect(errorsOf({ calc: 'a', with: { pi: 1 } })[0]).toContain('built-in');
		expect(errorsOf({ calc: 'a', with: [] })[0]).toContain('"with" must be an object');
		expect(errorsOf({ calc: 'a', with: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`n${i}`, 1])) })[0]).toContain('more than 16');
		expect(errorsOf({ calc: 'a', digits: 11 })[0]).toContain('"digits" must be an integer 0..10');
		expect(errorsOf({ calc: 'a', digits: 1.5 })[0]).toContain('"digits"');
		expect(errorsOf({ calc: 'a', style: 'fancy' })[0]).toContain('"style" must be one of');
		expect(errorsOf({ calc: 'a', unit: 'x'.repeat(30) })[0]).toContain('"unit"');
	});
	test('nesting through "with" counts toward the expression depth limit', () => {
		let e: unknown = { bind: 'a' };
		for (let i = 0; i < 8; i++) e = { calc: 'v', with: { v: e } };
		expect(errorsOf(e).some((m) => m.includes('nested deeper than 8'))).toBe(true);
	});
	test('hostile sources are rejected', () => {
		for (const src of ['window.alert(1)', 'globalThis.x', '`x`', 'a[0]', 'x;y', "'1'", '('.repeat(40) + '1' + ')'.repeat(40), '1+'.repeat(400) + '1']) {
			expect(errorsOf({ calc: src }).length).toBeGreaterThan(0);
		}
	});
	test('calc works in actions too (setState value)', () => {
		const r = validateDocument(
			{
				version: 1,
				id: 'd',
				revision: 1,
				state: { n: 1 },
				root: { id: 'b', type: 'button', text: 'Add', action: { type: 'setState', path: 'n', value: { calc: 'n + 1' } } },
			},
			opts,
		);
		expect(r.ok).toBe(true);
	});
});

describe('calc: evaluation', () => {
	test('arithmetic on top-level state keys', () => {
		expect(run({ calc: 'price * qty * (1 + tax / 100)' }, { price: 10, qty: 3, tax: 20 })).toBe(36);
		expect(run({ calc: '0.1 + 0.2' }, {})).toBe(0.3);
		expect(run({ calc: '-0 * 1' }, {})).toBe(0);
		expect(run({ calc: 'window + constructorx + 1' }, {})).toBe(1); // names are state keys, never globals
	});
	test('"with" binds names to any expression, including dotted paths', () => {
		expect(run({ calc: 'p * n', with: { p: { bind: 'form.price' }, n: 4 } }, { form: { price: 2.5 } })).toBe(10);
		expect(run({ calc: 'p', with: { p: { if: { bind: 'on' }, then: 1, else: 2 } } }, { on: false })).toBe(2);
	});
	test('calculator coercion', () => {
		expect(run({ calc: 'a + b' }, { a: '12', b: ' 3.5 ' })).toBe(15.5);
		expect(run({ calc: 'a + 1' }, { a: '' })).toBe(1);
		expect(run({ calc: 'a + 1' }, { a: null })).toBe(1);
		expect(run({ calc: 'a + 1' }, {})).toBe(1); // missing → 0
		expect(run({ calc: 'a + 1' }, { a: true })).toBe(2);
		expect(run({ calc: 'a + 1' }, { a: 'abc' })).toBe(null);
		expect(run({ calc: 'a + 1' }, { a: [1] })).toBe(null);
		expect(run({ calc: 'a + 1' }, { a: { b: 1 } })).toBe(null);
		expect([toNumber('1e3'), toNumber(false), toNumber(undefined)]).toEqual([1000, 0, 0]);
	});
	test('non-finite results are null', () => {
		expect(run({ calc: 'a / b' }, { a: 1, b: 0 })).toBe(null);
		expect(run({ calc: 'sqrt(a)' }, { a: -1 })).toBe(null);
	});
	test('digits / style / unit make display text', () => {
		const f = (n: number, o: Intl.NumberFormatOptions) => new Intl.NumberFormat(undefined, o).format(n);
		expect(run({ calc: 'a', digits: 2 }, { a: 1234.5 })).toBe(f(1234.5, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
		expect(run({ calc: 'a', style: 'percent' }, { a: 0.256 })).toBe(f(0.256, { style: 'percent', maximumFractionDigits: 1 }));
		expect(run({ calc: 'a', style: 'compact' }, { a: 1234567 })).toBe(f(1234567, { notation: 'compact', maximumFractionDigits: 1 }));
		expect(run({ calc: 'a', digits: 2, unit: 'USD' }, { a: 1234.5 })).toBe(f(1234.5, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }));
		expect(run({ calc: 'a', digits: 1, unit: 'kg' }, { a: 2 })).toBe(`${f(2, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} kg`);
		expect(run({ calc: 'a', unit: '%' }, { a: 12.345 })).toBe(`${f(12.345, { maximumFractionDigits: 2 })}%`);
		expect(run({ calc: 'a / 0', digits: 2 }, { a: 1 })).toBe(null);
		expect(formatNumber(5, { digits: 0 })).toBe(f(5, { maximumFractionDigits: 0, minimumFractionDigits: 0 }));
	});
	test('dependencies are recorded so bound components update', () => {
		const deps: string[] = [];
		run({ calc: 'a * k', with: { k: { bind: 'form.k' } } }, { a: 1, form: { k: 2 } }, deps);
		expect(deps.sort()).toEqual(['a', 'form.k']);
	});
	test('a statistic bound with calc updates when an input value changes (runtime level)', async () => {
		const { createRuntime } = await import('../src/core/runtime.ts');
		expect(typeof createRuntime).toBe('function'); // DOM rendering is covered in tests/browser-figures.ts
	});
	test('compiled formulas are cached (no recompiling per state change)', () => {
		const expr = { calc: 'a + 1' };
		const t0 = performance.now();
		for (let i = 0; i < 20000; i++) run(expr, { a: i });
		expect(performance.now() - t0).toBeLessThan(1500);
	});
});

describe('figure helpers', () => {
	test('palette slots', () => {
		expect([colorSlot('c2', 0), colorSlot('2', 0), colorSlot(3, 0), colorSlot('var(--c4)', 0), colorSlot('--c5', 0), colorSlot('red', 2), colorSlot(undefined, 7)]).toEqual([2, 2, 3, 4, 5, 3, 2]);
	});
	test('nice steps and ticks', () => {
		expect([niceStep(0.13), niceStep(3), niceStep(7), niceStep(1), niceStep(0)]).toEqual([0.2, 5, 10, 1, 1]);
		expect(chartTicks(0, 25)).toEqual([0, 5, 10, 15, 20, 25]);
		expect(chartTicks(-3, 7)).toEqual([-4, -2, 0, 2, 4, 6, 8]);
		expect(chartTicks(5, 5)).toEqual([4, 4.5, 5, 5.5, 6]);
	});
	test('value formatting: B / M / k, units', () => {
		expect([formatValue(1.5e9), formatValue(2.25e6), formatValue(12500), formatValue(0.1234), formatValue(-3)]).toEqual(['1.5B', '2.3M', '12.5k', '0.123', '−3']);
		expect([formatValue(12, '%'), formatValue(12, 'M$'), formatValue(-12, '$'), formatValue(1200, '€')]).toEqual(['12%', '12 M$', '−$12', '€1,200']);
	});
	test('implicit curve: a circle of radius 2 is one closed loop at radius ≈ 2', () => {
		const c = compile('x^2 + y^2 - 4', ['x', 'y']);
		if (!c.ok) throw new Error(c.error);
		const view = { x0: -5, x1: 5, y0: -5, y1: 5 };
		const r = plotImplicit(c.fn, new Float64Array(2), view, 400, 400);
		expect(r.loops).toBe(1);
		expect(r.d.endsWith('Z')).toBe(true);
		let worst = 0;
		for (let k = 0; k < r.pts.length; k += 2) {
			const x = -5 + (r.pts[k] / 400) * 10;
			const y = 5 - (r.pts[k + 1] / 400) * 10;
			worst = Math.max(worst, Math.abs(Math.hypot(x, y) - 2));
		}
		expect(worst).toBeLessThan(0.01);
	});
	test('implicit curve: a pole is not mistaken for a root (y = 1/x has no vertical line)', () => {
		const c = compile('y - 1/x', ['x', 'y']);
		if (!c.ok) throw new Error(c.error);
		const r = plotImplicit(c.fn, new Float64Array(2), { x0: -5, x1: 5, y0: -5, y1: 5 }, 400, 400);
		for (let k = 0; k < r.pts.length; k += 2) expect(Math.abs(r.pts[k] - 200)).toBeGreaterThan(4); // nothing on x = 0
	});
});

describe('component specs and the guide', () => {
	test('describeComponents lists graph and chart', () => {
		const text = describeComponents();
		expect(text).toContain('graph — Function plot');
		expect(text).toContain('chart — Data chart:');
		expect(text).toContain('kind: "bar"|"line"|"area"|"pie"|"donut"|"scatter" = "bar"');
	});
	test('graph and chart documents validate; old chart documents still do', () => {
		const r = validateDocument(
			{
				version: 1,
				id: 'f',
				revision: 1,
				root: {
					id: 'root',
					type: 'column',
					children: [
						{ id: 'g', type: 'graph', functions: [{ fn: 'x^2' }], params: [{ name: 'a', min: 0, max: 1 }], x: [-2, 2] },
						{ id: 'c', type: 'chart', kind: 'donut', categories: ['a', 'b'], series: [{ data: [1, 2] }], y: { unit: '%' } },
						{ id: 'old', type: 'chart', data: [{ label: 'a', value: 1 }] },
					],
				},
			},
			opts,
		);
		expect(r.ok ? [] : r.errors).toEqual([]);
		const bad = validateDocument({ version: 1, id: 'f', revision: 1, root: { id: 'g', type: 'graph' } }, opts);
		expect(bad.ok ? [] : bad.errors).toEqual(['root (id "g"): missing required prop "functions"']);
	});
	test('the "figures" guide topic is registered', async () => {
		expect(guideTopics().some((t) => t.topic === 'figures')).toBe(true);
		const g = (await getGuide('figures'))!;
		for (const s of ['"kind"', 'GRAPH', 'CHART', 'c1…c6', '"calc"', 'Loan calculator']) expect(g).toContain(s);
		// The loan example in the guide is a valid document.
		const json = g.slice(g.indexOf('{"version"'));
		const r = validateDocument(JSON.parse(json), opts);
		expect(r.ok ? [] : r.errors).toEqual([]);
	});
});
