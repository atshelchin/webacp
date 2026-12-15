import { type Json, P, isPlainObject } from '../core/protocol.ts';
import type { ComponentDef, Ctx, Props } from '../core/registry.ts';
import { deepEqual, toText } from '../core/store.ts';
import { h, setText, tokens, uid } from './layout.ts';
import { iconFor, iconProp } from './rich.ts';

// ---- Shared field logic ----------------------------------------------------

type TextField = HTMLInputElement | HTMLTextAreaElement;

// Fields in IME composition: their value must not be written (it would cancel the composition).
const composing = new WeakSet<TextField>();

function readValue(f: TextField): string | number | null {
	if (f.type !== 'number') return f.value;
	const n = (f as HTMLInputElement).valueAsNumber;
	return f.value === '' || Number.isNaN(n) ? null : n;
}

/** Two-way text binding: writes on input, never during IME composition. */
function bindText(f: TextField, ctx: Ctx): void {
	const write = () => {
		if (!composing.has(f)) ctx.write('bind', readValue(f));
	};
	f.addEventListener('compositionstart', () => composing.add(f));
	f.addEventListener('compositionend', () => {
		composing.delete(f);
		write();
	});
	f.addEventListener('input', write);
}

/** Shows `v` unless the user is composing or the field already shows it (typing,
 * caret and selection are never disturbed by an equal value). */
