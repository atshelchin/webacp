// The chat views, programs and voice suites each run one built test page in a fresh Chrome.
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
export async function pressAt(page: Page, box: { x: number; y: number } | null, hold = 90, settle = 50, clickCount = 1) {
	if (!box) throw new Error('nothing to press');
	await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
	await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount });
	await Bun.sleep(hold);
	await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount });
	if (settle) await Bun.sleep(settle);
}

type Box = { x: number; y: number; w: number; h: number; left: number; top: number };

function boxOf<T extends { x: number; y: number }>(page: Page, selector: string) {
	return page.waitFor<T>(`T.box(${JSON.stringify(selector)})`, `visible ${selector}`, 8000);
}

export function pressWithTiming(holdMs: number, settleMs: number) {
	return async (page: Page, selector: string, hold = holdMs) => {
		await pressAt(page, await boxOf(page, selector), hold, settleMs);
	};
}

const KEYS: Record<string, [string, number]> = { ArrowDown: ['ArrowDown', 40], ArrowUp: ['ArrowUp', 38], ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39], Enter: ['Enter', 13], Escape: ['Escape', 27], Backspace: ['Backspace', 8], Tab: ['Tab', 9], '+': ['Equal', 187], '-': ['Minus', 189], '0': ['Digit0', 48] };

/** The views and Programs suites use real pointer and keyboard input, with their own delays. */
export function pageControls(suite: Suite, holdMs: number, keyDelay: number) {
	const { page } = suite;
	const box = (selector: string) => boxOf<Box>(page, selector);
	const mouse = (type: string, x: number, y: number, extra: object = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });

	/** A real press-and-release at the element's centre (or at an offset), `hold` ms apart. */
	async function press(selector: string, hold = holdMs, at?: { dx?: number; dy?: number }) {
		const b = await box(selector);
		await pressAt(page, { x: b.x + (at?.dx ?? 0), y: b.y + (at?.dy ?? 0) }, hold, 60);
	}
	async function key(name: string, shift = false) {
		const [code, vk] = KEYS[name] ?? [name, 0];
		const text = name === 'Enter' ? '\r' : name.length === 1 ? name : undefined;
		const event = { key: name, code, windowsVirtualKeyCode: vk, modifiers: shift ? 8 : 0 };
		await page.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...event, ...(text ? { text } : {}) });
		await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
		await Bun.sleep(keyDelay);
	}
	async function type(text: string) {
		await page.type(text);
		await Bun.sleep(40);
	}
	async function shot(name: string) {
		if (!shots) return;
		await Bun.sleep(250);
		await page.screenshot(join(shots, `${name}.png`));
	}
	if (shots) suite.onFailure = (n) => page.screenshot(join(shots, `FAIL-${n}.png`)).catch(() => {});
	return { box, mouse, press, key, type, shot };
}

interface Suite {
	page: Page;
	work: string;
	/** ms the voice chunk is held back (0: served at once). */
	delays: { voice: number };
	check(name: string, fn: () => Promise<string | void>): Promise<void>;
	onFailure?: (index: number) => Promise<string | void>;
	onClose?: () => void;
	report?: (passed: number, count: number) => void;
}

interface Options {
	entry: string;
	port: number;
	tmp?: string;
	prefix: string;
	flags: string[];
	/** Programs needs just the test page, without vendor bundles or the QR plugin. */
	standalone?: boolean;
}

export async function buildPages(site: string, entries: string[], { qr = false, flat = true, message = '' } = {}) {
	const r = await Bun.build({
		entrypoints: entries.map((entry) => join(import.meta.dir, entry)),
		outdir: site,
		target: 'browser',
		splitting: true,
		plugins: qr ? [jsqrFix] : [],
		// Flat: see build.ts buildApp. The VAD page uses Bun's default names.
		naming: flat ? { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' } : undefined,
	});
	if (!r.success) throw new AggregateError(r.logs, message + r.logs.join('\n'));
}

interface ServerOptions {
	mounts?: string[];
	csp?: string;
	delays?: Suite['delays'];
}

export function servePages(site: string, port: number, options: ServerOptions = {}) {
	const mounts = (options.mounts ?? []).map((name) => ({ prefix: `/${name}/`, dir: join(import.meta.dir, name) }));
	mounts.push({ prefix: '/', dir: site });
	const headers = new Headers({ 'cache-control': 'no-store' });
	if (options.csp) headers.set('content-security-policy', options.csp);
	return Bun.serve({
		port,
		hostname: 'localhost',
		async fetch(req) {
			let path = decodeURIComponent(new URL(req.url).pathname);
			if (path.endsWith('/')) path += 'index.html';
			const { prefix, dir } = mounts.find((m) => path.startsWith(m.prefix))!;
			// A file under `dir` for `path`, never outside it.
			const file = normalize(join(dir, path.slice(prefix.length)));
			if (!file.startsWith(dir + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
			// The voice chunk, late on request: its import then happens after the tap that needs it.
			if (options.delays?.voice && /\/voice-kit-[\w]+\.js$/.test(path)) await Bun.sleep(options.delays.voice);
			return new Response(Bun.file(file), { headers });
		},
	});
}

export async function runChatPage(options: Options, tests: (suite: Suite) => Promise<void>) {
	const { entry, port, flags } = options;
	const work = mkdtempSync(join(options.tmp ?? tmpdir(), options.prefix));
	const site = join(work, 'site');
	let chrome: Chrome | null = null;
	let server: ReturnType<typeof Bun.serve> | null = null;
	let suite: Suite | undefined;
	async function cleanup() {
		suite?.onClose?.();
		await chrome?.close().catch(() => {});
		server?.stop(true);
		rmSync(work, { recursive: true, force: true });
	}
	for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void cleanup().then(() => process.exit(130)));

	let code = 1;
	try {
		await buildPages(site, [entry], { qr: !options.standalone });
		if (!options.standalone) await buildVendor(site);
		const delays = { voice: 0 };
		server = servePages(site, port, { delays });
		chrome = await launchChrome(port + 1, work, flags);
		console.log(`Chrome pid ${chrome.pid}, page http://localhost:${port}/${entry}`);
		const page = await chrome.page();
		let count = 0;
		let failed = 0;
		suite = {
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
					const extra = await suite?.onFailure?.(count);
					console.log(`FAIL  ${name}\n      ${error instanceof Error ? error.message : String(error)}${extra ?? ''}`);
				}
			},
		};
		await tests(suite);
		if (suite.report) suite.report(count - failed, count);
		else {
			const problems = page.problems.filter((p) => p.kind !== 'csp' || !/favicon/.test(p.text));
			if (problems.length) console.log(`page problems:\n${problems.map((p) => `  [${p.kind}] ${p.text}`).join('\n')}`);
			console.log(`${failed ? 'FAIL' : 'PASS'} ${count - failed}/${count}`);
		}
		code = failed ? 1 : 0;
	} catch (e) {
		console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
	} finally {
		await cleanup();
	}
	process.exit(code);
}
