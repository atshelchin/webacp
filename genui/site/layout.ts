// Page chrome: <head> with every SEO tag, the sticky header (mobile menu as
// <details>, no JS), the footer and the docs layout (sidebar, article, on-page TOC).
import { iconSvg } from './assets.ts';
import { type Ctx, type DocPage, type Page, abs, counterpart, linkIn } from './context.ts';
import { type Html, attrs, html, jsonScript, raw } from './html.ts';
import { LANG_META, UI } from './i18n.ts';
import type { Lang } from './schema.ts';

function head(ctx: Ctx, page: Page): Html {
	const lang = page.lang;
	const group = ctx.groups.get(page.group) ?? {};
	const versions = ctx.langs.filter((l) => group[l]);
	const alternates = page.indexable && versions.length > 1;
	const n = ctx.app.brand.name;
	const image = ctx.og[lang];
	const imageUrl = image && ctx.origin ? abs(ctx, image.url) : undefined;
	const theme = (scheme: 'light' | 'dark') => (scheme === 'light' ? '#f7f7f8' : '#0e0e10');
	const keywords = page.kind === 'landing' ? ctx.site.seo.keywords?.[lang] : undefined;
	return html`<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${page.title}</title>
<meta name="description" content="${page.description}" />
${keywords ? html`<meta name="keywords" content="${keywords}" />\n` : ''}${page.indexable ? '' : html`<meta name="robots" content="noindex" />\n`}${
		page.indexable ? html`<link rel="canonical" href="${abs(ctx, page.url)}" />\n` : ''
	}${
		alternates
			? [
					...versions.map((l) => html`<link rel="alternate" hreflang="${LANG_META[l].tag}" href="${abs(ctx, group[l]!)}" />\n`),
					group[ctx.def] ? html`<link rel="alternate" hreflang="x-default" href="${abs(ctx, group[ctx.def]!)}" />\n` : '',
				]
			: ''
	}<meta name="color-scheme" content="light dark" />
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${theme('light')}" />
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${theme('dark')}" />
${ctx.favicon ? html`<link rel="icon" href="${ctx.favicon.url}"${attrs({ type: ctx.favicon.type })} />\n` : ''}${
		page.play && ctx.play ? html`<link rel="stylesheet" href="${ctx.play.css}" />\n<script type="module" src="${ctx.play.js}"></script>\n` : ''
	}<link rel="stylesheet" href="${ctx.css}" />
<meta property="og:type" content="${page.ogType}" />
<meta property="og:site_name" content="${n}" />
<meta property="og:title" content="${page.title}" />
<meta property="og:description" content="${page.description}" />
${page.indexable && ctx.origin ? html`<meta property="og:url" content="${abs(ctx, page.url)}" />\n` : ''}<meta property="og:locale" content="${LANG_META[lang].locale}" />
${(alternates ? versions : []).filter((l) => l !== lang).map((l) => html`<meta property="og:locale:alternate" content="${LANG_META[l].locale}" />\n`)}${
		imageUrl
			? html`<meta property="og:image" content="${imageUrl}" />
${image!.width ? html`<meta property="og:image:width" content="${image!.width}" />\n<meta property="og:image:height" content="${image!.height}" />\n` : ''}<meta property="og:image:alt" content="${page.title}" />
`
			: ''
	}<meta name="twitter:card" content="${imageUrl ? 'summary_large_image' : 'summary'}" />
<meta name="twitter:title" content="${page.title}" />
<meta name="twitter:description" content="${page.description}" />
${imageUrl ? html`<meta name="twitter:image" content="${imageUrl}" />\n` : ''}${page.jsonLd ? html`${jsonScript(page.jsonLd)}\n` : ''}</head>`;
}

/** External links open without access to this page. */
const rel = (href: string) => (/^https:/.test(href) ? raw(' rel="noopener noreferrer"') : '');

