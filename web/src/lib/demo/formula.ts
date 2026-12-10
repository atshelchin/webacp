// Formulas for the graphs (GraphCard), read and evaluated here without compiling code: function-plot's own
// evaluator builds JavaScript from the formula with `new Function`, which the demo page's policy does not allow
// (DESIGN.md §17): a formula comes from an agent. The same arithmetic as function-plot's: plain numbers for curves,
// interval arithmetic (its `interval-arithmetic-eval`) for implicit curves.
// @ts-expect-error: no types
import builtInMath from 'built-in-math-eval';
// @ts-expect-error: no types
import intervalMath from 'interval-arithmetic-eval';

type Node =
	| { t: 'num'; v: number }
	| { t: 'sym'; name: string }
	| { t: 'op'; op: string; a: Node; b: Node }
	| { t: 'neg'; a: Node }
	| { t: 'call'; name: string; args: Node[] };

const OPS: Record<string, string> = { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div', '%': 'mod', '^': 'pow' };

/** Reads a formula: numbers, names, + - * / % ^, unary minus, parentheses and calls (`sqrt(x^3+7)`). A number
 * or a closing parenthesis right before a name or a parenthesis multiplies (`2x`, `(x+1)(x-1)`). */
export function parse(source: string): Node {
	const tokens = source.match(/\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|[A-Za-z_][A-Za-z0-9_]*|\*\*|\S/g) ?? [];
	let at = 0;
	const peek = () => tokens[at];
	const isNum = (t: string | undefined) => !!t && /^[\d.]/.test(t);
	const isName = (t: string | undefined) => !!t && /^[A-Za-z_]/.test(t);
	const expect = (t: string) => {
		if (tokens[at] !== t) throw new SyntaxError(`expected "${t}" in "${source}"`);
		at++;
	};

	function sum(): Node {
		let a = product();
		while (peek() === '+' || peek() === '-') {
			const op = tokens[at++];
			a = { t: 'op', op, a, b: product() };
		}
		return a;
	}
	function product(): Node {
		let a = unary();
		for (;;) {
			const t = peek();
			if (t === '*' || t === '/' || t === '%') {
				at++;
				a = { t: 'op', op: t, a, b: unary() };
			} else if ((t === '(' || isName(t) || isNum(t)) && implicitAfter) {
				a = { t: 'op', op: '*', a, b: unary() };
			} else return a;
		}
	}
	function unary(): Node {
		if (peek() === '-') {
			at++;
			return { t: 'neg', a: unary() };
		}
		if (peek() === '+') {
			at++;
			return unary();
		}
		return power();
	}
	function power(): Node {
		const a = primary();
		if (peek() === '^' || peek() === '**') {
			at++;
			return { t: 'op', op: '^', a, b: unary() }; // right to left: 2^3^2 = 2^9
		}
		return a;
	}
	// Whether the last thing read may be followed by an implied multiplication.
	let implicitAfter = false;
	function primary(): Node {
		const t = tokens[at++];
		implicitAfter = false;
		if (t === undefined) throw new SyntaxError(`"${source}" ends too soon`);
		if (isNum(t)) {
			const v = Number(t);
			if (!Number.isFinite(v)) throw new SyntaxError(`"${t}" is not a number`);
			implicitAfter = true;
			return { t: 'num', v };
		}
		if (isName(t)) {
			if (peek() === '(') {
				at++;
				const args: Node[] = [];
				if (peek() !== ')') {
					args.push(sum());
					while (peek() === ',') {
						at++;
						args.push(sum());
					}
				}
				expect(')');
				implicitAfter = true;
				return { t: 'call', name: t, args };
			}
			implicitAfter = false;
			return { t: 'sym', name: t };
		}
		if (t === '(') {
			const inner = sum();
			expect(')');
			implicitAfter = true;
			return inner;
		}
		throw new SyntaxError(`unexpected "${t}" in "${source}"`);
	}

	if (!tokens.length) throw new SyntaxError('an empty formula');
	const tree = sum();
	if (at < tokens.length) throw new SyntaxError(`unexpected "${tokens[at]}" in "${source}"`);
	return tree;
}

/** A name in `obj` that is safe to use: never Object's or Function's own machinery (`constructor`, `__proto__`…). */
function lookup(obj: any, name: string): unknown {
	if (!obj || name === '__proto__' || name === 'prototype' || name === 'constructor') return undefined;
	if (Object.prototype.hasOwnProperty.call(obj, name)) return obj[name];
	if (!(name in obj) || name in Object.prototype || (typeof obj === 'function' && name in Function.prototype)) return undefined;
	return obj[name];
}

function run(node: Node, ns: any, scope: Record<string, unknown>): unknown {
	switch (node.t) {
		case 'num':
			return ns.factory(node.v);
		case 'sym': {
			const v = lookup(scope, node.name) ?? lookup(ns, node.name);
			if (v === undefined) throw new SyntaxError(`"${node.name}" is not defined`);
			return v;
		}
		case 'op':
			return ns[OPS[node.op]](run(node.a, ns, scope), run(node.b, ns, scope));
		case 'neg':
			return ns.negative(run(node.a, ns, scope));
		case 'call': {
			const fn = lookup(scope, node.name) ?? lookup(ns, node.name);
			if (typeof fn !== 'function') throw new SyntaxError(`"${node.name}" is not a function`);
			return fn.apply(ns, node.args.map((arg) => run(arg, ns, scope)));
		}
	}
}

const numbers = builtInMath.math;
const Interval = intervalMath.Interval;

/** A formula as function-plot takes one: called with the scope (`x`, `y` and the params), numbers for curves and
 * intervals for implicit curves (`{lo, hi}`), as function-plot's own evaluators are. */
export function formula(source: string): (scope: Record<string, unknown>) => unknown {
	const tree = parse(source);
	return (given) => {
		const intervals = Object.values(given).some((v) => typeof v === 'object' && v !== null && 'lo' in v);
		const ns = intervals ? Interval : numbers;
		const scope: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(given)) {
			if (typeof v === 'number') scope[k] = intervals ? Interval.factory(v) : v;
			else if (intervals && typeof v === 'object' && v !== null && 'lo' in v) scope[k] = Interval.factory((v as any).lo, (v as any).hi);
			else scope[k] = v;
		}
		return run(tree, ns, scope);
	};
}
