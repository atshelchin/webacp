import { P } from '../core/protocol.ts';
import type { ComponentDef, Ctx, Props } from '../core/registry.ts';

// ---- Small DOM helpers shared by the component files ------------------------

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	el.className = className;
	if (text !== undefined) el.textContent = text;
	return el;
}

/** Reflects enum props as `data-*` attributes; CSS maps them to design tokens. */
export function tokens(el: HTMLElement, props: Props, changed: ReadonlySet<string>, keys: string[]): void {
	for (const k of keys) {
		if (!changed.has(k)) continue;
		if (props[k] === undefined) delete el.dataset[k];
		else el.dataset[k] = String(props[k]);
	}
}

/** Sets text content; the element is hidden while the text is empty. */
export function setText(el: HTMLElement, text: unknown): void {
	el.textContent = typeof text === 'string' ? text : '';
	el.hidden = !text;
}

let seq = 0;
/** Document-unique element id for aria wiring (never derived from agent input). */
export const uid = (prefix: string) => `g-${prefix}-${++seq}`;

/** Re-runs `fn` whenever the children of `slot` (or their `hidden` / `data-label`) change. */
function watchChildren(slot: HTMLElement, ctx: Ctx, fn: () => void): void {
	const mo = new MutationObserver(fn);
	mo.observe(slot, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-label'] });
	ctx.onCleanup(() => mo.disconnect());
}

/** Component instance hooks keyed by element (for update() to reach state built in create()). */
export const hooks = new WeakMap<Element, () => void>();

const gap = P.enum(['none', 'xs', 'sm', 'md', 'lg', 'xl'], { default: 'md', doc: 'space between children' });
const align = P.enum(['start', 'center', 'end', 'stretch'], { doc: 'cross-axis alignment' });

export const layout: ComponentDef[] = [
	{
		type: 'column',
		summary: 'Vertical stack.',
		children: 'any',
		props: { gap, align },
		create: () => h('div', 'g-column'),
		update: (el, p, changed) => tokens(el, p, changed, ['gap', 'align']),
	},
	{
		type: 'row',
		summary: 'Horizontal stack; wraps onto new lines when narrow.',
		children: 'any',
		props: {
			gap,
			align: P.enum(['start', 'center', 'end', 'stretch'], { default: 'center', doc: '"end" lines buttons up with labelled fields' }),
			justify: P.enum(['start', 'center', 'end', 'between'], { doc: 'main-axis distribution' }),
			wrap: P.boolean({ default: true }),
		},
		create: () => h('div', 'g-row'),
		update(el, p, changed) {
			tokens(el, p, changed, ['gap', 'align', 'justify']);
			if (changed.has('wrap')) el.toggleAttribute('data-nowrap', p.wrap === false);
		},
	},
	{
		type: 'grid',
		summary: 'Responsive grid of equal cells; collapses to fewer columns in narrow containers.',
		children: 'any',
		props: {
			columns: P.number({ min: 1, max: 6, doc: 'fixed column count; omit for as many as fit' }),
			minWidth: P.enum(['sm', 'md', 'lg'], { default: 'md', doc: 'minimum cell width when columns is omitted' }),
			gap,
		},
		create(ctx) {
			const el = h('div', 'g-grid');
			ctx.slot = el.appendChild(h('div', 'g-grid-body'));
			return el;
		},
		update(el, p, changed) {
			const body = el.firstElementChild as HTMLElement;
			if (changed.has('columns')) {
				if (p.columns === undefined) delete body.dataset.columns;
				else body.dataset.columns = String(Math.round(p.columns));
			}
			tokens(body, p, changed, ['minWidth', 'gap']);
		},
	},
	{
		type: 'stack',
		summary: 'Children layered on top of each other (e.g. a badge over an image); first child at the bottom.',
		children: 'any',
		props: {
			align: P.enum(['start', 'center', 'end', 'stretch'], { default: 'stretch', doc: 'vertical placement' }),
			justify: P.enum(['start', 'center', 'end', 'stretch'], { default: 'stretch', doc: 'horizontal placement' }),
		},
		create: () => h('div', 'g-stack'),
		update: (el, p, changed) => tokens(el, p, changed, ['align', 'justify']),
	},
	{
		type: 'spacer',
		summary: 'Empty space; without size it fills the remaining room in a row or column.',
		children: 'none',
		props: { size: P.enum(['xs', 'sm', 'md', 'lg', 'xl']) },
		create: () => h('div', 'g-spacer'),
		update: (el, p, changed) => tokens(el, p, changed, ['size']),
	},
	{
		type: 'divider',
		summary: 'Horizontal rule, optionally with a centered label.',
		children: 'none',
		props: { label: P.string() },
		create() {
			const el = h('div', 'g-divider');
			el.setAttribute('role', 'separator');
			el.append(h('span', 'g-divider-label'));
			return el;
		},
		update(el, p, changed) {
			if (!changed.has('label')) return;
			setText(el.firstElementChild as HTMLElement, p.label);
			el.toggleAttribute('data-labelled', !!p.label);
		},
	},
	{
		type: 'card',
		summary: 'Surface grouping related content.',
		children: 'any',
		props: { title: P.string({ doc: 'heading shown at the top' }), description: P.string({ doc: 'muted line under the title' }) },
		create(ctx) {
			const el = h('section', 'g-card');
			const head = h('header', 'g-card-head');
			head.append(h('h3', 'g-card-title'), h('p', 'g-card-description'));
			ctx.slot = h('div', 'g-card-body');
			el.append(head, ctx.slot);
			return el;
		},
		update(el, p, changed) {
			const head = el.firstElementChild as HTMLElement;
			const [title, description] = head.children as unknown as [HTMLElement, HTMLElement];
			if (changed.has('title')) setText(title, p.title);
			if (changed.has('description')) setText(description, p.description);
			head.hidden = !p.title && !p.description;
		},
	},
	{
		type: 'scroll',
		summary: 'Area with a bounded height whose content scrolls.',
		children: 'any',
		props: {
			maxHeight: P.enum(['sm', 'md', 'lg'], { default: 'md', doc: 'about 12, 20 or 32 rem' }),
			label: P.string({ doc: 'accessible name of the region' }),
		},
		create() {
			const el = h('div', 'g-scroll');
			el.tabIndex = 0; // keyboard users can scroll it
			el.setAttribute('role', 'region');
			return el;
		},
		update(el, p, changed) {
			tokens(el, p, changed, ['maxHeight']);
			if (changed.has('label')) el.setAttribute('aria-label', p.label || 'Scrollable content');
		},
	},
	{
		type: 'tabs',
		summary: 'Tab bar; its children must be "tab" nodes, one panel each. Arrow keys move between tabs.',
		children: 'any',
		props: {
			bind: P.path({ doc: 'optional state path holding the id of the selected tab (two-way)' }),
			label: P.string({ doc: 'accessible name of the tab list' }),
		},
		create(ctx) {
			const el = h('div', 'g-tabs');
			const list = h('div', 'g-tabs-list');
			list.setAttribute('role', 'tablist');
			const panels = (ctx.slot = h('div', 'g-tabs-panels'));
			el.append(list, panels);
			const buttons = new Map<string, HTMLButtonElement>();
			let local: string | undefined;
			const tabs = () => [...panels.children].filter((c): c is HTMLElement => c.classList.contains('g-tab'));
			const sync = () => {
				const all = tabs();
				const shown = all.filter((t) => !t.hidden);
				const want = typeof ctx.props.bind === 'string' ? ctx.props.bind : local;
				const current = shown.find((t) => t.dataset.id === want) ?? shown[0];
				const keep = new Set<string>();
				all.forEach((panel, i) => {
					const id = panel.dataset.id!;
					keep.add(id);
					let b = buttons.get(id);
					if (!b) {
						b = h('button', 'g-tabs-tab');
						b.type = 'button';
						b.id = uid('tab');
						b.setAttribute('role', 'tab');
						b.dataset.tab = id;
						buttons.set(id, b);
					}
					if (list.children[i] !== b) list.insertBefore(b, list.children[i] ?? null);
					panel.id ||= uid('panel');
					panel.setAttribute('role', 'tabpanel');
					panel.setAttribute('aria-labelledby', b.id);
					b.setAttribute('aria-controls', panel.id);
					b.textContent = panel.dataset.label ?? '';
					b.hidden = panel.hidden;
					const on = panel === current;
					b.setAttribute('aria-selected', String(on));
					b.tabIndex = on ? 0 : -1;
					panel.toggleAttribute('data-active', on);
				});
				for (const [id, b] of buttons) if (!keep.has(id)) b.remove(), buttons.delete(id);
			};
			const select = (id: string, focus: boolean) => {
				local = id;
				ctx.write('bind', id);
				sync();
				if (focus) buttons.get(id)?.focus();
			};
			list.addEventListener('click', (e) => {
				const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.g-tabs-tab');
				if (b) select(b.dataset.tab!, false);
			});
			list.addEventListener('keydown', (e) => {
				const shown = ([...list.children] as HTMLButtonElement[]).filter((b) => !b.hidden);
				const i = shown.indexOf(document.activeElement as HTMLButtonElement);
				if (i < 0) return;
				const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: shown.length - 1 }[e.key];
				if (next === undefined) return;
				e.preventDefault();
				select(shown[(next + shown.length) % shown.length].dataset.tab!, true);
			});
			watchChildren(panels, ctx, sync);
			hooks.set(el, sync);
			return el;
		},
		update(el, p, changed) {
			if (changed.has('label')) {
				const list = el.firstElementChild!;
				if (p.label) list.setAttribute('aria-label', p.label);
				else list.removeAttribute('aria-label');
			}
			if (changed.has('bind')) hooks.get(el)?.();
		},
	},
	{
		type: 'tab',
		summary: 'One panel of a "tabs" node; label is the tab caption.',
		children: 'any',
		props: { label: P.string({ required: true }) },
		create() {
			const el = h('div', 'g-tab');
			el.tabIndex = 0;
			return el;
		},
		update(el, p, changed) {
			if (changed.has('label')) el.dataset.label = p.label ?? '';
		},
	},
	{
		type: 'accordion',
		summary: 'Group of collapsible "section" children.',
		children: 'any',
		props: { exclusive: P.boolean({ default: false, doc: 'opening one section closes the others' }) },
		create(ctx) {
			const el = h('div', 'g-accordion');
			// A click on a closed section's summary (mouse or keyboard) is about to open it.
			el.addEventListener('click', (e) => {
				const d = (e.target as HTMLElement).closest('summary')?.parentElement as HTMLDetailsElement | undefined;
				if (!ctx.props.exclusive || !d || d.open || d.parentElement !== el || e.defaultPrevented) return;
				for (const o of el.querySelectorAll<HTMLDetailsElement>(':scope > details[open]')) if (o !== d) o.open = false;
			});
			return el;
		},
		update() {},
	},
	{
		type: 'section',
		summary: 'Collapsible section (native disclosure); the label row toggles it. Use alone or inside "accordion".',
		children: 'any',
		props: { label: P.string({ required: true }), open: P.boolean({ default: false, doc: 'expanded initially' }) },
		create(ctx) {
			const el = h('details', 'g-section');
			el.append(h('summary', 'g-section-label'));
			ctx.slot = el.appendChild(h('div', 'g-section-body'));
			return el;
		},
		update(el, p, changed) {
			if (changed.has('label')) el.firstElementChild!.textContent = p.label ?? '';
			if (changed.has('open')) (el as HTMLDetailsElement).open = !!p.open;
		},
	},
];
