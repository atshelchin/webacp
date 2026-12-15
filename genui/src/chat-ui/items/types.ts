// The contract of a thread item view. The thread (../thread.ts) creates one
// view per item id, calls `update` when that item's object (or its place)
// changes, and `dispose` when it leaves. A view keeps its DOM and patches it:
// it never rebuilds itself on update.
import type { Conversation, Item } from '../../chat/types.ts';
import type { Ctx } from '../context.ts';
import type { View } from '../dom.ts';

/** Where an item stands in the thread right now. */
export interface ItemPlace {
	/** The last item while the agent works: agent text still streams, a thought still thinks. */
	streaming: boolean;
	/** An agent item that ends a reply (the next item is the person's, or the turn is over). */
	replyEnd: boolean;
	/** The newest reply end: its actions stay visible. */
	latest: boolean;
}

export interface ItemView<T extends Item = Item> extends View {
	update(item: T, place: ItemPlace): void;
}

export type ItemFactory<T extends Item = Item> = (item: T, place: ItemPlace, ctx: Ctx, c: Conversation) => ItemView<T>;
