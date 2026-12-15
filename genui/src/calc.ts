// The `calc` expression: arithmetic over state in GenUI expressions, built on
// mathexpr.ts, plus number formatting for display.
//
//   {"calc": "price * qty * (1 + tax / 100)", "with"?: {"name": E, …},
//    "digits"?: 0..10, "style"?: "decimal" | "percent" | "compact", "unit"?: "kg" | "%" | "USD"}
//
// A name in the formula is a top-level state key, unless "with" binds it to any
// expression (e.g. {"bind": "form.price"}). Values coerce like a calculator: numbers
// as they are, numeric strings parsed, empty / null / false → 0, true → 1; anything
// else makes the result null. A non-finite result is null. Without digits/style/unit
// the result is a number; with any of them it is display text formatted with
// Intl.NumberFormat in the document language.
//
// This module does not import protocol.ts (protocol.ts and store.ts import it);
// they pass in what it needs.
import type { Json } from './protocol.ts';
import { type CompileResult, compile, isReserved } from './mathexpr.ts';

const CALC_KEYS = new Set(['calc', 'with', 'digits', 'style', 'unit']);
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const CALC_STYLES = ['decimal', 'percent', 'compact'] as const;
const MAX_WITH = 16;

/** True for an object with a "calc" key and only calc keys. */
export function isCalc(v: object, keys: readonly string[]): boolean {
	return Object.hasOwn(v, 'calc') && keys.every((k) => CALC_KEYS.has(k));
}

const cache = new Map<string, CompileResult>();
function compiled(source: string): CompileResult {
	let c = cache.get(source);
	if (!c) {
		c = compile(source, null);
		if (cache.size >= 256) cache.delete(cache.keys().next().value!);
		cache.set(source, c);
	}
	return c;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates a calc expression; `sub` validates a nested expression one level deeper. */
export function validateCalc(
	v: Record<string, unknown>,
	loc: string,
	fail: (loc: string, message: string) => void,
	sub: (x: unknown, at: string) => void,
	checkPath: (path: string, write: boolean) => string | null,
): void {
	if (typeof v.calc !== 'string') return fail(loc, '"calc" must be a formula string, e.g. "price * qty"');
	const c = compiled(v.calc);
	if (!c.ok) return fail(loc, `calc: ${c.error}`);
	const bound = new Set<string>();
	if (v.with !== undefined) {
		if (!isObject(v.with) || Object.getPrototypeOf(v.with) !== Object.prototype) return fail(loc, '"with" must be an object of name → expression');
		const entries = Object.entries(v.with);
		if (entries.length > MAX_WITH) return fail(loc, `"with" has more than ${MAX_WITH} names`);
		for (const [name, x] of entries) {
			if (!NAME_RE.test(name)) fail(loc, `"with" name "${name.slice(0, 40)}" must be a plain name (letters, digits, _)`);
			else if (isReserved(name)) fail(loc, `"with" name "${name}" is a built-in function or constant`);
			else bound.add(name);
			sub(x, `${loc}.with.${name.slice(0, 20)}`);
		}
	}
	for (const name of c.variables) {
		if (bound.has(name)) continue;
		const e = checkPath(name, false);
		if (e) fail(loc, `calc: ${e}`);
	}
	if (v.digits !== undefined && (typeof v.digits !== 'number' || !Number.isInteger(v.digits) || v.digits < 0 || v.digits > 10)) fail(loc, '"digits" must be an integer 0..10');
	if (v.style !== undefined && !CALC_STYLES.includes(v.style as never)) fail(loc, `"style" must be one of ${CALC_STYLES.map((s) => `"${s}"`).join(', ')}`);
	if (v.unit !== undefined && (typeof v.unit !== 'string' || v.unit.length > 24 || /[\u0000-\u001f\u007f]/.test(v.unit))) fail(loc, '"unit" must be a short string (≤ 24 chars)');
}

/** Calculator coercion of a state value to a number. */
export function toNumber(v: unknown): number {
	if (typeof v === 'number') return v;
	if (v === null || v === undefined || v === false) return 0;
	if (v === true) return 1;
	if (typeof v === 'string') {
		const s = v.trim();
		return s === '' ? 0 : Number(s);
	}
	return NaN;
}

/** Evaluates a calc expression; `ev` evaluates a nested expression, `get` reads (and records) a state path. */
export function evaluateCalc(e: Record<string, unknown>, ev: (x: unknown) => Json, get: (path: string) => Json): Json {
	if (typeof e.calc !== 'string') return null;
	const c = compiled(e.calc);
	if (!c.ok) return null;
	const bound = isObject(e.with) ? e.with : undefined;
	const values = c.variables.map((name) => toNumber(bound && Object.hasOwn(bound, name) ? ev(bound[name]) : get(name)));
	let r = c.fn(values);
	if (!Number.isFinite(r)) return null;
	r = +r.toPrecision(15) || 0; // drops binary noise (0.1 + 0.2) and -0
	if (e.digits === undefined && e.style === undefined && e.unit === undefined) return r;
	return formatNumber(r, {
		digits: typeof e.digits === 'number' ? e.digits : undefined,
		style: typeof e.style === 'string' ? e.style : undefined,
		unit: typeof e.unit === 'string' ? e.unit : undefined,
	});
}

const formats = new Map<string, Intl.NumberFormat>();

/** Display text for `n`: Intl.NumberFormat in the document language. `unit` is an ISO
 * currency code (formatted as currency), "%" (attached), or a suffix after a space. */
export function formatNumber(n: number, o: { digits?: number; style?: string; unit?: string } = {}): string {
	const lang = (globalThis as { document?: Document }).document?.documentElement?.lang || '';
	const currency = o.unit !== undefined && /^[A-Z]{3}$/.test(o.unit) && o.style !== 'percent' ? o.unit : undefined;
	const key = `${lang}|${o.digits}|${o.style}|${currency}`;
	let f = formats.get(key);
	if (!f) {
		const opts: Intl.NumberFormatOptions = {};
		if (o.style === 'percent') opts.style = 'percent';
		if (o.style === 'compact') opts.notation = 'compact';
		if (currency) Object.assign(opts, { style: 'currency', currency });
		const d = o.digits;
		if (d !== undefined && Number.isInteger(d) && d >= 0 && d <= 10) {
			opts.maximumFractionDigits = d;
			if (o.style !== 'compact') opts.minimumFractionDigits = d;
		} else if (!currency) opts.maximumFractionDigits = o.style === 'compact' || o.style === 'percent' ? 1 : 2;
		try {
			f = new Intl.NumberFormat(lang || undefined, opts);
		} catch {
			f = new Intl.NumberFormat(undefined, opts);
		}
		if (formats.size > 64) formats.clear();
		formats.set(key, f);
	}
	const text = f.format(n);
	if (!o.unit || currency) return text;
	return o.unit === '%' ? `${text}%` : `${text} ${o.unit}`;
}
