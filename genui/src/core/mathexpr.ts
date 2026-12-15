// A safe math expression engine: hand-written tokenizer + precedence-climbing parser
// that compiles to a tree of closures (no eval, no Function). Used by the graph
// component (functions of x, implicit curves, parameters) and by the `calc`
// expression of the protocol. Sources come from the agent: everything is bounded,
// names are looked up in Maps (never on objects), evaluation never throws.
//
// Grammar (math.js-like), lowest precedence first:
//   cond ? a : b                     (right-assoc)
//   a || b      a && b               (1 / 0)
//   a < b <= c  > >= == !=           (chains mean a < b && b <= c)
//   a + b       a - b
//   a * b       a / b   a b (implicit: 2x, 2(x+1), (x+1)(x-1), x y — same precedence as *)
//   -a  +a  !a                       (unary binds looser than ^: -x^2 = -(x^2))
//   a ^ b  (also **)                 (right-assoc: 2^3^2 = 2^9; 2^-x allowed)
//   number (1, .5, 1e-3), name, f(args), (expr), |expr|
// Unicode: − × · ÷ π τ ² ³ are accepted.

export const MAX_SOURCE = 500;
export const MAX_DEPTH = 32;
export const MAX_NODES = 500;

export type Evaluator = (values: ArrayLike<number>) => number;

export interface Compiled {
	ok: true;
	/** Slot names: `fn` and an array given to `evaluate` are read in this order. */
	variables: readonly string[];
	/** The slot names the expression actually uses. */
	used: readonly string[];
	/** Fast path: values in slot order; missing values are NaN. Never throws. */
	fn: Evaluator;
	/** Values in slot order, or by name. Never throws; NaN when undefined. */
	evaluate(values: ArrayLike<number> | Readonly<Record<string, number>>): number;
}

export type CompileResult = Compiled | { ok: false; error: string };

const roundTo = (x: number, n = 0): number => {
	if (!Number.isFinite(n) || n < 0 || n > 15) return NaN;
	const p = 10 ** Math.round(n);
	return (Math.sign(x) * Math.round(Math.abs(x) * p)) / p; // half away from zero, like a calculator
};

type Fn = (...a: number[]) => number;
/** name → [implementation, min args, max args] */
const FUNCTIONS = new Map<string, [Fn, number, number]>([
	['sin', [Math.sin, 1, 1]],
	['cos', [Math.cos, 1, 1]],
	['tan', [Math.tan, 1, 1]],
	['sec', [(x) => 1 / Math.cos(x), 1, 1]],
	['csc', [(x) => 1 / Math.sin(x), 1, 1]],
	['cot', [(x) => 1 / Math.tan(x), 1, 1]],
	['asin', [Math.asin, 1, 1]],
	['acos', [Math.acos, 1, 1]],
	['atan', [Math.atan, 1, 1]],
	['atan2', [Math.atan2, 2, 2]],
	['sinh', [Math.sinh, 1, 1]],
	['cosh', [Math.cosh, 1, 1]],
	['tanh', [Math.tanh, 1, 1]],
	['asinh', [Math.asinh, 1, 1]],
	['acosh', [Math.acosh, 1, 1]],
	['atanh', [Math.atanh, 1, 1]],
	['exp', [Math.exp, 1, 1]],
	['ln', [Math.log, 1, 1]],
	['log', [(x, b) => (b === undefined ? Math.log(x) : Math.log(x) / Math.log(b)), 1, 2]],
	['log2', [Math.log2, 1, 1]],
	['log10', [Math.log10, 1, 1]],
	['sqrt', [Math.sqrt, 1, 1]],
	['cbrt', [Math.cbrt, 1, 1]],
	['abs', [Math.abs, 1, 1]],
	['floor', [Math.floor, 1, 1]],
	['ceil', [Math.ceil, 1, 1]],
	['round', [roundTo, 1, 2]],
	['trunc', [Math.trunc, 1, 1]],
	['sign', [Math.sign, 1, 1]],
	['min', [Math.min, 1, 64]],
	['max', [Math.max, 1, 64]],
	['hypot', [Math.hypot, 1, 64]],
	['pow', [Math.pow, 2, 2]],
	['mod', [(a, b) => (b === 0 ? NaN : a - b * Math.floor(a / b)), 2, 2]],
]);

