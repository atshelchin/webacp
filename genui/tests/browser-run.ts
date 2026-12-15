// Real-browser test pages in headless Chrome: `bun run test:browser [area…]`.
// Builds every tests/browser*.html page (plus tests/demo.html and tests/gallery.html), the vendor bundles
// and widget.html into a fresh temporary directory, serves it with tests/assets/
// at /assets/ and tests/docs/ at /docs/ on a free port in 48600–48699, opens each
// page and waits for its <pre id="result">. Exits non-zero when any page fails.
// An area is the part after "browser-" ("core" → tests/browser-core.html);
// "browser" is tests/browser.html.
//
// Other modes, same build and server:
//   --serve                       keep serving (Ctrl-C stops), e.g. for demo.html?doc=…
//   --shot <doc> --out <file.png> [--query "theme=dark&frame=390"] [--width 1024] [--height 800]
//                                 screenshot tests/docs/<doc>.json rendered by tests/demo.html
//   --ports <from>-<to>           another port range (e.g. when several runs share a machine)
//
// A page can ask for its own Chrome switches and query string with meta tags in its HTML;
// such a page runs in a Chrome of its own, started with those switches:
//   <meta name="test-chrome-switches" content="--use-fake-device-for-media-stream …" />
//   <meta name="test-query" content="camera=fake&expect={qr-text}" />
// Placeholders: {qr-text} is a fixed text, {qr-y4m} a Y4M video of its QR code that this
// script writes into its temporary directory (for --use-file-for-fake-video-capture).
//
// Only the server and the Chrome processes started here are ever stopped (Chrome by its
// own PID, through tests/cdp.ts), and the temporary directory is removed.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve, sep } from 'node:path';
import { buildVendor, buildWidget } from '../scripts/build.ts';
import { encodeQr } from '../src/scan/qr.ts';
import { jsqrFix } from '../src/scan/jsqr-fix.ts';
import { type Chrome, launchChrome } from './cdp.ts';

const TESTS = import.meta.dir;
const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const valued = new Set(['--shot', '--out', '--query', '--width', '--height', '--ports']);
const PORTS = (option('--ports')?.match(/^(\d+)-(\d+)$/)?.slice(1).map(Number) ?? [48600, 48699]) as [number, number];
const areas = args.filter((a, i) => !a.startsWith('--') && !valued.has(args[i - 1] ?? ''));

const pages = readdirSync(TESTS)
	.filter((f) => /^browser(-[\w-]+)?\.html$/.test(f))
	.sort();
const areaOf = (page: string) => (page === 'browser.html' ? 'browser' : page.slice('browser-'.length, -'.html'.length));
const selected = areas.length ? pages.filter((p) => areas.includes(areaOf(p))) : pages;
const unknown = areas.filter((a) => !pages.some((p) => areaOf(p) === a));
if (unknown.length) {
	console.error(`no test page for ${unknown.join(', ')}; areas: ${pages.map(areaOf).join(', ')}`);
	process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'genui-browser-'));
const site = join(work, 'site');
let server: ReturnType<typeof Bun.serve> | null = null;
const chromes = new Set<Chrome>();
let cleaned = false;

async function cleanup() {
	if (cleaned) return;
	cleaned = true;
	await Promise.all([...chromes].map((c) => c.close().catch(() => {})));
	server?.stop(true);
	rmSync(work, { recursive: true, force: true });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void cleanup().then(() => process.exit(130)));

