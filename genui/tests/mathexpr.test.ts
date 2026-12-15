import { describe, expect, test } from 'bun:test';
import { FUNCTION_NAMES, MAX_DEPTH, compile } from '../src/core/mathexpr.ts';

/** Evaluates `src` with x, y, a, b bound (default x = 2, y = 3, a = 0.5, b = -1). */
const ev = (src: string, values: Record<string, number> = {}): number => {
	const c = compile(src, ['x', 'y', 'a', 'b']);
	if (!c.ok) throw new Error(`${src}: ${c.error}`);
	return c.evaluate({ x: 2, y: 3, a: 0.5, b: -1, ...values });
};
const err = (src: string, vars: readonly string[] | null = ['x']): string => {
	const c = compile(src, vars);
	if (c.ok) throw new Error(`${src} compiled`);
	return c.error;
};

describe('precedence and associativity', () => {
	const table: [string, number][] = [
		['1 + 2 * 3', 7],
		['(1 + 2) * 3', 9],
		['2 ^ 3 ^ 2', 512],
		['2 ** 3', 8],
		['-x^2', -4],
		['(-x)^2', 4],
		['-2^2', -4],
		['2^-1', 0.5],
		['2^-x^2', 2 ** -4],
		['10 - 4 - 3', 3],
		['24 / 4 / 2', 3],
		['2 * 3 / 4', 1.5],
		['1/2x', 1],
		['- - 3', 3],
		['+3', 3],
		['x - -1', 3],
		['2 * -3', -6],
		['(1 < 2) == 1', 1],
		['1 < 2 == 1', 0], // a chain: 1 < 2 && 2 == 1
		['1 + 1 == 2', 1],
		['1 < x < 3', 1],
		['3 > x > 2', 0],
		['1 || 0 && 0', 1],
		['!0 + 1', 2],
		['x > 1 ? 10 : 20', 10],
		['x > 5 ? 1 : x > 1 ? 2 : 3', 2],
		['1e-3 * 1000', 1],
		['.5 + .5', 1],
		['1.5E+2', 150],
		['|x - 5|', 3],
		['2|b|', 2],
	];
	for (const [src, want] of table) test(`${src} = ${want}`, () => expect(ev(src)).toBeCloseTo(want, 12));
});

describe('implicit multiplication', () => {
	const table: [string, number][] = [
		['2x', 4],
		['2 x', 4],
		['2(x+1)', 6],
		['(x+1)(x-1)', 3],
		['x y', 6],
		['xy', 6],
		['2x^2', 8],
		['3a b', -1.5],
		['2pi', 2 * Math.PI],
		['pix', 2 * Math.PI],
		['2e', 2 * Math.E],
		['x(y)', 6],
		['sin(x)cos(x)', Math.sin(2) * Math.cos(2)],
		['2sqrt(4)', 4],
		['ab', -0.5],
		['−x × 3 ÷ 2', -3],
		['πx', 2 * Math.PI],
		['x²', 4],
		['2x³', 16],
	];
	for (const [src, want] of table) test(`${src} = ${want}`, () => expect(ev(src)).toBeCloseTo(want, 12));
	test('a number after a value is an error, not 23', () => {
		expect(err('2 3')).toContain('missing operator before number 3');
		expect(err('(x)2')).toContain('missing operator');
	});
});

