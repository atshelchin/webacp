// GenUI Protocol v1: wire types, limits, prop specs and validation of
// untrusted agent input. Validators take `unknown` and return either the typed
// value or short, located, agent-readable error strings.
import { isCalc, validateCalc } from './calc.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const PROTOCOL_VERSION = 1;

export const LIMITS = {
	depth: 32,
	nodes: 2000,
	messageBytes: 1024 * 1024,
	ops: 500,
	string: 20_000,
	/** Strings inside state / data values, and the cap a long-text prop spec may raise `maxLength` to. */
	longString: 200_000,
	stateDepth: 16,
	exprDepth: 8,
	pathSegments: 16,
	actions: 32,
	dataItems: 1000,
	errors: 20,
} as const;

export interface UIEvent {
	type: 'event';
	/** Action name; reserved: `$message` (payload.text = free text typed by the user), `$start`. */
	name: string;
	document: string | null;
	revision: number;
	payload?: Json;
	/** The dispatch action's `label` (evaluated, ≤ 200 chars): the person's action as one short sentence. */
	label?: string;
	/** User-visible state at dispatch time (no `$`-prefixed runtime keys). */
	state?: Json;
	/** Set by the page when the agent already knows this document's state: only what
	 * changed since (see src/core/delta.ts). The agent is sent this instead of `state`;
	 * `null` means nothing changed. Absent: the agent gets the whole `state`. */
	delta?: { changed?: JsonObject; removed?: string[]; omitted?: string[] } | null;
}

/** Wire node: props are flat on the node. */
export interface UINode {
	id: string;
	type: string;
	children?: UINode[];
	[prop: string]: unknown;
}

export interface UIDocument {
	version: 1;
	id: string;
	revision: number;
	title?: string;
	state?: JsonObject;
	root: UINode;
}

export type Tone = 'info' | 'success' | 'warning' | 'error';

export type Action =
	| { type: 'setState'; path: string; value: Json }
	| { type: 'toggle'; path: string }
	| { type: 'increment'; path: string; by?: number }
	| { type: 'if'; when: Json; then: Actions; else?: Actions }
	| { type: 'toast'; text: Json; tone?: Tone }
	| { type: 'open'; url: string }
	| { type: 'speak'; text: Json; lang?: Json }
	| { type: 'copy'; text: Json }
	| { type: 'dispatch'; name: string; payload?: JsonObject; label?: Json; confirm?: string }
	| { type: 'call'; capability: string; params?: JsonObject; confirm?: string };
export type Actions = Action | Action[];

export type Op =
	| { op: 'setState'; path: string; value: Json }
	| { op: 'setProps'; id: string; props: { [key: string]: Json } }
	| { op: 'insert'; parent: string; index?: number; node: unknown }
	| { op: 'remove'; id: string }
	| { op: 'replace'; id: string; node: unknown }
	| { op: 'move'; id: string; parent: string; index?: number };

/** `insert`/`replace` nodes are validated in context by document.ts. */
export interface Patch {
	type: 'patch';
	document: string;
	baseRevision: number;
	revision?: number;
	operations: Op[];
}

export type Result<T> = { ok: true; value: T } | { ok: false; errors: string[] };

// ---- Prop specs -----------------------------------------------------------

export type UrlKind = 'link' | 'image' | 'media';

export interface PropSpec {
	kind: 'string' | 'number' | 'boolean' | 'enum' | 'url' | 'action' | 'path' | 'data';
	doc?: string;
	/** Accepts expressions (default true for value kinds; never for action/path). */
	bindable?: boolean;
	required?: boolean;
	default?: Json;
	values?: readonly string[];
	url?: UrlKind;
	maxLength?: number;
	min?: number;
	max?: number;
	maxItems?: number;
	/** Agent-facing description of a `data` value's JSON shape (documentation only). */
	shape?: string;
	/** Extra check of a literal `data` value: an agent-readable error, or null. */
	check?(value: unknown): string | null;
	/** Never dropped with a warning: an invalid value always rejects (e.g. a default that reveals or exposes more). */
	strict?: boolean;
}

export interface ComponentSpec {
	children: 'none' | 'any';
	props: Record<string, PropSpec>;
}

type Opts = Omit<PropSpec, 'kind' | 'values' | 'url'>;

