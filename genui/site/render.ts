// The prerendered landing page and docs, in English and Simplified Chinese.
//
// renderSite(appDir, { origin }) is a pure function of the app directory: it reads
// app.json, site.json (optional: without it a default landing page is generated),
// docs/<lang>/*.md and the images they name, and returns every file of the site.
// build.ts writes them (adding the `site` CSP to each .html); dev.ts serves them per
// request; a Bun/Worker server could do the same for request-time rendering.
//
// Contract: paths are relative to the site root, never under app/, vendor/, widget/,
// widget.html or .well-known/sub3.json; HTML pages carry <meta charset="utf-8" /> and
// no CSP of their own (no inline styles or scripts either: the CSS is a hashed file, and so is
// the one script, on a landing page whose hero has something to use: play.ts).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type AppConfig, validateConfig } from '../src/app/config.ts';
import { deriveTokens } from '../src/styles/theme.ts';
import { Assets, fileMtime, iconSvg } from './assets.ts';
import { type Ctx, type DocPage, type Page, abs, fileOf, localize, prefix } from './context.ts';
import { html, raw, textOf } from './html.ts';
import { LANG_META, UI } from './i18n.ts';
import { breadcrumb, docsLayout, document, pager, toc } from './layout.ts';
import { type MarkdownContext, frontMatter, renderMarkdown } from './markdown.ts';
import { FILE, LANGS, type Lang, RESERVED_IDS, type SiteConfig, validHref, validateSite } from './schema.ts';
import { parsePlay, playCss, playScript } from './play.ts';
import { type SectionCtx, renderSection, sectionIds } from './sections.ts';

export { validateSite } from './schema.ts';

export interface SiteFile {
	path: string;
	body: string | Uint8Array;
	/** Content type for the dev server; default from the extension. */
	type?: string;
}

export interface SiteOptions {
	/** Public origin (e.g. "https://coach.example.com") for absolute URLs such as sitemap.xml. */
	origin?: string;
}

/** A content problem: every message names the file and field. */
export class SiteError extends Error {
	constructor(readonly errors: string[]) {
		super(`the site has ${errors.length === 1 ? 'a problem' : `${errors.length} problems`}:\n  ${errors.join('\n  ')}`);
		this.name = 'SiteError';
	}
}

const SITE_CSS = join(import.meta.dir, 'site.css');
const THEME_CSS = join(import.meta.dir, '..', 'src', 'styles', 'theme.css');

function checkOrigin(origin: string | undefined): string {
	if (origin === undefined || origin === '') return '';
	let u: URL;
	try {
		u = new URL(origin);
	} catch {
		throw new SiteError([`--origin: ${JSON.stringify(origin)} is not a URL; use e.g. https://example.com`]);
	}
	if (!/^https?:$/.test(u.protocol) || u.pathname !== '/' || u.search || u.hash || u.username) {
		throw new SiteError([`--origin: ${JSON.stringify(origin)} must be an origin such as https://example.com (no path)`]);
	}
	return u.origin;
}

function readJson(file: string, what: string): unknown {
	let text: string;
	try {
		text = readFileSync(file, 'utf8');
	} catch {
		throw new SiteError([`${what}: not found`]);
	}
	try {
		return JSON.parse(text);
	} catch (e) {
		throw new SiteError([`${what} is not valid JSON: ${(e as Error).message}`]);
	}
}

