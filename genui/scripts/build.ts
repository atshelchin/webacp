// Static build: `bun scripts/build.ts <appDir> [--out dist] [--origin https://…]`.
// One plain static site; the JS is the same for every business (the config is
// fetched at run time, never compiled in):
//   index.html, zh/…, docs/…, sitemap.xml…  site/render.ts (prerendered pages)
//   app/index.html + app/assets/…           the chat app (index.html), code-split
//   app/app.json, logo…                     the app directory, copied (not the site's own
//                                           files: site.json, docs/, og.*, hero.*)
//   app/<package>/MANIFEST.json             the list of the app's package (`agent.package`,
//                                           src/app/package.ts), written here
//   app/sw.js, app/manifest.webmanifest     the service worker (src/app/sw.ts: push messages) and
//                                           the web app manifest, from the brand
//   vendor/<name>.js                        src/vendor/<name>.entry.ts, one IIFE each
//   widget.html + widget/…                  src/widget/widget-host.html, when it exists
//   .well-known/sub3.json                   when the app has sub3 accounts (not sub3's demo
//                                           product) and a logo
//   _headers                                response headers for a static host that reads them
//                                           (frame-ancestors: src/app/csp.ts hostHeaders)
// Every HTML file gets its Content-Security-Policy (src/app/csp.ts) as a <meta>.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { renderSite } from '../site/render.ts';
import { type LoadedApp, SUB3_DEMO_PRODUCT, configWarnings, isFileRef, loadApp } from '../src/app/config.ts';
import { contentSecurityPolicy, hostHeaders, withCsp } from '../src/app/csp.ts';
import { MANIFEST, MAX_PACKAGE_FILES, MAX_PACKAGE_FILE_BYTES, type PackageManifest, aboutOf, manifestText, packageIndex, packagePath, sha256Hex, withIndex } from '../src/app/package.ts';
import { jsqrFix } from '../src/scan/jsqr-fix.ts';
import { wellKnown } from '../../clients/ts/sub3.ts';

export { contentSecurityPolicy } from '../src/app/csp.ts';

/** The runtime's folder (genui/): this script lives in its scripts/. */
const ROOT = resolve(import.meta.dir, '..');
const VENDOR = join(ROOT, 'src', 'vendor');
const WIDGET = join(ROOT, 'src', 'widget', 'widget-host.html');
/** Files of the app directory only the site uses (site/render.ts): not copied into app/. */
const SITE_ONLY = /^(?:site\.json|docs|(?:og|hero|play)(?:[.-][\w.-]*)?)$/;
/** Site paths renderSite must not write: the build owns them. */
const RESERVED = /^(?:app|vendor|widget)(?:\/|$)|^widget\.html$|^\.well-known\/sub3\.json$|^_headers$/;

/** fetch() for files on disk, as loadApp reads them over HTTP in the browser. */
export const fileFetch = (async (input: URL | string) => {
	const file = Bun.file(fileURLToPath(input));
	return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 });
}) as typeof fetch;

const failed = (what: string, logs: unknown[]) => new AggregateError(logs, `${what}: ${logs.map(String).join('\n')}`);

async function addCsp(file: string, policy: string): Promise<void> {
	await Bun.write(file, withCsp(await Bun.file(file).text(), policy));
}

/** Names of the vendor bundles: src/vendor/<name>.entry.ts. */
export function vendorNames(): string[] {
	if (!existsSync(VENDOR)) return [];
	return readdirSync(VENDOR)
		.filter((f) => f.endsWith('.entry.ts'))
		.map((f) => f.slice(0, -'.entry.ts'.length))
		.sort();
}

/** One vendor bundle: a self-contained, minified classic script (IIFE, no imports at run time). */
export async function bundleVendor(name: string): Promise<string> {
	if (!vendorNames().includes(name)) throw new Error(`no vendor entry src/vendor/${name}.entry.ts`);
	const r = await Bun.build({ entrypoints: [join(VENDOR, `${name}.entry.ts`)], target: 'browser', format: 'iife', minify: true });
	if (!r.success) throw failed(`vendor ${name}`, r.logs);
	if (r.outputs.length !== 1) throw new Error(`vendor ${name}: must bundle to one script (it emitted ${r.outputs.length} files; no CSS or asset imports)`);
	return r.outputs[0].text();
}