function brand(ctx: Ctx, lang: Lang): Html {
	const logo = ctx.logo;
	return html`<a class="brand" href="${ctx.groups.get('home')![lang]}">${
		logo ? html`<img class="brand-logo" src="${logo.url}" alt="" width="28" height="28" />` : ''
	}<span class="brand-name">${ctx.app.brand.name}</span></a>`;
}

function langSwitch(ctx: Ctx, page: Page, className: string): Html {
	const others = ctx.langs.filter((l) => l !== page.lang);
	return html`${others.map(
		(l) =>
			html`<a class="${className}" href="${counterpart(ctx, page, l)}" hreflang="${LANG_META[l].tag}" lang="${LANG_META[l].tag}">${raw(iconSvg('languages', 16))}<span>${LANG_META[l].name}</span></a>`,
	)}`;
}

function navLinks(ctx: Ctx, page: Page): { label: string; href: string; current: boolean }[] {
	const lang = page.lang;
	const docsUrl = ctx.groups.get('docs')?.[lang] ?? ctx.groups.get('docs')?.[ctx.def];
	const nav = ctx.site.nav ?? (docsUrl ? [{ label: { en: UI.en.docs, zh: UI.zh.docs }, href: ctx.groups.get('docs')![ctx.def] ?? docsUrl }] : []);
	return nav.map((l) => {
		const { label, href } = linkIn(ctx, l, lang);
		const current = href === page.url || (page.kind === 'docs' && !!docsUrl && href === docsUrl);
		return { label, href, current };
	});
}

function header(ctx: Ctx, page: Page): Html {
	const lang = page.lang;
	const t = UI[lang];
	const links = navLinks(ctx, page);
	const cta = ctx.site.cta && linkIn(ctx, ctx.site.cta, lang);
	const items = links.map((l) => html`<li><a href="${l.href}"${l.current ? raw(' aria-current="page"') : ''}${rel(l.href)}>${l.label}</a></li>`);
	return html`<header class="site-header">
<div class="wrap header-inner">
${brand(ctx, lang)}
${links.length ? html`<nav class="nav-desktop" aria-label="${t.mainNav}"><ul role="list">${items}</ul></nav>` : ''}
<div class="header-actions">
${langSwitch(ctx, page, 'lang-switch')}
${cta ? html`<a class="button button-sm header-cta" href="${cta.href}"${rel(cta.href)}>${cta.label}</a>` : ''}
${
	links.length || cta
		? html`<details class="menu">
<summary aria-label="${t.menu}">${raw(iconSvg('menu', 20, 'icon icon-open'))}${raw(iconSvg('x', 20, 'icon icon-close'))}</summary>
<div class="menu-panel">
${links.length ? html`<nav aria-label="${t.mainNav}"><ul role="list">${items}</ul></nav>` : ''}
${cta ? html`<a class="button" href="${cta.href}"${rel(cta.href)}>${cta.label}</a>` : ''}
</div>
</details>`
		: ''
}
</div>
</div>
</header>`;
}

function footer(ctx: Ctx, page: Page): Html {
	const lang = page.lang;
	const t = UI[lang];
	const links = ctx.site.footer.links.map((l) => linkIn(ctx, l, lang));
	const text = ctx.site.footer.text?.[lang];
	return html`<footer class="site-footer">
<div class="wrap footer-inner">
<div class="footer-brand">
${brand(ctx, lang)}
${text ? html`<p>${text}</p>` : ''}
</div>
${links.length ? html`<nav aria-label="${t.footerNav}"><ul role="list" class="footer-links">${links.map((l) => html`<li><a href="${l.href}"${rel(l.href)}>${l.label}</a></li>`)}</ul></nav>` : ''}
${
	ctx.langs.length > 1
		? html`<p class="footer-langs"><span class="visually-hidden">${t.language}: </span>${raw(iconSvg('globe', 16))}${ctx.langs.map((l, i) =>
				l === page.lang
					? html`${i ? ' · ' : ''}<span aria-current="true">${LANG_META[l].name}</span>`
					: html`${i ? ' · ' : ''}<a href="${counterpart(ctx, page, l)}" hreflang="${LANG_META[l].tag}" lang="${LANG_META[l].tag}">${LANG_META[l].name}</a>`,
			)}</p>`
		: ''
}
</div>
</footer>`;
}

