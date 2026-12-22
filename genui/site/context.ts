// What every page renderer needs: the config, the URL map and the asset registry.
import type { AppConfig } from '../src/app/config.ts';
import type { Asset, Assets } from './assets.ts';
import type { Html } from './html.ts';
import type { Heading } from './markdown.ts';
import type { Lang, Link, SiteConfig } from './schema.ts';

export interface DocPage {
	lang: Lang;
	/** File name without .md: pairs the languages. */
	key: string;
	slug: string;
	url: string;
	title: string;
	description: string;
	order: number;
	html: string;
	headings: Heading[];
	mtime: number;
	file: string;
}

export interface Ctx {
	dir: string;
	/** "https://example.com" (no trailing slash), or "" when unknown. */
	origin: string;
	app: AppConfig;
	site: SiteConfig;
	/** True when there is no site.json (the default landing page). */
	fallback: boolean;
	langs: Lang[];
	def: Lang;
	assets: Assets;
	errors: string[];
	css: string;
	/** The live block's styles and script, when the hero has one (play.ts). */
	play?: { css: string; js: string };
	logo?: Asset;
	favicon?: { url: string; type?: string };
	/** The social preview image per language (seo.image, else a raster hero image). */
	og: Partial<Record<Lang, Asset>>;
	/** Page groups (the same page in each language): key → URL per language. */
	groups: Map<string, Partial<Record<Lang, string>>>;
	docs: Record<Lang, DocPage[]>;
	/** Last change of the landing content (site.json / app.json / prose files), ms. */
	landingMtime: number;
}

export interface Page {
	group: string;
	lang: Lang;
	url: string;
	title: string;
	description: string;
	indexable: boolean;
	lastmod: number;
	ogType: 'website' | 'article';
	jsonLd?: unknown;
	body: Html;
	/** Extra class on <body>. */
	kind: 'landing' | 'docs' | 'error';
	/** The page has a live block: it loads `ctx.play`. */
	play?: boolean;
}

export const prefix = (ctx: Ctx, lang: Lang) => (lang === ctx.def ? '' : `/${lang}`);

/** An absolute URL when the origin is known, else the root-relative one. */
export const abs = (ctx: Ctx, url: string) => (ctx.origin ? ctx.origin + url : url);

/** "/zh/docs/x/" → "zh/docs/x/index.html". */
export const fileOf = (url: string) => `${url.slice(1)}index.html`;

/** A site path in the given language: "/docs/" on a Chinese page → "/zh/docs/" when that page exists. */
export function localize(ctx: Ctx, href: string, lang: Lang): string {
	if (!href.startsWith('/') || href.startsWith('//')) return href;
	const m = /^([^?#]*)(.*)$/.exec(href)!;
	const path = m[1].endsWith('/') ? m[1] : `${m[1]}/`;
	for (const group of ctx.groups.values()) {
		if (Object.values(group).includes(path)) return (group[lang] ?? group[ctx.def] ?? path) + m[2];
	}
	return href;
}

export const linkIn = (ctx: Ctx, l: Link, lang: Lang) => ({ label: l.label[lang], href: localize(ctx, l.href, lang) });

/** The same page in another language, else that language's docs index or home. */
export function counterpart(ctx: Ctx, page: { group: string; kind: string }, lang: Lang): string {
	return ctx.groups.get(page.group)?.[lang] ?? (page.kind === 'docs' ? ctx.groups.get('docs')?.[lang] : undefined) ?? ctx.groups.get('home')![lang]!;
}
