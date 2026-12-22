// The prerendered landing page and docs (site/): schema errors, escaping, and for every
// page of every example and fixture: CSP-clean markup, SEO tags, links that resolve,
// unique ids, heading order, images with alt and size; sitemap, robots, 404, contrast,
// determinism.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageSize } from '../site/assets.ts';
import { gzipSync } from 'node:zlib';
import { parsePlay, playScript } from '../site/play.ts';
import { type SiteFile, SiteError, renderSite, tokenCss, validateSite } from '../site/render.ts';
import { contentSecurityPolicy, withCsp } from '../src/app/csp.ts';
import { contrast, deriveTokens } from '../src/styles/theme.ts';

const ROOT = join(import.meta.dir, '..');
const EXAMPLES = ['language', 'memory', 'marketing'].map((n) => join(ROOT, 'examples', n));
const ORIGIN = 'https://example.com';
/** The problems of a play document as the page carries it, or null. */
const parsePlayText = (json: string) => {
	const r = parsePlay(json, 'page');
	return 'errors' in r ? r.errors : null;
};
/** The same rule as build.ts. */
const RESERVED = /^(?:app|vendor|widget)(?:\/|$)|^widget\.html$|^\.well-known\/sub3\.json$|^_headers$/;

const tmp = mkdtempSync(join(tmpdir(), 'genui-site-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A throwaway app directory: app.json (+ files). */
function app(files: Record<string, string | Uint8Array> = {}, brand: Record<string, string> = {}): string {
	const dir = join(tmp, `app-${++n}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'app.json'), JSON.stringify({ id: `test-${n}`, brand: { name: 'Test App', logo: './logo.svg', primaryColor: '#0F766E', ...brand } }));
	writeFileSync(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0F766E"/></svg>');
	for (const [path, body] of Object.entries(files)) {
		mkdirSync(join(dir, path, '..'), { recursive: true });
		writeFileSync(join(dir, path), body);
	}
	return dir;
}

const text = (f: SiteFile) => (typeof f.body === 'string' ? f.body : new TextDecoder().decode(f.body));
const byPath = (files: SiteFile[]) => new Map(files.map((f) => [f.path, f]));
/** "/zh/docs/x/#a" → "zh/docs/x/index.html". */
const fileFor = (href: string) => {
	const path = decodeURI(/^[^?#]*/.exec(href)![0]);
	return path.endsWith('/') ? `${path.slice(1)}index.html` : path.slice(1);
};
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const unescape = (s: string) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** Every problem of a rendered site, as readable lines (empty = fine). */
function audit(files: SiteFile[], origin = ORIGIN): string[] {
	const problems: string[] = [];
	const map = byPath(files);
	const pages = files.filter((f) => f.path.endsWith('.html'));
	const idsOf = new Map<string, Set<string>>();
	for (const f of pages) idsOf.set(f.path, new Set([...text(f).matchAll(/\sid="([^"]*)"/g)].map((m) => m[1])));
	const urlOf = (path: string) => `/${path.replace(/index\.html$/, '')}`;

	for (const f of files) {
		if (!f.path || f.path.startsWith('/') || f.path.split('/').some((s) => s === '..' || s === '.' || !s)) problems.push(`${f.path}: bad path`);
		if (RESERVED.test(f.path)) problems.push(`${f.path}: reserved path`);
	}
	for (const f of pages) {
		const p = f.path;
		const html = text(f);
		const err = (m: string) => problems.push(`${p}: ${m}`);
		if (!html.startsWith('<!doctype html>\n<html lang="')) err('does not start with doctype + <html lang>');
		const lang = /<html lang="([^"]+)"/.exec(html)?.[1];
		if (lang !== 'en' && lang !== 'zh-Hans') err(`lang ${lang}`);
		if (!/^<!doctype html>\n<html[^>]*>\n<head>\n<meta charset="utf-8" \/>/.test(html)) err('<meta charset> is not the first thing in <head>');
		try {
			withCsp(html, contentSecurityPolicy('site'));
		} catch (e) {
			err(`CSP injection: ${(e as Error).message}`);
		}
		// Tags with their (quoted, escaped) attribute values emptied: only attribute names remain.
		const tags = [...html.matchAll(/<[a-z][^>]*>/gi)].map((m) => m[0].replace(/="[^"]*"/g, '=""'));
		if (tags.some((t) => /\sstyle=/i.test(t))) err('has a style="" attribute');
		if (/<style[\s>]/i.test(html)) err('has an inline <style>');
		if (tags.some((t) => /\son[a-z]+=/i.test(t))) err('has an inline event handler');
		if (tags.some((t) => /=[^"]/.test(t.replace(/^<[a-z][\w-]*/i, '').replace(/\s+\/?>$/, '')))) err('has an unquoted attribute');
		for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
			// The live card (play.ts): one module script of this site, and its document in a data block.
			if (/^ type="module" src="\/assets\/play-[0-9a-f]{10}\.js"$/.test(m[1]) && !m[2] && html.includes('class="play"')) continue;
			if (m[1] === ' type="application/json"' && html.includes('class="play"')) {
				if (parsePlayText(m[2])) err('the play document in the page is not valid');
				continue;
			}
			if (m[1] !== ' type="application/ld+json"') err(`non-JSON-LD script ${m[1]}`);
			else {
				try {
					const data = JSON.parse(m[2]);
					if (data['@context'] !== 'https://schema.org') err('JSON-LD without schema.org context');
				} catch {
					err('JSON-LD does not parse');
				}
			}
		}
		const h1 = html.match(/<h1[\s>]/g)?.length ?? 0;
		if (h1 !== 1) err(`${h1} <h1> elements`);
		let last = 0;
		for (const m of html.matchAll(/<h([1-6])[\s>]/g)) {
			const level = Number(m[1]);
			if (level > last + 1) err(`heading jumps from h${last} to h${level}`);
			last = level;
		}
		const ids = [...html.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]);
		const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
		if (dup.length) err(`duplicate ids ${dup.join(', ')}`);
		for (const m of html.matchAll(/<img\b[^>]*>/g)) {
			if (attr(m[0], 'alt') === undefined) err(`img without alt: ${m[0]}`);
			if (!attr(m[0], 'width') || !attr(m[0], 'height')) err(`img without size: ${m[0]}`);
		}
		for (const m of html.matchAll(/<source\b[^>]*>/g)) if (!attr(m[0], 'width') || !attr(m[0], 'height')) err(`source without size: ${m[0]}`);
		const title = /<title>([^<]*)<\/title>/.exec(html)?.[1];
		const description = attr(/<meta name="description"[^>]*>/.exec(html)?.[0] ?? '', 'content');
		if (!title || unescape(title).length > 75) err(`title length: ${title}`);
		if (!description || unescape(description).length < 20 || unescape(description).length > 200) err(`description length: ${description}`);

		// Links and assets.
		for (const m of html.matchAll(/\s(href|src|srcset)="([^"]*)"/g)) {
			const v = unescape(m[2]);
			if (/^javascript:/i.test(v)) err(`javascript: URL ${v}`);
			if (v.startsWith('#')) {
				if (!idsOf.get(p)!.has(decodeURIComponent(v.slice(1)))) err(`anchor ${v} has no target`);
				continue;
			}
			if (!v.startsWith('/')) {
				if (!/^(?:https:|mailto:)/.test(v)) err(`unexpected URL ${v}`);
				continue;
			}
			if (v.startsWith(`/app/`)) continue; // the build's chat app
			const target = fileFor(v);
			if (!map.has(target)) err(`link ${v} → ${target} is not emitted`);
			const hash = /#(.+)$/.exec(v)?.[1];
			if (hash && idsOf.has(target) && !idsOf.get(target)!.has(decodeURIComponent(hash))) err(`link ${v}: no id "${hash}" there`);
		}
		for (const m of html.matchAll(/<a\b[^>]*href="https:[^"]*"[^>]*>/g)) if (!/rel="noopener noreferrer"/.test(m[0])) err(`external link without rel: ${m[0]}`);

		// SEO.
		const indexable = !/<meta name="robots" content="noindex"/.test(html);
		const canonical = attr(/<link rel="canonical"[^>]*>/.exec(html)?.[0] ?? '', 'href');
		const url = urlOf(p);
		if (indexable) {
			if (canonical !== (origin ? origin + url : url)) err(`canonical ${canonical}, expected ${origin + url}`);
			const alts = new Map([...html.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)" \/>/g)].map((m) => [m[1], m[2]]));
			if (alts.size) {
				if (!alts.has('x-default')) err('hreflang without x-default');
				if (![...alts].some(([k, v]) => k !== 'x-default' && v === canonical)) err('hreflang set does not include the page itself');
				for (const [k, v] of alts) {
					if (k === 'x-default') continue;
					const other = map.get(fileFor(v.slice(origin.length)));
					if (!other) {
						err(`hreflang ${k} → ${v} is not emitted`);
						continue;
					}
					const back = new Map([...text(other).matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)" \/>/g)].map((m) => [m[1], m[2]]));
					if (JSON.stringify([...back].sort()) !== JSON.stringify([...alts].sort())) err(`hreflang set differs on ${v}`);
				}
			}
			for (const prop of ['og:title', 'og:description', 'og:type', 'og:locale']) if (!html.includes(`<meta property="${prop}"`)) err(`missing ${prop}`);
			if (origin && !html.includes('<meta property="og:url"')) err('missing og:url');
			const image = attr(/<meta property="og:image" [^>]*>/.exec(html)?.[0] ?? '', 'content');
			if (image && !image.startsWith(`${origin}/`)) err(`og:image not absolute: ${image}`);
			if (image && !map.has(image.slice(origin.length + 1))) err(`og:image ${image} not emitted`);
		} else if (canonical) err('noindex page with a canonical');
	}
	return problems;
}

const renders = new Map<string, SiteFile[]>();
async function site(dir: string, origin: string = ORIGIN): Promise<SiteFile[]> {
	const key = `${dir}|${origin}`;
	if (!renders.has(key)) renders.set(key, await renderSite(dir, { origin }));
	return renders.get(key)!;
}

async function errorsOf(dir: string): Promise<string[]> {
	try {
		await renderSite(dir);
	} catch (e) {
		if (e instanceof SiteError) return e.errors;
		throw e;
	}
	throw new Error('expected a SiteError');
}

// ---- Fixtures ----------------------------------------------------------------------

const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const SVG = (w: number, h: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#888"/></svg>`;

/** Every section type, pricing included (the examples have no real pricing data). */
const FULL = {
	languages: ['en', 'zh'],
	nav: [
		{ label: { en: 'Pricing', zh: '价格' }, href: '/#pricing' },
		{ label: { en: 'Docs', zh: '文档' }, href: '/docs/' },
	],
	seo: { title: { en: 'Test App: every section', zh: 'Test App：所有区块' }, description: { en: 'A fixture that renders every section type of the site package.', zh: '一个渲染站点包全部区块类型的测试夹具，用于检查输出。' }, image: './og.png' },
	sections: [
		{ type: 'hero', eyebrow: 'New', title: { en: 'Hello', zh: '你好' }, subtitle: { en: 'Sub', zh: '副标题' }, primary: { label: 'Go', href: '/app/' }, secondary: { label: 'Docs', href: '/docs/' }, image: './hero.svg', imageAlt: 'A picture' },
		{ type: 'logos', title: 'Used by', items: [{ name: 'Acme', image: './acme.svg' }] },
		{ type: 'features', title: 'Features', items: [{ icon: 'sparkles', title: 'One', text: 'Two' }, { icon: 'arrow-big-up', title: 'Three', text: 'Four' }] },
		{ type: 'steps', title: 'Steps', items: [{ title: 'A', text: 'a' }, { title: 'B', text: 'b' }, { title: 'C', text: 'c' }] },
		{ type: 'showcase', title: 'Showcase', items: [{ image: './shot.png', alt: 'Shot', title: 'S', text: 's' }] },
		{ type: 'quote', text: 'Great.', author: 'Ada', role: 'Engineer' },
		{
			type: 'pricing',
			id: 'pricing',
			title: 'Pricing',
			note: 'Prices in USD.',
			plans: [
				{ name: 'Free', price: '$0', features: ['One'], cta: { label: 'Start', href: '/app/' } },
				{ name: 'Pro', price: '$9', period: { en: '/ month', zh: '/ 月' }, description: 'For pros', features: ['All', 'More'], cta: { label: 'Buy', href: 'https://pay.example.com/' }, featured: true },
			],
		},
		{ type: 'faq', title: 'FAQ', items: [{ q: 'Why?', a: 'Because, see [docs](/docs/intro/) and `code`.' }] },
		{ type: 'cta', title: 'Ready?', text: 'Go now.', primary: { label: 'Go', href: '/app/' }, secondary: { label: 'Mail', href: 'mailto:hi@example.com' } },
		{ type: 'prose', markdown: { en: './about.en.md', zh: '## 关于\n\n直接写的 Markdown。' } },
	],
	footer: { text: 'Footer', links: [{ label: 'GitHub', href: 'https://github.com/' }, { label: 'FAQ', href: '/#faq' }] },
};
const DOC_EN = `---
title: Introduction
description: The first page of the fixture docs, with every Markdown feature.
order: 1
---

# Overview

Text with **bold**, a [sibling](./second.md#details), a [site link](/docs/), an [external one](https://example.org/x) and <b>raw html</b>.

## Code

\`\`\`ts
const x: number = 1;
\`\`\`

## Table

| Left | Center | Right |
| :--- | :-: | --: |
| a | b | c |

## Tasks

- [x] done
- [ ] open

## Math

Inline $a^2+b^2=c^2$ and

$$
\\frac{1}{2}
$$

![A diagram](./diagram.svg)

## Overview
`;
const DOC_EN2 = `---
title: Second
order: 2
---

The second page has no description, so its first paragraph is used instead.

## Details

More.
`;
const DOC_ZH = `---
title: 介绍
description: 测试文档的第一页，用来检查中文页面与英文页面的对应关系。
---

## 概览

中文内容。
`;

function fullApp(extra: Record<string, string | Uint8Array> = {}) {
	return app({
		'site.json': JSON.stringify(FULL),
		'og.png': PNG_1x1,
		'hero.svg': SVG(1200, 760),
		'acme.svg': SVG(120, 32),
		'shot.png': PNG_1x1,
		'about.en.md': '# About\n\nWritten in a file.',
		'docs/en/intro.md': DOC_EN,
		'docs/en/second.md': DOC_EN2,
		'docs/en/diagram.svg': SVG(400, 200),
		'docs/zh/intro.md': DOC_ZH,
		...extra,
	});
}

// ---- Tests --------------------------------------------------------------------------

describe('site.json schema', () => {
	const base = { seo: { title: 'T', description: 'D' }, sections: [{ type: 'cta', title: 'X', primary: { label: 'Go', href: '/app/' } }] };
	const errors = (raw: unknown) => {
		const r = validateSite(raw);
		return r.ok ? [] : r.errors;
	};

	test('a minimal site is valid; a plain string is used for every language', () => {
		const r = validateSite(base);
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.value.seo.title).toEqual({ en: 'T', zh: 'T' });
	});

	test('errors name the field', () => {
		expect(errors('x')).toEqual(['must be a JSON object']);
		expect(errors({ ...base, colour: 1 })).toContainEqual(expect.stringContaining('top level: unknown field "colour"'));
		expect(errors({ ...base, languages: ['en', 'fr'] })).toContainEqual(expect.stringContaining('languages:'));
		expect(errors({ ...base, seo: { title: { en: 'T' }, description: 'D' } })).toContainEqual('seo.title: missing "zh" (give one value per language, or a plain string for all)');
		expect(errors({ ...base, seo: { title: 'x'.repeat(71), description: 'D' } })).toContainEqual('seo.title: is too long (71 characters, at most 70)');
		expect(errors({ ...base, seo: { title: 'T', description: 'D', image: './og.svg' } })).toContainEqual(expect.stringContaining('seo.image: must be a .png or .jpg'));
		expect(errors({ ...base, sections: [] })).toContainEqual(expect.stringContaining('sections: must have 1–30 entries'));
		expect(errors({ ...base, sections: [{ type: 'banner' }] })).toContainEqual(expect.stringContaining('sections[0].type: must be one of "hero"'));
		expect(errors({ ...base, sections: [...base.sections, { type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/app/' } }] })).toContainEqual('sections[1].type: the hero must be the first section');
		expect(errors({ ...base, sections: [{ type: 'features', title: 'F', items: [{ icon: 'shield-chek', title: 'a', text: 'b' }] }] })).toContainEqual(
			'sections[0].items[0].icon: unknown Lucide icon "shield-chek" (did you mean "shield-check"?); names are listed at https://lucide.dev/icons',
		);
		expect(errors({ ...base, sections: [{ type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/app/' }, image: './h.svg' }] })).toContainEqual(expect.stringContaining('sections[0].imageAlt: is required'));
		expect(errors({ ...base, sections: [{ type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/app/' }, imagePhone: './p.svg' }] })).toContainEqual('sections[0].imagePhone: needs "image" too (the phone picture is a variant of it)');
		expect(errors({ ...base, sections: [{ type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/app/' }, image: './h.svg', imageAlt: 'x', imagePhone: './p.txt' }] })).toContainEqual(expect.stringContaining('sections[0].imagePhone: must be an image file'));
		expect(errors({ ...base, sections: [{ type: 'showcase', title: 'S', items: [{ image: '../secret.png', alt: 'a', title: 't', text: 'x' }] }] })).toContainEqual(expect.stringContaining('sections[0].items[0].image: must be an image file'));
		expect(errors({ ...base, sections: [{ type: 'faq', id: 'main', title: 'F', items: [{ q: 'a', a: 'b' }] }] })).toContainEqual(expect.stringContaining('sections[0].id:'));
		const plan = { name: 'P', price: '$1', cta: { label: 'Buy', href: '/app/' }, featured: true };
		expect(errors({ ...base, sections: [{ type: 'pricing', title: 'P', plans: [plan, plan] }] })).toContainEqual('sections[0].plans: at most one plan can be "featured"');
	});

	test('links: https, mailto:, site paths and anchors only', () => {
		for (const href of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'http://example.com', '//evil.com/x', 'data:text/html,x', 'docs/', '/a/../b', 'https://user:pw@x.com/']) {
			expect(errors({ ...base, cta: { label: 'x', href } })).toContainEqual(expect.stringContaining('cta.href: must be an https:// URL'));
		}
		for (const href of ['https://example.com/a?b#c', 'mailto:a@b.co', '/docs/', '/#faq', '#faq']) expect(errors({ ...base, cta: { label: 'x', href } })).toEqual([]);
	});

	test('render-time errors name the file and field', async () => {
		const missing = app({ 'site.json': JSON.stringify({ ...base, sections: [{ type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/nowhere/' }, image: './nope.png', imageAlt: 'x' }] }) });
		const errs = await errorsOf(missing);
		expect(errs).toContainEqual('site.json: sections[0].primary.href: "/nowhere/" is not a page of this site');
		expect(errs).toContainEqual('hero.image: file "./nope.png" not found');
		const badDocs = app({
			'site.json': JSON.stringify(base),
			'docs/en/a.md': '---\ndescription: no title\ncolour: red\n---\n\n[x](./missing.md) ![y](https://cdn.example.com/y.png)\n',
			'docs/fr/b.md': '---\ntitle: B\n---\n',
		});
		const docErrs = await errorsOf(badDocs);
		expect(docErrs).toContainEqual('docs/en/a.md: unknown front matter key "colour" (expected title, description, order, slug)');
		expect(docErrs).toContainEqual('docs/en/a.md: front matter needs a title');
		expect(docErrs).toContainEqual(expect.stringContaining('docs/en/a.md: link "./missing.md" does not lead to a page'));
		expect(docErrs).toContainEqual(expect.stringContaining('docs/en/a.md: image "https://cdn.example.com/y.png": only images beside the page'));
		await expect(renderSite(app({ 'site.json': '{ nope' }))).rejects.toThrow('site.json is not valid JSON');
		await expect(renderSite(EXAMPLES[0], { origin: 'https://example.com/path' })).rejects.toThrow('--origin');
	});
});

test('the audit itself catches violations', () => {
	const page = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8" />\n<title>x</title>\n<style>p{}</style><script>alert(1)</script>\n</head>\n<body><h2 id="a">A</h2><h4 id="a">B</h4><p style="color:red" onclick="x()">t</p><a href="/missing/">m</a><a href="#nope">n</a><img src="/i.png"></body></html>`;
	const problems = audit([{ path: 'index.html', body: page }]).join('\n');
	for (const m of ['inline <style>', 'non-JSON-LD script', '0 <h1>', 'heading jumps from h2 to h4', 'duplicate ids a', 'style="" attribute', 'event handler', 'link /missing/', 'anchor #nope', 'img without alt', 'description length', 'canonical']) {
		expect(problems).toContain(m);
	}
});

describe('every example', () => {
	for (const dir of EXAMPLES) {
		const name = dir.split('/').pop();
		test(`${name}: every page passes the audit`, async () => {
			expect(audit(await site(dir)).join('\n')).toBe('');
		});
	}

	test('language: the URL map, docs in both languages, paired by file name', async () => {
		const paths = (await site(EXAMPLES[0])).map((f) => f.path);
		for (const p of ['index.html', 'zh/index.html', 'docs/index.html', 'zh/docs/index.html', 'docs/getting-started/index.html', 'zh/docs/privacy-security/index.html', '404.html', 'zh/404.html', 'sitemap.xml', 'robots.txt']) {
			expect(paths).toContain(p);
		}
		// The site's own styles, and the live card's styles and script.
		expect(paths.filter((p) => p.endsWith('.css')).map((p) => p.replace(/-[0-9a-f]{10}/, ''))).toEqual(['assets/play.css', 'assets/site.css']);
		expect(paths.filter((p) => p.endsWith('.js')).map((p) => p.replace(/-[0-9a-f]{10}/, ''))).toEqual(['assets/play.js']);
		expect((await site(fullApp())).some((f) => f.path.endsWith('.js'))).toBe(false); // no card, no script
	});

	test('all content is in the markup (no client JS needed)', async () => {
		const files = byPath(await site(EXAMPLES[0]));
		const en = text(files.get('index.html')!);
		expect(en).toContain('Order a coffee in German.');
		expect(en).toContain('each computer has one free week and then needs a membership');
		// The card too: its words are there before (and without) the script.
		const outline = /<div class="play-static">([\s\S]*?)<\/div>/.exec(en)![1];
		expect(outline).toContain('You are at the counter. Fill the two gaps.');
		expect(outline).toContain('ein · eine · einen');
		expect(outline).not.toContain('That is what people say'); // what is hidden at first is not told
		const doc = text(files.get('zh/docs/how-it-works/index.html')!);
		expect(doc).toContain('<h1>工作原理</h1>');
		expect(doc).toContain('<math');
		expect(doc).toContain('class="hljs-attr"');
	});

	test('JSON-LD: WebSite, Organization, WebApplication and FAQPage on the landing; BreadcrumbList and TechArticle on docs', async () => {
		const files = byPath(await site(EXAMPLES[0]));
		const ld = (p: string) => JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(text(files.get(p)!))![1]);
		const types = (p: string) => ld(p)['@graph'].map((x: { '@type': string }) => x['@type']);
		expect(types('index.html')).toEqual(['WebSite', 'Organization', 'WebApplication', 'FAQPage']);
		expect(ld('zh/index.html')['@graph'][3].mainEntity[0].name).toBe('可以学哪些语言？');
		expect(types('docs/how-it-works/index.html')).toEqual(['BreadcrumbList', 'TechArticle']);
		expect(ld('docs/how-it-works/index.html')['@graph'][0].itemListElement[2].item).toBe('https://example.com/docs/how-it-works/');
	});

	test('brand colors keep text readable (≥ 4.5:1) in both schemes', async () => {
		for (const dir of EXAMPLES) {
			const brand = (await Bun.file(join(dir, 'app.json')).json()).brand;
			for (const scheme of ['light', 'dark'] as const) {
				const t = deriveTokens(brand, scheme);
				expect(contrast(t['--color-primary'], t['--color-primary-foreground'])).toBeGreaterThanOrEqual(4.5);
				for (const bg of [t['--color-background'], t['--color-surface']]) {
					expect(contrast(t['--color-link'], bg)).toBeGreaterThanOrEqual(4.5);
					expect(contrast(t['--color-muted'], bg)).toBeGreaterThanOrEqual(4.5);
					expect(contrast(t['--color-foreground'], bg)).toBeGreaterThanOrEqual(4.5);
				}
			}
		}
	});

	test('code highlighting colors are readable on the code background', async () => {
		const css = await Bun.file(join(ROOT, 'site', 'site.css')).text();
		const block = (s: string) => Object.fromEntries([...s.matchAll(/(--hl-[\w-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
		const light = block(css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)')));
		const dark = block(css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('/* ---- Base')));
		// --code-bg mixes background and surface; check against both ends.
		for (const [tokens, bgs] of [
			[light, ['#f7f7f8', '#ffffff']],
			[dark, ['#0e0e10', '#18181b']],
		] as const) {
			expect(Object.keys(tokens)).toHaveLength(6);
			for (const c of Object.values(tokens)) for (const bg of bgs) expect(contrast(c, bg)).toBeGreaterThanOrEqual(4.5);
		}
	});

	test('the stylesheet carries the brand tokens and the runtime tokens, and no :is()', async () => {
		const files = await site(EXAMPLES[2]);
		const css = text(files.find((f) => /\/site-\w+\.css$/.test(f.path))!);
		const brand = (await Bun.file(join(EXAMPLES[2], 'app.json')).json()).brand;
		expect(css).toContain(`--color-primary:${deriveTokens(brand, 'light')['--color-primary']}`);
		expect(css).toContain(`--color-primary:${deriveTokens(brand, 'dark')['--color-primary']}`);
		expect(css).toMatch(/--radius:12px/);
		expect(css).toMatch(/--font-family:system-ui/);
		expect(css).not.toContain(':is(');
		expect(css).not.toContain('@font-face');
		expect(tokenCss({ brand })).toContain('@media (prefers-color-scheme:dark)');
	});
});

describe('phones', () => {
	test('a phone picture for the hero is swapped in by <picture>', async () => {
		const hero = { type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/app/' }, image: './hero.svg', imagePhone: './hero-phone.svg', imageAlt: 'x' };
		const files = byPath(await site(app({ 'site.json': JSON.stringify({ seo: { title: 'T', description: 'D, long enough to describe it.' }, sections: [hero] }), 'hero.svg': SVG(1200, 760), 'hero-phone.svg': SVG(390, 700) })));
		for (const page of ['index.html', 'zh/index.html']) {
			expect(text(files.get(page)!)).toMatch(/<picture><source media="\(max-width: 600px\)" srcset="\/assets\/hero-phone-[^"]+\.svg" width="390" height="700" \/><img src="\/assets\/hero-[^"]+" [^>]*fetchpriority="high"[^>]*\/><\/picture>/);
		}
	});

	test('the examples open with something to use, before the way in: that is the order on a phone', async () => {
		for (const dir of EXAMPLES) {
			const files = byPath(await site(dir));
			for (const page of ['index.html', 'zh/index.html']) {
				const html = text(files.get(page)!);
				const at = ['<h1', 'class="play"', 'class="hero-start"', 'class="play-note"'].map((s) => html.indexOf(s));
				expect(at.every((i) => i > 0)).toBe(true);
				expect(at[0]).toBeLessThan(at[1]);
				expect(at[1]).toBeLessThan(at[2]);
			}
		}
	});

	test('without imagePhone the hero is a plain <img>', async () => {
		const html = text(byPath(await site(fullApp())).get('index.html')!);
		expect(html).not.toContain('<picture>');
	});

	test('CJK headings never strand a closing punctuation mark', async () => {
		const css = await Bun.file(join(ROOT, 'site', 'site.css')).text();
		const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
		// keep-all turns a spaceless CJK sentence into one run, and an "anywhere" overflow break then splits it before "？".
		for (const r of rules) expect(/word-break:\s*keep-all/.test(r.body) && /overflow-wrap:\s*anywhere/.test(r.body) ? r.sel : '').toBe('');
		const cjk = rules.find((r) => r.sel.includes(':lang(zh) h2'));
		expect(cjk?.body).toMatch(/line-break:\s*strict/);
		expect(cjk?.sel).toContain(':lang(zh) h1');
		expect(rules.find((r) => r.sel === 'h1, h2, h3')?.body).toMatch(/text-wrap:\s*balance/);
	});
});

describe('sitemap, robots, 404', () => {
	test('the sitemap lists every indexable page with alternates, and nothing under /app/', async () => {
		const files = await site(EXAMPLES[0]);
		const sitemap = text(byPath(files).get('sitemap.xml')!);
		const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
		const indexable = files.filter((f) => f.path.endsWith('index.html') && !/noindex/.test(text(f))).map((f) => `${ORIGIN}/${f.path.replace(/index\.html$/, '')}`);
		expect(locs.sort()).toEqual(indexable.sort());
		expect(locs).toHaveLength(10);
		expect(sitemap).not.toContain('/app/');
		expect(sitemap).not.toContain('404');
		expect(sitemap).toContain('<xhtml:link rel="alternate" hreflang="zh-Hans" href="https://example.com/zh/docs/getting-started/"/>');
		expect(sitemap).toMatch(/<lastmod>\d{4}-\d\d-\d\d<\/lastmod>/);
	});

	test('robots.txt allows the site, keeps crawlers out of /app/, names the sitemap', async () => {
		const robots = text(byPath(await site(EXAMPLES[0])).get('robots.txt')!);
		expect(robots).toBe('User-agent: *\nAllow: /\nDisallow: /app/\n\nSitemap: https://example.com/sitemap.xml\n');
	});

	test('404 pages: one per language, noindex, absolute asset URLs, a way back', async () => {
		const files = byPath(await site(EXAMPLES[0]));
		for (const [p, h1, home] of [
			['404.html', 'Page not found', '/'],
			['zh/404.html', '找不到这个页面', '/zh/'],
		]) {
			const html = text(files.get(p)!);
			expect(html).toContain('<meta name="robots" content="noindex" />');
			expect(html).toContain(`<h1>${h1}</h1>`);
			expect(html).toContain(`<a class="button" href="${home}">`);
			expect(html).not.toMatch(/\s(?:href|src)="(?!\/|#|https:|mailto:)/);
		}
	});

	test('without an origin: root-relative canonical URLs, no sitemap, no og:image', async () => {
		const files = await site(EXAMPLES[0], '');
		expect(audit(files, '').join('\n')).toBe('');
		const paths = files.map((f) => f.path);
		expect(paths).not.toContain('sitemap.xml');
		const html = text(byPath(files).get('index.html')!);
		expect(html).toContain('<link rel="canonical" href="/" />');
		expect(html).not.toContain('og:image');
		expect(text(byPath(files).get('robots.txt')!)).not.toContain('Sitemap');
	});
});

describe('fixture with every section type', () => {
	test('renders every block and passes the audit', async () => {
		const files = await site(fullApp());
		expect(audit(files).join('\n')).toBe('');
		const html = text(byPath(files).get('index.html')!);
		for (const cls of ['class="hero"', 'class="logo-row"', 'class="facts"', 'class="steps"', 'class="showcase"', 'class="quote"', 'class="plans"', 'data-featured="true"', 'class="faq-item"', 'class="closing"', 'prose-section']) {
			expect(html).toContain(cls);
		}
		expect(html).toContain('fetchpriority="high"');
		expect(html).toMatch(/<img src="\/assets\/hero-[0-9a-f]{10}\.svg" alt="A picture" width="1200" height="760" fetchpriority="high"/);
		expect(html).toMatch(/<img src="\/assets\/shot-[0-9a-f]{10}\.png" alt="Shot" width="1" height="1" loading="lazy" decoding="async"/);
		expect(html).toContain('<a class="button" href="https://pay.example.com/" rel="noopener noreferrer">');
		expect(html).toContain('<h2 id="about"><a href="#about" class="anchor">About</a></h2>');
		const zh = text(byPath(files).get('zh/index.html')!);
		expect(zh).toContain('href="/zh/docs/intro/"'); // FAQ link localized
		expect(zh).toContain('<a class="button button-secondary" href="/zh/docs/">');
		expect(zh).toContain('<span class="price-period">/ 月</span>');
	});

	test('Markdown: anchors, highlighting, tables, tasks, math, images, links', async () => {
		const files = byPath(await site(fullApp()));
		const doc = text(files.get('docs/intro/index.html')!);
		// "# Overview" in the body becomes an h2 (the title is the h1); repeated headings get unique ids.
		expect(doc).toContain('<h2 id="overview"><a href="#overview" class="anchor">Overview</a></h2>');
		expect(doc).toContain('<h3 id="overview-2">'); // "## Overview" → h3 (everything shifts one level)
		expect(doc).toContain('<span class="hljs-keyword">const</span>');
		expect(doc).toContain('<div class="code-label">TypeScript</div>');
		expect(doc).toContain('<th class="align-left">Left</th>');
		expect(doc).toContain('<td class="align-right">c</td>');
		expect(doc).toContain('<ul class="tasks">');
		expect(doc).toContain('<span class="task-box" data-done="true" aria-hidden="true"></span>');
		expect(doc).toMatch(/<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML"/);
		expect(doc).toContain('display="block"');
		expect(doc).toMatch(/<img src="\/assets\/diagram-[0-9a-f]{10}\.svg" alt="A diagram" width="400" height="200" loading="lazy" decoding="async" \/>/);
		expect(doc).toContain('<a href="/docs/second/#details">sibling</a>');
		expect(doc).toContain('<a href="https://example.org/x" rel="noopener noreferrer">external one</a>');
		expect(doc).toContain('&lt;b&gt;raw html&lt;/b&gt;');
		expect(doc).toContain('<a href="#overview">Overview</a>'); // on-page TOC
		expect(doc).toContain('rel="next"');
		// A page only in English has no hreflang set; the paired one has both languages.
		expect(text(files.get('docs/second/index.html')!)).not.toContain('hreflang="zh-Hans" href');
		expect(text(files.get('docs/second/index.html')!)).toContain('<meta name="description" content="The second page has no description, so its first paragraph is used instead." />');
		expect(doc).toContain('<link rel="alternate" hreflang="zh-Hans" href="https://example.com/zh/docs/intro/" />');
		// The Chinese docs nav lists only the Chinese page.
		const zh = text(files.get('zh/docs/intro/index.html')!);
		expect(zh).not.toContain('/zh/docs/second/');
	});

	test('hostile content is escaped or dropped', async () => {
		const evil = '<script>alert(1)</script>"><img src=x onerror=alert(1)>';
		const dir = fullApp({
			'site.json': JSON.stringify({
				...FULL,
				seo: { ...FULL.seo, title: { en: `${evil}`.slice(0, 70), zh: '标题' } },
				sections: [
					{ ...FULL.sections[0], title: evil, subtitle: '" onload="alert(1)', imageAlt: '"onload=alert(1)' },
					...FULL.sections.slice(1, 7),
					{ type: 'faq', title: 'FAQ', items: [{ q: evil, a: `[click](javascript:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=) [http](http://insecure.example.com) ${evil} ![x](javascript:alert(1))` }] },
					...FULL.sections.slice(8),
				],
			}),
			'docs/en/second.md': `---\ntitle: "</title><script>alert(1)</script>"\ndescription: "\\"><script>alert(1)</script>"\n---\n\n${evil}\n\n## Details\n\n[a](javascript:alert(1)) [b](vbscript:x) <a href="javascript:alert(1)">c</a>\n\n\`\`\`html\n${evil}\n\`\`\`\n`,
		});
		const files = await site(dir);
		expect(audit(files).join('\n')).toBe('');
		for (const f of files.filter((f) => f.path.endsWith('.html'))) {
			const html = text(f);
			expect(html).not.toContain('<script>alert');
			expect(html).not.toContain('<img src=x');
			expect(html).not.toMatch(/href="(?:javascript|data|vbscript):/i);
		}
		const home = text(byPath(files).get('index.html')!);
		expect(home).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
		expect(home).not.toContain('href="http://insecure');
		expect(home).toContain('\\u003cscript\\u003e'); // JSON-LD cannot close its <script>
		expect(text(byPath(files).get('docs/second/index.html')!)).toContain('<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt; · Test App</title>');
	});

	test('the same input gives byte-identical output', async () => {
		const dir = fullApp();
		const a = await renderSite(dir, { origin: ORIGIN });
		const b = await renderSite(dir, { origin: ORIGIN });
		expect(b.map((f) => f.path)).toEqual(a.map((f) => f.path));
		for (let i = 0; i < a.length; i++) expect(Buffer.compare(Buffer.from(a[i].body), Buffer.from(b[i].body))).toBe(0);
		const c = await renderSite(EXAMPLES[0], { origin: ORIGIN });
		expect(c.map(text)).toEqual((await renderSite(EXAMPLES[0], { origin: ORIGIN })).map(text));
	});

	test('one language only: served at "/", no language switch, no hreflang', async () => {
		const files = await site(app({ 'site.json': JSON.stringify({ languages: ['zh'], seo: { title: '只有中文', description: '这个站点只有中文版本，用来检查单语言的情况。' }, sections: [{ type: 'hero', title: '你好', subtitle: '世界', primary: { label: '开始', href: '/app/' } }] }) }));
		expect(audit(files).join('\n')).toBe('');
		const paths = files.map((f) => f.path);
		expect(paths).toContain('index.html');
		expect(paths).not.toContain('zh/index.html');
		const html = text(byPath(files).get('index.html')!);
		expect(html).toContain('<html lang="zh-Hans"');
		expect(html).not.toContain('hreflang');
		expect(html).toContain('打开应用'); // the default header action
	});
});

describe('without site.json', () => {
	test('a decent default landing page from app.json, in both languages', async () => {
		const files = await site(app());
		expect(audit(files).join('\n')).toBe('');
		const map = byPath(files);
		const en = text(map.get('index.html')!);
		expect(en).toContain('<h1 id="hero-title">Test App</h1>');
		expect(en).toContain('href="/app/"');
		expect(en).toContain('end-to-end encrypted');
		expect(text(map.get('zh/index.html')!)).toContain('端到端加密');
		expect(map.has('robots.txt')).toBe(true);
	});

	test('locale "zh" puts Chinese at "/"; the encryption claim holds for every app (no app can turn it off)', async () => {
		const dir = app();
		const cfg = JSON.parse(await Bun.file(join(dir, 'app.json')).text());
		writeFileSync(join(dir, 'app.json'), JSON.stringify({ ...cfg, locale: 'zh', agent: {} }));
		const files = byPath(await renderSite(dir));
		expect(text(files.get('index.html')!)).toContain('<html lang="zh-Hans"');
		expect(text(files.get('en/index.html')!)).toContain('encrypted');
		writeFileSync(join(dir, 'app.json'), JSON.stringify({ ...cfg, agent: { e2e: false } }));
		expect(renderSite(dir)).rejects.toThrow('agent.e2e');
	});
});

describe('image sizes', () => {
	test('PNG, JPEG, GIF, WebP and SVG headers', () => {
		expect(imageSize(PNG_1x1, '.png')).toEqual({ width: 1, height: 1 });
		const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x01, 0x2c, 0x02, 0x58, 3, 0, 0, 0, 0, 0, 0, 0, 0]);
		expect(imageSize(jpeg, '.jpg')).toEqual({ width: 600, height: 300 });
		expect(imageSize(new Uint8Array([71, 73, 70, 56, 57, 97, 0x40, 0x01, 0xc8, 0x00]), '.gif')).toEqual({ width: 320, height: 200 });
		const webp = new Uint8Array(30);
		webp.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
		webp.set([...'WEBPVP8X'].map((c) => c.charCodeAt(0)), 8);
		webp.set([0x1f, 0x03, 0x00, 0x57, 0x02, 0x00], 24);
		expect(imageSize(webp, '.webp')).toEqual({ width: 800, height: 600 });
		const enc = (s: string) => new TextEncoder().encode(s);
		expect(imageSize(enc('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32">'), '.svg')).toEqual({ width: 64, height: 32 });
		expect(imageSize(enc('<?xml version="1.0"?><svg viewBox="0 0 1200 630">'), '.svg')).toEqual({ width: 1200, height: 630 });
		expect(imageSize(enc('<svg width="100%">'), '.svg')).toBeUndefined();
	});

	test('the example OG images are 1200×630 PNGs', async () => {
		for (const dir of EXAMPLES) {
			for (const lang of ['en', 'zh']) {
				const p = join(dir, `og.${lang}.png`);
				expect(imageSize(new Uint8Array(await Bun.file(p).arrayBuffer()), '.png')).toEqual({ width: 1200, height: 630 });
			}
		}
	});
});

describe('the live card (hero.play)', () => {
	const doc = (root: object, state: object = {}) => ({ version: 1, id: 'd', revision: 1, state, root });
	const problems = (d: unknown) => {
		const r = parsePlay(typeof d === 'string' ? d : JSON.stringify(d), 'play.json');
		return 'errors' in r ? r.errors : [];
	};

	test('local components and local actions only: there is no agent on the page', () => {
		expect(problems(doc({ id: 'b', type: 'button', text: 'Go', action: { type: 'setState', path: 'x', value: 1 } }))).toEqual([]);
		expect(problems('{ nope')[0]).toStartWith('play.json: is not valid JSON');
		expect(problems(doc({ id: 'x', type: 'nope' }))[0]).toStartWith('play.json: ');
		for (const action of [
			{ type: 'dispatch', name: 'check' },
			{ type: 'call', capability: 'chat.new' },
			{ type: 'open', url: 'https://example.com' },
			[{ type: 'if', when: true, then: { type: 'dispatch', name: 'check' } }],
		]) expect(problems(doc({ id: 'b', type: 'button', text: 'Go', action }))[0]).toContain('does not work on the landing page');
		expect(problems(doc({ id: 'w', type: 'markdown', text: '**x**' }))[0]).toContain('a "markdown" cannot be used on the landing page');
		expect(problems(doc({ id: 'b', type: 'button', text: 'Go', icon: 'rocket' }))[0]).toContain('"b".icon: use one of');
		// Code, without a highlighter: plain, or a diff.
		for (const language of [undefined, 'diff']) expect(problems(doc({ id: 'c', type: 'code', text: '+a', ...(language && { language }) }))).toEqual([]);
		expect(problems(doc({ id: 'c', type: 'code', text: 'a', language: 'ts' }))[0]).toContain('"c".language: on the landing page code is plain, or a "diff"');
	});

	test('site.json: a .json file, in place of an image; a missing or bad file is named', async () => {
		const hero = { type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/app/' } };
		const page = (h: object, files: Record<string, string> = {}) => app({ 'site.json': JSON.stringify({ seo: { title: 'T', description: 'D' }, sections: [{ ...hero, ...h }] }), ...files });
		const v = validateSite({ seo: { title: 'T', description: 'D' }, sections: [{ ...hero, play: './play.js', image: './h.svg', imageAlt: 'x' }] });
		expect(v.ok ? [] : v.errors).toEqual(['sections[0].play: must be a .json file beside site.json, e.g. "./play.json"', 'sections[0].play: takes the place of "image": give one of them']);
		expect(await errorsOf(page({ play: './play.json' }))).toContain('site.json: sections[0].play.en: file "./play.json" not found');
		expect((await errorsOf(page({ play: './play.json' }, { 'play.json': JSON.stringify(doc({ id: 'b', type: 'button', text: 'Go', action: { type: 'dispatch', name: 'x' } })) }))).join()).toContain('does not work on the landing page');
	});

	test('its words cannot leave the data block or the markup', async () => {
		const evil = '</script><script>alert(1)</script>';
		const dir = app({
			'site.json': JSON.stringify({ seo: { title: 'T', description: 'D, long enough to describe it.' }, sections: [{ type: 'hero', title: 'a', subtitle: 'b', primary: { label: 'c', href: '/app/' }, play: './play.json' }] }),
			'play.json': JSON.stringify(doc({ id: 't', type: 'text', text: evil })),
		});
		const html = text(byPath(await site(dir)).get('index.html')!);
		expect(html).not.toContain('<script>alert');
		expect(html).toContain('<p>&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>');
	});

	test('the script carries nothing it would have to fetch later', async () => {
		const js = await playScript();
		expect(gzipSync(js).length).toBeLessThan(60 * 1024);
		for (const m of js.matchAll(/import\((["'`])(.*?)\1\)/g)) expect(m[2]).toStartWith('./not-on-this-page/');
	});
});
