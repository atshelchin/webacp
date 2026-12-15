import { P, isPlainObject } from '../core/protocol.ts';
import type { ComponentDef, Props } from '../core/registry.ts';
import { toText } from '../core/store.ts';
import { h, hooks, setText, tokens } from './layout.ts';
import { iconFor, iconProp } from './rich.ts';

interface Column {
	key: string;
	label: string;
	align: string;
	sortable: boolean;
}

function columns(v: unknown): Column[] {
	if (!Array.isArray(v)) return [];
	const out: Column[] = [];
	for (const c of v.slice(0, 20)) {
		if (typeof c === 'string') out.push({ key: c, label: c, align: 'start', sortable: true });
		else if (isPlainObject(c) && typeof c.key === 'string') {
			out.push({
				key: c.key,
				label: toText(c.label ?? c.key),
				align: c.align === 'end' || c.align === 'center' ? c.align : 'start',
				sortable: c.sortable !== false,
			});
		}
	}
	return out;
}

const cell = (row: unknown, key: string): unknown => (isPlainObject(row) && Object.hasOwn(row, key) ? row[key] : undefined);

const blank = (v: unknown) => v === undefined || v === null || v === '';

/** Sort order for `dir` (1 / -1); blank cells always go last. */
function compare(a: unknown, b: unknown, dir: number): number {
	if (blank(a) || blank(b)) return Number(blank(a)) - Number(blank(b));
	if (typeof a === 'number' && typeof b === 'number') return (a - b) * dir;
	return toText(a).localeCompare(toText(b), undefined, { numeric: true, sensitivity: 'base' }) * dir;
}

const fmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export const data: ComponentDef[] = [
	{
		type: 'table',
		summary: 'Data table; click a column header to sort. Cells are plain text.',
		children: 'none',
		props: {
			columns: P.data({ required: true, maxItems: 20, shape: '[{key,label,align?:"start"|"end"|"center",sortable?:bool}]' }),
			rows: P.data({ required: true, shape: '[{<key>:value,…}]', doc: 'bind it to state to update data with setState' }),
			filter: P.boolean({ default: false, doc: 'show a text box that filters rows' }),
			caption: P.string(),
			empty: P.string({ default: 'No rows', doc: 'text shown when there are no rows' }),
		},
		create(ctx) {
			const el = h('div', 'g-table');
			const search = h('input', 'g-input g-table-filter');
			search.type = 'search';
			search.placeholder = 'Filter…';
			search.setAttribute('aria-label', 'Filter rows');
			const wrap = h('div', 'g-table-scroll');
			wrap.tabIndex = 0;
			wrap.setAttribute('role', 'region');
			const table = h('table', 'g-table-grid');
			table.append(h('caption', 'g-table-caption'), document.createElement('thead'), document.createElement('tbody'));
			wrap.append(table);
			el.append(search, wrap, h('p', 'g-table-empty'));
			let sort: { key: string; dir: 1 | -1 } | null = null;
			const render = () => renderTable(el, ctx.props, sort);
			search.addEventListener('input', render);
			table.tHead!.addEventListener('click', (e) => {
				const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-key]');
				if (!b) return;
				const key = b.dataset.key!;
				sort = { key, dir: sort?.key === key && sort.dir === 1 ? -1 : 1 };
				render();
			});
			hooks.set(el, render);
			return el;
		},
		update(el, p, changed) {
			const search = el.firstElementChild as HTMLInputElement;
			if (changed.has('filter')) search.hidden = !p.filter;
			if (changed.has('caption')) {
				setText(el.querySelector('caption')!, p.caption);
				el.children[1].setAttribute('aria-label', p.caption || 'Table');
			}
			if (changed.has('columns')) el.querySelector('thead')!.replaceChildren(); // rebuilt by render
			hooks.get(el)!();
		},
	},
	{
		type: 'list',
		summary: 'Bulleted or numbered list.',
		children: 'none',
		props: {
			items: P.data({ required: true, shape: '["text"] or [{title,description?,badge?,icon?}]', doc: 'bindable; icon: an icon name' }),
			ordered: P.boolean({ default: false, doc: 'numbered' }),
		},
		create: () => h('div', 'g-list'),
		update(el, p, changed) {
			if (!changed.has('items') && !changed.has('ordered')) return;
			const list = h(p.ordered ? 'ol' : 'ul', 'g-list-items');
			const items: unknown[] = Array.isArray(p.items) ? p.items.slice(0, 1000) : [];
			list.toggleAttribute('data-rich', items.some(isPlainObject));
			for (const it of items) {
				const li = h('li', 'g-list-item');
				const o: Record<string, unknown> = isPlainObject(it) ? it : { title: it };
				const glyph = iconFor(o.icon, 18);
				if (glyph) {
					const box = h('span', 'g-list-icon');
					box.append(glyph);
					li.append(box);
				}
				const body = h('div', 'g-list-body');
				body.append(h('div', 'g-list-title', toText(o.title)));
				if (o.description !== undefined) body.append(h('div', 'g-list-description', toText(o.description)));
				li.append(body);
				if (o.badge !== undefined && o.badge !== null) li.append(h('span', 'g-badge', toText(o.badge).slice(0, 60)));
				list.append(li);
			}
			el.replaceChildren(list);
		},
	},
	{
		type: 'progress',
		summary: 'Progress bar; omit value for an indeterminate bar.',
		children: 'none',
		props: {
			value: P.number({ min: 0, max: 1, doc: 'fraction complete, 0..1' }),
			label: P.string({ doc: 'caption above the bar' }),
			tone: P.enum(['primary', 'success', 'warning', 'error'], { default: 'primary' }),
		},
		create() {
			const el = h('div', 'g-progress');
			const bar = h('progress', 'g-progress-bar');
			bar.max = 1;
			const head = h('div', 'g-progress-head');
			head.append(h('span', 'g-progress-label'), h('span', 'g-progress-value'));
			el.append(head, bar);
			return el;
		},
		update(el, p, changed) {
			const [head, bar] = el.children as unknown as [HTMLElement, HTMLProgressElement];
			const [label, value] = head.children as unknown as [HTMLElement, HTMLElement];
			tokens(el, p, changed, ['tone']);
			if (changed.has('label')) {
				setText(label, p.label);
				if (p.label) bar.setAttribute('aria-label', p.label);
				else bar.removeAttribute('aria-label');
			}
			if (changed.has('value')) {
				if (typeof p.value === 'number') bar.value = p.value;
				else bar.removeAttribute('value');
				setText(value, typeof p.value === 'number' ? `${Math.round(p.value * 100)}%` : '');
			}
			head.hidden = !p.label;
		},
	},
	{
		type: 'statistic',
		summary: 'Key figure with a label and an optional change indicator.',
		children: 'none',
		props: {
			label: P.string({ required: true }),
			value: P.string({ required: true, doc: 'formatted figure, e.g. "1,284" or "92%"' }),
			change: P.string({ doc: 'e.g. "+12% vs last week"' }),
			trend: P.enum(['up', 'down', 'neutral'], { default: 'neutral', doc: 'colors change: up green, down red' }),
			icon: iconProp('shown next to the label'),
		},
		create() {
			const el = h('div', 'g-stat');
			el.append(h('div', 'g-stat-label'), h('div', 'g-stat-value'), h('div', 'g-stat-change'));
			return el;
		},
		update(el, p, changed) {
			const [label, value, change] = el.children as unknown as HTMLElement[];
			if (changed.has('label') || changed.has('icon')) {
				const glyph = iconFor(p.icon, 16);
				label.replaceChildren(...(glyph ? [glyph] : []), p.label ?? '');
			}
			if (changed.has('value')) value.textContent = p.value ?? '';
			if (changed.has('change')) setText(change, p.change);
			tokens(change, p, changed, ['trend']);
		},
	},
];