/** The default landing page of an app without site.json: honest, generic, bilingual. */
function fallbackSite(app: AppConfig): SiteConfig {
	const both = <K extends keyof (typeof UI)['en']>(k: K) => ({ en: UI.en[k], zh: UI.zh[k] }) as Record<Lang, string>;
	const items = UI.en.fallback
		// Every connection is end-to-end encrypted (webacp §2.5): the claim always holds.
		.map((f, i) => ({ title: { en: f.title, zh: UI.zh.fallback[i].title }, text: { en: f.text, zh: UI.zh.fallback[i].text } }));
	const open = { label: both('openApp'), href: '/app/' };
	return {
		look: 'plain',
		languages: app.locale === 'zh' ? ['zh', 'en'] : ['en', 'zh'],
		cta: open,
		seo: { title: { en: app.brand.name, zh: app.brand.name }, description: both('tagline') },
		docs: {},
		sections: [
			{ type: 'hero', title: { en: app.brand.name, zh: app.brand.name }, subtitle: both('tagline'), primary: open },
			{ type: 'features', title: both('fallbackFeatures'), items },
			{ type: 'cta', title: both('fallbackCta'), text: both('fallbackCtaText'), primary: open },
		],
		footer: { links: [] },
	};
}

/** Brand tokens for both schemes (from app.json, through the same deriveTokens as the app)
 * and the runtime's size/type tokens (from src/styles/theme.css), so the site and the app match. */
export function tokenCss(app: Pick<AppConfig, 'brand'>): string {
	const theme = readFileSync(THEME_CSS, 'utf8');
	const root = /:root\s*\{([^}]*)\}/.exec(theme)?.[1] ?? '';
	const base = (root.match(/--[\w-]+\s*:\s*[^;]+;/g) ?? []).map((d) => d.replace(/\s*:\s*/, ':')).join('');
	if (!/--radius:/.test(base) || !/--font-family:/.test(base)) throw new Error('src/styles/theme.css: the :root token block (--radius, --font-family…) was not found');
	const decls = (t: Record<string, string>) =>
		Object.entries(t)
			.filter(([k]) => !k.startsWith('--color-chart'))
			.map(([k, v]) => `${k}:${v};`)
			.join('');
	return `:root{${base}color-scheme:light dark;${decls(deriveTokens(app.brand, 'light'))}}\n@media (prefers-color-scheme:dark){:root{${decls(deriveTokens(app.brand, 'dark'))}}}\n`;
}

/** Comments out, whitespace collapsed (no strings with significant spaces in site.css). */
const minifyCss = (css: string) =>
	css
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\s*([{};])\s*/g, '$1')
		.replace(/\s+/g, ' ')
		.replace(/;}/g, '}')
		.trim();

const isoDate = (ms: number) => new Date(ms || 0).toISOString().slice(0, 10);

/** Every `href` in site.json, with where it is. */
function hrefsOf(v: unknown, at: string, out: { href: string; at: string }[] = []): { href: string; at: string }[] {
	if (Array.isArray(v)) v.forEach((x, i) => hrefsOf(x, `${at}[${i}]`, out));
	else if (v && typeof v === 'object') {
		for (const [k, x] of Object.entries(v)) {
			if (k === 'href' && typeof x === 'string') out.push({ href: x, at: `${at}.href` });
			else hrefsOf(x, at ? `${at}.${k}` : k, out);
		}
	}
	return out;
}