/** A whole HTML document. */
export function document(ctx: Ctx, page: Page): string {
	const t = UI[page.lang];
	return `<!doctype html>
<html lang="${LANG_META[page.lang].tag}" dir="ltr">
${head(ctx, page).value}
<body class="page-${page.kind} look-${ctx.site.look}">
<a class="skip-link" href="#main">${t.skip}</a>
${header(ctx, page).value}
${page.body.value}
${footer(ctx, page).value}
</body>
</html>
`;
}

// ---- Docs -------------------------------------------------------------------------

function docsNav(ctx: Ctx, lang: Lang, current: string): Html {
	const t = UI[lang];
	const index = ctx.groups.get('docs')![lang]!;
	const item = (href: string, label: string) => html`<li><a href="${href}"${href === current ? raw(' aria-current="page"') : ''}>${label}</a></li>`;
	return html`<ul role="list">${item(index, ctx.site.docs.title?.[lang] ?? t.docsTitle)}${ctx.docs[lang].map((d) => item(d.url, d.title))}</ul>`;
}

export function docsLayout(ctx: Ctx, lang: Lang, current: string, article: Html, toc?: Html): Html {
	const t = UI[lang];
	return html`<div class="wrap docs-layout${toc ? ' has-toc' : ''}">
<nav class="docs-sidebar" aria-label="${t.docsNav}">${docsNav(ctx, lang, current)}</nav>
<details class="docs-menu">
<summary>${raw(iconSvg('book-open', 18))}<span>${t.docsMenu}</span>${raw(iconSvg('chevron-down', 18, 'icon chevron'))}</summary>
<nav aria-label="${t.docsNav}">${docsNav(ctx, lang, current)}</nav>
</details>
<main id="main" class="docs-main" tabindex="-1">
${article}
</main>
${toc ?? ''}
</div>`;
}

export function breadcrumb(ctx: Ctx, lang: Lang, doc?: DocPage): Html {
	const t = UI[lang];
	const docsTitle = ctx.site.docs.title?.[lang] ?? t.docsTitle;
	return html`<nav class="breadcrumb" aria-label="${t.breadcrumb}"><ol role="list">
<li><a href="${ctx.groups.get('home')![lang]}">${t.home}</a></li>
${doc ? html`<li><a href="${ctx.groups.get('docs')![lang]}">${docsTitle}</a></li>\n<li><span aria-current="page">${doc.title}</span></li>` : html`<li><span aria-current="page">${docsTitle}</span></li>`}
</ol></nav>`;
}

export function toc(lang: Lang, doc: DocPage): Html | undefined {
	const items = doc.headings.filter((h) => h.level === 2 || h.level === 3);
	if (items.length < 2) return undefined;
	return html`<aside class="docs-toc">
<nav aria-labelledby="toc-title">
<p class="toc-title" id="toc-title">${UI[lang].onThisPage}</p>
<ul role="list">${items.map((h) => html`<li class="toc-l${h.level}"><a href="#${h.id}">${h.text}</a></li>`)}</ul>
</nav>
</aside>`;
}

export function pager(ctx: Ctx, lang: Lang, doc: DocPage): Html {
	const t = UI[lang];
	const list = ctx.docs[lang];
	const i = list.indexOf(doc);
	const prev = list[i - 1];
	const next = list[i + 1];
	if (!prev && !next) return html``;
	return html`<nav class="pager" aria-label="${t.pager}">
${prev ? html`<a class="pager-prev" href="${prev.url}" rel="prev"><span class="pager-label">${raw(iconSvg('arrow-left', 16))}${t.previous}</span><span class="pager-title">${prev.title}</span></a>` : html`<span></span>`}
${next ? html`<a class="pager-next" href="${next.url}" rel="next"><span class="pager-label">${t.next}${raw(iconSvg('arrow-right', 16))}</span><span class="pager-title">${next.title}</span></a>` : ''}
</nav>`;
}