async function build() {
	const entries = [...pages, 'demo.html', 'gallery.html'].map((p) => join(TESTS, p));
	const r = await Bun.build({
		entrypoints: entries,
		outdir: site,
		target: 'browser',
		splitting: true,
		plugins: [jsqrFix],
		naming: { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' }, // flat: see build.ts buildApp
	});
	if (!r.success) throw new AggregateError(r.logs, `building the test pages failed:\n${r.logs.join('\n')}`);
	await buildVendor(site);
	await buildWidget(site);
}

/** A file under `dir` for `path`, never outside it. */
function within(dir: string, path: string): string | null {
	const file = normalize(join(dir, path));
	return file.startsWith(dir + sep) ? file : null;
}

function serve(): number {
	const mounts: [string, string][] = [
		['/assets/', join(TESTS, 'assets')],
		['/docs/', join(TESTS, 'docs')],
		['/', site],
	];
	for (let port = PORTS[0]; port <= PORTS[1]; port++) {
		try {
			server = Bun.serve({
				port,
				hostname: 'localhost',
				async fetch(req) {
					let path = decodeURIComponent(new URL(req.url).pathname);
					if (path.endsWith('/')) path += 'index.html';
					const [prefix, dir] = mounts.find(([p]) => path.startsWith(p))!;
					const file = within(dir, path.slice(prefix.length));
					if (!file || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
					return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store' } });
				},
			});
			return port;
		} catch {
			// taken: try the next one
		}
	}
	throw new Error(`no free port in ${PORTS.join('–')}`);
}

/** A port in the range nothing listens on right now (for Chrome's DevTools endpoint). */
function freePort(not: number): number {
	for (let port = PORTS[0]; port <= PORTS[1]; port++) {
		if (port === not) continue;
		try {
			Bun.serve({ port, hostname: '127.0.0.1', fetch: () => new Response() }).stop(true);
			return port;
		} catch {
			// taken
		}
	}
	throw new Error(`no free port in ${PORTS.join('–')}`);
}

async function startChrome(port: number, extra: string[] = []) {
	const chrome = await launchChrome(freePort(port), work, ['--autoplay-policy=no-user-gesture-required', '--mute-audio', ...extra]);
	chromes.add(chrome);
	return chrome;
}

async function stopChrome(chrome: Chrome) {
	chromes.delete(chrome);
	await chrome.close();
}

// ---- Per-page switches and fixtures ---------------------------------------------------

const QR_TEXT = 'GENUI-FAKE-CAMERA-1';

/** A 640×480 4:2:0 Y4M of the QR code of `text` (black on white, 10 px modules,
 * centred), a few identical frames: Chrome's fake capture device loops it. */
function qrY4m(text: string): Buffer {
	const [w, h, scale, frames] = [640, 480, 10, 4];
	const q = encodeQr(text, { ecc: 'M' });
	const [x0, y0] = [(w - q.size * scale) >> 1, (h - q.size * scale) >> 1];
	const luma = new Uint8Array(w * h).fill(255);
	for (let y = 0; y < q.size; y++)
		for (let x = 0; x < q.size; x++) if (q.modules[y * q.size + x]) for (let dy = 0; dy < scale; dy++) luma.fill(0, (y0 + y * scale + dy) * w + x0 + x * scale, (y0 + y * scale + dy) * w + x0 + (x + 1) * scale);
	const chroma = new Uint8Array((w / 2) * (h / 2) * 2).fill(128);
	const frame = Buffer.concat([Buffer.from('FRAME\n'), luma, chroma]);
	return Buffer.concat([Buffer.from(`YUV4MPEG2 W${w} H${h} F10:1 Ip A1:1 C420jpeg\n`), ...Array<Buffer>(frames).fill(frame)]);
}

const fixtures: Record<string, () => string> = {
	'qr-text': () => QR_TEXT,
	'qr-y4m': () => {
		const file = join(work, 'qr.y4m');
		writeFileSync(file, qrY4m(QR_TEXT));
		return file;
	},
};
const made = new Map<string, string>();
const fill = (s: string) =>
	s.replace(/\{([\w-]+)\}/g, (all, name: string) => {
		if (!Object.hasOwn(fixtures, name)) throw new Error(`unknown placeholder ${all}`);
		if (!made.has(name)) made.set(name, fixtures[name]());
		return made.get(name)!;
	});

/** The switches and query a page asks for in its meta tags (see the header). */
function pageNeeds(name: string): { switches: string[]; query: string } {
	const html = readFileSync(join(TESTS, name), 'utf8');
	const meta = (key: string) => html.match(new RegExp(`<meta\\s+name="${key}"\\s+content="([^"]*)"`, 'i'))?.[1].replaceAll('&amp;', '&') ?? '';
	return { switches: fill(meta('test-chrome-switches')).split(/\s+/).filter(Boolean), query: fill(meta('test-query')) };
}

async function runPages(base: string): Promise<number> {
	const browser = await startChrome(Number(new URL(base).port));
	let failed = 0;
	for (const name of selected) {
		const needs = pageNeeds(name);
		const own = needs.switches.length ? await startChrome(Number(new URL(base).port), needs.switches) : null;
		const page = await (own ?? browser).page();
		await page.viewport(1024, 800);
		let summary: string;
		try {
			await page.goto(`${base}${name}${needs.query ? `?${needs.query}` : ''}`);
			summary = await page.waitFor<string>('document.getElementById("result")?.textContent', `#result of ${name}`, 60_000);
		} catch (e) {
			summary = `FAIL ${e instanceof Error ? e.message : String(e)}`;
		}
		const ok = summary.startsWith('PASS');
		if (!ok) failed++;
		const [head, ...rest] = summary.split('\n');
		console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${head.replace(/^(PASS|FAIL) /, '')}`);
		for (const line of rest) if (line.trim()) console.log(`      ${line}`);
		if (!ok) for (const p of page.problems) console.log(`      [${p.kind}] ${p.text}`);
		if (own) await stopChrome(own);
	}
	console.log(failed ? `\n${failed} of ${selected.length} pages failed` : `\nall ${selected.length} pages passed`);
	return failed;
}

async function shot(base: string, doc: string, out: string) {
	const browser = await startChrome(Number(new URL(base).port));
	const page = await browser.page();
	const query = new URLSearchParams(option('--query') ?? '');
	query.set('doc', doc);
	await page.viewport(Number(option('--width') ?? 1024), Number(option('--height') ?? 800), query.get('theme') === 'dark');
	await page.goto(`${base}demo.html?${query}`);
	await page.waitFor('document.body.dataset.ready', `tests/docs/${doc}.json rendered`, 30_000);
	await Bun.sleep(300);
	await page.screenshot(resolve(out), true);
	const problems = page.problems.map((p) => `[${p.kind}] ${p.text}`);
	console.log(`${resolve(out)}${problems.length ? `\n${problems.join('\n')}` : ''}`);
}

let code = 0;
try {
	await build();
	const base = `http://localhost:${serve()}/`;
	if (args.includes('--serve')) {
		console.log(`serving ${base} (Ctrl-C stops)\n${[...selected, 'demo.html?doc=sample', 'gallery.html'].map((p) => `  ${base}${p}`).join('\n')}`);
		await new Promise(() => {}); // until a signal; cleanup runs there
	} else if (args.includes('--shot')) {
		const doc = option('--shot');
		const out = option('--out');
		if (!doc || !/^[\w-]+$/.test(doc) || !out) throw new Error('usage: --shot <doc> --out <file.png> [--query "theme=dark&frame=390"]');
		await shot(base, doc, out);
	} else {
		code = (await runPages(base)) ? 1 : 0;
	}
} catch (e) {
	console.error(e instanceof Error ? e.message : String(e));
	code = 1;
} finally {
	await cleanup();
}
process.exit(code);