/** A site path the build serves: a page of this site, or anything under /app/. */
function knownPath(ctx: Ctx, href: string): boolean {
	const path = /^[^?#]*/.exec(href)![0];
	if (path === '/app' || path.startsWith('/app/')) return true;
	const p = path.endsWith('/') ? path : `${path}/`;
	for (const g of ctx.groups.values()) if (Object.values(g).includes(p)) return true;
	return false;
}

/** Links in Markdown: https, mailto:, anchors, pages of this site (localized) and, in docs,
 * sibling pages by file name ("./privacy.md#keys"). Anything else is an error or plain text. */
function linkResolver(ctx: Ctx, lang: Lang, at: string, docs: boolean): MarkdownContext['link'] {
	return (href) => {
		if (href.startsWith('#')) return href;
		if (/^(?:https:\/\/|mailto:)/i.test(href)) return validHref(href) ? href : null;
		if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return null;
		if (href.startsWith('/')) {
			if (!validHref(href) || !knownPath(ctx, href)) return ctx.errors.push(`${at}: link ${JSON.stringify(href)} is not a page of this site`), null;
			return localize(ctx, href, lang);
		}
		const m = docs ? /^(?:\.\/)?([A-Za-z0-9_-]+)\.md(#.*)?$/.exec(href) : null;
		const group = m ? ctx.groups.get(`doc:${m[1]}`) : undefined;
		if (!group) return ctx.errors.push(`${at}: link ${JSON.stringify(href)} does not lead to a page (use "./other-page.md", "/docs/…" or an https:// URL)`), null;
		return (group[lang] ?? group[ctx.def]!) + (m![2] ?? '');
	};
}

function imageResolver(ctx: Ctx, from: string, at: string): MarkdownContext['image'] {
	return (src) => {
		if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src)) {
			ctx.errors.push(`${at}: image ${JSON.stringify(src)}: only images beside the page are allowed (the site serves its own files only)`);
			return null;
		}
		try {
			const a = ctx.assets.file(decodeURIComponent(src.replace(/^\//, '')), `${at}: image`, src.startsWith('/') ? ctx.dir : from);
			return { src: a.url, width: a.width, height: a.height };
		} catch (e) {
			ctx.errors.push((e as Error).message);
			return null;
		}
	};
}

const labels = (lang: Lang) => ({ done: UI[lang].done, todo: UI[lang].todo });

function truncate(s: string, n: number): string {
	if (s.length <= n) return s;
	const cut = s.slice(0, n - 1);
	const space = cut.lastIndexOf(' ');
	return `${(space > n * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:，。；：、]+$/, '')}…`;
}

// ---- Docs ---------------------------------------------------------------------------

function loadDocs(ctx: Ctx): Map<DocPage, string> {
	const bodies = new Map<DocPage, string>();
	const root = join(ctx.dir, 'docs');
	for (const lang of LANGS) ctx.docs[lang] = [];
	if (!existsSync(root)) return bodies;
	for (const name of readdirSync(root).sort()) {
		const isDir = statSync(join(root, name)).isDirectory();
		if (!isDir && name.endsWith('.md')) ctx.errors.push(`docs/${name}: put docs pages in a language folder (docs/en/, docs/zh/)`);
		if (isDir && LANGS.includes(name as Lang) && !ctx.langs.includes(name as Lang)) ctx.errors.push(`docs/${name}: "${name}" is not in site.json "languages"`);
	}
	for (const lang of ctx.langs) {
		const d = join(root, lang);
		if (!existsSync(d)) continue;
		const pages: DocPage[] = [];
		for (const f of readdirSync(d).filter((f) => f.endsWith('.md')).sort()) {
			const at = `docs/${lang}/${f}`;
			const key = f.slice(0, -3);
			const file = join(d, f);
			const fm = frontMatter(readFileSync(file, 'utf8'), at, ctx.errors);
			const slug = fm.data.slug ?? key;
			if (!fm.data.slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) ctx.errors.push(`${at}: name the file in lowercase letters, digits and "-" (it becomes the URL), or set "slug"`);
			const page: DocPage = {
				lang,
				key,
				slug,
				url: `${prefix(ctx, lang)}/docs/${slug}/`,
				title: fm.data.title ?? key,
				description: fm.data.description ?? '',
				order: fm.data.order ?? 1000,
				html: '',
				headings: [],
				mtime: fileMtime(file),
				file: at,
			};
			if (pages.some((p) => p.slug === slug)) ctx.errors.push(`${at}: another page already uses the URL /docs/${slug}/`);
			pages.push(page);
			bodies.set(page, fm.body);
		}
		pages.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
		ctx.docs[lang] = pages;
		if (pages.length) ctx.groups.set('docs', { ...ctx.groups.get('docs'), [lang]: `${prefix(ctx, lang)}/docs/` });
		for (const p of pages) ctx.groups.set(`doc:${p.key}`, { ...ctx.groups.get(`doc:${p.key}`), [lang]: p.url });
	}
	return bodies;
}

function renderDocs(ctx: Ctx, bodies: Map<DocPage, string>): void {
	for (const [doc, body] of bodies) {
		const md = (demote: boolean): MarkdownContext => ({
			link: linkResolver(ctx, doc.lang, doc.file, true),
			image: imageResolver(ctx, dirname(join(ctx.dir, doc.file)), doc.file),
			ids: new Set(RESERVED_IDS),
			demote,
			labels: labels(doc.lang),
		});
		const errors = ctx.errors.length;
		let r = renderMarkdown(body, md(false));
		if (r.headings.some((h) => h.level === 1)) {
			// The title is the page's h1; "# Heading" in the body becomes an h2 (and so on).
			ctx.errors.length = errors;
			r = renderMarkdown(body, md(true));
		}
		doc.html = r.html;
		doc.headings = r.headings;
		if (!doc.description) {
			doc.description = truncate(r.summary, 160);
			if (!doc.description) ctx.errors.push(`${doc.file}: add a "description" to the front matter`);
		}
	}
}

// ---- Pages ----------------------------------------------------------------------------

function landing(ctx: Ctx, lang: Lang, prose: Map<number, Record<Lang, string>>, plays: SectionCtx['plays']): Page {
	const { site, app } = ctx;
	const ids = new Set(RESERVED_IDS);
	const sids = sectionIds(site.sections, ids);
	const s: SectionCtx = {
		ctx,
		lang,
		ids,
		md: { link: linkResolver(ctx, lang, 'site.json', false), image: imageResolver(ctx, ctx.dir, 'site.json'), ids, labels: labels(lang) },
		prose,
		plays,
		faq: [],
	};
	const sections = site.sections.map((x, i) => renderSection(s, x, i, sids[i]));
	const intro = site.sections[0]?.type === 'hero' ? '' : html`<div class="wrap page-intro"><h1>${site.seo.title[lang]}</h1><p class="hero-sub">${site.seo.description[lang]}</p></div>`;
	const home = ctx.groups.get('home')![lang]!;
	const u = (url: string) => (ctx.origin ? abs(ctx, url) : undefined);
	const graph: unknown[] = [
		{
			'@type': 'WebSite',
			'@id': u('/#website'),
			url: u(home),
			name: app.brand.name,
			description: site.seo.description[lang],
			inLanguage: LANG_META[lang].tag,
			publisher: ctx.origin ? { '@id': u('/#organization') } : undefined,
		},
		{ '@type': 'Organization', '@id': u('/#organization'), name: app.brand.name, url: u('/'), logo: ctx.logo ? u(ctx.logo.url) : undefined },
		{
			'@type': 'WebApplication',
			name: app.brand.name,
			url: u('/app/'),
			description: site.seo.description[lang],
			applicationCategory: 'WebApplication',
			operatingSystem: 'Any',
			browserRequirements: 'Requires JavaScript',
			inLanguage: LANG_META[lang].tag,
		},
	];
	if (s.faq.length) {
		graph.push({
			'@type': 'FAQPage',
			mainEntity: s.faq.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: textOf(f.a) } })),
		});
	}
	return {
		group: 'home',
		lang,
		url: home,
		title: site.seo.title[lang],
		description: site.seo.description[lang],
		indexable: true,
		lastmod: ctx.landingMtime,
		ogType: 'website',
		jsonLd: { '@context': 'https://schema.org', '@graph': graph },
		body: html`<main id="main" tabindex="-1">
${intro}${sections}
</main>`,
		kind: 'landing',
		play: plays.has(lang),
	};
}