export const P = {
	string: (o: Opts = {}): PropSpec => ({ kind: 'string', bindable: true, ...o }),
	number: (o: Opts = {}): PropSpec => ({ kind: 'number', bindable: true, ...o }),
	boolean: (o: Opts = {}): PropSpec => ({ kind: 'boolean', bindable: true, ...o }),
	enum: (values: readonly string[], o: Opts = {}): PropSpec => ({ kind: 'enum', values, bindable: true, ...o }),
	url: (url: UrlKind, o: Opts = {}): PropSpec => ({ kind: 'url', url, bindable: true, ...o }),
	data: (o: Opts = {}): PropSpec => ({ kind: 'data', bindable: true, ...o }),
	action: (o: Opts = {}): PropSpec => ({ ...o, kind: 'action', bindable: false }),
	path: (o: Opts = {}): PropSpec => ({ ...o, kind: 'path', bindable: false }),
};

/** Accepted by every node. */
export const COMMON_PROPS: Record<string, PropSpec> = {
	// Strict: dropping a bad value would show what the agent meant to hide.
	visible: P.boolean({ default: true, strict: true, doc: 'Show or hide the node' }),
};

export interface ValidateOptions {
	lookup(type: string): ComponentSpec | undefined;
	allowedOrigins?: readonly string[];
	/** Lenient mode: fixable details (see `fixable`) are repaired in the validated
	 * value and reported here instead of rejecting it. Without it: strict. */
	warnings?: string[];
}

/** Components whose props are never repaired: agent-written code and what it loads. */
const STRICT_COMPONENTS = new Set(['widget', 'model']);

/** Up to `n` candidates closest to `input`: a prefix or the input's letters in order
 * ("gradcap" → "graduation-cap") rank first, then small edit distances. */
export function nearest(input: string, candidates: readonly string[], n = 3): string[] {
	const q = input.toLowerCase().slice(0, 64);
	if (!q) return [];
	const scored: { c: string; score: number }[] = [];
	for (const c of candidates) {
		const l = c.toLowerCase();
		let score: number;
		if (l === q) score = 0;
		else if (l.startsWith(q) || q.startsWith(l)) score = 1 + Math.abs(l.length - q.length) / 100;
		else if (subsequence(q, l)) score = 2 + (l.length - q.length) / 100;
		else {
			const d = distance(q, l);
			if (d > Math.max(2, Math.floor(q.length / 3))) continue;
			score = 3 + d;
		}
		scored.push({ c, score });
	}
	scored.sort((a, b) => a.score - b.score || a.c.length - b.c.length);
	// Only the best tier: a near match is not diluted by looser ones.
	const best = scored[0]?.score ?? 0;
	return scored
		.filter((s) => s.score <= (best < 3 ? best + 0.05 : best + 1))
		.slice(0, n)
		.map((s) => s.c);
}

function subsequence(q: string, s: string): boolean {
	if (q.length < 3) return false;
	let i = 0;
	for (const ch of s) if (ch === q[i] && ++i === q.length) return true;
	return false;
}

/** Levenshtein distance (two rows; inputs are short names). */
function distance(a: string, b: string): number {
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		prev = cur;
	}
	return prev[b.length]!;
}

/** ` — nearest: "a", "b"` or ''. */
function nearestHint(input: unknown, candidates: readonly string[]): string {
	if (typeof input !== 'string') return '';
	const near = nearest(input, candidates);
	return near.length ? ` — nearest: ${near.map((x) => JSON.stringify(x)).join(', ')}` : '';
}

/** The allowed values of an enum, short: all of them, or the nearest few of a long list. */
function enumHint(ps: PropSpec, v: unknown): string {
	const values = ps.values!;
	if (values.length <= 12) return `must be one of ${values.map((x) => JSON.stringify(x)).join(', ')}${nearestHint(v, values)}`;
	const what = ps.shape ?? 'value';
	const icons = /icon|lucide/i.test(what) ? '; ui_guide topic "icons" lists all' : '';
	return `${JSON.stringify(typeof v === 'string' ? clip(v) : v)} is not a valid ${what}${nearestHint(v, values) || ` (one of ${values.length})`}${icons}`;
}

// ---- Primitives -----------------------------------------------------------

