// How the thread shows what a person's action in a block led to: the one rule, for every
// way a thread is built (live, a reload of this browser's copy, a record rebuilt on another
// browser, a second browser mirroring a turn). The stored items stay as they are (an `action`
// item per event, the turn's items after it); this derives the rows the thread view shows.
//
// A turn group starts at an `action` item and runs to the next `user` or `action` item.
// - Its steps (tool rows, thoughts, plans, empty text) are never laid out one by one.
// - Everything else in it (agent text, a newly rendered block, an image or file, a notice or
//   error, and what waits for the person: permission cards, ui_ask questions, device cards,
//   update cards) is shown as usual, after one origin row ("↳ label") that holds the steps,
//   collapsed.
// - Nothing to show, but a step used a tool other than the page's quiet interface tools (it
//   wrote a file, ran a command…): one silent origin row. Consecutive silent groups of the
//   same block merge into it (`turns` counts them).
// - Nothing to show and only quiet work (patches, toasts, reading the guide or a block,
//   naming the conversation, thinking): nothing at all.
import type { ActionItem, Item } from './types.ts';

/** Page tools that only change or read what the person already sees: a turn of only these is silent. */
export const QUIET_TOOLS: ReadonlySet<string> = new Set(['ui_render', 'ui_patch', 'ui_get', 'ui_guide', 'ui_toast', 'ui_ask', 'set_conversation_title']);

export type ThreadRow =
	/** An item shown as itself; `at` is its index in the item list. */
	| { kind: 'item'; key: string; item: Item; at: number }
	/** The origin of one or more action groups: `action` is the first group's. */
	| {
			kind: 'origin';
			key: string;
			action: ActionItem;
			/** The block's title, when the block has one. */
			title?: string;
			/** The steps of every group it stands for, in order. */
			steps: Item[];
			/** How many groups (turns) it stands for: more than one only for merged silent rows. */
			turns: number;
			/** Nothing of these turns is shown in the thread but this row. */
			silent: boolean;
			/** The latest group's action (for scrolling to the block it came from). */
			last: ActionItem;
	  };

const isStep = (item: Item) => item.kind === 'tool' || item.kind === 'thought' || item.kind === 'plan' || (item.kind === 'agent' && !item.text.trim());
const starts = (item: Item) => item.kind === 'user' || item.kind === 'action';

/** Where a thread window starting at `at` must start: never inside a group, so back to the
 * group's `action` item when `at` is inside one (the one place windows are snapped). */
export function groupStart(items: readonly Item[], at: number): number {
	for (let i = Math.min(at, items.length - 1); i >= 0; i--) {
		const item = items[i]!;
		if (item.kind === 'action') return i;
		if (item.kind === 'user') break;
	}
	return Math.max(0, at);
}

/** The rows for `items` from index `from` on (the thread's window, snapped by groupStart). Pure. */
export function foldThread(items: readonly Item[], from = 0): ThreadRow[] {
	const titles = new Map<string, string>();
	for (const item of items) if (item.kind === 'ui' && item.title) titles.set(item.documentId, item.title);
	const rows: ThreadRow[] = [];
	let i = groupStart(items, from);
	while (i < items.length) {
		const item = items[i]!;
		if (item.kind !== 'action') {
			rows.push({ kind: 'item', key: `i${item.id}`, item, at: i });
			i++;
			continue;
		}
		let end = i + 1;
		while (end < items.length && !starts(items[end]!)) end++;
		const steps: Item[] = [];
		const shown: { item: Item; at: number }[] = [];
		for (let j = i + 1; j < end; j++) {
			const x = items[j]!;
			if (isStep(x)) steps.push(x);
			else shown.push({ item: x, at: j });
		}
		const title = item.documentId === null ? undefined : titles.get(item.documentId);
		const origin = (silent: boolean): ThreadRow => ({ kind: 'origin', key: `o${item.id}`, action: item, ...(title ? { title } : {}), steps, turns: 1, silent, last: item });
		if (shown.length) {
			rows.push(origin(false));
			for (const s of shown) rows.push({ kind: 'item', key: `i${s.item.id}`, item: s.item, at: s.at });
		} else if (steps.some((s) => s.kind === 'tool' && !(s.own && QUIET_TOOLS.has(s.own)))) {
			const prev = rows.at(-1);
			if (prev?.kind === 'origin' && prev.silent && item.documentId !== null && prev.action.documentId === item.documentId) {
				rows[rows.length - 1] = { ...prev, steps: [...prev.steps, ...steps], turns: prev.turns + 1, last: item };
			} else rows.push(origin(true));
		}
		i = end;
	}
	return rows;
}