function crumbs(ctx: Ctx, lang: Lang, doc?: DocPage): unknown {
	if (!ctx.origin) return undefined;
	const docsTitle = ctx.site.docs.title?.[lang] ?? UI[lang].docsTitle;
	const items = [
		{ name: UI[lang].home, url: ctx.groups.get('home')![lang]! },
		{ name: docsTitle, url: ctx.groups.get('docs')![lang]! },
		...(doc ? [{ name: doc.title, url: doc.url }] : []),
	];
	return { '@type': 'BreadcrumbList', itemListElement: items.map((x, i) => ({ '@type': 'ListItem', position: i + 1, name: x.name, item: abs(ctx, x.url) })) };
}

function docsIndex(ctx: Ctx, lang: Lang): Page {
	const t = UI[lang];
	const title = ctx.site.docs.title?.[lang] ?? t.docsTitle;
	const description = ctx.site.docs.description?.[lang] ?? t.docsDescription(ctx.app.brand.name);
	const url = ctx.groups.get('docs')![lang]!;
	const article = html`<article class="doc">
${breadcrumb(ctx, lang)}
<header class="doc-head"><h1>${title}</h1><p class="doc-lead">${description}</p></header>
<ul class="doc-cards" role="list">${ctx.docs[lang].map(
		(d) => html`<li><a class="doc-card" href="${d.url}"><span class="doc-card-title">${d.title}${raw(iconSvg('arrow-right', 18))}</span><span class="doc-card-text">${d.description}</span></a></li>`,
	)}</ul>
</article>`;
	const list = crumbs(ctx, lang);
	return {
		group: 'docs',
		lang,
		url,
		title: `${title} · ${ctx.app.brand.name}`,
		description,
		indexable: true,
		lastmod: Math.max(...ctx.docs[lang].map((d) => d.mtime)),
		ogType: 'website',
		jsonLd: list ? { '@context': 'https://schema.org', '@graph': [list] } : undefined,
		body: docsLayout(ctx, lang, url, article),
		kind: 'docs',
	};
}

