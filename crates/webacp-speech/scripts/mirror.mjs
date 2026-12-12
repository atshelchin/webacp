#!/usr/bin/env node
// Copies the catalog's model files to webacp's own host (R2 bucket
// `webacp-models`, served at https://models.webacp.dev), so installs do not
// depend on Hugging Face (docs/DESIGN.md §18.6).
//
//   node crates/webacp-speech/scripts/mirror.mjs [model ...]     (default: all)
//
// For each file: download it from its `source`, check its sha256, split it
// into parts of at most 256 MiB when larger (wrangler uploads at most
// 300 MiB), and upload each object as `sha256/<hex>` (content-addressed:
// never changes, cached for a year). Each model's `licenses/<model>/LICENSE`
// and `NOTICE.md` go along as files of the model. catalog.json is rewritten
// with the parts and license entries; an index page lists every model with
// its source and license.
//
// Needs curl, and wrangler signed in to the account that owns the bucket
// (it runs `npx wrangler` in web/).

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CRATE = join(HERE, '..');
const WEB = join(CRATE, '..', '..', 'web');
const CATALOG = join(CRATE, 'catalog.json');
const BUCKET = 'webacp-models';
const PART = 256 * 1024 * 1024;
const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'webacp-models');
mkdirSync(CACHE, { recursive: true });

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const wanted = process.argv.slice(2);
const host = catalog.mirror;

async function sha256File(path, start = 0, end = undefined) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path, { start, end })) hash.update(chunk);
	return hash.digest('hex');
}

async function present(sha, size) {
	const res = await fetch(`${host}/sha256/${sha}`, { method: 'HEAD' });
	return res.ok && Number(res.headers.get('content-length')) === size;
}

function upload(path, sha) {
	execFileSync(
		'npx',
		['wrangler', 'r2', 'object', 'put', `${BUCKET}/sha256/${sha}`, '--file', path, '--remote',
			'--ct', 'application/octet-stream', '--cc', 'public, max-age=31536000, immutable'],
		{ cwd: WEB, stdio: ['ignore', 'ignore', 'inherit'] }
	);
}

function uploadText(key, body, type) {
	const tmp = join(CACHE, `upload-${key.replace(/\W/g, '_')}`);
	writeFileSync(tmp, body);
	execFileSync(
		'npx',
		['wrangler', 'r2', 'object', 'put', `${BUCKET}/${key}`, '--file', tmp, '--remote', '--ct', type,
			'--cc', 'public, max-age=300'],
		{ cwd: WEB, stdio: ['ignore', 'ignore', 'inherit'] }
	);
}

/** A file with no source to download from (data that came inside a package): put it in the cache by hand. */
function cached(file) {
	const path = join(CACHE, file.sha256);
	if (!existsSync(path)) throw new Error(`${file.path}: no source; put the file in ${path}`);
	return path;
}

async function fetchSource(file) {
	const path = join(CACHE, file.sha256);
	if (existsSync(path) && statSync(path).size === file.size && (await sha256File(path)) === file.sha256) return path;
	const partial = `${path}.part`;
	console.log(`  downloading ${file.source}`);
	execFileSync('curl', ['-fL', '--retry', '5', '--retry-all-errors', '-C', '-', '-o', partial, file.source], { stdio: ['ignore', 'ignore', 'inherit'] });
	const got = await sha256File(partial);
	if (got !== file.sha256) throw new Error(`${file.source}: sha256 ${got}, expected ${file.sha256}`);
	renameSync(partial, path);
	return path;
}

function slice(path, start, length) {
	const out = `${path}.${start}`;
	if (existsSync(out) && statSync(out).size === length) return out;
	const fd = openSync(path, 'r');
	const buf = Buffer.alloc(length);
	readSync(fd, buf, 0, length, start);
	closeSync(fd);
	writeFileSync(out, buf);
	return out;
}

async function mirrorFile(file) {
	if (file.size <= PART) {
		delete file.parts;
		if (await present(file.sha256, file.size)) return;
		const path = file.source ? await fetchSource(file) : (file.local ?? cached(file));
		console.log(`  uploading ${file.path}`);
		upload(path, file.sha256);
		return;
	}
	// Large: parts. Work them out from the source unless the catalog has them and they are all there.
	if (file.parts?.length) {
		let all = true;
		for (const p of file.parts) all &&= await present(p.sha256, p.size);
		if (all) return;
	}
	const path = await fetchSource(file);
	file.parts = [];
	for (let start = 0; start < file.size; start += PART) {
		const length = Math.min(PART, file.size - start);
		const piece = slice(path, start, length);
		const sha = await sha256File(piece);
		file.parts.push({ size: length, sha256: sha });
		if (!(await present(sha, length))) {
			console.log(`  uploading ${file.path} part ${file.parts.length}`);
			upload(piece, sha);
		}
	}
}

async function licenseFiles(id) {
	const out = [];
	for (const name of ['LICENSE', 'NOTICE.md']) {
		const local = join(CRATE, 'licenses', id, name);
		if (!existsSync(local)) throw new Error(`${id}: licenses/${id}/${name} is missing`);
		out.push({ path: name, size: statSync(local).size, sha256: await sha256File(local), local });
	}
	return out;
}

function escape(s) {
	return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function indexPage() {
	const rows = Object.entries(catalog.models)
		.map(([id, m]) => {
			const sources = [...new Set(m.files.filter((f) => f.source).map((f) => f.source.split('/resolve/')[0]))];
			const license = m.files.find((f) => f.path === 'LICENSE');
			const notice = m.files.find((f) => f.path === 'NOTICE.md');
			return `<tr><td><b>${escape(m.name)}</b><br><code>${escape(id)}</code></td><td>${escape(m.task === 'stt' ? 'speech recognition' : 'speech synthesis')}</td><td>${escape(m.langs.join(', '))}</td><td>${sources.map((s) => `<a href="${escape(s)}">${escape(s.replace('https://', ''))}</a>`).join('<br>')}</td><td>${escape(m.license)}<br>${license ? `<a href="/sha256/${license.sha256}">license text</a>` : ''} · ${notice ? `<a href="/sha256/${notice.sha256}">notice</a>` : ''}</td></tr>`;
		})
		.join('\n');
	return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>webacp speech models</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#222}td,th{border-bottom:1px solid #ddd;padding:.5rem;vertical-align:top;text-align:left}table{border-collapse:collapse}code{font-size:13px}</style>
<h1>webacp speech models</h1>
<p>Copies of third-party speech models that <a href="https://webacp.dev">webacp</a> installs on people's computers, so installs do not depend on other hosts. Each model belongs to its authors and is distributed under its own license, linked below and installed with the model. Files are unmodified copies of the sources listed, stored by their SHA-256; files larger than 256 MiB are stored in parts. The list of files and checksums is <code>crates/webacp-speech/catalog.json</code> in the webacp repository.</p>
<table><tr><th>Model</th><th>Task</th><th>Languages</th><th>Source</th><th>License</th></tr>
${rows}
</table>`;
}

for (const [id, model] of Object.entries(catalog.models)) {
	if (wanted.length && !wanted.includes(id)) continue;
	console.log(id);
	model.files = model.files.filter((f) => f.path !== 'LICENSE' && f.path !== 'NOTICE.md');
	const licenses = await licenseFiles(id);
	for (const f of [...model.files, ...licenses]) await mirrorFile(f);
	model.files.push(...licenses.map(({ local, ...f }) => f));
	writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n');
}
uploadText('index.html', indexPage(), 'text/html; charset=utf-8');
console.log(`done: ${host}/`);
