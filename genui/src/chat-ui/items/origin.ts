// The origin row of what a person's action in a block led to (../../chat/fold.ts decides
// when there is one): a small muted line "↳ label · block title" that scrolls to the block,
// and a toggle that shows the turn's steps (tool rows, thoughts, plans), collapsed by default.
// A silent row (the turn showed nothing else) counts the turns it stands for. The line's
// buttons are made once and patched; the step views are made only while it is open.
import type { ThreadRow } from '../../chat/fold.ts';
import type { Conversation, Item } from '../../chat/types.ts';
import { t } from '../../i18n/i18n.ts';
import type { Ctx } from '../context.ts';
import { type View, h, icon, placeInOrder } from '../dom.ts';
import { ITEM_VIEWS, type ItemPlace, type ItemView } from './index.ts';

export type OriginRow = Extract<ThreadRow, { kind: 'origin' }>;

export interface OriginView extends View {
	/** `live`: the id of the item still streaming (its step shows it), else 0. */
	update(row: OriginRow, live: number): void;
}

/** `go`: brings the block the action came from into view. */
export function originView(row: OriginRow, live: number, ctx: Ctx, c: Conversation, go: (documentId: string) => void): OriginView {
	const { s } = ctx;
	const el = h('div', 'c-item c-origin');
	const mark = h('span', 'c-origin-mark', '↳');
	mark.setAttribute('aria-hidden', 'true');
	const label = h('span', 'c-origin-label');
	const title = h('span', 'c-origin-title');
	const to = h('button', 'c-origin-go', mark, label, title);
	to.type = 'button';
	to.addEventListener('click', () => row.last.documentId !== null && go(row.last.documentId));
	const count = h('span', 'c-origin-count');
	const toggle = h('button', 'c-origin-toggle');
	toggle.type = 'button';
	toggle.setAttribute('aria-expanded', 'false');
	const steps = h('span', 'c-origin-steps');
	toggle.append(steps, h('span', 'c-chev', icon('chevron-right', { size: 13 })));
	const list = h('div', 'c-origin-list');
	list.hidden = true;
	el.append(h('div', 'c-origin-row', to, count, toggle), list);

	let open = false;
	const views = new Map<number, { view: ItemView; item: Item; key: string }>();
	const place = (item: Item, now: number): ItemPlace => ({ streaming: item.id === now, replyEnd: false, latest: false });

	function paintSteps(now: number) {
		if (!open) {
			for (const v of views.values()) v.view.dispose(), v.view.el.remove();
			views.clear();
			return;
		}
		const seen = new Set<number>();
		const nodes: HTMLElement[] = [];
		for (const item of row.steps) {
			seen.add(item.id);
			const p = place(item, now);
			const key = p.streaming ? '1' : '0';
			let v = views.get(item.id);
			if (v && v.item.kind !== item.kind) (v.view.dispose(), v.view.el.remove(), (v = undefined));
			if (!v) {
				const factory = ITEM_VIEWS[item.kind] as (item: Item, place: ItemPlace, ctx: Ctx, c: Conversation) => ItemView;
				v = { view: factory(item, p, ctx, c), item, key };
				views.set(item.id, v);
			} else if (v.item !== item || v.key !== key) {
				v.item = item;
				v.key = key;
				v.view.update(item, p);
			}
			nodes.push(v.view.el);
		}
		for (const [id, v] of views) if (!seen.has(id)) (v.view.dispose(), v.view.el.remove(), views.delete(id));
		placeInOrder(list, nodes);
	}

	let shownLive = live;
	function paint(now: number) {
		const words = row.action.label ?? row.action.name;
		if (label.textContent !== words) label.textContent = words;
		const named = row.title ? ` · ${row.title}` : '';
		if (title.textContent !== named) title.textContent = named;
		to.disabled = row.last.documentId === null;
		to.title = to.disabled ? '' : s.originGo;
		to.setAttribute('aria-label', `${s.actionBy}: ${words}${named}`);
		el.toggleAttribute('data-silent', row.silent);
		count.textContent = row.turns > 1 ? t(s.originTurns, { n: row.turns }) : '';
		count.hidden = row.turns < 2;
		const n = row.steps.length;
		steps.textContent = n === 1 ? s.originStep : t(s.originSteps, { n });
		toggle.hidden = n === 0;
		shownLive = now;
		paintSteps(now);
	}

	toggle.addEventListener('click', () => {
		open = !open;
		toggle.setAttribute('aria-expanded', String(open));
		el.toggleAttribute('data-open', open);
		list.hidden = !open;
		paintSteps(shownLive);
	});
	paint(live);

	return {
		el,
		update(next, now) {
			row = next;
			paint(now);
		},
		dispose() {
			for (const v of views.values()) v.view.dispose();
			views.clear();
		},
	};
}
