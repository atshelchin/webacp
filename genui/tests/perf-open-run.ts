// The same replay with the full app mounted, through the last row's layout.
import { runChatPage } from './chat-browser-runner.ts';
import { historyEntries, workloads } from './perf-open.ts';

const port = 48875;
await runChatPage({ entry: 'views-browser.html', port, prefix: 'genui-open-', flags: ['--mute-audio'] }, async ({ page, check }) => {
	for (const pairs of workloads) {
		await check('open ' + pairs + ' pairs in Chrome', async () => {
			const entries = historyEntries(pairs);
			const samples: number[] = [];
			let digest = '';
			let rows = 0;
			for (let i = 0; i <= 5; i++) {
				await page.goto(`http://localhost:${port}/views-browser.html?run=${pairs}-${i}`, `location.search === '?run=${pairs}-${i}' && window.T?.c().phase.peek() === 'ready'`);
				await page.eval(`window.entries = ${JSON.stringify(entries)}; void 0`);
				const result = await page.eval(`(async () => {
					T.world.handlers['_webacp/conversations/read'] = ({ offset }) => ({
						entries: entries.slice(offset, offset + 1000), next: offset + 1000 < entries.length ? offset + 1000 : null
					});
					const sessionId = 'r${pairs}-${i}';
					const start = performance.now();
					await T.hub.openHistory({ sessionId, agent: 'claude', agentName: 'Claude Code', cwd: '/w', title: 'Test', updated: 1, record: sessionId + '.jsonl' });
					const nodes = document.querySelectorAll('[data-item-id]');
					const last = nodes[nodes.length - 1];
					if (!last?.getBoundingClientRect().height || !last.textContent.includes('answer ${pairs}')) throw new Error('missing last reply');
					const ms = performance.now() - start;
					if (nodes.length < entries.length) {
						document.querySelector('.c-earlier-btn').click();
						if (!last.isConnected || document.querySelectorAll('[data-item-id]').length <= nodes.length) throw new Error('earlier replies unreachable');
					}
					return { ms, rows: nodes.length, items: T.c().items.peek().map(({id, ...rest}) => rest) };
				})()`);
				const hash = new Bun.CryptoHasher('sha256').update(JSON.stringify(result.items)).digest('hex');
				if (result.items.length !== entries.length || (i && digest !== hash)) throw new Error('incomplete or unstable replay');
				if (i) samples.push(result.ms);
				digest = hash;
				rows = result.rows;
			}
			console.log({ pairs, layoutMs: samples.sort((a, b) => a - b)[2], rows, digest });
		});
	}
});
