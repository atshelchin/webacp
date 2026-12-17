// What the thread shows of a person's action in a block (src/chat/fold.ts): the one rule
// for live threads, reloads, records rebuilt on another browser and mirrored turns.
import { describe, expect, test } from 'bun:test';
import { foldThread, groupStart, type ThreadRow } from '../src/chat/fold.ts';
import type { Item } from '../src/chat/types.ts';
import { replyPlaces, windowStart } from '../src/chat-ui/thread.ts';

let n = 0;
type New = Item extends infer I ? (I extends Item ? Omit<I, 'id'> : never) : never;
const it = (item: New): Item => ({ ...item, id: ++n }) as Item;
const user = (text: string) => it({ kind: 'user', text });
const action = (documentId: string | null, label: string | null = 'Checked', name = 'check') => it({ kind: 'action', label, name, documentId });
const agent = (text: string) => it({ kind: 'agent', text });
const thought = () => it({ kind: 'thought', text: 'Hmm', started: 1, ended: 2 });
const own = (name: string) => it({ kind: 'tool', callId: `c${n}`, title: `webacp: ${name}`, status: 'completed', content: [], own: name });
const tool = (title: string, toolKind = 'edit') => it({ kind: 'tool', callId: `c${n}`, title, status: 'completed', toolKind, content: [] });
const block = (documentId: string, title?: string) => it({ kind: 'ui', documentId, ...(title ? { title } : {}) });

/** Rows as short words: item kinds, and origin rows as "↳label[/silent][×turns]{steps}". */
const words = (rows: ThreadRow[]) =>
	rows.map((r) => (r.kind === 'item' ? r.item.kind : `↳${r.action.label ?? r.action.name}${r.title ? `·${r.title}` : ''}${r.silent ? '/silent' : ''}${r.turns > 1 ? `×${r.turns}` : ''}{${r.steps.map((s) => s.kind).join(',')}}`));