function renderTable(el: HTMLElement, p: Props, sort: { key: string; dir: 1 | -1 } | null): void {
	const cols = columns(p.columns);
	const head = el.querySelector('thead')!;
	if (!head.firstChild) {
		const tr = document.createElement('tr');
		for (const c of cols) {
			const th = h('th', 'g-th');
			th.scope = 'col';
			th.dataset.align = c.align;
			if (c.sortable) {
				const b = h('button', 'g-th-sort', c.label);
				b.type = 'button';
				b.dataset.key = c.key;
				th.append(b);
			} else th.textContent = c.label;
			tr.append(th);
		}
		head.append(tr);
	}
	for (const th of head.querySelectorAll('th')) {
		const key = th.querySelector('button')?.dataset.key;
		if (key && sort?.key === key) th.setAttribute('aria-sort', sort.dir === 1 ? 'ascending' : 'descending');
		else th.removeAttribute('aria-sort');
	}
	const all = Array.isArray(p.rows) ? p.rows.slice(0, 1000) : [];
	const q = p.filter ? (el.firstElementChild as HTMLInputElement).value.trim().toLowerCase() : '';
	let rows = q ? all.filter((r) => cols.some((c) => toText(cell(r, c.key)).toLowerCase().includes(q))) : all;
	if (sort) rows = rows.map((r, i) => [r, i] as const).sort(([a, i], [b, j]) => compare(cell(a, sort.key), cell(b, sort.key), sort.dir) || i - j).map(([r]) => r);
	const body = document.createElement('tbody');
	for (const r of rows) {
		const tr = document.createElement('tr');
		for (const c of cols) {
			const v = cell(r, c.key);
			const td = h('td', 'g-td', typeof v === 'number' ? fmt.format(v) : toText(v));
			td.dataset.align = c.align;
			tr.append(td);
		}
		body.append(tr);
	}
	el.querySelector('tbody')!.replaceWith(body);
	const empty = el.lastElementChild as HTMLElement;
	setText(empty, rows.length ? '' : q ? 'No matching rows' : (p.empty ?? ''));
}