function showText(f: TextField, v: unknown): void {
	if (composing.has(f) || readValue(f) === (v ?? (f.type === 'number' ? null : ''))) return;
	f.value = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/** Runs an action with a pending state on `el` (aria-busy) and ignores re-entry meanwhile. */
function trigger(el: HTMLElement, ctx: Ctx, action: unknown): void {
	if (!action || el.getAttribute('aria-busy') === 'true') return;
	el.setAttribute('aria-busy', 'true');
	ctx.run(action).finally(() => el.removeAttribute('aria-busy'));
}

/** `<label class="g-field"><span>label</span>control</label>`: the label is tied to the control. */
function field(control: HTMLElement, cls = ''): HTMLLabelElement {
	const el = h('label', `g-field ${cls}`.trim());
	el.append(h('span', 'g-field-label'), control);
	return el;
}

/** Common updates: label text, accessible-name fallback, disabled (hidden fields are
 * disabled too, so they never block form validation), required. */
function common(el: HTMLElement, controls: ArrayLike<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>, p: Props, changed: ReadonlySet<string>): void {
	const label = el.querySelector<HTMLElement>('.g-field-label, .g-check-label, legend');
	if (label && changed.has('label')) setText(label, p.label);
	for (const c of Array.from(controls)) {
		if (changed.has('label') || changed.has('placeholder')) {
			if (!p.label && p.placeholder) c.setAttribute('aria-label', p.placeholder);
			else c.removeAttribute('aria-label');
		}
		if (changed.has('disabled') || changed.has('visible')) c.disabled = !!p.disabled || p.visible === false;
		if (changed.has('required')) c.required = !!p.required;
	}
}

/** Shows the value and exposes the filled fraction to CSS (a number computed here, never agent text). */
function fillSlider(r: HTMLInputElement, out: HTMLOutputElement): void {
	out.textContent = r.value;
	const span = Number(r.max) - Number(r.min);
	r.style.setProperty('--g-fill', `${span > 0 ? ((r.valueAsNumber - Number(r.min)) / span) * 100 : 0}%`);
}

interface Option {
	value: Json;
	label: string;
}

function options(v: unknown): Option[] {
	if (!Array.isArray(v)) return [];
	const out: Option[] = [];
	for (const o of v.slice(0, 200)) {
		if (o !== null && typeof o !== 'object') out.push({ value: o, label: String(o) });
		else if (isPlainObject(o) && 'value' in o && (o.value === null || typeof o.value !== 'object')) {
			out.push({ value: o.value as Json, label: toText(o.label ?? o.value) });
		}
	}
	return out;
}

const bind = P.path({ doc: 'state path holding the value (two-way)' });
const disabled = P.boolean({ default: false });
const required = P.boolean({ default: false });
const optionList = P.data({ required: true, maxItems: 200, shape: '["a","b"] or [{value,label}]' });

export const input: ComponentDef[] = [
	{
		type: 'input',
		summary: 'Single-line text field.',
		children: 'none',
		props: {
			bind,
			label: P.string(),
			placeholder: P.string(),
			// strict: a mistyped "password" must not fall back to a visible text field
			inputType: P.enum(['text', 'email', 'number', 'password', 'search', 'tel', 'url', 'date', 'time'], { default: 'text', bindable: false, strict: true }),
			required,
			min: P.number({ doc: 'smallest number, or minimum length for text' }),
			max: P.number({ doc: 'largest number, or maximum length for text' }),
			disabled,
			submit: P.action({ doc: 'runs on Enter (inside a form, Enter submits the form)' }),
		},
		create(ctx) {
			const f = h('input', 'g-input');
			bindText(f, ctx);
			f.addEventListener('keydown', (e) => {
				if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || composing.has(f)) return;
				if (f.form) {
					e.preventDefault();
					f.form.requestSubmit();
				} else trigger(f, ctx, ctx.props.submit);
			});
			return field(f);
		},
		update(el, p, changed) {
			const f = el.querySelector('input')!;
			common(el, [f], p, changed);
			if (changed.has('placeholder')) f.placeholder = p.placeholder ?? '';
			if (changed.has('inputType')) {
				f.type = p.inputType;
				f.step = p.inputType === 'number' ? 'any' : '';
			}
			if (changed.has('inputType') || changed.has('min') || changed.has('max')) {
				// Numbers: value range. Text types: length range. Dates/times: none.
				const num = p.inputType === 'number';
				const text = !num && p.inputType !== 'date' && p.inputType !== 'time';
				for (const a of ['min', 'max', 'minlength', 'maxlength']) f.removeAttribute(a);
				for (const k of ['min', 'max'] as const) {
					if (typeof p[k] !== 'number') continue;
					if (num) f.setAttribute(k, String(p[k]));
					else if (text) f.setAttribute(`${k}length`, String(Math.max(0, Math.round(p[k]))));
				}
			}
			if (changed.has('bind') || changed.has('inputType')) showText(f, p.bind);
		},
	},
	{
		type: 'textarea',
		summary: 'Multi-line text field.',
		children: 'none',
		props: {
			bind,
			label: P.string(),
			placeholder: P.string(),
			rows: P.number({ min: 2, max: 20, default: 4 }),
			required,
			max: P.number({ min: 1, doc: 'maximum length' }),
			disabled,
		},
		create(ctx) {
			const f = h('textarea', 'g-input g-textarea');
			bindText(f, ctx);
			return field(f);
		},
		update(el, p, changed) {
			const f = el.querySelector('textarea')!;
			common(el, [f], p, changed);
			if (changed.has('placeholder')) f.placeholder = p.placeholder ?? '';
			if (changed.has('rows')) f.rows = Math.round(p.rows);
			if (changed.has('max')) {
				if (typeof p.max === 'number') f.maxLength = Math.round(p.max);
				else f.removeAttribute('maxlength');
			}
			if (changed.has('bind')) showText(f, p.bind);
		},
	},
	{
		type: 'select',
		summary: 'Drop-down choice.',
		children: 'none',
		props: { bind, label: P.string(), options: optionList, placeholder: P.string({ doc: 'shown while nothing is chosen' }), required, disabled },
		create(ctx) {
			const s = h('select', 'g-input g-select');
			s.addEventListener('change', () => {
				const o = options(ctx.props.options)[Number(s.value)];
				if (o) ctx.write('bind', o.value);
			});
			return field(s, 'g-field-select');
		},
		update(el, p, changed) {
			const s = el.querySelector('select')!;
			common(el, [s], p, changed);
			const opts = options(p.options);
			if (changed.has('options') || changed.has('placeholder')) {
				const list: HTMLOptionElement[] = [];
				if (p.placeholder) {
					const ph = new Option(p.placeholder, '');
					ph.disabled = true;
					list.push(ph);
				}
				opts.forEach((o, i) => list.push(new Option(o.label, String(i))));
				s.replaceChildren(...list);
			}
			const i = opts.findIndex((o) => deepEqual(o.value, p.bind));
			s.value = i >= 0 ? String(i) : '';
			if (i < 0 && !p.placeholder) s.selectedIndex = -1;
		},
	},
	{
		type: 'radio',
		summary: 'Group of mutually exclusive options.',
		children: 'none',
		props: { bind, label: P.string(), options: optionList, inline: P.boolean({ default: false, doc: 'options side by side' }), required, disabled },
		create(ctx) {
			const el = h('fieldset', 'g-choices');
			el.setAttribute('role', 'radiogroup');
			el.append(h('legend', 'g-field-label'), h('div', 'g-choices-list'));
			el.addEventListener('change', (e) => {
				const o = options(ctx.props.options)[Number((e.target as HTMLInputElement).value)];
				if (o) ctx.write('bind', o.value);
			});
			return el;
		},
		update(el, p, changed) {
			const list = el.lastElementChild as HTMLElement;
			const opts = options(p.options);
			if (changed.has('options')) {
				const name = uid('radio');
				list.replaceChildren(
					...opts.map((o, i) => {
						const r = h('input', 'g-radio');
						r.type = 'radio';
						r.name = name;
						r.value = String(i);
						const row = h('label', 'g-check');
						row.append(r, h('span', 'g-check-label', o.label));
						return row;
					}),
				);
			}
			const radios = list.querySelectorAll('input');
			common(el, radios, p, new Set([...changed, ...(changed.has('options') ? ['disabled', 'required'] : [])]));
			radios.forEach((r, i) => (r.checked = deepEqual(opts[i]?.value, p.bind)));
			if (changed.has('inline')) el.toggleAttribute('data-inline', !!p.inline);
		},
	},
	...(['checkbox', 'switch'] as const).map(
		(type): ComponentDef => ({
			type,
			summary: type === 'checkbox' ? 'Checkbox bound to a boolean.' : 'On/off switch bound to a boolean (applies immediately).',
			children: 'none',
			props: type === 'checkbox' ? { bind, label: P.string({ required: true }), required: P.boolean({ default: false, doc: 'must be checked' }), disabled } : { bind, label: P.string({ required: true }), disabled },
			create(ctx) {
				const c = h('input', type === 'checkbox' ? 'g-checkbox' : 'g-switch');
				c.type = 'checkbox';
				if (type === 'switch') c.setAttribute('role', 'switch');
				c.addEventListener('change', () => ctx.write('bind', c.checked));
				const el = h('label', 'g-check');
				el.append(c, h('span', 'g-check-label'));
				return el;
			},
			update(el, p, changed) {
				const c = el.querySelector('input')!;
				common(el, [c], p, changed);
				if (changed.has('bind')) c.checked = p.bind === true;
			},
		}),
	),
	{
		type: 'slider',
		summary: 'Range slider bound to a number; shows the current value.',
		children: 'none',
		props: {
			bind,
			label: P.string(),
			min: P.number({ default: 0 }),
			max: P.number({ default: 100 }),
			step: P.number({ default: 1, min: 0 }),
			disabled,
		},
		create(ctx) {
			const r = h('input', 'g-slider');
			r.type = 'range';
			const head = h('span', 'g-slider-head');
			const name = h('span', 'g-field-label');
			name.id = uid('label');
			r.setAttribute('aria-labelledby', name.id);
			const out = h('output', 'g-slider-value');
			out.setAttribute('aria-hidden', 'true');
			head.append(name, out);
			const el = h('label', 'g-field');
			el.append(head, r);
			r.addEventListener('input', () => {
				fillSlider(r, out);
				ctx.write('bind', r.valueAsNumber);
			});
			return el;
		},
		update(el, p, changed) {
			const r = el.querySelector('input')!;
			common(el, [r], p, changed);
			el.firstElementChild!.toggleAttribute('hidden', !p.label);
			r.min = String(p.min);
			r.max = String(Math.max(p.max, p.min + (p.step || 1)));
			r.step = p.step > 0 ? String(p.step) : 'any';
			const v = typeof p.bind === 'number' && Number.isFinite(p.bind) ? p.bind : typeof p.bind === 'string' && p.bind.trim() && Number.isFinite(+p.bind) ? +p.bind : p.min;
			if (r.valueAsNumber !== v) r.value = String(v);
			fillSlider(r, el.querySelector('output')!);
		},
	},
	{
		type: 'button',
		summary: 'Push button that runs an action.',
		children: 'none',
		props: {
			text: P.string({ required: true }),
			variant: P.enum(['primary', 'secondary', 'ghost', 'danger'], { default: 'primary' }),
			action: P.action({ doc: 'runs on click; local actions (speak, copy, setState, toggle, if…) for what needs no judgement, dispatch only when it does' }),
			submit: P.boolean({ default: false, doc: 'submits the enclosing form instead of running action' }),
			disabled,
			icon: iconProp(),
			iconOnly: P.boolean({ default: false, doc: 'show only the icon; text becomes its accessible name and tooltip' }),
		},
		create(ctx) {
			const el = h('button', 'g-button');
			el.type = 'button';
			el.addEventListener('click', () => {
				if (!ctx.props.submit) trigger(el, ctx, ctx.props.action);
			});
			return el;
		},
		update(el, p, changed) {
			const button = el as HTMLButtonElement;
			if (changed.has('text') || changed.has('icon') || changed.has('iconOnly')) {
				const svg = iconFor(p.icon, 18);
				const only = !!svg && !!p.iconOnly;
				button.replaceChildren(...(svg ? [svg] : []), ...(only ? [] : [p.text ?? '']));
				button.toggleAttribute('data-icon-only', only);
				if (only) (button.title = p.text ?? ''), button.setAttribute('aria-label', p.text ?? '');
				else button.removeAttribute('title'), button.removeAttribute('aria-label');
			}
			if (changed.has('disabled')) button.disabled = !!p.disabled;
			if (changed.has('submit')) button.type = p.submit ? 'submit' : 'button';
			tokens(el, p, changed, ['variant']);
		},
	},
	{
		type: 'form',
		summary: 'Groups fields and validates them natively (required, min/max, email/url/number types) before running submit; Enter or a submit button submits.',
		children: 'any',
		props: {
			submit: P.action({ doc: 'runs only when every field is valid' }),
			gap: P.enum(['sm', 'md', 'lg'], { default: 'md' }),
		},
		create(ctx) {
			const el = h('form', 'g-form');
			el.addEventListener('submit', (e) => {
				e.preventDefault();
				trigger(el, ctx, ctx.props.submit);
			});
			return el;
		},
		update: (el, p, changed) => tokens(el, p, changed, ['gap']),
	},
];
