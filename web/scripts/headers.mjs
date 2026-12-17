// After `vite build`: security headers for webacp.dev's pages, in the static assets' `_headers` (Cloudflare serves
// them with each page). Every page: no framing by other sites, no plugins, no <base> elsewhere, no type sniffing.
// Every page also runs only this site's scripts: its own files and the inline start-up script of each page, by hash
// (computed here, from the built page). What agents and files make runs on the other origin, preview.webacp.dev
// (preview/): widgets, web pages, SVG, and the forma 3D runner; those frames are the only ones allowed besides
// this site's, so no third-party CDN script ever runs on webacp.dev.
// Cloudflare adds its Web Analytics script to the pages; the file viewer does not let it run (its address holds
// the paths of the person's files).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const out = path.resolve('.svelte-kit/cloudflare/client');
const common = ["object-src 'none'", "base-uri 'self'", "frame-ancestors 'self'"];
const ANALYTICS = 'https://static.cloudflareinsights.com';
const PREVIEW = process.env.VITE_PREVIEW_ORIGIN || 'https://preview.webacp.dev';
const strict = (hashes, { analytics }) =>
	[
		"default-src 'self'",
		`script-src 'self' ${hashes.map((h) => `'sha256-${h}'`).join(' ')} 'wasm-unsafe-eval'${analytics ? ` ${ANALYTICS}` : ''}`,
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob: https:",
		"media-src 'self' blob: data:",
		"font-src 'self' data:",
		// The relay may be any (a self-hosted one, or one on this computer, which browsers let an https page reach
		// over plain http), and sub3 for sign-in.
		"connect-src 'self' https: wss: ws: http://localhost:* http://127.0.0.1:*",
		`frame-src 'self' blob: ${PREVIEW}`,
		"worker-src 'self'",
		"form-action 'self'",
		...common
	].join('; ');

/** sha256 of each inline script of a built page. */
function inlineHashes(file) {
	const html = fs.readFileSync(path.join(out, file), 'utf8');
	const hashes = [];
	for (const m of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
		if (/\ssrc=/.test(m[1] ?? '') || !m[2]) continue;
		hashes.push(crypto.createHash('sha256').update(m[2]).digest('base64'));
	}
	return hashes;
}

const pages = [
	{ route: '/', file: 'index.html', analytics: true },
	{ route: '/f/', file: 'f/index.html', analytics: false },
	{ route: '/app', file: 'app.html', analytics: true },
	{ route: '/console', file: 'console.html', analytics: true },
	{ route: '/demo', file: 'demo.html', analytics: true }
];
// Each response must get exactly one Content-Security-Policy: browsers enforce every one they get, so a strict
// policy from `/*` next to a page's own would block the page's start-up script. Cloudflare does not always detach a
// `/*` header for a page (`! Content-Security-Policy` left `/` with both, and the landing page never started), so
// `/*` carries no policy: pages get theirs below, every other built file the locked-down one.
const LOCKED = "default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";
let text = '\n# === webacp: security headers (scripts/headers.mjs) ===\n';
text += `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n`;
for (const page of pages) {
	if (!fs.existsSync(path.join(out, page.file))) throw new Error(`${page.file} was not built`);
	const csp = strict(inlineHashes(page.file), page);
	text += `${page.route}\n  Content-Security-Policy: ${csp}\n`;
}
const pageFiles = new Set(pages.map((p) => p.file));
const locked = new Set();
for (const file of fs.readdirSync(out, { recursive: true, withFileTypes: true })) {
	if (!file.isFile()) continue;
	const rel = path.relative(out, path.join(file.parentPath, file.name)).split(path.sep).join('/');
	if (rel === '_headers' || rel.startsWith('.') || pageFiles.has(rel)) continue;
	locked.add(rel.startsWith('_app/') ? '/_app/*' : `/${rel}`);
}
for (const route of [...locked].sort()) text += `${route}\n  Content-Security-Policy: ${LOCKED}\n`;
for (const doc of ['llms.txt', 'llms-full.txt']) {
	if (!fs.existsSync(path.join(out, doc))) throw new Error(`${doc} was not built`);
	text += `/${doc}\n  ! Content-Type\n  Content-Type: text/plain; charset=utf-8\n`;
}
text += `/service-worker.js\n  Cache-Control: no-cache\n`;
fs.appendFileSync(path.join(out, '_headers'), text);
console.log(`security headers for ${pages.map((p) => p.route).join(' ')}`);
