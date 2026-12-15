import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register('./svelte-hooks.mjs', import.meta.url);
const { stream } = await import('./frame-fixture.svelte.ts');

test('a streaming reply shows the newest text once per frame and cancels on unmount', async (t) => {
	const frames = new Map();
	let id = 0;
	globalThis.requestAnimationFrame = (callback) => { frames.set(++id, callback); return id; };
	globalThis.cancelAnimationFrame = (key) => frames.delete(key);
	t.after(() => {
		delete globalThis.requestAnimationFrame;
		delete globalThis.cancelAnimationFrame;
	});
	const reply = stream();
	assert.equal(reply.read(), 'start');
	await Promise.resolve();
	assert.equal(frames.size, 0, 'an already drawn history row needs no animation frame');
	for (const chunk of [' one', ' two', ' three']) {
		reply.append(chunk);
		await Promise.resolve(); // Separate Svelte flushes in the same animation frame.
	}
	assert.equal(frames.size, 1);
	assert.equal(reply.read(), 'start');
	const callback = frames.get(id);
	frames.delete(id);
	callback();
	assert.equal(reply.read(), 'start one two three');
	reply.append(' four');
	await Promise.resolve();
	assert.equal(frames.size, 1);
	reply.dispose();
	assert.equal(frames.size, 0);
});
