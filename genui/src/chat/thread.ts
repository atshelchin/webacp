// A conversation's items as one signal of immutable items: a change replaces
// the item object and the array, so views diff by id and identity.
import { signal } from '../signal.ts';
import type { Item, ThoughtItem } from './types.ts';
import { newId } from './util.ts';

type Without<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
export type NewItem = Without<Item, 'id'>;

export class Thread {
	readonly items = signal<readonly Item[]>([]);
	/** Called after every change (the conversation saves its transcript). */
	onChange: () => void = () => {};

	constructor(private now: () => number) {}

	get list(): readonly Item[] {
		return this.items.peek();
	}

	#thoughtChecked = false;

	set(items: readonly Item[]) {
		this.#publish(items);
	}

	#publish(items: readonly Item[], changed?: Item) {
		if (!changed || (changed.kind === 'thought' && changed.ended === undefined)) this.#thoughtChecked = false;
		this.items.set(items);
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
		this.#publish(copy, next);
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
		if (this.#thoughtChecked) return;
		const last = this.findLast('thought');
		this.#thoughtChecked = true;
		if (last && last.ended === undefined) this.update<ThoughtItem>(last.id, () => ({ ended: this.now() }));
	}
}
