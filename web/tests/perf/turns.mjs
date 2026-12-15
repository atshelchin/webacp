// node --experimental-strip-types web/tests/perf/turns.mjs [repository root]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2] ?? '.';
const { Turns } = await import(pathToFileURL(resolve(root, 'web/src/lib/demo/chat/turns.ts')));
for (const n of [100, 1000, 5000]) {
	const calls = Array.from({ length: n }, (_, i) => ({ sessionUpdate: 'tool_call', toolCallId: 'c' + i, title: 'Read ' + i }));
	const events = calls.concat(calls.map(({ toolCallId }) => ({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })));
	const samples = [];
	let digest;
	for (let i = 0; i < 9; i++) {
		const chat = { items: [], replay: 'show' };
		const turns = new Turns(chat);
		const start = performance.now();
		for (const event of events) turns.onUpdate(event);
		const ms = performance.now() - start;
		if (i >= 2) samples.push(ms);
		assert.equal(chat.items.length, n);
		assert.ok(chat.items.every((item, j) => item.callId === calls[j].toolCallId && item.status === 'completed'));
		const output = JSON.stringify(chat.items.map(({ id, ...item }) => item));
		const hash = createHash('sha256').update(output).digest('hex');
		assert.equal(hash, digest ??= hash);
	}
	console.log({ n, medianMs: samples.sort((a, b) => a - b)[3], digest });
}
