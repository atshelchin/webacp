// `ui_ask`: the agent's question as a GenUI document built from our own
// components (a form, or a row of choices, plus Skip). The page intercepts
// the block's two events (`ask_submit`, `ask_skip`) itself, so answering
// resolves the waiting tool call instead of starting an agent turn.
import { type Json, type JsonObject, LIMITS } from '../core/protocol.ts';
import type { ChatStrings } from './strings.ts';
import { clip, isObject } from './util.ts';

export const ASK_PREFIX = 'ask-';
export const ASK_SUBMIT = 'ask_submit';
export const ASK_SKIP = 'ask_skip';

export type FieldType = 'text' | 'textarea' | 'number' | 'select' | 'radio' | 'checkbox' | 'date' | 'time' | 'color' | 'range' | 'email' | 'url';
const TYPES: FieldType[] = ['text', 'textarea', 'number', 'select', 'radio', 'checkbox', 'date', 'time', 'color', 'range', 'email', 'url'];

export interface AskField {
	name: string;
	label?: string;
	type: FieldType;
	options?: string[];
	required?: boolean;
	placeholder?: string;
	default?: Json;
	min?: number;
	max?: number;
	step?: number;
}

export interface AskSpec {
	title?: string;
	message?: string;
	options?: string[];
	fields: AskField[];
	submitLabel?: string;
}

const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? clip(v.trim(), max) : undefined);
const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The tool's arguments, checked: a spec or the reason it cannot be asked. */
export function readAsk(args: Record<string, unknown>): AskSpec | string {
	const options = Array.isArray(args.options) ? args.options.filter((o): o is string => typeof o === 'string' && !!o.trim()).map((o) => clip(o.trim(), 120)).slice(0, 12) : [];
	const fields: AskField[] = [];
	const seen = new Set<string>();
	for (const raw of Array.isArray(args.fields) ? args.fields.slice(0, 30) : []) {
		if (!isObject(raw) || typeof raw.name !== 'string' || !raw.name.trim()) return 'Every field needs a "name".';
		const name = clip(raw.name.trim(), 64);
		if (seen.has(name)) return `Two fields are named "${name}".`;
		seen.add(name);
		const given = typeof raw.type === 'string' ? raw.type : undefined;
		const fieldOptions = Array.isArray(raw.options) ? raw.options.filter((o: unknown): o is string => typeof o === 'string').map((o: string) => clip(o, 120)).slice(0, 50) : undefined;
		const type: FieldType = given && (TYPES as string[]).includes(given) ? (given as FieldType) : fieldOptions?.length ? 'select' : 'text';
		if ((type === 'select' || type === 'radio') && !fieldOptions?.length) return `The ${type} field "${name}" needs "options".`;
		const def = raw.default;
		fields.push({
			name,
			type,
			label: text(raw.label, 200),
			options: fieldOptions,
			required: raw.required === true,
			placeholder: text(raw.placeholder, 200),
			default: def === null || ['string', 'number', 'boolean'].includes(typeof def) || (Array.isArray(def) && def.every((d) => typeof d === 'string')) ? (def as Json) : undefined,
			min: finite(raw.min),
			max: finite(raw.max),
			step: finite(raw.step),
		});
	}
	if (!options.length && !fields.length) return 'Give `options` (choices as buttons) or `fields` (a form).';
	return {
		title: text(args.title, 200),
		message: text(args.message, LIMITS.string),
		options: fields.length ? undefined : options,
		fields,
		submitLabel: text(args.submitLabel, 60),
	};
}

const key = (i: number) => `f${i}`;
const optionKey = (i: number, j: number) => `f${i}_${j}`;

function initial(f: AskField): Json {
	if (f.type === 'checkbox') {
		if (f.options?.length) return null; // one boolean per option, below
		return f.default === true;
	}
	if (f.default !== undefined && f.default !== null && !Array.isArray(f.default)) return f.default;
	if (f.type === 'range') return f.min ?? 0;
	if (f.type === 'number') return null;
	return '';
}

function fieldNode(f: AskField, i: number): JsonObject {
	const id = `field-${i}`;
	const label = f.label ?? f.name;
	const bind = `v.${key(i)}`;
	const common: JsonObject = { id, label, bind, ...(f.required ? { required: true } : {}) };
	switch (f.type) {
		case 'textarea':
			return { ...common, type: 'textarea', ...(f.placeholder ? { placeholder: f.placeholder } : {}) };
		case 'select':
			return { ...common, type: 'select', options: f.options ?? [], placeholder: f.placeholder ?? '…' };
		case 'radio':
			return { ...common, type: 'radio', options: f.options ?? [] };
		case 'range':
			return { id, type: 'slider', label, bind, min: f.min ?? 0, max: f.max ?? 100, step: f.step ?? 1 };
		case 'checkbox':
			if (f.options?.length) {
				return {
					id,
					type: 'column',
					gap: 'xs',
					children: [{ id: `${id}-label`, type: 'caption', text: label }, ...f.options.map((o, j) => ({ id: `${id}-${j}`, type: 'checkbox', label: o, bind: `v.${optionKey(i, j)}` }))],
				};
			}
			return { id, type: 'checkbox', label, bind, ...(f.required ? { required: true } : {}) };
		default: {
			const inputType = f.type === 'color' ? 'text' : f.type;
			const placeholder = f.placeholder ?? (f.type === 'color' ? '#rrggbb' : undefined);
			return { ...common, type: 'input', inputType, ...(placeholder ? { placeholder } : {}), ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}) };
		}
	}
}