function docPage(ctx: Ctx, doc: DocPage): Page {
	const lang = doc.lang;
	const article = html`<article class="doc">
${breadcrumb(ctx, lang, doc)}
<header class="doc-head"><h1>${doc.title}</h1>${doc.description ? html`<p class="doc-lead">${doc.description}</p>` : ''}</header>
<div class="prose">${raw(doc.html)}</div>
${pager(ctx, lang, doc)}
</article>`;
	const list = crumbs(ctx, lang, doc);
	const article_ = {
		'@type': 'TechArticle',
		headline: doc.title,
		description: doc.description,
		inLanguage: LANG_META[lang].tag,
		dateModified: new Date(doc.mtime || 0).toISOString(),
		url: ctx.origin ? abs(ctx, doc.url) : undefined,
		mainEntityOfPage: ctx.origin ? abs(ctx, doc.url) : undefined,
		publisher: { '@type': 'Organization', name: ctx.app.brand.name, logo: ctx.origin && ctx.logo ? abs(ctx, ctx.logo.url) : undefined },
	};
	return {
		group: `doc:${doc.key}`,
		lang,
		url: doc.url,
		title: `${doc.title} · ${ctx.app.brand.name}`,
		description: doc.description,
		indexable: true,
		lastmod: doc.mtime,
		ogType: 'article',
		jsonLd: { '@context': 'https://schema.org', '@graph': list ? [list, article_] : [article_] },
		body: docsLayout(ctx, lang, doc.url, article, toc(lang, doc)),
		kind: 'docs',
	};
}

function notFound(ctx: Ctx, lang: Lang): Page {
	const t = UI[lang];
	const home = ctx.groups.get('home')!;
	const docs = ctx.groups.get('docs')?.[lang];
	return {
		group: '404',
		lang,
		url: `${prefix(ctx, lang)}/404.html`,
		title: `${t.notFoundTitle} · ${ctx.app.brand.name}`,
		description: t.notFoundText,
		indexable: false,
		lastmod: 0,
		ogType: 'website',
		body: html`<main id="main" class="error-page" tabindex="-1">
<div class="wrap error-inner">
<p class="error-code" aria-hidden="true">404</p>
<h1>${t.notFoundTitle}</h1>
<p class="hero-sub">${t.notFoundText}</p>
<div class="actions"><a class="button" href="${home[lang]}">${t.backHome}</a>${docs ? html`<a class="button button-secondary" href="${docs}">${t.readDocs}</a>` : ''}</div>
${ctx.langs
	.filter((l) => l !== lang)
	.map((l) => html`<p class="error-alt" lang="${LANG_META[l].tag}">${UI[l].notFoundTitle} · <a href="${home[l]}" hreflang="${LANG_META[l].tag}">${UI[l].backHome}</a></p>`)}
</div>
</main>`,
		kind: 'error',
	};
}

