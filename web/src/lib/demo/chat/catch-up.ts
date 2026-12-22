// The conversation on screen brought in line with the computer's record after
// a dropped connection (docs/PROTOCOL.md §3.13). What was on its way when the
// network went never arrived, and nobody sends it again: a piece of a reply,
// a tool's result. The record has it. The screen has what the record does not
// (figures, permission cards, notices, a recording that plays), so the record
// says what was said and done, and the rest stays where it stood.

import type { Item } from './types.ts';

/** The rows a record draws; every other kind only this page has. */
const recorded = (item: Item) => item.kind === 'user' || item.kind === 'agent' || item.kind === 'thought' || item.kind === 'tool' || item.kind === 'plan' || item.kind === 'image';

/** `text` is `whole` with at most one piece missing: one drop leaves one gap. */
export function gapped(text: string, whole: string): boolean {
	if (!text || text.length > whole.length) return false;
	let head = 0;
	while (head < text.length && text[head] === whole[head]) head++;
	let tail = 0;
	while (tail < text.length - head && text[text.length - 1 - tail] === whole[whole.length - 1 - tail]) tail++;
	return head + tail === text.length;
}

/** The conversation cut where the person speaks: each part starts with a message of theirs, except perhaps the first. */
function turns(items: Item[]): Item[][] {
	const out: Item[][] = [];
	for (const item of items) {
		if (!out.length || item.kind === 'user') out.push([]);
		out.at(-1)!.push(item);
	}
	return out;
}

const lines = (text: string) => text.replace(/\r\n/g, '\n');

/** Whether the message these rows start with is in the record's prompt, on lines of its own: the page puts notes
 * and pasted text around it, and messages that had waited go together as one prompt (the last of them is found).
 * A message without words is known by its place only. */
function samePrompt([said]: Item[], [prompt]: Item[]): boolean {
	if (said?.kind !== 'user' || prompt?.kind !== 'user') return false;
	const text = lines(said.text).trim();
	return text ? `\n${lines(prompt.text)}\n`.includes(`\n${text}\n`) : !!said.audio || !!said.attachments?.length;
}

/** Which shown row each row of the record is, in order. */
function pairs(shown: Item[], record: Item[]): Map<Item, Item> {
	const found = new Map<Item, Item>();
	let from = 0;
	for (const row of record) {
		if (row.kind === 'user') continue;
		const at = shown.findIndex((s, i) => {
			if (s.kind !== row.kind) return false;
			if (s.kind === 'tool') return s.callId === (row as typeof s).callId;
			if (i < from) return false;
			if (s.kind === 'agent' || s.kind === 'thought') return gapped(s.text, (row as typeof s).text);
			return s.kind === 'image' ? s.src === (row as typeof s).src : true;
		});
		if (at < 0) continue;
		found.set(row, shown[at]!);
		from = Math.max(from, at + 1);
	}
	return found;
}

/** One turn: the record's rows, as the shown ones where they are the same (they keep their identity, so nothing
 * on screen starts over), and what only the page has after the row it stood after. */
function joinTurn(shown: Item[], record: Item[]): Item[] {
	const same = pairs(shown, record);
	const kept = new Set(same.values());
	const after = new Map<Item | null, Item[]>();
	let anchor: Item | null = null;
	for (const row of shown) {
		if (kept.has(row)) anchor = row;
		else if (!recorded(row)) after.set(anchor, [...(after.get(anchor) ?? []), row]);
	}
	const out: Item[] = [shown[0]!, ...(after.get(null) ?? [])];
	for (const row of record) {
		if (row.kind === 'user') continue;
		const was = same.get(row);
		if (was) {
			if ((was.kind === 'agent' || was.kind === 'thought') && was.kind === row.kind) {
				if (was.text !== row.text) was.text = row.text;
			} else if (was.kind === 'tool' && row.kind === 'tool') {
				was.title = row.title;
				was.status = row.status;
				if (row.toolKind) was.toolKind = row.toolKind;
				if (row.content.length) was.content = row.content;
				if (row.rawInput !== undefined) was.rawInput = row.rawInput;
			} else if (was.kind === 'plan' && row.kind === 'plan') was.entries = row.entries;
		}
		out.push(was ?? row, ...(was ? (after.get(was) ?? []) : []));
	}
	return out;
}

/** `shown` with what `record` (its end, whole turns) has and the page missed. Null when nothing the person said
 * on screen is in it: read further back, or leave the screen as it is. */
export function catchUp(shown: Item[], record: Item[]): Item[] | null {
	const mine = turns(shown);
	const theirs = turns(record).filter((t) => t[0]!.kind === 'user');
	for (let m = mine.length - 1; m >= 0; m--) {
		for (let r = theirs.length - 1; r >= 0; r--) {
			if (!samePrompt(mine[m]!, theirs[r]!)) continue;
			// "Continue", said twice, the second time as the network went: the record has the first one only, and
			// its answer must not show again under the second.
			const before = mine[m - 1];
			if (before && samePrompt(before, theirs[r]!) && pairs(before, theirs[r]!).size > pairs(mine[m]!, theirs[r]!).size) break;
			return [...mine.slice(0, m).flat(), ...joinTurn(mine[m]!, theirs[r]!), ...theirs.slice(r + 1).flat(), ...mine.slice(m + 1).flat()];
		}
	}
	return null;
}