/** The question as a GenUI document (validated by the surfaces like any document). */
export function askDocument(documentId: string, spec: AskSpec, s: ChatStrings): JsonObject {
	const children: JsonObject[] = [];
	if (spec.message) children.push({ id: 'message', type: 'markdown', text: spec.message });
	const skip: JsonObject = { id: 'skip', type: 'button', variant: 'ghost', text: s.skip, action: { type: 'dispatch', name: ASK_SKIP } };
	const v: JsonObject = {};
	if (spec.options?.length) {
		children.push({
			id: 'choices',
			type: 'row',
			gap: 'sm',
			children: [
				...spec.options.map((o, i) => ({ id: `choice-${i}`, type: 'button', variant: 'secondary', text: o, action: { type: 'dispatch', name: ASK_SUBMIT, payload: { choice: o } } })),
				skip,
			],
		});
	} else {
		spec.fields.forEach((f, i) => {
			if (f.type === 'checkbox' && f.options?.length) {
				const chosen = Array.isArray(f.default) ? f.default : [];
				f.options.forEach((o, j) => (v[optionKey(i, j)] = chosen.includes(o)));
			} else v[key(i)] = initial(f);
		});
		children.push({
			id: 'form',
			type: 'form',
			submit: { type: 'dispatch', name: ASK_SUBMIT },
			children: [
				...spec.fields.map(fieldNode),
				{ id: 'actions', type: 'row', gap: 'sm', children: [{ id: 'send', type: 'button', submit: true, text: spec.submitLabel ?? s.submit }, skip] },
			],
		});
	}
	return {
		version: 1,
		id: documentId,
		revision: 1,
		...(spec.title ? { title: spec.title } : {}),
		state: { v },
		root: { id: 'ask', type: 'card', ...(spec.title ? { title: spec.title } : {}), children },
	};
}

/** The answer from the submitted state, in the agent's field names. */
export function askValues(spec: AskSpec, state: unknown, payload: unknown): Record<string, Json> {
	if (spec.options?.length) {
		const choice = isObject(payload) && typeof payload.choice === 'string' && spec.options.includes(payload.choice) ? payload.choice : null;
		return { choice };
	}
	const v = isObject(state) && isObject(state.v) ? state.v : {};
	const out: Record<string, Json> = {};
	spec.fields.forEach((f, i) => {
		if (f.type === 'checkbox' && f.options?.length) {
			out[f.name] = f.options.filter((_o, j) => v[optionKey(i, j)] === true);
			return;
		}
		const value = v[key(i)];
		if (f.type === 'number' || f.type === 'range') out[f.name] = value === '' || value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
		else if (f.type === 'checkbox') out[f.name] = value === true;
		else out[f.name] = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : value === null || value === undefined ? '' : String(value);
	});
	return out;
}

const shown = (v: Json, s: ChatStrings) => (Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? s.yes : s.no) : v === null ? '' : String(v));

/** The block once answered or skipped: what the person gave, read-only. `note`: where it was answered
 * (another browser on the same agent), or, with no values, why it is closed here. */
export function answeredDocument(documentId: string, revision: number, spec: AskSpec, values: Record<string, Json> | null, s: ChatStrings, note?: string): JsonObject {
	const children: JsonObject[] = [];
	if (spec.message) children.push({ id: 'message', type: 'markdown', text: spec.message });
	if (values === null) children.push({ id: 'result', type: 'caption', text: note ? clip(note, LIMITS.string) : s.skipped });
	else if (spec.options?.length) children.push({ id: 'result', type: 'text', weight: 'medium', text: shown(values.choice ?? null, s) || '—' });
	else
		children.push({
			id: 'result',
			type: 'column',
			gap: 'xs',
			children: spec.fields.map((f, i) => ({ id: `answer-${i}`, type: 'text', text: clip(`${f.label ?? f.name}: ${shown(values[f.name] ?? null, s) || '—'}`, LIMITS.string) })),
		});
	if (values !== null && note) children.push({ id: 'note', type: 'caption', text: clip(note, LIMITS.string) });
	return {
		version: 1,
		id: documentId,
		revision,
		...(spec.title ? { title: spec.title } : {}),
		root: { id: 'ask', type: 'card', title: spec.title ?? (values === null ? (note ? s.answered : s.skipped) : s.answered), children },
	};
}
