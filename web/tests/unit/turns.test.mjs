import test from 'node:test';
import assert from 'node:assert/strict';
import { Turns } from '../../src/lib/demo/chat/turns.ts';
import { PageTools } from '../../src/lib/demo/chat/page-tools.svelte.ts';
import { isLongPaste, lineCount, pastedText, readAttachment, shrinkImage } from '../../src/lib/demo/files/files.ts';

test('paste and files share draft ids, count trailing lines and keep the text attachment limit', async () => {
	const pasted = pastedText('  你好  \n\n');
	const file = await readAttachment(new File(['a'.repeat(200_001)], 'script.ts'));
	assert.equal(pasted.name, '你好');
	assert.equal(pasted.size, 12);
	assert.equal(lineCount(pasted.text), 3);
	assert.equal(isLongPaste('a'.repeat(1481) + '\n'.repeat(19)), false);
	assert.equal(isLongPaste('a'.repeat(1501)), true);
	assert.equal(isLongPaste('\n'.repeat(20)), true);
	assert.equal(file.id, pasted.id + 1);
	assert.ok(file.text.endsWith('\n[cut to 200000 of 200001 characters]'));
});

test('web JPEG sizing uses the displayed width and height, or the video resolution', async (t) => {
	const canvas = { getContext: () => ({ drawImage() {} }), toDataURL: (...args) => [canvas.width, canvas.height, ...args] };
	globalThis.document = { createElement: () => canvas };
	t.after(() => { delete globalThis.document; });
	const image = { width: 100, height: 50, naturalWidth: 400, naturalHeight: 200 };
	assert.deepEqual(await shrinkImage(image), [100, 50, 'image/jpeg', 0.86]);
	assert.deepEqual(await shrinkImage({ ...image, videoWidth: 4000, videoHeight: 1000 }), [2000, 500, 'image/jpeg', 0.86]);
});

test('replay reads a linear number of transcript rows even when completions are delayed', () => {
	let reads = 0;
	const items = new Proxy([], {
		get(target, key, receiver) {
			if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		}
	});
	const turns = new Turns({ items, replay: 'show' });
	const n = 200;
	for (let i = 0; i < n; i++) turns.onUpdate({ sessionUpdate: 'tool_call', toolCallId: String(i) });
	for (let i = 0; i < n; i++) turns.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: String(i), title: 'result ' + i });
	assert.ok(reads <= 8 * n, 'transcript reads = ' + reads);
	assert.equal(items.length, n);
	items.forEach((item, i) => assert.equal(item.title, 'result ' + i));
});

test('placed figures read a transcript once and keep the first match across append and restore', () => {
	let visits = 0;
	const items = Array.from({ length: 200 }, (_, i) => ({
		get kind() { visits++; return ['graph', 'widget', 'chart'][i % 3]; }, figure: 'fig-' + (i + 1)
	}));
	const chat = { items };
	chat.turns = new Turns(chat);
	const tools = new PageTools(chat);
	for (const item of items) assert.equal(tools.figure(item.figure), item);
	assert.ok(visits <= 6 * items.length, 'kind reads = ' + visits);
	const duplicate = { kind: 'widget', figure: 'fig-1' };
	items.push(duplicate, { kind: 'chart', figure: 'fig-201' });
	assert.equal(tools.figure('fig-1'), items[0]);
	assert.equal(tools.figure('fig-201'), items.at(-1));
	chat.items = [duplicate];
	assert.equal(tools.figure('fig-1'), duplicate);
	assert.equal(tools.figure('fig-201'), undefined);
});

test('tool and thought lookups follow the last occurrence across append, restore and reset', () => {
	const tool = () => ({ kind: 'tool', callId: 'same' });
	const chat = { items: [tool(), { kind: 'thought' }, tool()] };
	const turns = new Turns(chat);
	const old = chat.items;
	assert.equal(turns.tool('same'), old[2]);
	old.push(tool());
	turns.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'same', title: 'latest' });
	assert.equal(old.length, 4);
	assert.equal(old[3].title, 'latest');
	assert.equal(old[2].title, undefined);
	const end = old[1].ended;
	assert.ok(end);
	chat.items = [tool(), { kind: 'thought' }];
	turns.closeThought();
	assert.ok(chat.items[1].ended);
	assert.equal(turns.tool('same'), chat.items[0]);
	chat.items.length = 0;
	assert.equal(turns.tool('same'), undefined);
	chat.items = old;
	turns.closeThought();
	assert.equal(old[1].ended, end);
	assert.equal(turns.tool('same'), old[3]);
});

test('a plan only replaces an adjacent plan and hidden replay leaves it intact', () => {
	const chat = { items: [] };
	const turns = new Turns(chat);
	const plan = (value) => turns.onUpdate({ sessionUpdate: 'plan', entries: [value] });
	plan('a');
	plan('b');
	chat.items.push({ kind: 'user' });
	plan('c');
	chat.replay = 'hide';
	plan('d');
	assert.deepEqual(chat.items.map((i) => i.entries), [['b'], undefined, ['c']]);
});
