// Development server: `bun scripts/dev.ts <appDir> [--port N] [--fake-agent]`.
// The same layout as the build (see build.ts):
//   /app/        the chat app, bundled by Bun on the fly from index.html, with the
//                boot script (src/app/boot.ts at /app/boot.js) added as the build does
//   /app/<file>  the app directory's files (app.json, instructions.md, logo…), and the
//                manifest of its package (`agent.package`), made per request
//   /vendor/<name>.js   src/vendor/<name>.entry.ts, bundled per request
//   /widget.html        src/widget/widget-host.html, when it exists, built per request as in
//                       the build (classic scripts: it runs in an opaque origin)
//   everything else     site/render.ts, rendered per request
// --fake-agent starts tests/fake-relay.ts (a local relay + a scripted device that
// approves pairing by itself) and points agent.relay at it.
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MANIFEST_LINK, appPackage, buildWidget, bundleVendor, bundleWorker, fileFetch, vendorNames, webManifest } from './build.ts';
import index from '../index.html';
import { renderSite } from '../site/render.ts';
import { loadApp } from '../src/app/config.ts';
import { contentSecurityPolicy, withCsp } from '../src/app/csp.ts';
import { manifestText } from '../src/app/package.ts';
import { World, demoCards, scriptAgent } from '../tests/fake-relay.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const appDir = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
if (!appDir || !existsSync(resolve(appDir, 'app.json'))) {
	console.error('usage: bun scripts/dev.ts <appDir with app.json> [--port 48400] [--fake-agent]');
	process.exit(1);
}
const root = resolve(appDir);
const port = Number(option('--port') ?? 48400);

let relay: string | undefined;
if (flag('--fake-agent')) {
	const world = await new World({ port: port + 1, deviceName: 'fake-computer', autoApprove: 1000 }).start();
	scriptAgent(world, undefined, { tasks: true, push: true, cards: await demoCards(root) });
	relay = world.relay;
}

/** A file of the app directory, never outside it. */
function appFile(pathname: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return null;
	}
	const path = resolve(root, `.${decoded}`);
	return (path === root || path.startsWith(root + sep)) && existsSync(path) && statSync(path).isFile() ? path : null;
}

const widgetDir = mkdtempSync(join(tmpdir(), 'genui-dev-widget-'));
let buildingWidget: Promise<boolean> | null = null;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => (rmSync(widgetDir, { recursive: true, force: true }), process.exit(130)));
// Bun's page is served at an internal path; /app/ is that page plus the boot script, which
// Bun would fold into the module bundle (too late for the first paint) if index.html named it.
const PAGE = '/__genui/app.html';
const routes = { [PAGE]: index, '/app': Response.redirect('/app/', 308) };

const noStore = { 'cache-control': 'no-store' };

const server = Bun.serve({
	port,
	hostname: 'localhost',
	development: true,
	routes,
	async fetch(req) {
		const { pathname } = new URL(req.url);
		// No CSP on /app/ here (the site pages below get theirs): Bun's hot reloading injects an inline
		// <script> into the page and applies each update as a blob: <script>, both of which the app's
		// policy (script-src 'self') refuses. With `development: { hmr: false }` Bun serves plain
		// same-origin chunks that the policy would allow; `bun scripts/preview.ts` serves the real build with it.
		if (pathname === '/app/' || pathname === '/app/index.html') {
			const html: string = await (await fetch(new URL(PAGE, req.url))).text();
			const at = html.search(/<\/head>/i);
			const page = at < 0 ? html : `${html.slice(0, at)}${MANIFEST_LINK}<script src="/app/boot.js"></script>${html.slice(at)}`;
			return new Response(page, { headers: { ...noStore, 'content-type': 'text/html; charset=utf-8' } });
		}
		if (pathname === '/app/boot.js') {
			const boot = await Bun.build({ entrypoints: [join(import.meta.dir, '..', 'src', 'app', 'boot.ts')], target: 'browser', format: 'iife' });
			return new Response(await boot.outputs[0]!.text(), { headers: { ...noStore, 'content-type': 'text/javascript; charset=utf-8' } });
		}
		// The service worker and the web app manifest, as the build writes them.
		if (pathname === '/app/sw.js') return new Response(await bundleWorker(), { headers: { ...noStore, 'content-type': 'text/javascript; charset=utf-8' } });
		if (pathname === '/app/manifest.webmanifest') {
			const loaded = await loadApp(pathToFileURL(`${root}/`), fileFetch);
			return loaded.ok ? new Response(webManifest(loaded.value), { headers: { ...noStore, 'content-type': 'application/manifest+json; charset=utf-8' } }) : new Response('Not found', { status: 404 });
		}
		// The package's manifest: the build writes it; here it is made from the folder on each request.
		const listed = /^\/app\/([A-Za-z0-9_-]+)\/MANIFEST\.json$/.exec(pathname);
		if (listed) {
			const loaded = await loadApp(pathToFileURL(`${root}/`), fileFetch);
			if (loaded.ok && loaded.value.agent.package === listed[1]) {
				try {
					return new Response(manifestText((await appPackage(root, loaded.value))!), { headers: { ...noStore, 'content-type': 'application/json; charset=utf-8' } });
				} catch (e) {
					return new Response((e as Error).message, { status: 500, headers: noStore });
				}
			}
		}
		if (pathname.startsWith('/app/')) {
			const path = appFile(pathname.slice('/app'.length));
			if (!path) return new Response('Not found', { status: 404 });
			if (pathname === '/app/app.json' && relay) {
				const config = await Bun.file(path).json();
				return Response.json({ ...config, agent: { ...config.agent, relay } }, { headers: noStore });
			}
			return new Response(Bun.file(path), { headers: noStore });
		}
		if (pathname === '/widget.html' || pathname.startsWith('/widget/')) {
			if (pathname === '/widget.html') {
				buildingWidget ??= buildWidget(widgetDir).finally(() => (buildingWidget = null));
				if (!(await buildingWidget)) return new Response('Not found', { status: 404 });
			}
			const file = normalize(join(widgetDir, pathname));
			if (!file.startsWith(widgetDir + sep) || !existsSync(file)) return new Response('Not found', { status: 404 });
			return new Response(Bun.file(file), { headers: noStore });
		}
		const vendor = /^\/vendor\/([\w.-]+)\.js$/.exec(pathname);
		if (vendor && vendorNames().includes(vendor[1])) {
			return new Response(await bundleVendor(vendor[1]), { headers: { ...noStore, 'content-type': 'text/javascript; charset=utf-8' } });
		}
		const wanted = pathname.slice(1).replace(/(^|\/)$/, '$1index.html');
		let files;
		try {
			files = await renderSite(root);
		} catch (e) {
			return new Response((e as Error).message, { status: 500, headers: { ...noStore, 'content-type': 'text/plain; charset=utf-8' } });
		}
		const file = files.find((f) => f.path === wanted || f.path === `${wanted}/index.html`);
		if (!file) return new Response('Not found', { status: 404 });
		const html = file.path.endsWith('.html') && typeof file.body === 'string';
		const body = html ? withCsp(file.body as string, contentSecurityPolicy('site')) : file.body;
		const type = file.type ?? (html ? 'text/html; charset=utf-8' : Bun.file(file.path).type);
		return new Response(body, { headers: { ...noStore, 'content-type': type } });
	},
});

console.log(`${root} → http://localhost:${server.port}/ (site), http://localhost:${server.port}/app/ (app)${relay ? `  (fake agent: ${relay})` : ''}`);
