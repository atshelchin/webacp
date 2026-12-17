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
export const startsTurn = (item: Item) => item.kind === 'user' || item.kind === 'action';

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
	// Only origins need titles. Scan backwards once, stopping at the latest nonempty
	// title of each requested document (which can be outside the rendered window).
	let cursor = items.length;
	const titles = new Map<string, string>();
	function titleOf(id: string) {
		while (cursor && !titles.has(id)) {
			const item = items[--cursor]!;
			if (item.kind === 'ui' && item.title && !titles.has(item.documentId)) titles.set(item.documentId, item.title);
		}
		return titles.get(id);
	}
	const rows: ThreadRow[] = [];
	let i = groupStart(items, from);
	const hidden = doneInterfaceSteps(items, i);
	while (i < items.length) {
		const item = items[i]!;
		if (item.kind !== 'action') {
			if (!hidden.has(item.id)) rows.push({ kind: 'item', key: `i${item.id}`, item, at: i });
			i++;
			continue;
		}
		const steps: Item[] = [];
		const shown: ThreadRow[] = [];
		i++;
		while (i < items.length && !startsTurn(items[i]!)) {
			const x = items[i]!;
			if (isStep(x)) steps.push(x);
			else shown.push({ kind: 'item', key: `i${x.id}`, item: x, at: i });
			i++;
		}
		const origin = (silent: boolean): ThreadRow => {
			const title = item.documentId === null ? undefined : titleOf(item.documentId);
			return { kind: 'origin', key: `o${item.id}`, action: item, ...(title ? { title } : {}), steps, turns: 1, silent, last: item };
		};
		if (shown.length) {
			rows.push(origin(false));
			for (const row of shown) rows.push(row);
		} else if (steps.some((s) => s.kind === 'tool' && !(s.own && QUIET_TOOLS.has(s.own)))) {
			const prev = rows.at(-1);
			if (prev?.kind === 'origin' && prev.silent && item.documentId !== null && prev.action.documentId === item.documentId) {
				for (const step of steps) prev.steps.push(step);
				prev.turns++;
				prev.last = item;
			} else rows.push(origin(true));
		}
	}
	return rows;
}

/** Steps an agent takes for itself, by their title (as the agent reports them). */
const AGENT_BOOKKEEPING: ReadonlySet<string> = new Set(['ToolSearch']);

/** Steps that only drew or read what the person sees: once done, the block itself is what they did. */
const INTERFACE_STEPS: ReadonlySet<string> = new Set(['ui_render', 'ui_patch', 'ui_get', 'ui_guide', 'ui_toast', 'set_conversation_title']);

/**
 * In a person's turn, the page's own interface steps that are done are not shown one by one:
 * finished ones, and failed ones the agent then did again successfully in the same turn (a
 * rejected render it fixed). Running ones and failures it never fixed stay.
 */
export function doneInterfaceSteps(items: readonly Item[], from = 0): Set<number> {
	const hide = new Set<number>();
	let failed = new Map<string, number[]>();
	// Only the window, from the start of the turn it begins in (a long thread is not read whole).
	let start = Math.min(from, items.length);
	while (start > 0 && !startsTurn(items[start]!)) start--;
	for (let i = start; i < items.length; i++) {
		const item = items[i]!;
		if (startsTurn(item)) failed = new Map();
		if (item.kind !== 'tool') continue;
		// An agent's own bookkeeping (Claude Code loading the definitions of its tools): nothing the person asked for.
		if (!item.own && AGENT_BOOKKEEPING.has(item.title.trim()) && item.status === 'completed') {
			hide.add(item.id);
			continue;
		}
		if (!item.own || !INTERFACE_STEPS.has(item.own)) continue;
		if (item.status === 'completed') {
			hide.add(item.id);
			for (const id of failed.get(item.own) ?? []) hide.add(id);
			failed.delete(item.own);
		} else if (item.status === 'failed') failed.set(item.own, [...(failed.get(item.own) ?? []), item.id]);
	}
	return hide;
}