// ---- Sitemap and robots -----------------------------------------------------------------

function sitemap(ctx: Ctx, pages: Page[]): string {
	const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
	const urls = pages
		.filter((p) => p.indexable)
		.map((p) => {
			const group = ctx.groups.get(p.group) ?? {};
			const versions = ctx.langs.filter((l) => group[l]);
			const alts =
				versions.length > 1
					? [...versions.map((l) => [LANG_META[l].tag, group[l]!]), ...(group[ctx.def] ? [['x-default', group[ctx.def]!]] : [])]
							.map(([tag, url]) => `\n    <xhtml:link rel="alternate" hreflang="${tag}" href="${x(abs(ctx, url))}"/>`)
							.join('')
					: '';
			return `  <url>\n    <loc>${x(abs(ctx, p.url))}</loc>\n    <lastmod>${isoDate(p.lastmod)}</lastmod>${alts}\n  </url>`;
		});
	return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`;
}

const robots = (ctx: Ctx) => `User-agent: *\nAllow: /\nDisallow: /app/\n${ctx.origin ? `\nSitemap: ${ctx.origin}/sitemap.xml\n` : ''}`;

// ---- Entry --------------------------------------------------------------------------------

export async function renderSite(appDir: string, options: SiteOptions = {}): Promise<SiteFile[]> {
	const dir = resolve(appDir);
	const origin = checkOrigin(options.origin);
	const checked = validateConfig(readJson(join(dir, 'app.json'), 'app.json'));
	if (!checked.ok) throw new SiteError(checked.errors.map((e) => `app.json: ${e}`));
	const app = checked.value;

	const siteFile = join(dir, 'site.json');
	const fallback = !existsSync(siteFile);
	let site: SiteConfig;
	if (fallback) site = fallbackSite(app);
	else {
		const r = validateSite(readJson(siteFile, 'site.json'));
		if (!r.ok) throw new SiteError(r.errors.map((e) => `site.json: ${e}`));
		site = r.value;
	}

	const ctx: Ctx = {
		dir,
		origin,
		app,
		site,
		fallback,
		langs: site.languages,
		def: site.languages[0],
		assets: new Assets(dir),
		errors: [],
		css: '',
		og: {},
		groups: new Map(),
		docs: { en: [], zh: [] },
		landingMtime: Math.max(fileMtime(join(dir, 'app.json')), fallback ? 0 : fileMtime(siteFile)),
	};
	ctx.groups.set('home', Object.fromEntries(ctx.langs.map((l) => [l, `${prefix(ctx, l)}/`])));

	const local = (path: string | undefined, at: string) => {
		if (!path || path.startsWith('https://')) return undefined;
		try {
			return ctx.assets.file(path.replace(/^\//, ''), at);
		} catch (e) {
			ctx.errors.push((e as Error).message);
			return undefined;
		}
	};
	// An https logo cannot be shown: the site CSP allows its own images only.
	ctx.logo = local(app.brand.logo, 'app.json: brand.logo');
	const fav = app.brand.favicon ?? app.brand.logo;
	if (fav?.startsWith('https://')) ctx.favicon = { url: fav };
	else {
		const a = local(fav, 'app.json: brand.favicon');
		if (a) ctx.favicon = { url: a.url, type: a.type };
	}

	for (const lang of ctx.langs) {
		const hero = site.sections[0]?.type === 'hero' ? site.sections[0].image?.[lang] : undefined;
		// No SVG previews on social networks: without seo.image, only a raster hero image will do.
		if (site.seo.image) ctx.og[lang] = local(site.seo.image[lang], `site.json: seo.image`);
		else if (hero && !hero.endsWith('.svg')) ctx.og[lang] = local(hero, 'site.json: sections[0].image');
	}

	const bodies = loadDocs(ctx);
	for (const { href, at } of hrefsOf(site, '')) {
		if (href.startsWith('/') && !knownPath(ctx, href)) ctx.errors.push(`site.json: ${at}: ${JSON.stringify(href)} is not a page of this site`);
	}
	renderDocs(ctx, bodies);

	// Prose sections: a path to a .md file beside site.json, or the Markdown itself.
	const prose = new Map<number, Record<Lang, string>>();
	site.sections.forEach((x, i) => {
		if (x.type !== 'prose') return;
		const texts = {} as Record<Lang, string>;
		for (const lang of LANGS) {
			const v = x.markdown[lang];
			if (FILE.test(v) && v.endsWith('.md')) {
				const file = resolve(dir, v);
				try {
					texts[lang] = readFileSync(file, 'utf8');
					ctx.landingMtime = Math.max(ctx.landingMtime, fileMtime(file));
				} catch {
					if (ctx.langs.includes(lang)) ctx.errors.push(`site.json: sections[${i}].markdown.${lang}: file ${JSON.stringify(v)} not found`);
				}
			} else texts[lang] = v;
		}
		prose.set(i, texts);
	});

	// The hero's play document, checked; the script and the components' styles only when there is one.
	const plays: SectionCtx['plays'] = new Map();
	const hero = site.sections[0];
	if (hero?.type === 'hero' && hero.play) {
		for (const lang of ctx.langs) {
			const path = hero.play[lang];
			let text: string;
			try {
				text = readFileSync(resolve(dir, path), 'utf8');
				ctx.landingMtime = Math.max(ctx.landingMtime, fileMtime(resolve(dir, path)));
			} catch {
				ctx.errors.push(`site.json: sections[0].play.${lang}: file ${JSON.stringify(path)} not found`);
				continue;
			}
			const r = parsePlay(text, path);
			if ('errors' in r) ctx.errors.push(...r.errors);
			else plays.set(lang, r.doc);
		}
		if (plays.size) ctx.play = { css: ctx.assets.add('play', '.css', minifyCss(playCss())), js: ctx.assets.add('play', '.js', await playScript()) };
	}

	ctx.css = ctx.assets.add('site', '.css', minifyCss(tokenCss(app) + readFileSync(SITE_CSS, 'utf8')));

	const pages: Page[] = [];
	for (const lang of ctx.langs) {
		pages.push(landing(ctx, lang, prose, plays));
		if (ctx.docs[lang].length) {
			pages.push(docsIndex(ctx, lang));
			for (const d of ctx.docs[lang]) pages.push(docPage(ctx, d));
		}
		pages.push(notFound(ctx, lang));
	}
	const rendered = pages.map((p) => ({ path: p.url.endsWith('/') ? fileOf(p.url) : p.url.slice(1), body: document(ctx, p) }));
	if (ctx.errors.length) throw new SiteError([...new Set(ctx.errors)]);

	const files: SiteFile[] = rendered.map((r) => ({ ...r, type: 'text/html; charset=utf-8' }));
	if (origin) files.push({ path: 'sitemap.xml', body: sitemap(ctx, pages), type: 'application/xml; charset=utf-8' });
	files.push({ path: 'robots.txt', body: robots(ctx), type: 'text/plain; charset=utf-8' });
	for (const [path, body] of ctx.assets.files) {
		const ext = path.slice(path.lastIndexOf('.'));
		const type = ext === '.css' ? 'text/css; charset=utf-8' : ext === '.js' ? 'text/javascript; charset=utf-8' : ext === '.svg' ? 'image/svg+xml' : undefined;
		files.push({ path, body, ...(type ? { type } : {}) });
	}
	return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
