// Builds tests/lab-chat.html into a temporary directory, serves it (and the project's
// index.html at /__index.html, for the boot frame) on a free port in 48880–48889, and
// starts headless Chrome on one in 48890–48899. Used by tests/perf-thread.ts and
// tests/loading-shots.ts. Only what is started here is ever stopped (Chrome by its own
// PID, see tests/cdp.ts), and the directory is removed.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { jsqrFix } from '../src/scan/jsqr-fix.ts';
import { type Chrome, launchChrome } from './cdp.ts';

const TESTS = import.meta.dir;
const ROOT = join(TESTS, '..');

export interface Lab {
	base: string;
	chrome: Chrome;
	close(): Promise<void>;
}

function firstFree(from: number, to: number, start: (port: number) => void): number {
	for (let port = from; port <= to; port++) {
		try {
			start(port);
			return port;
		} catch {
			// taken: the next one
		}
	}
	throw new Error(`no free port in ${from}–${to}`);
}

export async function openLab(chromeArgs: string[] = []): Promise<Lab> {
	const work = mkdtempSync(join(process.env.E2E_TMP ?? tmpdir(), 'genui-lab-'));
	const out = join(work, 'site');
	let server: ReturnType<typeof Bun.serve> | null = null;
	let chrome: Chrome | null = null;
	const close = async () => {
		await chrome?.close().catch(() => {});
		server?.stop(true);
		rmSync(work, { recursive: true, force: true });
	};
	try {
		const r = await Bun.build({ entrypoints: [join(TESTS, 'lab-chat.html')], outdir: out, target: 'browser', plugins: [jsqrFix], minify: true, splitting: true, naming: { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' } });
		if (!r.success) throw new AggregateError(r.logs, `building tests/lab-chat.html failed:\n${r.logs.join('\n')}`);
		const port = firstFree(48880, 48889, (p) => {
			server = Bun.serve({
				port: p,
				hostname: 'localhost',
				async fetch(req) {
					const path = decodeURIComponent(new URL(req.url).pathname);
					if (path === '/__index.html') return new Response(Bun.file(join(ROOT, 'index.html')));
					const file = normalize(join(out, path === '/' ? 'lab-chat.html' : path));
					if (!file.startsWith(out + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
					return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store' } });
				},
			});
		});
		const chromePort = firstFree(48890, 48899, (p) => Bun.serve({ port: p, hostname: '127.0.0.1', fetch: () => new Response() }).stop(true));
		chrome = await launchChrome(chromePort, work, chromeArgs);
		return { base: `http://localhost:${port}/lab-chat.html`, chrome, close };
	} catch (e) {
		await close();
		throw e;
	}
}