describe('functions and constants', () => {
	const cases: Record<string, [string, number]> = {
		sin: ['sin(pi/2)', 1],
		cos: ['cos(0)', 1],
		tan: ['tan(pi/4)', 1],
		sec: ['sec(0)', 1],
		csc: ['csc(pi/2)', 1],
		cot: ['cot(pi/4)', 1],
		asin: ['asin(1)', Math.PI / 2],
		acos: ['acos(1)', 0],
		atan: ['atan(1)', Math.PI / 4],
		atan2: ['atan2(1, 1)', Math.PI / 4],
		sinh: ['sinh(0)', 0],
		cosh: ['cosh(0)', 1],
		tanh: ['tanh(0)', 0],
		asinh: ['asinh(0)', 0],
		acosh: ['acosh(1)', 0],
		atanh: ['atanh(0)', 0],
		exp: ['exp(1)', Math.E],
		ln: ['ln(e)', 1],
		log: ['log(e^2)', 2],
		log2: ['log2(8)', 3],
		log10: ['log10(1000)', 3],
		sqrt: ['sqrt(16)', 4],
		cbrt: ['cbrt(-27)', -3],
		abs: ['abs(-3)', 3],
		floor: ['floor(-1.5)', -2],
		ceil: ['ceil(1.2)', 2],
		round: ['round(2.5)', 3],
		trunc: ['trunc(-1.7)', -1],
		sign: ['sign(-4)', -1],
		min: ['min(3, 1, 2)', 1],
		max: ['max(3, 1, 2)', 3],
		hypot: ['hypot(3, 4)', 5],
		pow: ['pow(2, 10)', 1024],
		mod: ['mod(-1, 3)', 2],
	};
	test('every function has a case', () => expect(Object.keys(cases).sort()).toEqual([...FUNCTION_NAMES].sort()));
	for (const [name, [src, want]] of Object.entries(cases)) test(`${name}: ${src}`, () => expect(ev(src)).toBeCloseTo(want, 12));
	test('log with a base, round with digits (half away from zero)', () => {
		expect(ev('log(8, 2)')).toBeCloseTo(3, 12);
		expect(ev('round(1.005 * 1000, 0)')).toBe(1005);
		expect(ev('round(3.14159, 2)')).toBe(3.14);
		expect(ev('round(-2.5)')).toBe(-3);
		expect(ev('round(1, 99)')).toBeNaN();
	});
	test('constants', () => {
		expect(ev('pi')).toBe(Math.PI);
		expect(ev('tau')).toBe(2 * Math.PI);
		expect(ev('e')).toBe(Math.E);
	});
	test('arity is checked at compile time', () => {
		expect(err('sin(1, 2)')).toBe('sin() takes 1 argument, got 2');
		expect(err('atan2(1)')).toBe('atan2() takes 2 arguments, got 1');
		expect(err('log()')).toBe('log() takes 1 or 2 arguments, got 0');
		expect(err('min()')).toBe('min() takes at least 1 argument, got 0');
	});
});

describe('errors name the problem', () => {
	test('unknown names and functions', () => {
		expect(err('foo(x)')).toBe('unknown function "foo" at position 1');
		expect(err('x + z')).toBe('unknown name "z" at position 5 (known names: x)');
		expect(err('sinx')).toContain('write sin(x)');
		expect(err('sin x')).toBe('function "sin" needs parentheses: sin(…)');
		expect(err('y', ['x'])).toContain('unknown name "y"');
	});
	test('syntax', () => {
		expect(err('')).toBe('expression is empty');
		expect(err('1 +')).toBe('expression ends too early');
		expect(err('(1 + 2')).toContain('expected ")"');
		expect(err('1 + 2)')).toBe('unexpected ")" at position 6');
		expect(err('x = 1')).toContain('use == to compare');
		expect(err('x % 2')).toContain('mod(a, b)');
		expect(err('x ? 1')).toContain('expected ":"');
	});
	test('variables must be valid, non-reserved names', () => {
		expect(err('1', ['pi'])).toContain('built-in name');
		expect(err('1', ['a b'])).toContain('invalid variable name');
	});
});

