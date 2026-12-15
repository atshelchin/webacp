// A conversation's items as one signal of immutable items: a change replaces
// the item object and the array, so views diff by id and identity.
import { batch, signal } from '../signal.ts';
import type { Item, ThoughtItem, ToolItem, WaitingItem } from './types.ts';
import { newId } from './util.ts';

type Without<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
export type NewItem = Without<Item, 'id'>;

const isCard = (i: Item): i is WaitingItem => i.kind === 'permission' || i.kind === 'form' || i.kind === 'device';

export class Thread {
	readonly waitingItem = signal<WaitingItem | undefined>(undefined);
	readonly needsChat = signal(false);
	readonly lastTool = signal<ToolItem | undefined>(undefined);
	readonly items = signal<readonly Item[]>([]);
	/** Called after every change (the conversation saves its transcript). */
	onChange: () => void = () => {};

	constructor(private now: () => number) {}

	get list(): readonly Item[] {
		return this.items.peek();
	}

	#thought?: ThoughtItem;

	set(items: readonly Item[]) {
		this.#publish(items);
	}

	#publish(items: readonly Item[], next?: Item, old?: Item) {
		// Publish the list and its derived state together. Streaming text must
		// not restart the notification grace period for an unchanged card.
		batch(() => {
			this.items.set(items);
			if (!next || isCard(next) || (old && old.kind !== next.kind)) {
				let first: WaitingItem | undefined, tool: ToolItem | undefined;
				let needsChat = false;
				this.#thought = undefined;
				for (const i of items) {
					switch (i.kind) {
						case 'tool': tool = i; break;
						case 'thought': this.#thought = i; break;
						case 'permission': if (!i.answer) first ??= i; break;
						case 'device':
						case 'form':
							if (i.kind === 'device' ? !i.outcome : i.values === undefined) {
								first ??= i;
								needsChat = true;
							}
					}
				}
				this.waitingItem.set(first);
				this.needsChat.set(needsChat);
				this.lastTool.set(tool);
			} else if (next.kind === 'tool' && (!old || old === this.lastTool.peek())) this.lastTool.set(next);
			else if (next.kind === 'thought' && (!old || old === this.#thought)) this.#thought = next;
		});
		this.onChange();
	}

	push<T extends NewItem>(fields: T): T & { id: number } {
		const item = { ...fields, id: newId() } as T & Item;
		this.#publish([...this.list, item], item);
		return item;
	}

	/** Replaces item `id` with `fn(item)` (when it returns something). */
	update<T extends Item>(id: number, fn: (item: T) => Partial<T> | null | undefined): T | undefined {
		const list = this.items.peek();
		const at = list.at(-1)?.id === id ? list.length - 1 : list.findIndex((i) => i.id === id);
		if (at < 0) return undefined;
		const changes = fn(list[at] as T);
		if (!changes) return list[at] as T;
		const next = { ...list[at], ...changes } as T;
		const copy = list.slice();
		copy[at] = next;
		this.#publish(copy, next, list[at]);
		return next;
	}

	/** Publish a group of replacements together. No match leaves the array itself untouched. */
	replaceWhere(replace: (item: Item) => Item | undefined) {
		const list = this.list;
		let copy: Item[] | undefined;
		for (let i = 0; i < list.length; i++) {
			const next = replace(list[i]!);
			if (next) (copy ??= list.slice())[i] = next;
		}
		if (copy) this.set(copy);
	}

	find<K extends Item['kind']>(kind: K, test: (item: Extract<Item, { kind: K }>) => boolean = () => true): Extract<Item, { kind: K }> | undefined {
		return this.items.peek().find((i) => i.kind === kind && test(i as Extract<Item, { kind: K }>)) as Extract<Item, { kind: K }> | undefined;
	}

	findLast<K extends Item['kind']>(kind: K, test: (item: Extract<Item, { kind: K }>) => boolean = () => true): Extract<Item, { kind: K }> | undefined {
		const list = this.items.peek();
		for (let i = list.length - 1; i >= 0; i--) if (list[i]!.kind === kind && test(list[i] as Extract<Item, { kind: K }>)) return list[i] as Extract<Item, { kind: K }>;
		return undefined;
	}

	byId(id: number): Item | undefined {
		return this.items.peek().find((i) => i.id === id);
	}

	/** Streamed text: added to the last item when it is of the same kind, else a new item. */
	append(kind: 'user' | 'agent' | 'thought', text: string) {
		if (!text) return;
		const list = this.items.peek();
		const last = list.at(-1);
		if (last?.kind === kind) {
			this.update<typeof last>(last.id, (item) => ({ text: (item as { text: string }).text + text }) as Partial<typeof last>);
			return;
		}
		this.closeThought();
		if (kind === 'thought') this.push({ kind, text, started: this.now() });
		else this.push({ kind, text });
	}

	/** A thought ends when anything else follows. */
	closeThought() {
		const last = this.#thought;
		if (last && last.ended === undefined) this.update<ThoughtItem>(last.id, () => ({ ended: this.now() }));
	}
}