const CONSTANTS = new Map<string, number>([
	['pi', Math.PI],
	['e', Math.E],
	['tau', 2 * Math.PI],
]);

/** Names of the built-in functions and constants (they cannot be variables). */
export const FUNCTION_NAMES: readonly string[] = [...FUNCTIONS.keys()];
export const CONSTANT_NAMES: readonly string[] = [...CONSTANTS.keys()];
export const isReserved = (name: string): boolean => FUNCTIONS.has(name) || CONSTANTS.has(name);

// ---- Tokens -------------------------------------------------------------------

type Tok = { t: 'num'; v: number; at: number } | { t: 'name'; v: string; at: number } | { t: 'op'; v: string; at: number } | { t: 'end'; at: number };

const OPS2 = new Set(['<=', '>=', '==', '!=', '&&', '||', '**']);
const OPS1 = new Set(['+', '-', '*', '/', '^', '(', ')', ',', '<', '>', '!', '?', ':', '|']);
const UNICODE: Record<string, string> = { '−': '-', '×': '*', '·': '*', '⋅': '*', '÷': '/', '≤': '<=', '≥': '>=', '≠': '!=' };

class Fail extends Error {}

function tokenize(src: string): Tok[] {
	const out: Tok[] = [];
	let i = 0;
	while (i < src.length) {
		const c = src[i];
		if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
			i++;
			continue;
		}
		const at = i + 1;
		if ((c >= '0' && c <= '9') || (c === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
			const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i, i + 64))!;
			out.push({ t: 'num', v: Number(m[0]), at });
			i += m[0].length;
			continue;
		}
		if (/[A-Za-z_]/.test(c)) {
			const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 65))!;
			if (m[0].length > 64) throw new Fail(`name at position ${at} is longer than 64 characters`);
			out.push({ t: 'name', v: m[0], at });
			i += m[0].length;
			continue;
		}
		if (c === 'π' || c === 'τ') {
			out.push({ t: 'name', v: c === 'π' ? 'pi' : 'tau', at });
			i++;
			continue;
		}
		if (c === '²' || c === '³') {
			out.push({ t: 'op', v: '^', at }, { t: 'num', v: c === '²' ? 2 : 3, at });
			i++;
			continue;
		}
		const two = src.slice(i, i + 2);
		if (OPS2.has(two)) {
			out.push({ t: 'op', v: two === '**' ? '^' : two, at });
			i += 2;
			continue;
		}
		if (OPS1.has(c) || Object.hasOwn(UNICODE, c)) {
			out.push({ t: 'op', v: UNICODE[c] ?? c, at });
			i++;
			continue;
		}
		const shown = c === '"' ? '\\"' : c;
		if (c === '=') throw new Fail(`unexpected "=" at position ${at} (use == to compare)`);
		if (c === '%') throw new Fail(`unexpected "%" at position ${at} (use mod(a, b), or divide by 100)`);
		throw new Fail(`unexpected character "${shown}" at position ${at}`);
	}
	out.push({ t: 'end', at: src.length + 1 });
	return out;
}

// ---- AST -------------------------------------------------------------------------

type Node =
	| { k: 'num'; v: number }
	| { k: 'var'; i: number }
	| { k: 'un'; op: string; a: Node }
	| { k: 'bin'; op: string; a: Node; b: Node }
	| { k: 'call'; f: Fn; args: Node[] }
	| { k: 'cond'; c: Node; a: Node; b: Node };

class Parser {
	#toks: Tok[];
	#p = 0;
	#depth = 0;
	#nodes = 0;
	#abs = 0;
	#slots: string[];
	#open: boolean;

	constructor(toks: Tok[], slots: string[], open: boolean) {
		this.#toks = toks;
		this.#slots = slots;
		this.#open = open;
	}

	parse(): Node {
		const n = this.#cond();
		const t = this.#peek();
		if (t.t !== 'end') throw new Fail(`unexpected ${this.#show(t)} at position ${t.at}`);
		return n;
	}

