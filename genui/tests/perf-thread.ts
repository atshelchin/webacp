// Long conversations, measured (`bun tests/perf-thread.ts`; not part of `bun test`): a
// synthetic 2 000-item conversation (turns of rich text with tables and code, 40 tool
// rows, 10 GenUI blocks, charts and diagrams) opened in the real thread view in headless
// Chrome, four ways: neither measure, content-visibility only, the rendered window only,
// both (what ships). Each in a fresh page. Prints the table; `--json` prints the raw
// measures too; `--cpu 4` slows the CPU down 4× (CDP), a stand-in for a modest phone.
// See tests/lab-chat.ts for what is measured and how.
import { openLab } from './lab-serve.ts';

const MODES = [
	['none', 'before: every item rendered, no skipping'],
	['cv', 'content-visibility only'],
	['window', 'rendered window only'],
	['both', 'after: window + content-visibility'],
] as const;

const cpu = process.argv.includes('--cpu') ? Number(process.argv[process.argv.indexOf('--cpu') + 1]) || 1 : 1;
const lab = await openLab(['--enable-precise-memory-info', '--js-flags=--expose-gc']);
const results: Record<string, any> = {};
try {
	for (const [mode] of MODES) {
		const page = await lab.chrome.page();
		await page.viewport(1280, 860);
		if (cpu > 1) await page.send('Emulation.setCPUThrottlingRate', { rate: cpu });
		await page.goto(`${lab.base}?perf=${mode}`);
		const ready = await page.waitFor<string>('document.body.dataset.ready', `perf ${mode}`, 180_000);
		if (ready !== '1') throw new Error(`${mode}: ${await page.eval('document.body.dataset.error')}`);
		results[mode] = await page.eval('window.__perf');
		await page.send('Page.close').catch(() => {});
	}
} finally {
	await lab.close();
}

const made = results.both.made;
console.log(`Synthetic conversation: ${made.items} items (${made.turns} turns, ${made.tools} tool rows, ${made.blocks} GenUI blocks, ${made.charts} charts, ${made.diagrams} diagrams); 1280×860, headless Chrome${cpu > 1 ? `, CPU ${cpu}× slower` : ''}.\n`);
const rows: [string, (r: any) => string][] = [
	['open: script (ms)', (r) => String(r.openScript)],
	['open: first content (ms)', (r) => String(r.firstContent)],
	['interactive (ms)', (r) => `${r.interactive} (${r.longTasks} long tasks, longest ${r.longest})`],
	['items rendered at open', (r) => String(r.rendered)],
	['DOM nodes: open / after scrolling up', (r) => `${r.nodes} / ${r.nodesAfterScroll}`],
	['scroll: mean / p95 / max frame (ms)', (r) => `${r.scroll.mean} / ${r.scroll.p95} / ${r.scroll.max}`],
	['scroll: frames > 50 ms', (r) => `${r.scroll.over50} of ${r.scroll.frames}`],
	['JS heap (MB)', (r) => String(r.heapMB)],
	['streaming: per chunk median / p95 / max (ms)', (r) => `${r.chunk.median} / ${r.chunk.p95} / ${r.chunk.max}`],
];
const header = ['measure', ...MODES.map(([m, what]) => `${m}: ${what}`)];
const table = [header, ...rows.map(([name, get]) => [name, ...MODES.map(([m]) => get(results[m]))])];
const widths = header.map((_, i) => Math.max(...table.map((row) => row[i]!.length)));
for (const [i, row] of table.entries()) {
	console.log(`| ${row.map((cell, j) => cell.padEnd(widths[j]!)).join(' | ')} |`);
	if (i === 0) console.log(`| ${widths.map((w) => '-'.repeat(w)).join(' | ')} |`);
}
if (process.argv.includes('--json')) console.log(JSON.stringify(results, null, 2));
