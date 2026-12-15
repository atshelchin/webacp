// Production preview: `bun scripts/preview.ts <appDir> [--port N] [--fake-agent]`.
// Builds the site exactly as `bun run build` does, into a temporary directory, and serves it
// the way a plain static host would: files only (no directory listing), a directory with
// index.html at its slash URL (and a redirect to it without the slash), the site's 404.html
// with status 404, MIME types from the extension. Each HTML page's Content-Security-Policy
// is also sent as a response header, the same string as its <meta> (frame-ancestors and
// reporting need a header; a header-only host can drop the meta). The temporary directory
// is removed on exit.
// --fake-agent: as in dev.ts, a local relay with a scripted computer (tests/fake-relay.ts)
// that approves pairing by itself; the build then names that relay (and so does its CSP).
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve, sep } from 'node:path';
import { build, printWarnings, sizeSummary } from './build.ts';

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const appDir = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
if (!appDir || !existsSync(resolve(appDir, 'app.json'))) {
	console.error('usage: bun scripts/preview.ts <appDir with app.json> [--port 48450] [--fake-agent]');
	process.exit(1);
}
const port = Number(option('--port') ?? 48450);
const work = mkdtempSync(join(tmpdir(), 'genui-preview-'));
const out = join(work, 'site');
const stops: (() => void)[] = [];
let cleaned = false;
function cleanup() {
	if (cleaned) return;
	cleaned = true;
	for (const stop of stops.reverse()) {
		try {
			stop();
		} catch {
			// going away anyway
		}
	}
	rmSync(work, { recursive: true, force: true });
}
process.on('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => (cleanup(), process.exit(130)));

let source = resolve(appDir);
if (args.includes('--fake-agent')) {
	const { World, scriptAgent } = await import('../tests/fake-relay.ts');
	const world = await new World({ port: port + 1, deviceName: 'fake-computer', autoApprove: 1000 }).start();
	scriptAgent(world, undefined, { tasks: true, push: true });
	stops.push(() => world.server.stop(true));
	// A copy of the app whose config names the local relay, so the build (and its CSP) does.
	source = join(work, 'app');
	cpSync(resolve(appDir), source, { recursive: true });
	const config = await Bun.file(join(source, 'app.json')).json();
	await Bun.write(join(source, 'app.json'), JSON.stringify({ ...config, agent: { ...config.agent, relay: world.relay } }, null, '\t'));
}

let app: Awaited<ReturnType<typeof build>>;
try {
	app = await build(source, out);
} catch (e) {
	console.error(`build failed: ${e instanceof Error ? e.message : e}`);
	process.exit(1);
}

const META = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i;
const policies = new Map<string, string | null>();
/** The policy in an HTML file's <meta>, decoded, for the header. */
async function policyOf(file: string): Promise<string | null> {
	if (!policies.has(file)) {
		const m = META.exec(await Bun.file(file).text());
		policies.set(file, m ? m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&') : null);
	}
	return policies.get(file)!;
}

async function send(file: string, status = 200): Promise<Response> {
	const headers: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-type': Bun.file(file).type };
	if (file.endsWith('.html')) {
		const csp = await policyOf(file);
		if (csp) headers['content-security-policy'] = csp;
	}
	return new Response(Bun.file(file), { status, headers });
}

async function notFound(): Promise<Response> {
	const page = join(out, '404.html');
	return existsSync(page) ? send(page, 404) : new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

const server = Bun.serve({
	port,
	hostname: 'localhost',
	async fetch(req) {
		const url = new URL(req.url);
		if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
		let path: string;
		try {
			path = decodeURIComponent(url.pathname);
		} catch {
			return notFound();
		}
		const file = normalize(join(out, path));
		if (file !== out && !file.startsWith(out + sep)) return notFound();
		const isDir = existsSync(file) && statSync(file).isDirectory();
		if (isDir) {
			if (!existsSync(join(file, 'index.html'))) return notFound();
			if (!url.pathname.endsWith('/')) return Response.redirect(`${url.pathname}/${url.search}`, 308);
			return send(join(file, 'index.html'));
		}
		if (path.endsWith('/') || !existsSync(file)) return notFound();
		return send(file);
	},
});
stops.push(() => server.stop(true));

console.log(`${app.brand.name}: the production build, served as a static host would
  site  http://localhost:${server.port}/
  app   http://localhost:${server.port}/app/${args.includes('--fake-agent') ? `  (fake agent on port ${port + 1})` : ''}
Sizes:
${sizeSummary(out).join('\n')}
(Ctrl-C stops and removes ${work})`);
printWarnings(app);