describe('foldThread', () => {
	test('a thread without actions is shown item by item', () => {
		const items = [user('hi'), thought(), tool('Read a.md', 'read'), agent('Hello'), block('lesson', 'Lesson')];
		expect(words(foldThread(items))).toEqual(['user', 'thought', 'tool', 'agent', 'ui']);
	});

	test('a person\'s turn: the page\'s interface steps that are done are not rows; the block is', () => {
		const failed = (name: string) => it({ kind: 'tool', callId: `c${n}`, title: `webacp: ${name}`, status: 'failed', content: [], own: name });
		const running = (name: string) => it({ kind: 'tool', callId: `c${n}`, title: `webacp: ${name}`, status: 'in_progress', content: [], own: name });
		const items = [user('quiz'), failed('ui_render'), own('ui_guide'), own('ui_render'), block('quiz', 'Quiz'), own('set_conversation_title'), tool('Write notes.md'), agent('Answer below.')];
		expect(words(foldThread(items))).toEqual(['user', 'ui', 'tool', 'agent']);
		// Claude Code loading its tools' definitions is its own bookkeeping.
		expect(words(foldThread([user('hi'), tool('ToolSearch', 'other'), agent('Hello')]))).toEqual(['user', 'agent']);
		// A failure never fixed in its turn, and a step still running, stay.
		const later = [user('again'), failed('ui_render'), agent('I could not draw it.'), user('next'), running('ui_render')];
		expect(words(foldThread(later))).toEqual(['user', 'tool', 'agent', 'user', 'tool']);
	});

	test('streaming over a pinned window reads the window, not the hidden history', () => {
		const list = Array.from({ length: 5000 }, (_, i) => i % 2 ? agent('reply') : user('question'));
		const first = { at: 4880, id: list[4880]!.id }; // already requested one earlier page
		let reads = 0;
		const items = new Proxy(list, { get(target, key, receiver) {
			if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		} });
		const start = windowStart(items, 60, first);
		const rows = foldThread(items, start);
		const { where, turn } = replyPlaces(items, true, start);
		expect(reads).toBeLessThan(500);
		expect(start).toBe(first.at);
		expect(rows.length).toBe(120);
		expect(where.length).toBe(120);
		expect(turn).toBe(list.at(-2));
		expect(where.at(-1)?.streaming).toBe(true);
	});

	test('the first visible id follows prepends and reorders, but a missing id opens a new window', () => {
		const list = Array.from({ length: 200 }, (_, i) => user(String(i)));
		const first = { at: 70, id: list[70]!.id };
		expect(windowStart([agent('earlier'), ...list], 60, first)).toBe(71);
		expect(windowStart(list.toReversed(), 60, first)).toBe(129);
		expect(windowStart(list.toSpliced(70, 1), 60, first)).toBe(139);
		expect(windowStart(list.map(() => user('new')), 60, first)).toBe(140);
	});

	test('reply ends follow quiet rows, actions and the active turn without changing older places', () => {
		const items = [user('old'), user('first'), agent('done'), own('ui_patch'), block('a'), action('a'), agent('answer'), user('next'), agent('writing')];
		const active = replyPlaces(items, true, 1);
		const idle = replyPlaces(items, false, 1);
		expect(active.where.map((p) => p.replyEnd)).toEqual([false, true, false, false, false, true, false, false]);
		expect(active.where[5]?.latest).toBe(true);
		expect(active.where[1]).toBe(idle.where[1]);
		expect(idle.where[5]?.latest).toBe(false);
		expect(idle.where[7]).toEqual({ streaming: false, replyEnd: true, latest: true });
		expect(replyPlaces(items.slice(0, 7), true, 1).turn).toBe(items[5]);
	});

	test('an action resolves the last nonempty title by document id, even outside the window', () => {
		const list = [block('a', 'First'), block('a', 'Shared'), block('b', 'Shared'), action('a'), agent('ok'), action('b'), block('b', 'Latest'), block('a')];
		expect(words(foldThread(list, 3))).toEqual(['↳Checked·Shared{}', 'agent', '↳Checked·Latest{}', 'ui', 'ui']);
	});

	test('answered in the block only (patches, a toast, guide, title, thinking): nothing at all', () => {
		const items = [user('start'), agent('Here'), block('lesson', 'Lesson'), action('lesson'), thought(), own('ui_get'), own('ui_patch'), own('ui_toast'), own('ui_guide'), own('set_conversation_title'), agent('  ')];
		expect(words(foldThread(items))).toEqual(['user', 'agent', 'ui']);
	});

	test('silent work with other tools: one muted line holding the steps; consecutive ones of a block merge', () => {
		const items = [block('lesson', 'Lesson'), action('lesson'), tool('Write progress.json'), own('ui_patch'), action('lesson', 'Again'), own('ui_patch'), action('lesson', 'Third'), tool('Write progress.json')];
		expect(words(foldThread(items))).toEqual(['ui', '↳Checked·Lesson/silent×2{tool,tool,tool}']);
		const rows = foldThread(items);
		const row = rows[1] as Extract<ThreadRow, { kind: 'origin' }>;
		// The latest turn's action: where "go to the block" goes.
		expect(row.last.label).toBe('Third');
		// Another block, or the person's message, between them: not merged.
		const other = [block('a'), block('b'), action('a'), tool('Write x'), action('b'), tool('Write y'), user('hi'), action('b'), tool('Write z')];
		expect(words(foldThread(other))).toEqual(['ui', 'ui', '↳Checked/silent{tool}', '↳Checked/silent{tool}', 'user', '↳Checked/silent{tool}']);
		// An inline block (no document) never merges.
		expect(words(foldThread([action(null), tool('Write x'), action(null), tool('Write y')]))).toEqual(['↳Checked/silent{tool}', '↳Checked/silent{tool}']);
	});

	test('something to read: one origin line (steps folded into it), then the content as usual', () => {
		const items = [block('lesson', 'German practice'), action('lesson', 'Asked why'), thought(), tool('Read grammar.md', 'read'), agent('The verb comes second.'), own('ui_patch'), agent('Try again.')];
		expect(words(foldThread(items))).toEqual(['ui', '↳Asked why·German practice{thought,tool,tool}', 'agent', 'agent']);
		// A new block, an image, a file, a notice (an error), a device update card: content too.
		const more = [action('lesson'), own('ui_render'), block('quiz', 'Quiz'), action('quiz'), it({ kind: 'image', src: 'data:image/png;base64,AA==', from: 'agent' }), action('quiz'), it({ kind: 'notice', text: 'The agent exited.', tone: 'error' })];
		expect(words(foldThread(more))).toEqual(['↳Checked{tool}', 'ui', '↳Checked·Quiz{}', 'image', '↳Checked·Quiz{}', 'notice']);
	});

	test('what waits for the person is always shown, never folded', () => {
		const items = [block('lesson'), action('lesson'), tool('Write a'), it({ kind: 'permission', rpcId: '1', title: 'Write a', options: [], expiresAt: 0 }), own('ui_ask'), it({ kind: 'form', documentId: 'ask-1' }), it({ kind: 'device', request: { action: 'camera' } })];
		expect(words(foldThread(items))).toEqual(['ui', '↳Checked{tool,tool}', 'permission', 'form', 'device']);
	});

	test('no label: the event name; a window never starts inside a group (back to its action, however far)', () => {
		const items = [block('lesson'), action('lesson', null, 'check_answer'), tool('Write a'), agent('Done')];
		expect(words(foldThread(items))).toEqual(['ui', '↳check_answer{tool}', 'agent']);
		expect(words(foldThread(items, 2))).toEqual(['↳check_answer{tool}', 'agent']);
		expect(words(foldThread(items, 3))).toEqual(['↳check_answer{tool}', 'agent']);
		expect([groupStart(items, 0), groupStart(items, 1), groupStart(items, 3)]).toEqual([0, 1, 1]);
		// After the person's message the group is over: no snapping.
		const later = [...items, user('next'), agent('Sure')];
		expect(groupStart(later, 5)).toBe(5);
		expect(words(foldThread(later, 5))).toEqual(['agent']);
	});

	test('the thread\'s window (src/chat-ui/thread.ts windowStart) never starts inside a group, even one longer than a page', () => {
		const items: Item[] = [user('start'), agent('Here'), block('lesson', 'Lesson'), action('lesson', 'Saved')];
		for (let k = 0; k < 150; k++) items.push(k % 2 ? thought() : tool(`Write ${k}`));
		items.push(agent('Saved everything.'));
		const start = windowStart(items, 60);
		expect(items[start]!.kind).toBe('action');
		expect(start).toBe(3);
		const rows = foldThread(items, start);
		expect(words(rows).map((w) => w.replace(/\{.*\}/, ''))).toEqual(['↳Saved·Lesson', 'agent']);
		expect((rows[0] as Extract<ThreadRow, { kind: 'origin' }>).steps.length).toBe(150);
		// A short conversation: from the top.
		expect(windowStart(items.slice(0, 10), 60)).toBe(0);
	});

	test('keys are stable: items by id, origin rows by their first action (a growing turn keeps its row)', () => {
		const a = action('lesson');
		const first = foldThread([a, tool('Write a')]);
		const later = foldThread([a, tool('Write a'), agent('More')]);
		expect(first[0]!.key).toBe(`o${a.id}`);
		expect(later[0]!.key).toBe(`o${a.id}`);
		expect(later[1]!.key).toBe(`i${later[1]!.kind === 'item' ? later[1]!.item.id : 0}`);
	});
});
