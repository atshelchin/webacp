// Same immutable messages, same flush path. Time the update separately from
// another flush on page hide. On Chrome read back via a fresh IndexedDB handle
// so falling back to memory cannot give an artificial speedup.
import type { ConversationImpl } from '../src/chat/conversation.ts';
import type { Item, SavedTranscript } from '../src/chat/types.ts';
import { setup, until } from './chat-kit.ts';

const workloads = [[100, 0], [1000, 0], [10_000, 0], [10_000, 10]] as const;

// Also executed in the browser. Keep the function self-contained.
async function measure(c: ConversationImpl, device: string, rows: number, recordings: number) {
	await c.send('start');
	await c.flush(); // let the app create its database first
	const key = device + ':' + c.sessionId.peek();
	const items: Item[] = Array.from({ length: rows }, (_, id) => ({ kind: 'agent', id, text: 'message ' + id }));
	for (let id = 0; id < recordings; id++) {
		items[id] = { kind: 'user', id, text: 'voice ' + id, audio: { seconds: 6, mime: 'audio/wav', url: '', data: 'QUJD'.repeat(64000) } };
	}
	const db = typeof indexedDB === 'undefined' ? null : await new Promise<IDBDatabase>((resolve, reject) => {
		const r = indexedDB.open('genui-chat:views-browser');
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});
	const read = () => db ? new Promise<SavedTranscript>((resolve, reject) => {
		const r = db.transaction('transcripts').objectStore('transcripts').get(key);
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	}) : c.env.transcripts.get(key);
	const changed: number[] = [], idle: number[] = [], hashes: string[] = [];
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
		const saved = await read();
		if (!saved || saved.v !== 1 || JSON.stringify(saved.items) !== JSON.stringify(items)) throw new Error('stale or missing save');
		const bytes = new TextEncoder().encode(JSON.stringify([saved.items, saved.documents]));
		hashes.push(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).join(','));
	}
	db?.close();
	const median = (times: number[]) => times.sort((a, b) => a - b)[4];
	return { rows, recordings, changedMs: median(changed), idleMs: median(idle), hashes };
}

function report({ hashes, ...metrics }: Awaited<ReturnType<typeof measure>>) {
	console.log({ ...metrics, digest: new Bun.CryptoHasher('sha256').update(hashes.join('|')).digest('hex') });
}

if (process.argv.includes('--browser')) {
	const { runChatPage } = await import('./chat-browser-runner.ts');
	const port = 48875;
	await runChatPage({ entry: 'views-browser.html', port, prefix: 'genui-save-', flags: ['--mute-audio'] }, async ({ page, check }) => {
		for (const [n, audio] of workloads) await check('save ' + n + ' rows, ' + audio + ' recordings', async () => {
			const query = '?n=' + n + '&audio=' + audio;
			await page.goto('http://localhost:' + port + '/views-browser.html' + query, `location.search === '${query}' && window.T?.c().phase.peek() === 'ready'`);
			report(await page.eval(`(${measure})(T.c(), T.world.device.id, ${n}, ${audio})`));
		});
	});
} else {
	for (const [n, audio] of workloads) {
		const { hub, world } = await setup({ released: true });
		await hub.start();
		const c = hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		report(await measure(c, world.device.id, n, audio));
		hub.stop();
	}
}
