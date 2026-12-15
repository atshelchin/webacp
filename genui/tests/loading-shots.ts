// Screenshots of the chat page's loading states (`bun tests/loading-shots.ts --out <dir>`),
// light and dark, desktop (1280×860) and phone (390×844): the frame before the script ran
// (boot), the frame before the engine is ready (frame: also the sidebar's rows), a
// conversation being read from the computer with its caption (thread), the computer
// offline with no copy here (failed), the sidebar merging the computer's list (syncing),
// the computer offline with this browser's copy (offline), and "Show earlier messages"
// (earlier). Each state is held still by tests/lab-chat.ts. Prints the files written.
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openLab } from './lab-serve.ts';

const args = process.argv.slice(2);
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : undefined;
if (!outArg) {
	console.error('usage: bun tests/loading-shots.ts --out <dir> [state…]');
	process.exit(1);
}
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const ALL = ['boot', 'frame', 'thread', 'failed', 'syncing', 'offline', 'earlier'];
const states = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--out');
const chosen = states.length ? states : ALL;
const sizes = [
	['desktop', 1280, 860],
	['phone', 390, 844],
] as const;

const lab = await openLab();
const written: string[] = [];
let failed = 0;
try {
	for (const state of chosen) {
		for (const [size, width, height] of sizes) {
			for (const dark of [false, true]) {
				const page = await lab.chrome.page();
				await page.viewport(width, height, dark);
				await page.goto(`${lab.base}?state=${state}`);
				const ready = await page.waitFor<string>('document.body.dataset.ready', `state ${state}`, 30_000).catch((e) => `error ${e.message}`);
				if (ready !== '1') {
					failed++;
					console.error(`${state} ${size} ${dark ? 'dark' : 'light'}: ${ready === 'error' ? await page.eval('document.body.dataset.error') : ready}`);
				} else {
					await Bun.sleep(state === 'boot' || state === 'frame' ? 700 : 400); // past the fade-in
					const file = join(out, `${state}-${size}-${dark ? 'dark' : 'light'}.png`);
					await page.screenshot(file);
					written.push(file);
				}
				for (const p of page.problems) console.error(`  [${p.kind}] ${p.text}`);
				await page.send('Page.close').catch(() => {});
			}
		}
	}
} finally {
	await lab.close();
}
console.log(written.join('\n'));
process.exit(failed ? 1 : 0);
