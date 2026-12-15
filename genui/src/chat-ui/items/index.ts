// One view per item kind. To show a new kind: write an `ItemFactory` (see
// ./types.ts) in its own file and add it here; the thread does the rest.
// Kinds that rarely show (permission and device cards, opened files, update
// cards) are chunks of their own: their view comes the first time one shows.
import type { Conversation, Item, ItemKind } from '../../chat/types.ts';
import type { Ctx } from '../context.ts';
import { h } from '../dom.ts';
import { agentView } from './agent.ts';
import { actionView, imageView, noticeView, planView } from './simple.ts';
import { thoughtView } from './thought.ts';
import { toolView } from './tool.ts';
import type { ItemFactory, ItemPlace, ItemView } from './types.ts';
import { uiView } from './ui.ts';
import { userView } from './user.ts';

type Factory<K extends ItemKind> = ItemFactory<Extract<Item, { kind: K }>>;

/** A view whose code is a chunk: an empty row until it comes, then the real view in its place
 * (`el` is whichever is shown now; the thread places it at its next paint). */
function lazyView<K extends ItemKind>(load: () => Promise<Factory<K>>): Factory<K> {
	let real: Factory<K> | null = null;
	let loading: Promise<Factory<K>> | null = null;
	return (item, place, ctx: Ctx, c: Conversation) => {
		if (real) return real(item, place, ctx, c);
		// Holds about the card's height until its code comes (chat.css `[data-lazy]`): what follows does not jump.
		const shell = h('div', 'c-item c-lazy');
		shell.dataset.lazy = item.kind;
		let view: ItemView<typeof item> | null = null;
		let gone = false;
		loading ??= load().then(
			(f) => (real = f),
			(e) => {
				loading = null;
				throw e;
			},
		);
		loading.then(
			(f) => {
				if (gone) return;
				view = f(item, place, ctx, c);
				delete shell.dataset.lazy;
				Object.assign(view.el.dataset, shell.dataset);
				shell.replaceWith(view.el);
			},
			() => !gone && (shell.textContent = ctx.s.lazyFailed),
		);
		return {
			get el() {
				return view?.el ?? shell;
			},
			update(next: typeof item, p: ItemPlace) {
				item = next;
				place = p;
				view?.update(next, p);
			},
			dispose() {
				gone = true;
				view?.dispose();
			},
		};
	};
}

export const ITEM_VIEWS: { [K in ItemKind]: Factory<K> } = {
	user: userView,
	agent: agentView,
	thought: thoughtView,
	tool: toolView,
	permission: lazyView(async () => (await import('./permission.ts')).permissionView),
	plan: planView,
	notice: noticeView,
	form: uiView,
	ui: uiView,
	device: lazyView(async () => (await import('./device.ts')).deviceView),
	image: imageView,
	file: lazyView(async () => (await import('./cards.ts')).fileView),
	transfer: lazyView(async () => (await import('./cards.ts')).transferView),
	update: lazyView(async () => (await import('./cards.ts')).updateView),
	action: actionView,
};

export type { ItemFactory, ItemPlace, ItemView } from './types.ts';
