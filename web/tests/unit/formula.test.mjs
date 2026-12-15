// formula.ts against function-plot's own evaluators (which compile code): the same numbers and intervals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { formula, parse } from '../../src/lib/demo/render/formula.ts';

const require = createRequire(import.meta.url);
const builtIn = require('built-in-math-eval');
const interval = require('interval-arithmetic-eval');

const SAME = ['x^3+7', 'sqrt(x^3+7)', 'a*x^2+b', 'y^2-x^3-7', '-x^2', '2^3^2', 'sin(x)*cos(x)', 'exp(-x^2/2)', 'abs(x-1)', 'x % 3', '(x+1)/(x-1)', 'log(x)', 'PI*x', '-(-x)', 'nthRoot(x, 3)'];

test('the same numbers as function-plot', () => {
	for (const source of SAME) {
		for (const x of [-2.5, -1, 0, 0.5, 3]) {
			const scope = { x, y: 1.5, a: 2, b: -1 };
			const want = builtIn(source).eval({ ...scope });
			const got = formula(source)({ ...scope });
			if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `${source} at ${x}`);
			else assert.equal(got, want, `${source} at ${x}`);
		}
	}
});

test('the same intervals as function-plot', () => {
	const I = interval.Interval;
	for (const source of ['y^2-x^3-7', 'x^2+y^2-a', 'sin(x)-y', 'sqrt(x)*y']) {
		const scope = { x: I.factory(0.5, 0.75), y: I.factory(-1, 2), a: 4 };
		const want = interval(source).eval({ ...scope });
		const got = formula(source)({ ...scope });
		assert.equal(got.lo, want.lo, source);
		assert.equal(got.hi, want.hi, source);
	}
});

test('implied multiplication', () => {
	assert.equal(formula('2x')({ x: 3 }), 6);
	assert.equal(formula('2x^2')({ x: 3 }), 18);
	assert.equal(formula('(x+1)(x-1)')({ x: 3 }), 8);
	assert.equal(formula('3(x)')({ x: 2 }), 6);
});

test('nothing but arithmetic', () => {
	for (const bad of ['constructor', '__proto__', 'x.constructor', 'toString()', 'hasOwnProperty(x)', 'constructor("alert(1)")()', 'x;alert(1)', '"a"', 'x=1', '[1]', '']) {
		assert.throws(() => formula(bad)({ x: 1 }), bad);
	}
	assert.throws(() => parse('sqrt(x'));
	assert.throws(() => parse('1 2 +'));
});
