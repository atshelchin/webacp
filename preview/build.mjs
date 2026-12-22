// Writes preview/dist: the files in preview/src, the pages that may frame them (config.js, read by the pages and
// the service worker), and the headers Cloudflare serves them with (_headers). The service worker (src/p/sw.js)
// is bundled with what it shares with webacp.dev's (web/src/lib/files/sw-core.ts) by esbuild, web's, into one
// classic script (it loads /config.js with importScripts): run `npm ci` in web/ first.
//   node build.mjs          for preview.webacp.dev: framed by https://webacp.dev only
//   node build.mjs --dev    for a local site (vite dev on 5280, wrangler dev on 5281)
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, 'dist');
const dev = process.argv.includes('--dev');
const parents = dev ? ['http://localhost:5280', 'http://127.0.0.1:5280', 'http://localhost:5281', 'http://127.0.0.1:5281'] : ['https://webacp.dev'];
const formaVersion = /FORMA_VERSION = '([^']+)'/.exec(
	fs.readFileSync(path.join(here, '../web/src/lib/demo/render/forma.ts'), 'utf8')
)[1];
const formaCdn = `https://cdn.jsdelivr.net/npm/forma-3d@${formaVersion}/`;

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(here, 'src'), dist, { recursive: true });
const esbuild = createRequire(path.join(here, '../web/package.json'))('esbuild');
await esbuild.build({
	entryPoints: [path.join(here, 'src/p/sw.js')],
	outfile: path.join(dist, 'p/sw.js'),
	allowOverwrite: true,
	bundle: true,
	format: 'iife',
	target: 'es2022',
	legalComments: 'none',
	logLevel: 'warning'
});
fs.writeFileSync(
	path.join(dist, 'config.js'),
	`// Written by preview/build.mjs: the pages that may frame this site's pages.\nself.WEBACP_PARENTS = ${JSON.stringify(parents)};\nself.WEBACP_FORMA_VERSION = ${JSON.stringify(formaVersion)};\n`
);

// /forma/* runs under `Content-Security-Policy: sandbox allow-scripts` (opaque origin),
// where `'self'` does not match any origin. Inline the host script with its SHA-256 hash
// so it runs on preview.webacp.dev, localhost --dev, and any self-hosted preview domain
// without loosening sandbox or using `'unsafe-inline'`.
const formaHostSrc = fs.readFileSync(path.join(here, 'src/forma/host.js'), 'utf8');
const formaInline = `\nself.WEBACP_PARENTS = ${JSON.stringify(parents)};\nself.WEBACP_FORMA_VERSION = ${JSON.stringify(formaVersion)};\n${formaHostSrc}`;
const formaHash = `sha256-${crypto.createHash('sha256').update(formaInline, 'utf8').digest('base64')}`;
fs.writeFileSync(
	path.join(dist, 'forma/index.html'),
	`<!doctype html>\n<meta charset="utf-8">\n<script>${formaInline}</script>\n`
);
fs.rmSync(path.join(dist, 'forma/host.js'), { force: true });

const ancestors = parents.join(' ');
const common = "object-src 'none'; base-uri 'none'";
const locked = `default-src 'none'; frame-ancestors 'none'; ${common}`;
// Each response must get exactly one Content-Security-Policy, so `/*` carries none (as in web/scripts/headers.mjs):
// browsers enforce every policy they get, and with a second one saying `frame-ancestors 'none'` webacp.dev could frame
// nothing here: no widget, no page, no 3D model.
const headers = `# Written by preview/build.mjs.
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer

/
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; ${common}

# The shell around a page from the person's computer: only its own script, frames from this site (the page itself,
# served by the service worker, script-free).
/p/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; worker-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors ${ancestors}; ${common}
  Cache-Control: no-cache

# A widget: an agent's HTML and JavaScript, in a frame sandboxed both by the embedder and by HTTP CSP
# (opaque origin: it reaches no page, no storage, no cookies). It may load libraries and run as it likes in there;
# only webacp.dev may frame it.
/w/*
  Content-Security-Policy: sandbox allow-scripts allow-forms; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; object-src 'none'; frame-ancestors ${ancestors}
  Cache-Control: no-cache

# Sandboxed Forma-3D runner: loads forma-3d JS/WASM from jsDelivr inside an opaque origin so no CDN code runs on webacp.dev.
/forma/*
  Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src '${formaHash}' ${formaCdn} 'wasm-unsafe-eval'; connect-src ${formaCdn}; frame-ancestors ${ancestors}; ${common}
  Cache-Control: no-cache

/config.js
  Content-Security-Policy: ${locked}
  Cache-Control: no-cache

/404
  Content-Security-Policy: ${locked}
`;
const withPolicy = [...headers.matchAll(/^(\/\S*)\n(?: .*\n)*? {2}Content-Security-Policy:/gm)].map((m) => m[1]);
for (const file of fs.readdirSync(dist, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())) {
	// As it is served: a page without its file name.
	const at = `/${path.relative(dist, path.join(file.parentPath, file.name)).split(path.sep).join('/')}`.replace(/(index)?\.html$/, '');
	const rules = withPolicy.filter((r) => (r.endsWith('*') ? at.startsWith(r.slice(0, -1)) : at === r));
	if (rules.length !== 1) throw new Error(`${at} gets ${rules.length} policies (${rules.join(' ') || 'none'}), not one`);
}
fs.writeFileSync(path.join(dist, '_headers'), headers);
console.log(`preview/dist for ${ancestors}`);