export async function buildVendor(out: string): Promise<string[]> {
	const names = vendorNames();
	await Promise.all(names.map(async (name) => Bun.write(join(out, 'vendor', `${name}.js`), await bundleVendor(name))));
	return names;
}

/** src/widget/widget-host.html → widget.html (+ its files under widget/). False when there is none.
 * The page runs in an opaque origin (sandbox="allow-scripts"), where module scripts and
 * `crossorigin` stylesheets are CORS requests a static host does not answer: so its
 * scripts are bundled as classic IIFE scripts and the tags lose type="module" / crossorigin. */
export async function buildWidget(out: string): Promise<boolean> {
	if (!existsSync(WIDGET)) return false;
	const r = await Bun.build({
		entrypoints: [WIDGET],
		outdir: out,
		target: 'browser',
		format: 'iife',
		minify: true,
		naming: { entry: '[name].[ext]', chunk: 'widget/[name]-[hash].[ext]', asset: 'widget/[name]-[hash].[ext]' },
		publicPath: '/', // see buildApp
	});
	if (!r.success) throw failed('widget.html', r.logs);
	const html = join(out, 'widget.html');
	renameSync(join(out, 'widget-host.html'), html);
	const page = (await Bun.file(html).text()).replace(/<(script|link)\b[^>]*>/g, (tag) => tag.replace(/\s+type="module"|\s+crossorigin(?:="[^"]*")?/g, ''));
	await Bun.write(html, withCsp(page, contentSecurityPolicy('widget')));
	return true;
}

/** Lazy chunks the first screen needs, requested in parallel with the entry (a <link
 * rel="modulepreload"> each, with the chunks they import): markdown-it, for a restored
 * conversation's first paint; the WebACP connection, opened right after it, and the agent's
 * instructions, sent with the tools when it is (as chunks they would cost a round trip each
 * before "Online"). */
export const PRELOAD = ['src/rich/markdown-it.ts', '../clients/ts/connection.ts', 'src/chat/instructions.ts'];
/** The same for a browser showing Chinese: src/app/boot.ts adds these links when the page's
 * language last time was Chinese (the entry itself carries English only). */
export const PRELOAD_ZH = ['src/i18n/i18n-zh.ts'];

export interface Metafile {
	inputs: Record<string, { imports?: { path: string; kind: string }[] }>;
	outputs: Record<string, { entryPoint?: string; imports?: { path: string; kind: string }[]; inputs: Record<string, { bytesInOutput: number }> }>;
}

/** The app URLs of the chunk built from `source` (a dynamic import's target) and of every
 * chunk it imports statically, except the entry (already loading). Throws when the build has
 * no such chunk: a preload must never silently stop matching. */
export function chunkUrls(meta: Metafile, source: string): string[] {
	const outputs = meta.outputs;
	const entry = Object.keys(outputs).find((k) => outputs[k]!.entryPoint === 'index.html' && k.endsWith('.js'));
	const start = Object.keys(outputs).find((k) => outputs[k]!.entryPoint === source && k.endsWith('.js'));
	if (!start) throw new Error(`no chunk for ${source}: is it still imported with import()?`);
	const seen = new Set<string>([start]);
	const queue = [start];
	while (queue.length) {
		for (const i of outputs[queue.shift()!]?.imports ?? []) {
			if (i.kind !== 'import-statement' || i.path === entry || seen.has(i.path)) continue;
			seen.add(i.path);
			queue.push(i.path);
		}
	}
	return [...seen].map((k) => `/app/${k.replace(/^\.\//, '')}`);
}

/** The chat app (index.html) into `dir`: index.html + assets/, code-split. The URLs are
 * absolute (/app/assets/…): Bun writes JS-imported asset URLs relative to the document,
 * which breaks once they live in a subdirectory. */
export async function buildApp(dir: string): Promise<Metafile> {
	const r = await Bun.build({
		entrypoints: [join(ROOT, 'index.html')],
		outdir: dir,
		target: 'browser',
		minify: true,
		splitting: true,
		naming: { entry: '[name].[ext]', chunk: 'assets/[name]-[hash].[ext]', asset: 'assets/[name]-[hash].[ext]' },
		publicPath: '/app/',
		plugins: [jsqrFix],
		metafile: true,
	});
	if (!r.success) throw failed('bundling failed', r.logs);
	const meta = r.metafile as Metafile;
	const preload = PRELOAD.flatMap((source) => chunkUrls(meta, source));
	const zh = PRELOAD_ZH.flatMap((source) => chunkUrls(meta, source));
	// src/app/boot.ts: a classic script that must run before the first paint (Bun folds every
	// <script> of the page into the module bundle, so it is built and linked here).
	const boot = await Bun.build({
		entrypoints: [join(ROOT, 'src', 'app', 'boot.ts')],
		target: 'browser',
		format: 'iife',
		minify: true,
		define: { __PRELOAD_ZH__: JSON.stringify(zh) },
	});
	if (!boot.success) throw failed('src/app/boot.ts', boot.logs);
	await Bun.write(join(dir, 'boot.js'), await boot.outputs[0].text());
	const page = join(dir, 'index.html');
	const html = await Bun.file(page).text();
	// Last in <head>: it still runs before the body is parsed (so before the first paint), and the
	// stylesheet and the bundle above it are already on their way (no extra round trip). The
	// preloads come right after the entry, so they are requested together with it.
	const at = html.search(/<\/head>/i);
	if (at < 0) throw new Error('index.html: no </head> to put the boot script in');
	const links = preload.map((href) => `<link rel="modulepreload" crossorigin href="${href}">`).join('');
	await Bun.write(page, `${html.slice(0, at)}${links}<script src="/app/boot.js"></script>${html.slice(at)}`);
	return meta;
}

/** The page's service worker (src/app/sw.ts): one classic script at /app/sw.js, so its scope is /app/. */
export async function bundleWorker(): Promise<string> {
	const r = await Bun.build({ entrypoints: [join(ROOT, 'src', 'app', 'sw.ts')], target: 'browser', format: 'iife', minify: true });
	if (!r.success) throw failed('src/app/sw.ts', r.logs);
	if (r.outputs.length !== 1) throw new Error(`src/app/sw.ts: must bundle to one script (it emitted ${r.outputs.length} files)`);
	return r.outputs[0].text();
}

/** The web app manifest: lets a phone keep the chat page on its home screen, which iOS requires
 * before a page may receive push messages there. */
export function webManifest(app: LoadedApp): string {
	const local = (path: string) => (path.startsWith('https://') ? path : `/app/${path.replace(/^\.?\//, '')}`);
	const type = (path: string) => (/\.svg$/i.test(path) ? 'image/svg+xml' : /\.png$/i.test(path) ? 'image/png' : /\.webp$/i.test(path) ? 'image/webp' : undefined);
	const icon = app.brand.logo ?? app.brand.favicon;
	return `${JSON.stringify(
		{
			name: app.brand.name,
			short_name: Array.from(app.brand.name).slice(0, 12).join(''),
			id: '/app/',
			start_url: '/app/',
			scope: '/app/',
			display: 'standalone',
			// The page's own background (src/styles/theme.ts PAGE_BACKGROUND): the splash and the status bar match the app.
			background_color: app.appearance.mode === 'dark' ? '#121214' : '#f9f8f6',
			theme_color: app.appearance.mode === 'dark' ? '#121214' : '#f9f8f6',
			icons: icon ? [{ src: local(icon), sizes: 'any', ...(type(icon) ? { type: type(icon) } : {}), purpose: 'any' }] : [],
		},
		null,
		'\t',
	)}\n`;
}

/** The manifest's link, put in the app page's <head>. */
export const MANIFEST_LINK = '<link rel="manifest" href="/app/manifest.webmanifest">';

/** What a WebACP computer keeps as an app's rules (chat/instructions.ts `MAX_RULES`). */
const MAX_RULES = 16_000;

/**
 * The manifest of an app's package (`agent.package`, src/app/package.ts): every file under the folder,
 * read as text. Throws with every problem named: a file that is not UTF-8 text, too large, with a
 * name a computer would not keep, too many files, none.
 */
export async function packageManifest(appDir: string, name: string): Promise<PackageManifest> {
	const root = join(resolve(appDir), name);
	if (!existsSync(root) || !lstatSync(root).isDirectory()) throw new Error(`agent.package: ${name}/ is not a folder of the app directory`);
	const problems: string[] = [];
	const paths: string[] = [];
	const walk = (dir: string, prefix: string) => {
		for (const entry of readdirSync(dir).sort()) {
			// Hidden files (.DS_Store, editors' own) are not part of the package.
			if (entry.startsWith('.')) continue;
			const path = `${prefix}${entry}`;
			const stat = lstatSync(join(dir, entry));
			if (stat.isSymbolicLink()) problems.push(`${path}: a link (the package holds files)`);
			else if (stat.isDirectory()) walk(join(dir, entry), `${path}/`);
			else if (stat.isFile()) paths.push(path);
		}
	};
	walk(root, '');
	const files: PackageManifest['files'] = [];
	const seen = new Map<string, string>();
	for (const path of paths) {
		if (path === MANIFEST) {
			problems.push(`${MANIFEST}: the build writes this file; remove it from ${name}/`);
			continue;
		}
		if (!packagePath(path)) {
			problems.push(`${path}: not a name every computer keeps (no \\ : * ? " < > |, no trailing dot or space, at most 240 characters)`);
			continue;
		}
		const twin = seen.get(path.toLowerCase());
		if (twin) problems.push(`${path}: the same name as ${twin} on macOS and Windows`);
		seen.set(path.toLowerCase(), path);
		let text: string;
		try {
			// Without a byte-order mark, as a page reads it with `Response.text()`.
			text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(join(root, path)));
		} catch {
			problems.push(`${path}: not UTF-8 text (the package holds text: documents and scripts)`);
			continue;
		}
		if (text.includes('\0')) {
			problems.push(`${path}: not text (it holds a NUL character)`);
			continue;
		}
		const bytes = new TextEncoder().encode(text).length;
		if (bytes > MAX_PACKAGE_FILE_BYTES) {
			problems.push(`${path}: ${bytes} bytes, more than the ${MAX_PACKAGE_FILE_BYTES} a WebACP computer lets an app write`);
			continue;
		}
		const about = /\.(?:md|markdown|txt)$/i.test(path) ? aboutOf(text) : undefined;
		files.push({ path, bytes, sha256: await sha256Hex(text), ...(about ? { about } : {}) });
	}
	if (files.length > MAX_PACKAGE_FILES) problems.push(`${files.length} files, more than ${MAX_PACKAGE_FILES}`);
	if (!paths.length) problems.push('no files');
	if (problems.length) throw new Error(`agent.package ${name}/:\n  ${problems.join('\n  ')}`);
	return { version: 1, files };
}

/** The package's manifest for an app, after checking that the rules with its index fit a computer. */
export async function appPackage(appDir: string, app: LoadedApp): Promise<PackageManifest | null> {
	if (!app.agent.package) return null;
	const manifest = await packageManifest(appDir, app.agent.package);
	const chars = Array.from(withIndex(app.agent.instructions, packageIndex(manifest))).length;
	if (chars > MAX_RULES) throw new Error(`agent.package ${app.agent.package}/: the instructions with the package's index are ${chars} characters, more than the ${MAX_RULES} a WebACP computer keeps as the app's rules; shorten the files' descriptions or the instructions`);
	return manifest;
}

export interface BuildOptions {
	/** The public origin, for absolute URLs in site pages (sitemap.xml…). */
	origin?: string;
}

/** The config and the instructions file it names, requested with the page (main.ts takes them
 * over): a first visit's first screen waits for them, and the bundle would otherwise come first.
 * Each URL carries its content's hash, so no host's cache can hand back an older one. */
export async function configPreloads(dir: string): Promise<{ links: string; attributes: string }> {
	const versioned = async (file: string) => `/app/${file}?v=${(await sha256Hex(readFileSync(join(dir, file), 'utf8'))).slice(0, 12)}`;
	const raw = JSON.parse(readFileSync(join(dir, 'app.json'), 'utf8'))?.agent?.instructions;
	const file = typeof raw === 'string' && isFileRef(raw) ? raw.replace(/^\.?\//, '') : null;
	const urls: [string, string][] = [['app', await versioned('app.json')]];
	if (file && existsSync(join(dir, file))) urls.push(['instructions', await versioned(file)]);
	return {
		links: urls.map(([, href]) => `<link rel="preload" href="${href}" as="fetch" crossorigin>`).join(''),
		attributes: urls.map(([name, href]) => ` data-${name}="${href}"`).join(''),
	};
}

export async function build(appDir: string, out: string, options: BuildOptions = {}): Promise<LoadedApp> {
	const dir = resolve(appDir);
	out = resolve(out);
	const loaded = await loadApp(pathToFileURL(`${dir}/`), fileFetch);
	if (!loaded.ok) throw new Error(`${dir}/app.json:\n  ${loaded.errors.join('\n  ')}`);
	const app = loaded.value;
	if (existsSync(join(dir, 'index.html'))) throw new Error('the app directory must not contain index.html (the runtime provides it)');

	const inside = (a: string, b: string) => a === b || b.startsWith(a + sep);
	if (inside(out, dir) || inside(out, ROOT)) throw new Error(`refusing to replace ${out}: it holds the app or the runtime`);
	rmSync(out, { recursive: true, force: true });

	const appOut = join(out, 'app');
	await buildApp(appOut);
	const named = new Set([app.brand.logo, app.brand.favicon].map((f) => f?.replace(/^\.?\//, '')));
	for (const name of readdirSync(dir)) if (!name.startsWith('.') && (!SITE_ONLY.test(name) || named.has(name))) cpSync(join(dir, name), join(appOut, name), { recursive: true });
	await Bun.write(join(appOut, 'sw.js'), await bundleWorker());
	await Bun.write(join(appOut, 'manifest.webmanifest'), webManifest(app));
	const pageFile = join(appOut, 'index.html');
	const pageHtml = await Bun.file(pageFile).text();
	// After boot.js (it blocks the first paint: it keeps its place in line on an HTTP/1.1 host); their
	// URLs also on its tag, where main.ts finds them.
	const preloads = await configPreloads(dir);
	await Bun.write(pageFile, pageHtml.replace('<script src="/app/boot.js"></script>', `<script src="/app/boot.js"${preloads.attributes}></script>${preloads.links}`).replace(/<\/head>/i, `${MANIFEST_LINK}</head>`));
	const manifest = await appPackage(dir, app);
	if (manifest) await Bun.write(join(appOut, app.agent.package!, MANIFEST), manifestText(manifest));
	await addCsp(join(appOut, 'index.html'), contentSecurityPolicy('app', app));

	await buildVendor(out);
	await buildWidget(out);
	await Bun.write(join(out, '_headers'), hostHeaders());

	for (const file of await renderSite(dir, { origin: options.origin })) {
		const path = file.path;
		if (!path || path.startsWith('/') || path.split('/').some((s) => s === '..' || s === '.' || s === '') || RESERVED.test(path)) {
			throw new Error(`site/render.ts returned a path the site may not write: ${JSON.stringify(path)}`);
		}
		const target = join(out, path);
		mkdirSync(dirname(target), { recursive: true });
		const body = path.endsWith('.html') && typeof file.body === 'string' ? withCsp(file.body, contentSecurityPolicy('site')) : file.body;
		await Bun.write(target, body);
	}

	if (app.account && app.account.product !== SUB3_DEMO_PRODUCT && app.brand.logo) {
		const logo = app.brand.logo.startsWith('https://') ? app.brand.logo : `/app/${app.brand.logo.replace(/^\.?\//, '')}`;
		mkdirSync(join(out, '.well-known'), { recursive: true });
		await Bun.write(join(out, '.well-known', 'sub3.json'), wellKnown(app.account.product.split('/')[0], logo));
	}
	return app;
}

/** Sizes of a built site: the app's first load (entry script and stylesheet, gzip), the
 * chunks it loads on demand, the vendor bundles. */
export function sizeSummary(out: string): string[] {
	const appDir = join(out, 'app');
	const page = readFileSync(join(appDir, 'index.html'), 'utf8');
	const first = new Set([...page.matchAll(/(?:src|href)="\/app\/(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]!));
	const size = (file: string) => {
		const bytes = readFileSync(file);
		return { raw: bytes.length, gz: gzipSync(bytes).length };
	};
	const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
	const lines: string[] = [];
	const lazy = { n: 0, raw: 0, gz: 0 };
	const assets = existsSync(join(appDir, 'assets')) ? readdirSync(join(appDir, 'assets')) : [];
	for (const f of assets.filter((f) => /\.(?:js|css)$/.test(f)).sort()) {
		const s = size(join(appDir, 'assets', f));
		if (first.has(`assets/${f}`)) lines.push(`  first load ${f.endsWith('.js') ? 'JS ' : 'CSS'} ${kb(s.gz).padStart(9)} gzip (${kb(s.raw)})  app/assets/${f}`);
		else (lazy.n++, (lazy.raw += s.raw), (lazy.gz += s.gz));
	}
	lines.push(`  on demand    ${lazy.n} chunks, ${kb(lazy.gz)} gzip (${kb(lazy.raw)})`);
	const vendor = existsSync(join(out, 'vendor')) ? readdirSync(join(out, 'vendor')).filter((f) => f.endsWith('.js')) : [];
	if (vendor.length) lines.push(`  vendor       ${vendor.map((f) => `${f} ${kb(size(join(out, 'vendor', f)).gz)}`).join(', ')} (gzip; widgets only)`);
	return lines;
}

/** The config's "change before going live" notes, framed so they are not missed. */
export function printWarnings(app: LoadedApp): void {
	const notes = configWarnings(app);
	if (!notes.length) return;
	const bar = '!'.repeat(78);
	console.warn(`\n${bar}\n${notes.map((n) => `!! WARNING: ${n}`).join('\n')}\n${bar}\n`);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
	const appDir = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--out' && args[i - 1] !== '--origin');
	if (!appDir) {
		const examples = existsSync(join(ROOT, 'examples')) ? readdirSync(join(ROOT, 'examples')).filter((d) => existsSync(join(ROOT, 'examples', d, 'app.json'))) : [];
		console.error(
			[
				'usage: bun run build <appDir> [--out dist] [--origin https://example.com]',
				'  (not `bun build`: that is Bun\'s own bundler and does not run this script)',
				...(examples.length ? ['app directories here:', ...examples.map((d) => `  bun run build examples/${d} --out dist`)] : []),
			].join('\n'),
		);
		process.exit(1);
	}
	const out = resolve(option('--out') ?? 'dist');
	try {
		const app = await build(appDir, out, { origin: option('--origin') });
		console.log(`${app.brand.name} → ${out}\nCSP (app): ${contentSecurityPolicy('app', app)}\nSizes:\n${sizeSummary(out).join('\n')}`);
		printWarnings(app);
	} catch (e) {
		console.error(`build failed: ${e instanceof Error ? e.message : e}`);
		process.exit(1);
	}
}
