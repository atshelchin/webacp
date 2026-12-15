// The chat views and voice suites each run one built test page in a fresh Chrome.
// They choose their own capture devices, timing and diagnostics.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { buildVendor } from '../scripts/build.ts';
import { jsqrFix } from '../src/scan/jsqr-fix.ts';
import { type Chrome, type Page, launchChrome } from './cdp.ts';

const args = process.argv.slice(2);
export const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1]! : '';
export const evaluate = (page: Page) => <T = any>(expr: string) => page.eval<T>(`(async () => (${expr}))()`);

export function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

/** A real press-and-release at the element's centre, `hold` ms apart (several frames). */
export async function pressAt(page: Page, box: { x: number; y: number } | null, hold = 90, settle = 50) {
	if (!box) throw new Error('nothing to press');
	await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
	await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
	await Bun.sleep(hold);
	await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1 });
	await Bun.sleep(settle);
}

export function pressWithTiming(holdMs: number, settleMs: number) {
	return async (page: Page, selector: string, hold = holdMs) => {
		const box = await page.waitFor<{ x: number; y: number }>(`T.box(${JSON.stringify(selector)})`, `visible ${selector}`, 8000);
		await pressAt(page, box, hold, settleMs);
	};
}

interface Suite {
	page: Page;
	work: string;
	/** ms the voice chunk is held back (0: served at once). */
	delays: { voice: number };
	check(name: string, fn: () => Promise<string | void>): Promise<void>;
	onFailure?: (index: number) => Promise<string | void>;
}

interface Options {
	entry: string;
	port: number;
	tmp?: string;
	prefix: string;
	flags: string[];
}

export async function runChatPage(options: Options, tests: (suite: Suite) => Promise<void>) {
	const { entry, port, flags } = options;
	const work = mkdtempSync(join(options.tmp ?? tmpdir(), options.prefix));
	const site = join(work, 'site');
	let chrome: Chrome | null = null;
	let server: ReturnType<typeof Bun.serve> | null = null;
	async function cleanup() {
		await chrome?.close().catch(() => {});
		server?.stop(true);
		rmSync(work, { recursive: true, force: true });
	}
	for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void cleanup().then(() => process.exit(130)));

	let code = 1;
	try {
		const r = await Bun.build({
			entrypoints: [join(import.meta.dir, entry)],
			outdir: site,
			target: 'browser',
			plugins: [jsqrFix],
			splitting: true,
			naming: { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' },
		});
		if (!r.success) throw new AggregateError(r.logs, r.logs.join('\n'));
		await buildVendor(site);
		const delays = { voice: 0 };
		server = Bun.serve({
			port,
			hostname: 'localhost',
			async fetch(req) {
				let path = decodeURIComponent(new URL(req.url).pathname);
				if (path.endsWith('/')) path += 'index.html';
				const file = normalize(join(site, path));
				if (!file.startsWith(site + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
				// The voice chunk, late on request: its import then happens after the tap that needs it.
				if (delays.voice && /\/voice-kit-[\w]+\.js$/.test(path)) await Bun.sleep(delays.voice);
				return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store' } });
			},
		});
		chrome = await launchChrome(port + 1, work, flags);
		console.log(`Chrome pid ${chrome.pid}, page http://localhost:${port}/${entry}`);
		const page = await chrome.page();
		let count = 0;
		let failed = 0;
		const suite: Suite = {
			page,
			work,
			delays,
			async check(name, fn) {
				count++;
				try {
					const detail = await fn();
					console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
				} catch (error) {
					failed++;
					const extra = await suite.onFailure?.(count);
					console.log(`FAIL  ${name}\n      ${error instanceof Error ? error.message : String(error)}${extra ?? ''}`);
				}
			},
		};
		await tests(suite);
		const problems = page.problems.filter((p) => p.kind !== 'csp' || !/favicon/.test(p.text));
		if (problems.length) console.log(`page problems:\n${problems.map((p) => `  [${p.kind}] ${p.text}`).join('\n')}`);
		console.log(`${failed ? 'FAIL' : 'PASS'} ${count - failed}/${count}`);
		code = failed ? 1 : 0;
	} catch (e) {
		console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
	} finally {
		await cleanup();
	}
	process.exit(code);
}
