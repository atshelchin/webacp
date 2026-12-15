// The same thread saved after each update, then flushed unchanged as on page hide.
// Memory storage includes structured clone, excludes disk latency and device turns.
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { setup, until } from './chat-kit.ts';

for (const rows of [100, 1000, 10_000]) {
	const { hub, env, world } = await setup({ released: true });
	await hub.start();
	const c = hub.current.peek() as ConversationImpl;
	await until(() => c.phase.peek() === 'ready');
	await c.send('start');
	const key = world.device.id + ':' + c.sessionId.peek();
	const items = Array.from({ length: rows }, (_, id) => ({ kind: 'agent' as const, id, text: 'message ' + id }));
	const hash = new Bun.CryptoHasher('sha256');
	const changed: number[] = [], idle: number[] = [];
	for (let run = 0; run <= 9; run++) {
		items[rows - 1] = { kind: 'agent', id: rows - 1, text: 'tail ' + run };
		c.thread.set(items.slice());
		const start = performance.now();
		await c.flush();
		const updated = performance.now();
		await c.flush();
		const end = performance.now();
		if (run) {
			changed.push(updated - start);
			idle.push(end - updated);
		}
		const saved = await env.transcripts.get(key);
		if (JSON.stringify(saved?.items) !== JSON.stringify(items)) throw new Error('stale save');
		hash.update(JSON.stringify([saved!.items, saved!.documents]));
	}
	const median = (times: number[]) => times.sort((a, b) => a - b)[4];
	console.log({ rows, changedMs: median(changed), idleMs: median(idle), digest: hash.digest('hex') });
	hub.stop();
}
