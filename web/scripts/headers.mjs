// After `vite build`: security headers for webacp.dev's pages, in the static assets' `_headers` (Cloudflare serves
// them with each page). Every page: no framing by other sites, no plugins, no <base> elsewhere, no type sniffing.
// The pages that never show what an agent made (the home page, the file viewer, the console) also run only this
// site's scripts: its own files and the inline start-up script of each page, by hash (computed here, from the
// built page). The demo shows agents' widgets in frames that inherit its policy and draws graphs with
// function-plot, which compiles formulas: its scripts are not restricted until widgets move to their own origin.
// Cloudflare adds its Web Analytics script to the pages; the home page and the console let it run, the file viewer
// does not (its address holds the paths of the person's files).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const out = path.resolve('.svelte-kit/cloudflare/client');
const common = ["object-src 'none'", "base-uri 'self'", "frame-ancestors 'self'"];
const ANALYTICS = 'https://static.cloudflareinsights.com';
const strict = (hashes, analytics) =>
	[
		"default-src 'self'",
		`script-src 'self' ${hashes.map((h) => `'sha256-${h}'`).join(' ')} 'wasm-unsafe-eval'${analytics ? ` ${ANALYTICS}` : ''}`,
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob: https:",
		"media-src 'self' blob:",
		"font-src 'self' data:",
		// The relay may be any (a self-hosted one), and sub3 for sign-in.
		"connect-src 'self' https: wss: ws:",
		"frame-src 'self' blob:",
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
	{ route: '/', file: 'index.html', strict: true, analytics: true },
	{ route: '/f/', file: 'f/index.html', strict: true, analytics: false },
	{ route: '/console', file: 'console.html', strict: true, analytics: true },
	{ route: '/demo', file: 'demo.html', strict: false }
];
let text = '\n# === webacp: security headers (scripts/headers.mjs) ===\n';
for (const page of pages) {
	if (!fs.existsSync(path.join(out, page.file))) throw new Error(`${page.file} was not built`);
	const csp = page.strict ? strict(inlineHashes(page.file), page.analytics) : common.join('; ');
	text += `${page.route}\n  Content-Security-Policy: ${csp}\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n`;
}
text += `/service-worker.js\n  Cache-Control: no-cache\n`;
fs.appendFileSync(path.join(out, '_headers'), text);
console.log(`security headers for ${pages.map((p) => p.route).join(' ')}`);
