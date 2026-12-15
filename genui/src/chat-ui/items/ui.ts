// A GenUI block (`ui`, and the `form` of a ui_ask question): the element the
// conversation renders the document into (made by `mountUi` in app.ts) is
// placed here, at the item's spot. The element belongs to the conversation and
// outlives this view: dispose only detaches it.
import type { FormItem, UiItem } from '../../chat/types.ts';
import { Scope, h } from '../dom.ts';
import type { ItemFactory } from './types.ts';

export const uiView: ItemFactory<UiItem | FormItem> = (item, _place, ctx, c) => {
	const scope = new Scope();
	const el = h('div', `c-item c-block c-block-${item.kind}`);
	const title = h('div', 'c-block-title');
	const slot = h('div', 'c-block-slot');
	el.append(title, slot);
	let node: HTMLElement | undefined;
	let missing: ReturnType<typeof setTimeout> | undefined;

	const attach = () => {
		const found = c.uiElement(item.documentId);
		if (found === node && (!found || found.parentNode === slot)) return;
		node = found;
		if (found) {
			clearTimeout(missing);
			slot.replaceChildren(found);
		}
	};
	const paint = () => {
		const named = item.kind === 'ui' && !!item.title;
		title.textContent = named ? item.title! : '';
		title.hidden = !named;
		el.toggleAttribute('data-closed', item.kind === 'ui' && !!item.closed);
		el.toggleAttribute('data-answered', item.kind === 'form' && item.values !== undefined);
	};
	scope.effect(() => {
		ctx.uiMounts.get();
		attach();
	});
	// A restored block whose document could not be restored never gets an element.
	if (!node) missing = setTimeout(() => !node && slot.replaceChildren(h('p', 'c-block-missing', ctx.s.uiFailed)), 4000);
	scope.add(() => clearTimeout(missing));
	paint();

	return {
		el,
		update(next) {
			if (next === item) return;
			item = next;
			paint();
			attach();
		},
		dispose() {
			scope.dispose();
			if (node?.parentNode === slot) node.remove();
		},
	};
};