export const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const TYPE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const EVENT_NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;
/** Characters of a dispatch `label` (longer evaluated labels are cut). */
export const LABEL_MAX = 200;
export const CAPABILITY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
/** A `speak` language: a BCP 47 tag ("de", "de-DE", "zh-Hant-TW"). */
export const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3}$/;
/** Characters a `speak` reads (longer text is cut). */
export const SPEAK_MAX = 4000;
export const TEMPLATE_RE = /\{(\$?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\}/g;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const EXPR_KEYS = new Set(['bind', 'not', 'and', 'or', 'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'if', 'then', 'else', 'text']);
const COMPARE = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'];
const TONES = ['info', 'success', 'warning', 'error'];

export function isPlainObject(v: unknown): v is Record<string, unknown> {
	if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
}

/** An object whose keys are all expression operators is an expression. */
export function isExpr(v: unknown): v is Record<string, Json> {
	if (!isPlainObject(v)) return false;
	const keys = Object.keys(v);
	return keys.length > 0 && (keys.every((k) => EXPR_KEYS.has(k)) || isCalc(v, keys));
}

/** JavaScript truthiness, restricted to JSON values. */
export function truthy(v: unknown): boolean {
	return !(v === undefined || v === null || v === false || v === 0 || v === '' || Number.isNaN(v));
}

/** Returns an error message, or null when `path` is a valid state path. `$`-prefixed
 * top-level keys are runtime-owned: readable, never writable through the protocol. */
export function checkPath(path: unknown, write: boolean): string | null {
	if (typeof path !== 'string') return 'state path must be a string';
	const segs = path.split('.');
	if (segs.length > LIMITS.pathSegments) return `state path "${clip(path)}" has more than ${LIMITS.pathSegments} segments`;
	for (let i = 0; i < segs.length; i++) {
		let s = segs[i];
		if (i === 0 && s.startsWith('$')) {
			if (write) return `state path "${clip(path)}" is read-only ($ keys belong to the runtime)`;
			s = s.slice(1);
		}
		if (!SEGMENT_RE.test(s)) return `invalid state path "${clip(path)}" (dot-separated segments of A-Z a-z 0-9 _ -)`;
		if (FORBIDDEN.has(s)) return `forbidden state path segment "${s}"`;
	}
	return null;
}

/** Returns the URL when it is safe to use, else null. Allowed: absolute https,
 * same-origin relative, and (images only) base64 data:image of a raster type. */
export function validateUrl(value: unknown, kind: UrlKind, allowedOrigins?: readonly string[]): string | null {
	if (typeof value !== 'string' || value.length === 0) return null;
	// Control chars, whitespace and backslashes enable parser-confusion tricks.
	if (/[\u0000- \u007f-\u009f\\]/.test(value)) return null;
	if (/^data:/i.test(value)) {
		return kind === 'image' && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
	}
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			return null;
		}
		if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
		if (allowedOrigins?.length && !allowedOrigins.includes(url.origin)) return null;
		return url.href;
	}
	if (value.startsWith('//')) return null;
	return value;
}

function clip(s: string, n = 40): string {
	return s.length > n ? s.slice(0, n) + '…' : s;
}

function fail(errs: string[], loc: string, msg: string): void {
	if (errs.length < LIMITS.errors) errs.push(loc ? `${loc}: ${msg}` : msg);
}

function isInt(v: unknown, min: number): v is number {
	return typeof v === 'number' && Number.isInteger(v) && v >= min;
}

function checkKeys(v: Record<string, unknown>, allowed: string[], loc: string, errs: string[]): void {
	for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(errs, loc, `unknown field "${clip(k)}"`);
}

/** Validates that `v` is plain JSON within depth/size limits. */
export function checkJson(v: unknown, loc: string, errs: string[], maxDepth: number = LIMITS.stateDepth, depth = 0): boolean {
	if (depth > maxDepth) return fail(errs, loc, `value is nested deeper than ${maxDepth} levels`), false;
	if (v === null || typeof v === 'boolean') return true;
	if (typeof v === 'number') return Number.isFinite(v) || (fail(errs, loc, 'numbers must be finite'), false);
	if (typeof v === 'string') {
		return v.length <= LIMITS.longString || (fail(errs, loc, 'string is too long'), false);
	}
	if (Array.isArray(v)) return v.every((x, i) => checkJson(x, `${loc}[${i}]`, errs, maxDepth, depth + 1));
	if (isPlainObject(v)) {
		for (const k of Object.keys(v)) {
			if (k === '__proto__') return fail(errs, loc, 'key "__proto__" is not allowed'), false;
			if (!checkJson(v[k], `${loc}.${clip(k, 20)}`, errs, maxDepth, depth + 1)) return false;
		}
		return true;
	}
	return fail(errs, loc, 'not a JSON value'), false;
}

/** The value's JSON text when it is within the message limit, else null (an error added). */
function checkSize(v: unknown, errs: string[]): string | null {
	let text: string;
	try {
		text = JSON.stringify(v);
	} catch {
		return fail(errs, '', 'message is not serializable JSON'), null;
	}
	const bytes = new TextEncoder().encode(text ?? '').length;
	if (bytes > LIMITS.messageBytes) return fail(errs, '', `message is ${bytes} bytes; the limit is ${LIMITS.messageBytes}`), null;
	return text ?? 'null';
}

// ---- Expressions & actions ------------------------------------------------

export function validateExpr(v: unknown, loc: string, errs: string[], depth = 1): void {
	if (!isExpr(v)) return void checkJson(v, loc, errs);
	if (depth > LIMITS.exprDepth) return fail(errs, loc, `expression is nested deeper than ${LIMITS.exprDepth} levels`);
	const keys = Object.keys(v);
	const sub = (x: unknown, at: string) => validateExpr(x, at, errs, depth + 1);
	if ('if' in v) {
		if (!keys.every((k) => k === 'if' || k === 'then' || k === 'else') || !('then' in v)) {
			return fail(errs, loc, 'conditional expression must be {"if":…, "then":…, "else":…}');
		}
		sub(v.if, `${loc}.if`);
		sub(v.then, `${loc}.then`);
		if ('else' in v) sub(v.else, `${loc}.else`);
		return;
	}
	if ('calc' in v) return validateCalc(v, loc, (at, m) => fail(errs, at, m), sub, checkPath);
	if (keys.length !== 1) return fail(errs, loc, `expression must have exactly one operator, got ${keys.join(', ')}`);
	const op = keys[0];
	const arg = v[op];
	if (op === 'bind') {
		const e = checkPath(arg, false);
		if (e) fail(errs, loc, e);
	} else if (op === 'text') {
		if (typeof arg !== 'string' || arg.length > LIMITS.string) return fail(errs, loc, '"text" template must be a string');
		for (const m of arg.matchAll(TEMPLATE_RE)) {
			const e = checkPath(m[1], false);
			if (e) fail(errs, loc, e);
		}
	} else if (op === 'not') {
		sub(arg, `${loc}.not`);
	} else if (op === 'and' || op === 'or') {
		if (!Array.isArray(arg) || arg.length === 0 || arg.length > 16) return fail(errs, loc, `"${op}" takes an array of 1–16 expressions`);
		arg.forEach((x, i) => sub(x, `${loc}.${op}[${i}]`));
	} else if (COMPARE.includes(op)) {
		if (!Array.isArray(arg) || arg.length !== 2) return fail(errs, loc, `"${op}" takes an array of exactly 2 expressions`);
		arg.forEach((x, i) => sub(x, `${loc}.${op}[${i}]`));
	} else {
		fail(errs, loc, `"${op}" is not an expression operator by itself`);
	}
}

const ACTION_FIELDS: Record<string, string[]> = {
	setState: ['path', 'value'],
	toggle: ['path'],
	increment: ['path', 'by'],
	if: ['when', 'then', 'else'],
	toast: ['text', 'tone'],
	open: ['url'],
	speak: ['text', 'lang'],
	copy: ['text'],
	dispatch: ['name', 'payload', 'label', 'confirm'],
	call: ['capability', 'params', 'confirm'],
};

export function validateActions(v: unknown, opts: Pick<ValidateOptions, 'allowedOrigins'>, loc: string, errs: string[], depth = 1): void {
	if (Array.isArray(v)) {
		if (v.length === 0 || v.length > LIMITS.actions) return fail(errs, loc, `an action list needs 1–${LIMITS.actions} actions`);
		return v.forEach((a, i) => validateActions(a, opts, `${loc}[${i}]`, errs, depth));
	}
	if (!isPlainObject(v)) return fail(errs, loc, 'action must be an object or an array of objects');
	if (depth > LIMITS.exprDepth) return fail(errs, loc, 'actions are nested too deeply');
	const type = v.type;
	if (typeof type !== 'string' || !Object.hasOwn(ACTION_FIELDS, type)) {
		return fail(errs, loc, `unknown action type ${JSON.stringify(type)}; use one of ${Object.keys(ACTION_FIELDS).join(', ')}`);
	}
	checkKeys(v, ['type', ...ACTION_FIELDS[type]], loc, errs);
	const at = `${loc} (${type})`;
	const path = () => {
		const e = checkPath(v.path, true);
		if (e) fail(errs, at, e);
	};
	const args = (key: string) => {
		const obj = v[key];
		if (obj === undefined) return;
		if (!isPlainObject(obj) || Object.keys(obj).length > 64) return fail(errs, at, `"${key}" must be an object with at most 64 keys`);
		for (const [k, x] of Object.entries(obj)) {
			if (!SEGMENT_RE.test(k)) fail(errs, at, `invalid ${key} key "${clip(k)}"`);
			validateExpr(x, `${at}.${key}.${clip(k, 20)}`, errs);
		}
	};
	const confirm = () => {
		if (v.confirm !== undefined && (typeof v.confirm !== 'string' || v.confirm.length > 500)) fail(errs, at, '"confirm" must be a string (≤ 500 chars)');
	};
	switch (type) {
		case 'setState':
			path();
			if (!('value' in v)) fail(errs, at, 'missing "value"');
			validateExpr(v.value, `${at}.value`, errs);
			break;
		case 'toggle':
			path();
			break;
		case 'increment':
			path();
			if (v.by !== undefined && (typeof v.by !== 'number' || !Number.isFinite(v.by))) fail(errs, at, '"by" must be a number');
			break;
		case 'if':
			validateExpr(v.when, `${at}.when`, errs);
			validateActions(v.then, opts, `${at}.then`, errs, depth + 1);
			if (v.else !== undefined) validateActions(v.else, opts, `${at}.else`, errs, depth + 1);
			break;
		case 'toast':
			validateExpr(v.text, `${at}.text`, errs);
			if (v.tone !== undefined && !TONES.includes(v.tone as string)) fail(errs, at, `"tone" must be one of ${TONES.join(', ')}`);
			break;
		case 'open':
			if (!validateUrl(v.url, 'link', opts.allowedOrigins)) fail(errs, at, 'url must be https:// or a same-origin relative URL');
			break;
		case 'speak':
		case 'copy':
			if (!('text' in v)) fail(errs, at, 'missing "text"');
			validateExpr(v.text, `${at}.text`, errs);
			if (typeof v.lang === 'string') {
				if (!LANG_RE.test(v.lang)) fail(errs, at, '"lang" must be a BCP 47 language tag such as "de" or "de-DE"');
			} else if (v.lang !== undefined) {
				if (isExpr(v.lang)) validateExpr(v.lang, `${at}.lang`, errs);
				else fail(errs, at, '"lang" must be a language tag or an expression');
			}
			break;
		case 'dispatch':
			if (typeof v.name !== 'string' || !EVENT_NAME_RE.test(v.name)) fail(errs, at, '"name" must match ^[a-z][a-z0-9_]{0,47}$');
			args('payload');
			if (typeof v.label === 'string') {
				if (v.label.length > LABEL_MAX) fail(errs, at, `"label" must be at most ${LABEL_MAX} characters`);
			} else if (v.label !== undefined) {
				if (isExpr(v.label)) validateExpr(v.label, `${at}.label`, errs);
				else fail(errs, at, '"label" must be a string or an expression');
			}
			confirm();
			break;
		case 'call':
			if (typeof v.capability !== 'string' || !CAPABILITY_RE.test(v.capability)) fail(errs, at, 'invalid "capability" name');
			args('params');
			confirm();
			break;
	}
}

// ---- Nodes, props, documents, patches -------------------------------------

function propSpec(spec: ComponentSpec | undefined, key: string): PropSpec | undefined {
	if (Object.hasOwn(COMMON_PROPS, key)) return COMMON_PROPS[key];
	return spec && Object.hasOwn(spec.props, key) ? spec.props[key] : undefined;
}

/** Validates one prop value against its spec. `null` means "unset". */
export function validateProp(ps: PropSpec, v: unknown, opts: ValidateOptions, loc: string, errs: string[]): void {
	if (v === null) return void (ps.required && fail(errs, loc, 'is required'));
	if (ps.kind === 'action') return validateActions(v, opts, loc, errs);
	if (ps.kind === 'path') {
		const e = checkPath(v, true);
		return void (e && fail(errs, loc, e));
	}
	if (isExpr(v)) {
		if (ps.bindable === false) return fail(errs, loc, 'does not accept expressions');
		return validateExpr(v, loc, errs);
	}
	switch (ps.kind) {
		case 'string':
			if (typeof v !== 'string') return fail(errs, loc, 'must be a string');
			if (v.length > (ps.maxLength ?? LIMITS.string)) fail(errs, loc, `is longer than ${ps.maxLength ?? LIMITS.string} characters`);
			return;
		case 'number':
			if (typeof v !== 'number' || !Number.isFinite(v)) return fail(errs, loc, 'must be a number');
			if ((ps.min !== undefined && v < ps.min) || (ps.max !== undefined && v > ps.max)) fail(errs, loc, `must be between ${ps.min ?? '-∞'} and ${ps.max ?? '∞'}`);
			return;
		case 'boolean':
			if (typeof v !== 'boolean') fail(errs, loc, 'must be true or false');
			return;
		case 'enum':
			if (!ps.values!.includes(v as string)) fail(errs, loc, enumHint(ps, v));
			return;
		case 'url':
			if (!validateUrl(v, ps.url ?? 'link', opts.allowedOrigins)) fail(errs, loc, `is not an allowed URL (https://, same-origin relative${ps.url === 'image' ? ', data:image base64' : ''})`);
			return;
		case 'data':
			if (!Array.isArray(v) && !isPlainObject(v)) return fail(errs, loc, 'must be a JSON array or object');
			if ((Array.isArray(v) ? v.length : Object.keys(v).length) > (ps.maxItems ?? LIMITS.dataItems)) fail(errs, loc, `has more than ${ps.maxItems ?? LIMITS.dataItems} items`);
			if (checkJson(v, loc, errs) && ps.check) {
				const e = ps.check(v);
				if (e) fail(errs, loc, e);
			}
			return;
	}
}

/** Whether an invalid value of this prop may be repaired (dropped or clamped) with a
 * warning: optional literal scalars only. Never URLs, actions, paths, data, expressions,
 * required props, `strict` props or the props of agent-written code (widget, model). */
function fixable(type: string, ps: PropSpec, v: unknown): boolean {
	return (
		!ps.required &&
		!ps.strict &&
		!STRICT_COMPONENTS.has(type) &&
		(ps.kind === 'string' || ps.kind === 'number' || ps.kind === 'boolean' || ps.kind === 'enum') &&
		// Only scalars: an object or array is a malformed expression or structure, never a slip.
		(typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') &&
		// A string over its length limit is not cut: the text would silently change.
		!(ps.kind === 'string' && typeof v === 'string')
	);
}

function warn(opts: ValidateOptions, msg: string): void {
	const w = opts.warnings!;
	if (w.length < LIMITS.errors) w.push(msg);
	else if (w.length === LIMITS.errors) w.push('… more warnings not shown');
}

const shown = (v: unknown) => clip(JSON.stringify(v) ?? String(v), 60);

/** Validates props of a node of `type`. With `partial` (setProps), `id`/`type`/`children` are refused.
 * Lenient (`opts.warnings`): repairs `props` in place — the caller passes its own copy. */
export function validateProps(type: string, props: Record<string, unknown>, opts: ValidateOptions, at: string, errs: string[], partial: boolean, id?: string): void {
	const spec = opts.lookup(type);
	const lenient = !!opts.warnings && !!spec;
	const who = `"${id ?? '?'}" (${type})`;
	const dropped: string[] = [];
	for (const [key, v] of Object.entries(props)) {
		if (key === 'id' || key === 'type' || key === 'children') {
			if (partial) fail(errs, at, `"${key}" cannot be changed with setProps (use replace/move)`);
			continue;
		}
		const ps = propSpec(spec, key);
		const loc = `${at}: prop "${clip(key)}"`;
		if (ps) {
			if (!lenient || !fixable(type, ps, v)) {
				validateProp(ps, v, opts, loc, errs);
				continue;
			}
			const found: string[] = [];
			validateProp(ps, v, opts, loc, found);
			if (!found.length) continue;
			if (ps.kind === 'number' && typeof v === 'number' && Number.isFinite(v)) {
				const fixed = Math.min(ps.max ?? Infinity, Math.max(ps.min ?? -Infinity, v));
				props[key] = fixed;
				warn(opts, `${who}: "${key}" ${shown(v)} is out of range ${ps.min ?? '-∞'}..${ps.max ?? '∞'}; used ${fixed}`);
				continue;
			}
			delete props[key];
			const why = ps.kind === 'enum' && typeof v === 'string' && ps.values!.length > 12 ? enumHint(ps, v) : `${shown(v)} ${found[0]!.slice(loc.length + 2)}`;
			const def = ps.default !== undefined ? ` (default ${JSON.stringify(ps.default)} applies)` : '';
			warn(opts, `${who}: ignored "${key}": ${why}${def}`);
		} else if (spec) {
			const hint = nearestHint(key, [...Object.keys(spec.props), ...Object.keys(COMMON_PROPS)]);
			if (lenient && !STRICT_COMPONENTS.has(type)) {
				delete props[key];
				dropped.push(key);
				warn(opts, `${who}: ignored unknown prop "${clip(key)}"${hint}`);
			} else fail(errs, at, `unknown prop "${clip(key)}" for "${type}"${hint}`);
		} else checkJson(v, loc, errs); // unknown component: kept inert
	}
	if (spec && !partial) {
		for (const [key, ps] of Object.entries(spec.props)) {
			if (!ps.required || (props[key] !== undefined && props[key] !== null)) continue;
			const near = dropped.filter((d) => nearest(d, [key], 1).length);
			fail(errs, at, `missing required prop "${key}"${near.length ? ` (got "${clip(near[0]!)}")` : ''}`);
		}
	}
}

export interface TreeContext {
	/** Depth of the node being validated (root = 1). */
	depth: number;
	/** Node count so far, incremented while validating. */
	count: number;
	ids: { has(id: string): boolean; add(id: string): unknown };
}

/** Validates a node subtree. Unknown types are accepted (rendered inert) but their children are still validated. */
export function validateTree(v: unknown, opts: ValidateOptions, loc: string, tc: TreeContext, errs: string[]): UINode | undefined {
	if (!isPlainObject(v)) return fail(errs, loc, 'node must be an object'), undefined;
	if (tc.depth > LIMITS.depth) return fail(errs, loc, `tree is deeper than ${LIMITS.depth} levels`), undefined;
	if (++tc.count > LIMITS.nodes) return fail(errs, loc, `document has more than ${LIMITS.nodes} nodes`), undefined;
	const before = errs.length;
	let at = loc;
	if (typeof v.id !== 'string' || !ID_RE.test(v.id)) fail(errs, loc, 'id must match ^[A-Za-z0-9_.:-]{1,64}$');
	else {
		at = `${loc} (id "${v.id}")`;
		if (tc.ids.has(v.id)) fail(errs, at, `duplicate id "${v.id}"`);
		else tc.ids.add(v.id);
	}
	if (typeof v.type !== 'string' || !TYPE_RE.test(v.type)) return fail(errs, at, 'type must be a component name string'), undefined;
	validateProps(v.type, v, opts, at, errs, false, typeof v.id === 'string' ? v.id : undefined);
	if (v.children !== undefined) {
		if (!Array.isArray(v.children)) fail(errs, at, 'children must be an array');
		else if (v.children.length && opts.lookup(v.type)?.children === 'none') fail(errs, at, `"${v.type}" takes no children`);
		else {
			tc.depth++;
			v.children.forEach((c, i) => validateTree(c, opts, `${loc}.children[${i}]`, tc, errs));
			tc.depth--;
		}
	}
	return errs.length === before ? (v as UINode) : undefined;
}

/** Lenient (`opts.warnings`): the value returned is a repaired copy; the input is never changed. */
export function validateDocument(input: unknown, opts: ValidateOptions): Result<UIDocument> {
	const errs: string[] = [];
	const text = checkSize(input, errs);
	if (text === null) return { ok: false, errors: errs };
	// Repairs are made on a copy, which is also exactly what gets validated and applied.
	const v: unknown = opts.warnings ? JSON.parse(text) : input;
	if (!isPlainObject(v)) return { ok: false, errors: ['document must be a JSON object'] };
	if (v.version !== PROTOCOL_VERSION) {
		return { ok: false, errors: [`unsupported protocol version ${JSON.stringify(v.version)}; this runtime accepts "version": 1`] };
	}
	checkKeys(v, ['type', 'version', 'id', 'revision', 'title', 'state', 'root'], 'document', errs);
	if (v.type !== undefined && v.type !== 'document') fail(errs, 'document', '"type" must be "document" when present');
	if (typeof v.id !== 'string' || !ID_RE.test(v.id)) fail(errs, 'document', 'id must match ^[A-Za-z0-9_.:-]{1,64}$');
	if (!isInt(v.revision, 1)) fail(errs, 'document', 'revision must be an integer ≥ 1');
	if (v.title !== undefined && (typeof v.title !== 'string' || v.title.length > 200)) fail(errs, 'document', 'title must be a string (≤ 200 chars)');
	if (v.state !== undefined) {
		if (!isPlainObject(v.state)) fail(errs, 'state', 'must be an object');
		else {
			for (const k of Object.keys(v.state)) {
				const e = checkPath(k, true);
				if (e) fail(errs, 'state', e);
			}
			checkJson(v.state, 'state', errs, LIMITS.stateDepth - 1);
		}
	}
	if (v.root === undefined) fail(errs, 'document', 'missing "root"');
	else validateTree(v.root, opts, 'root', { depth: 1, count: 0, ids: new Set() }, errs);
	return errs.length ? { ok: false, errors: errs } : { ok: true, value: v as unknown as UIDocument };
}

const OP_FIELDS: Record<string, string[]> = {
	setState: ['path', 'value'],
	setProps: ['id', 'props'],
	insert: ['parent', 'index', 'node'],
	remove: ['id'],
	replace: ['id', 'node'],
	move: ['id', 'parent', 'index'],
};

/** Validates the patch envelope and operation shapes; nodes and props are validated in context by document.ts. */
export function validatePatch(v: unknown): Result<Patch> {
	const errs: string[] = [];
	if (checkSize(v, errs) === null) return { ok: false, errors: errs };
	if (!isPlainObject(v) || v.type !== 'patch') return { ok: false, errors: ['patch must be an object with "type": "patch"'] };
	checkKeys(v, ['type', 'document', 'baseRevision', 'revision', 'operations'], 'patch', errs);
	if (typeof v.document !== 'string' || !ID_RE.test(v.document)) fail(errs, 'patch', '"document" must be the document id');
	if (!isInt(v.baseRevision, 1)) fail(errs, 'patch', '"baseRevision" must be an integer ≥ 1');
	if (v.revision !== undefined && (!isInt(v.revision, 1) || (isInt(v.baseRevision, 1) && v.revision <= v.baseRevision))) {
		fail(errs, 'patch', '"revision" must be an integer greater than "baseRevision"');
	}
	if (!Array.isArray(v.operations)) return fail(errs, 'patch', '"operations" must be an array'), { ok: false, errors: errs };
	if (v.operations.length > LIMITS.ops) fail(errs, 'patch', `more than ${LIMITS.ops} operations`);
	v.operations.forEach((op: unknown, i: number) => {
		const loc = `operations[${i}]`;
		if (!isPlainObject(op) || typeof op.op !== 'string' || !Object.hasOwn(OP_FIELDS, op.op)) {
			return fail(errs, loc, `"op" must be one of ${Object.keys(OP_FIELDS).join(', ')}`);
		}
		checkKeys(op, ['op', ...OP_FIELDS[op.op]], loc, errs);
		for (const key of ['id', 'parent']) {
			if (OP_FIELDS[op.op].includes(key) && (typeof op[key] !== 'string' || !ID_RE.test(op[key] as string))) fail(errs, loc, `"${key}" must be a node id`);
		}
		if (op.index !== undefined && !isInt(op.index, 0)) fail(errs, loc, '"index" must be an integer ≥ 0');
		if (op.op === 'setState') {
			const e = checkPath(op.path, true);
			if (e) fail(errs, loc, e);
			else if (!('value' in op)) fail(errs, loc, 'missing "value"');
			else checkJson(op.value, `${loc}.value`, errs, LIMITS.stateDepth - (op.path as string).split('.').length);
		}
		if (op.op === 'setProps' && !isPlainObject(op.props)) fail(errs, loc, '"props" must be an object');
		if ((op.op === 'insert' || op.op === 'replace') && !isPlainObject(op.node)) fail(errs, loc, '"node" must be a node object');
	});
	return errs.length ? { ok: false, errors: errs } : { ok: true, value: v as unknown as Patch };
}

/** Coerces a resolved (possibly bound) value to what a component may receive;
 * anything unusable becomes the spec default. URLs are re-validated here because
 * bound values come from state, which the agent controls. */
export function coerce(ps: PropSpec, v: unknown, allowedOrigins?: readonly string[]): unknown {
	let out: unknown;
	switch (ps.kind) {
		case 'string':
			out = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
			if (typeof out === 'string') out = out.slice(0, ps.maxLength ?? LIMITS.string);
			break;
		case 'number': {
			const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
			out = typeof n === 'number' && Number.isFinite(n) ? Math.min(ps.max ?? Infinity, Math.max(ps.min ?? -Infinity, n)) : undefined;
			break;
		}
		case 'boolean':
			out = v === undefined || v === null ? undefined : truthy(v);
			break;
		case 'enum':
			out = ps.values!.includes(v as string) ? v : undefined;
			break;
		case 'url':
			out = validateUrl(v, ps.url ?? 'link', allowedOrigins) ?? undefined;
			break;
		case 'data':
			out = Array.isArray(v) || isPlainObject(v) ? v : undefined;
			break;
		default:
			out = v ?? undefined;
	}
	return out === undefined ? ps.default : out;
}
