// Same-device replay through the chat engine, including decryption, paging
// and signal delivery. No DOM, external network, stored transcript or inference.
import { effect } from '../src/signal.ts';
import { setup, until } from './chat-kit.ts';

export const workloads = [100, 1000, 5000];

export function historyEntries(pairs: number) {
	const entries: unknown[] = [];
	for (let t = 1; t <= pairs; t++) {
		entries.push({ t, from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'question ' + t }] } } });
		const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer ' + t } };
		entries.push({ t, from: 'agent', msg: { method: 'session/update', params: { update } } });
	}
	return entries;
}

async function benchmark(pairs: number) {
	const entries = historyEntries(pairs);
	const samples: number[] = [];
	const rebuild: number[] = [];
	let digest = '';
	let lists = 0;
	for (let run = 0; run <= 5; run++) {
		const { world, hub } = await setup({ released: true });
		world.handlers['_webacp/conversations/read'] = ({ offset }) => {
			const end = offset + 1000;
			return { entries: entries.slice(offset, end), next: end < entries.length ? end : null };
		};
		await hub.start();
		const c = hub.current.peek();
		await until(() => c.phase.peek() === 'ready');
		let read = 0;
		lists = 0;
		const unwatch = effect(() => {
			if (c.loading.get()?.read === entries.length) read = performance.now();
		});
		const stop = effect(() => {
			if (c.items.get().length) lists++;
		});
		const start = performance.now();
		await hub.openHistory({ sessionId: 'r', agent: 'claude', agentName: 'Claude Code', cwd: '/w', title: 'Test', updated: 1, record: 'r.jsonl' });
		const end = performance.now();
		unwatch();
		stop();
		if (run) {
			samples.push(end - start);
			rebuild.push(end - read);
		}
		const items = c.items.peek().map(({ id, ...rest }) => rest);
		const hash = new Bun.CryptoHasher('sha256').update(JSON.stringify(items)).digest('hex');
		if (!read || items.length !== entries.length || (run && digest !== hash)) throw new Error('incomplete or unstable replay');
		digest = hash;
		hub.stop();
	}
	const median = (data: number[]) => data.sort((a, b) => a - b)[2];
	console.log({ pairs, openMs: median(samples), afterLastPageMs: median(rebuild), lists, digest });
}

if (import.meta.main) for (const pairs of workloads) await benchmark(pairs);