	#peek(): Tok {
		return this.#toks[this.#p];
	}
	#next(): Tok {
		return this.#toks[this.#p++];
	}
	#isOp(v: string): boolean {
		const t = this.#peek();
		return t.t === 'op' && t.v === v;
	}
	#expect(v: string, what: string): void {
		const t = this.#next();
		if (t.t !== 'op' || t.v !== v) throw new Fail(`expected "${v}" ${what} at position ${t.at}, got ${this.#show(t)}`);
	}
	#show(t: Tok): string {
		return t.t === 'end' ? 'the end' : t.t === 'num' ? `number ${t.v}` : `"${t.v}"`;
	}
	#node<T extends Node>(n: T): T {
		if (++this.#nodes > MAX_NODES) throw new Fail(`expression has more than ${MAX_NODES} parts`);
		return n;
	}
	#enter(): void {
		if (++this.#depth > MAX_DEPTH) throw new Fail(`expression is nested deeper than ${MAX_DEPTH} levels`);
	}

	#cond(): Node {
		this.#enter();
		const c = this.#or();
		let out = c;
		if (this.#isOp('?')) {
			this.#next();
			const a = this.#cond();
			this.#expect(':', 'after "?" branch');
			const b = this.#cond();
			out = this.#node({ k: 'cond', c, a, b });
		}
		this.#depth--;
		return out;
	}

	#or(): Node {
		let a = this.#and();
		while (this.#isOp('||')) {
			this.#next();
			a = this.#node({ k: 'bin', op: '||', a, b: this.#and() });
		}
		return a;
	}

	#and(): Node {
		let a = this.#cmp();
		while (this.#isOp('&&')) {
			this.#next();
			a = this.#node({ k: 'bin', op: '&&', a, b: this.#cmp() });
		}
		return a;
	}

	#cmp(): Node {
		const first = this.#add();
		let out: Node | null = null;
		let left = first;
		for (;;) {
			const t = this.#peek();
			if (t.t !== 'op' || !['<', '<=', '>', '>=', '==', '!='].includes(t.v)) break;
			this.#next();
			const right = this.#add();
			const test = this.#node({ k: 'bin', op: t.v, a: left, b: right } as Node);
			out = out ? this.#node({ k: 'bin', op: '&&', a: out, b: test }) : test;
			left = right;
		}
		return out ?? first;
	}

	#add(): Node {
		let a = this.#mul();
		for (;;) {
			const t = this.#peek();
			if (t.t !== 'op' || (t.v !== '+' && t.v !== '-')) return a;
			this.#next();
			a = this.#node({ k: 'bin', op: t.v, a, b: this.#mul() });
		}
	}

	#mul(): Node {
		let a = this.#unary();
		for (;;) {
			const t = this.#peek();
			if (t.t === 'op' && (t.v === '*' || t.v === '/')) {
				this.#next();
				a = this.#node({ k: 'bin', op: t.v, a, b: this.#unary() });
			} else if (t.t === 'name' || (t.t === 'op' && (t.v === '(' || (t.v === '|' && this.#abs === 0)))) {
				// Implicit multiplication: 2x, 2(x+1), (x+1)(x-1), x y. Not before a number ("x 2").
				a = this.#node({ k: 'bin', op: '*', a, b: this.#unary() });
			} else if (t.t === 'num') {
				throw new Fail(`missing operator before number ${t.v} at position ${t.at}`);
			} else return a;
		}
	}

	#unary(): Node {
		const t = this.#peek();
		if (t.t === 'op' && (t.v === '-' || t.v === '+' || t.v === '!')) {
			this.#next();
			this.#enter();
			const a = this.#unary();
			this.#depth--;
			return t.v === '+' ? a : this.#node({ k: 'un', op: t.v, a });
		}
		return this.#pow();
	}

	#pow(): Node {
		const base = this.#primary();
		if (!this.#isOp('^')) return base;
		this.#next();
		this.#enter();
		const exp = this.#unary(); // right-assoc, and 2^-x
		this.#depth--;
		return this.#node({ k: 'bin', op: '^', a: base, b: exp });
	}

	#primary(): Node {
		const t = this.#next();
		if (t.t === 'num') return this.#node({ k: 'num', v: t.v });
		if (t.t === 'op' && t.v === '(') {
			const n = this.#cond();
			this.#expect(')', 'to close "("');
			return n;
		}
		if (t.t === 'op' && t.v === '|') {
			this.#abs++;
			const n = this.#cond();
			this.#abs--;
			this.#expect('|', 'to close "|"');
			return this.#node({ k: 'call', f: Math.abs, args: [n] });
		}
		if (t.t === 'name') return this.#name(t.v, t.at);
		throw new Fail(t.t === 'end' ? 'expression ends too early' : `unexpected ${this.#show(t)} at position ${t.at}`);
	}

	#name(name: string, at: number): Node {
		const fn = FUNCTIONS.get(name);
		if (fn) {
			if (!this.#isOp('(')) throw new Fail(`function "${name}" needs parentheses: ${name}(…)`);
			this.#next();
			const args: Node[] = [];
			if (!this.#isOp(')')) {
				for (;;) {
					args.push(this.#cond());
					if (!this.#isOp(',')) break;
					this.#next();
				}
			}
			this.#expect(')', `to close ${name}(`);
			const [f, min, max] = fn;
			if (args.length < min || args.length > max) {
				const want = min === max ? `${min} argument${min > 1 ? 's' : ''}` : max > 2 ? `at least ${min} argument` : `${min} or ${max} arguments`;
				throw new Fail(`${name}() takes ${want}, got ${args.length}`);
			}
			return this.#node({ k: 'call', f, args });
		}
		// Open mode (calc): "avg(a)" is a misspelled function, not avg * a.
		if (this.#open && this.#isOp('(') && !CONSTANTS.has(name)) throw new Fail(`unknown function "${name}" at position ${at}`);
		const slot = this.#slot(name);
		if (slot !== undefined) return this.#node({ k: 'var', i: slot });
		const c = CONSTANTS.get(name);
		if (c !== undefined) return this.#node({ k: 'num', v: c });
		// "xy", "ax", "pix": a run of known one-or-more-letter names multiplied together.
		const parts = this.#open ? null : split(name, [...this.#slots, ...CONSTANTS.keys()]);
		if (parts) {
			let n: Node | null = null;
			for (const p of parts) {
				const s = this.#slot(p);
				const leaf: Node = this.#node(s !== undefined ? { k: 'var', i: s } : { k: 'num', v: CONSTANTS.get(p)! });
				n = n ? this.#node({ k: 'bin', op: '*', a: n, b: leaf }) : leaf;
			}
			return n!;
		}
		if (this.#isOp('(')) throw new Fail(`unknown function "${name}" at position ${at}`);
		const fnPrefix = FUNCTION_NAMES.find((f) => name.startsWith(f) && name.length > f.length);
		const hint = fnPrefix ? ` (write ${fnPrefix}(${name.slice(fnPrefix.length)}))` : this.#slots.length ? ` (known names: ${this.#slots.join(', ')})` : '';
		throw new Fail(`unknown name "${name}" at position ${at}${hint}`);
	}

	#slot(name: string): number | undefined {
		const i = this.#slots.indexOf(name);
		if (i >= 0) return i;
		if (!this.#open || CONSTANTS.has(name)) return undefined;
		if (this.#slots.length >= 64) throw new Fail('expression uses more than 64 names');
		this.#slots.push(name);
		return this.#slots.length - 1;
	}
}

/** Splits `name` into known names (longest first), or null. */
function split(name: string, known: string[]): string[] | null {
	if (name.length > 16) return null;
	const sorted = [...new Set(known)].filter((k) => k.length > 0).sort((a, b) => b.length - a.length);
	const go = (rest: string): string[] | null => {
		if (!rest) return [];
		for (const k of sorted) {
			if (!rest.startsWith(k)) continue;
			const tail = go(rest.slice(k.length));
			if (tail) return [k, ...tail];
		}
		return null;
	};
	const parts = go(name);
	return parts && parts.length > 1 ? parts : null;
}

// ---- Code generation -------------------------------------------------------------

const truth = (x: number) => x !== 0 && x === x;

function gen(n: Node): Evaluator {
	switch (n.k) {
		case 'num': {
			const v = n.v;
			return () => v;
		}
		case 'var': {
			const i = n.i;
			return (v) => v[i];
		}
		case 'un': {
			const a = gen(n.a);
			if (n.a.k === 'num') {
				const c = n.op === '-' ? -n.a.v : truth(n.a.v) ? 0 : 1;
				return () => c;
			}
			return n.op === '-' ? (v) => -a(v) : (v) => (truth(a(v)) ? 0 : 1);
		}
		case 'bin': {
			const a = gen(n.a);
			const b = gen(n.b);
			const f = binary(n.op, a, b);
			return n.a.k === 'num' && n.b.k === 'num' ? constant(f) : f;
		}
		case 'call': {
			const f = n.f;
			const args = n.args.map(gen);
			let out: Evaluator;
			if (args.length === 1) {
				const [a] = args;
				out = (v) => f(a(v));
			} else if (args.length === 2) {
				const [a, b] = args;
				out = (v) => f(a(v), b(v));
			} else out = (v) => f(...args.map((g) => g(v)));
			return n.args.every((x) => x.k === 'num') ? constant(out) : out;
		}
		case 'cond': {
			const [c, a, b] = [gen(n.c), gen(n.a), gen(n.b)];
			return (v) => (truth(c(v)) ? a(v) : b(v));
		}
	}
}

function constant(f: Evaluator): Evaluator {
	const v = f([]);
	return () => v;
}

function binary(op: string, a: Evaluator, b: Evaluator): Evaluator {
	switch (op) {
		case '+':
			return (v) => a(v) + b(v);
		case '-':
			return (v) => a(v) - b(v);
		case '*':
			return (v) => a(v) * b(v);
		case '/':
			return (v) => a(v) / b(v);
		case '^':
			return (v) => Math.pow(a(v), b(v));
		case '<':
			return (v) => (a(v) < b(v) ? 1 : 0);
		case '<=':
			return (v) => (a(v) <= b(v) ? 1 : 0);
		case '>':
			return (v) => (a(v) > b(v) ? 1 : 0);
		case '>=':
			return (v) => (a(v) >= b(v) ? 1 : 0);
		case '==':
			return (v) => (a(v) === b(v) ? 1 : 0);
		case '!=':
			return (v) => (a(v) !== b(v) ? 1 : 0);
		case '&&':
			return (v) => (truth(a(v)) && truth(b(v)) ? 1 : 0);
		default: // '||'
			return (v) => (truth(a(v)) || truth(b(v)) ? 1 : 0);
	}
}

function collect(n: Node, used: Set<number>): void {
	if (n.k === 'var') used.add(n.i);
	else if (n.k === 'un') collect(n.a, used);
	else if (n.k === 'bin') collect(n.a, used), collect(n.b, used);
	else if (n.k === 'call') n.args.forEach((a) => collect(a, used));
	else if (n.k === 'cond') collect(n.c, used), collect(n.a, used), collect(n.b, used);
}

/**
 * Compiles `source`. `variables` lists the allowed free names (in slot order);
 * `null` allows any name that is not a function or constant (slots in order of
 * first use: see `variables` of the result). Never throws.
 */
export function compile(source: string, variables: readonly string[] | null): CompileResult {
	if (typeof source !== 'string') return { ok: false, error: 'expression must be a string' };
	if (source.length > MAX_SOURCE) return { ok: false, error: `expression is longer than ${MAX_SOURCE} characters` };
	if (!source.trim()) return { ok: false, error: 'expression is empty' };
	const slots = variables ? [...variables] : [];
	for (const name of slots) {
		if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return { ok: false, error: `invalid variable name "${String(name).slice(0, 40)}"` };
		if (isReserved(name)) return { ok: false, error: `"${name}" is a built-in name and cannot be a variable` };
	}
	let root: Node;
	try {
		root = new Parser(tokenize(source), slots, variables === null).parse();
	} catch (e) {
		if (e instanceof Fail) return { ok: false, error: e.message };
		if (e instanceof RangeError) return { ok: false, error: `expression is nested deeper than ${MAX_DEPTH} levels` };
		return { ok: false, error: 'expression could not be parsed' };
	}
	const inner = gen(root);
	const fn: Evaluator = (v) => +inner(v);
	const used = new Set<number>();
	collect(root, used);
	const names = Object.freeze([...slots]);
	return {
		ok: true,
		variables: names,
		used: Object.freeze(names.filter((_, i) => used.has(i))),
		fn,
		evaluate(values) {
			if (values === null || typeof values !== 'object') return NaN;
			if (Array.isArray(values) || ArrayBuffer.isView(values)) return fn(values as ArrayLike<number>);
			const rec = values as Record<string, unknown>;
			return fn(names.map((n) => (Object.hasOwn(rec, n) && typeof rec[n] === 'number' ? (rec[n] as number) : NaN)));
		},
	};
}