describe('hostile input', () => {
	for (const src of ['constructor', '__proto__', 'window', 'globalThis', 'this', 'prototype', 'toString()', 'x.constructor']) {
		test(`rejects ${src}`, () => expect(compile(src, ['x']).ok).toBe(false));
	}
	test('member access, indexing, strings, template literals, assignment, semicolons', () => {
		expect(err('x.y')).toBe('unexpected character "." at position 2');
		expect(err('a[0]', ['a'])).toBe('unexpected character "[" at position 2');
		expect(err('`x`')).toBe('unexpected character "`" at position 1');
		expect(err('"x"')).toBe('unexpected character "\\"" at position 1');
		expect(err("'x'")).toContain('unexpected character');
		expect(err('x; 1')).toContain('unexpected character ";"');
		expect(err('x => 1')).toContain('unexpected "="');
	});
	test('deep nesting is refused without overflowing the stack', () => {
		expect(err('('.repeat(40) + 'x' + ')'.repeat(40))).toBe(`expression is nested deeper than ${MAX_DEPTH} levels`);
		expect(err('-'.repeat(200) + 'x')).toBe(`expression is nested deeper than ${MAX_DEPTH} levels`);
		expect(err('x^'.repeat(100) + 'x')).toContain('nested deeper');
		expect(compile('('.repeat(30) + 'x' + ')'.repeat(30), ['x']).ok).toBe(true);
	});
	test('size limits', () => {
		expect(err('x+'.repeat(5000) + 'x')).toBe('expression is longer than 500 characters');
		expect(err('x²'.repeat(200))).toContain('more than 500 parts');
		expect(err('a'.repeat(70), null)).toContain('longer than 64 characters');
	});
	test('open mode collects names but never accepts reserved or member syntax', () => {
		const c = compile('price * qty * (1 + tax / 100) + pi', null);
		expect(c.ok && c.variables).toEqual(['price', 'qty', 'tax']);
		expect(c.ok && c.evaluate({ price: 10, qty: 2, tax: 10 })).toBeCloseTo(22 + Math.PI, 12);
		expect(err('a.b', null)).toContain('unexpected character "."');
		expect(err('avg(a, b)', null)).toBe('unknown function "avg" at position 1');
		expect(compile('a (b)', ['a', 'b']).ok).toBe(true); // a known variable: implicit multiplication
	});
	test('a non-string source is an error, not a throw', () => {
		expect(compile(42 as unknown as string, ['x'])).toEqual({ ok: false, error: 'expression must be a string' });
	});
});

describe('evaluation never throws', () => {
	test('numeric edge cases', () => {
		expect(ev('1/0')).toBe(Infinity);
		expect(ev('0/0')).toBeNaN();
		expect(ev('sqrt(-1)')).toBeNaN();
		expect(ev('ln(0)')).toBe(-Infinity);
		expect(ev('mod(1, 0)')).toBeNaN();
		expect(ev('10^400')).toBe(Infinity);
		expect(ev('(0/0) == (0/0)')).toBe(0);
		expect(ev('(0/0) ? 1 : 2')).toBe(2);
		expect(ev('-0')).toBe(-0);
	});
	test('missing and odd values give NaN', () => {
		const c = compile('x + 1', ['x']);
		if (!c.ok) throw new Error(c.error);
		expect(c.evaluate([])).toBeNaN();
		expect(c.evaluate({})).toBeNaN();
		expect(c.evaluate({ x: '2' } as never)).toBeNaN();
		expect(c.evaluate(null as never)).toBeNaN();
		expect(c.fn(new Float64Array([4]))).toBe(5);
		expect(c.used).toEqual(['x']);
	});
	test('constant subtrees are folded but results are identical', () => {
		const c = compile('2 * pi * x + sin(pi / 2)', ['x']);
		expect(c.ok && c.fn([1])).toBeCloseTo(2 * Math.PI + 1, 12);
	});
	test('fast enough for live graphs: 1e6 evaluations of a typical curve', () => {
		const c = compile('a*x^3 - 2*x + sin(3x) / (1 + x^2)', ['x', 'a']);
		if (!c.ok) throw new Error(c.error);
		const v = new Float64Array(2);
		v[1] = 1.5;
		const t0 = performance.now();
		let s = 0;
		for (let i = 0; i < 1e6; i++) {
			v[0] = i / 1e5;
			s += c.fn(v);
		}
		const ms = performance.now() - t0;
		expect(Number.isFinite(s)).toBe(true);
		expect(ms).toBeLessThan(1500);
	});
});
