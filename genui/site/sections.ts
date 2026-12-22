// The landing page's section blocks: one designed, shared block per section type.
import { type Asset, iconSvg } from './assets.ts';
import { type Ctx, linkIn } from './context.ts';
import type { UIDocument } from '../src/core/protocol.ts';
import { type Html, html, raw } from './html.ts';
import { UI } from './i18n.ts';
import type { MarkdownContext } from './markdown.ts';
import { renderInline, renderMarkdown, uniqueId } from './markdown.ts';
import { playData, playOutline } from './play.ts';
import type { Cta, Faq, Features, Hero, ImageRef, Lang, Link, Logos, Pricing, Prose, Quote, Section, Showcase, Steps, Text } from './schema.ts';

export interface SectionCtx {
	ctx: Ctx;
	lang: Lang;
	ids: Set<string>;
	md: MarkdownContext;
	/** Markdown of prose sections, already read (key: section index). */
	prose: Map<number, Record<Lang, string>>;
	/** The hero's play document per language, already read and checked. */
	plays: Map<Lang, UIDocument>;
	/** Plain-text FAQ entries, for the FAQPage JSON-LD. */
	faq: { q: string; a: string }[];
}

function img(s: SectionCtx, ref: ImageRef, alt: string, at: string, eager = false, className?: string): Html {
	let a: Asset;
	try {
		a = s.ctx.assets.file(ref[s.lang], at);
	} catch (e) {
		s.ctx.errors.push((e as Error).message);
		return html``;
	}
	return html`<img${className ? html` class="${className}"` : ''} src="${a.url}" alt="${alt}"${a.width ? html` width="${a.width}" height="${a.height}"` : ''}${
		eager ? raw(' fetchpriority="high" decoding="async"') : raw(' loading="lazy" decoding="async"')
	} />`;
}

function button(s: SectionCtx, l: Link, variant?: 'secondary'): Html {
	const { label, href } = linkIn(s.ctx, l, s.lang);
	const external = /^https:/.test(href);
	return html`<a class="button${variant ? ` button-${variant}` : ''}" href="${href}"${external ? raw(' rel="noopener noreferrer"') : ''}>${label}</a>`;
}

const t = (s: SectionCtx, v: Text | undefined) => v?.[s.lang];

/** The heading block shared by most sections. */
function head(s: SectionCtx, id: string, x: { eyebrow?: Text; title: Text; subtitle?: Text }): Html {
	return html`<div class="section-head">
${x.eyebrow ? html`<p class="eyebrow">${t(s, x.eyebrow)}</p>` : ''}
<h2 id="${id}-title">${t(s, x.title)}</h2>
${x.subtitle ? html`<p class="section-sub">${t(s, x.subtitle)}</p>` : ''}
</div>`;
}

function hero(s: SectionCtx, x: Hero, id: string): Html {
	const play = x.play ? s.plays.get(s.lang) : undefined;
	// In the order it is read on a phone: what it is, the thing to try, then how to start.
	return html`<section class="hero" id="${id}" aria-labelledby="${id}-title">
<div class="wrap hero-layout"${play ? raw(' data-play=""') : ''}>
<div class="hero-copy">
${x.eyebrow ? html`<p class="eyebrow">${t(s, x.eyebrow)}</p>` : ''}
<h1 id="${id}-title">${t(s, x.title)}</h1>
<p class="hero-sub">${t(s, x.subtitle)}</p>
</div>
${play ? playBlock(s, play) : ''}
<div class="hero-start">
<div class="actions">${button(s, x.primary)}${x.secondary ? button(s, x.secondary, 'secondary') : ''}</div>
${x.note ? html`<p class="hero-note">${t(s, x.note)}</p>` : ''}
</div>
</div>
${x.image ? html`<div class="wrap hero-media"><div class="frame">${heroPicture(s, x, id)}</div></div>` : ''}
</section>`;
}

/** A document to use on the page (play.ts). It always says that nobody is behind it: no agent runs here. */
function playBlock(s: SectionCtx, doc: UIDocument): Html {
	const ui = UI[s.lang];
	return html`<div class="play" role="group" aria-label="${doc.title ?? ui.play}">
<div class="play-card"><div class="play-stage"><div class="play-static">${playOutline(doc)}</div></div></div>
<p class="play-say" role="status"></p>
<p class="play-note">${ui.playNote}</p>
${playData(doc)}
</div>`;
}

/** The hero image; with `imagePhone`, a <picture> that swaps in the phone layout on narrow screens. */
function heroPicture(s: SectionCtx, x: Hero, id: string): Html {
	const main = img(s, x.image!, t(s, x.imageAlt) ?? '', `${id}.image`, true);
	if (!x.imagePhone) return main;
	let a: Asset;
	try {
		a = s.ctx.assets.file(x.imagePhone[s.lang], `${id}.imagePhone`);
	} catch (e) {
		s.ctx.errors.push((e as Error).message);
		return main;
	}
	return html`<picture><source media="${PHONE_MEDIA}" srcset="${a.url}"${a.width ? html` width="${a.width}" height="${a.height}"` : ''} />${main}</picture>`;
}

/** Where the hero's phone picture applies (a phone held upright; tests/site.test.ts checks it). */
const PHONE_MEDIA = '(max-width: 600px)';

function logos(s: SectionCtx, x: Logos, id: string): Html {
	return html`<section class="section section-logos" id="${id}"${x.title ? html` aria-labelledby="${id}-title"` : ''}>
<div class="wrap">
${x.title ? html`<h2 class="logos-title" id="${id}-title">${t(s, x.title)}</h2>` : ''}
<ul class="logo-row" role="list">${x.items.map((l, i) => html`<li>${img(s, l.image, l.name, `${id}.items[${i}].image`)}</li>`)}</ul>
</div>
</section>`;
}

function features(s: SectionCtx, x: Features, id: string): Html {
	return html`<section class="section" id="${id}" aria-labelledby="${id}-title">
<div class="wrap split">
${head(s, id, x)}
<ul class="facts" role="list">${x.items.map(
		(f) => html`<li class="fact">
<h3>${f.icon ? raw(iconSvg(f.icon, 18)) : ''}${t(s, f.title)}</h3>
<p>${t(s, f.text)}</p>
</li>`,
	)}</ul>
</div>
</section>`;
}

function steps(s: SectionCtx, x: Steps, id: string): Html {
	return html`<section class="section" id="${id}" aria-labelledby="${id}-title">
<div class="wrap split">
${head(s, id, x)}
<ol class="steps" role="list">${x.items.map(
		(f) => html`<li class="step">
<h3>${t(s, f.title)}</h3>
<p>${t(s, f.text)}</p>
${f.time ? html`<span class="step-time">${t(s, f.time)}</span>` : ''}
</li>`,
	)}</ol>
</div>
</section>`;
}

function showcase(s: SectionCtx, x: Showcase, id: string): Html {
	return html`<section class="section" id="${id}" aria-labelledby="${id}-title">
<div class="wrap">
${head(s, id, x)}
<div class="showcase">${x.items.map(
		(f, i) => html`<div class="showcase-item">
<div class="showcase-media frame">${img(s, f.image, t(s, f.alt)!, `${id}.items[${i}].image`)}</div>
<div class="showcase-text">
<h3>${t(s, f.title)}</h3>
<p>${t(s, f.text)}</p>
</div>
</div>`,
	)}</div>
</div>
</section>`;
}

function quote(s: SectionCtx, x: Quote, id: string): Html {
	return html`<section class="section section-quote" id="${id}" aria-label="${UI[s.lang].testimonial}">
<div class="wrap">
<figure class="quote">
<blockquote><p>${t(s, x.text)}</p></blockquote>
<figcaption><span class="quote-author">${x.author}</span>${x.role ? html`<span class="quote-role">${t(s, x.role)}</span>` : ''}</figcaption>
</figure>
</div>
</section>`;
}

function pricing(s: SectionCtx, x: Pricing, id: string): Html {
	return html`<section class="section" id="${id}" aria-labelledby="${id}-title">
<div class="wrap">
${head(s, id, x)}
<div class="plans" data-count="${x.plans.length}">${x.plans.map(
		(p) => html`<article class="plan"${p.featured ? raw(' data-featured="true"') : ''}>
<div class="plan-head">
<h3>${t(s, p.name)}</h3>
${p.featured ? html`<span class="badge">${UI[s.lang].recommended}</span>` : ''}
</div>
<p class="price"><span class="price-amount">${p.price}</span>${p.period ? html`<span class="price-period">${t(s, p.period)}</span>` : ''}</p>
${p.description ? html`<p class="plan-description">${t(s, p.description)}</p>` : ''}
${p.features.length ? html`<ul class="plan-features" role="list">${p.features.map((f) => html`<li>${raw(iconSvg('check', 18))}<span>${t(s, f)}</span></li>`)}</ul>` : ''}
${button(s, p.cta, p.featured ? undefined : 'secondary')}
</article>`,
	)}</div>
${x.note ? html`<p class="plans-note">${t(s, x.note)}</p>` : ''}
</div>
</section>`;
}

function faq(s: SectionCtx, x: Faq, id: string): Html {
	return html`<section class="section" id="${id}" aria-labelledby="${id}-title">
<div class="wrap split">
${head(s, id, x)}
<div class="faq-list">${x.items.map((f) => {
		const answer = renderInline(t(s, f.a)!, s.md);
		s.faq.push({ q: t(s, f.q)!, a: answer });
		return html`<details class="faq-item">
<summary><h3>${t(s, f.q)}</h3>${raw(iconSvg('plus', 20, 'icon faq-icon'))}</summary>
<div class="faq-answer"><p>${raw(answer)}</p></div>
</details>`;
	})}</div>
</div>
</section>`;
}

function cta(s: SectionCtx, x: Cta, id: string): Html {
	return html`<section class="section section-cta" id="${id}" aria-labelledby="${id}-title">
<div class="wrap">
<div class="closing">
<h2 id="${id}-title">${t(s, x.title)}</h2>
${x.text ? html`<p>${t(s, x.text)}</p>` : ''}
<div class="actions">${button(s, x.primary)}${x.secondary ? button(s, x.secondary, 'secondary') : ''}</div>
</div>
</div>
</section>`;
}

function prose(s: SectionCtx, x: Prose, id: string, index: number): Html {
	const src = s.prose.get(index)?.[s.lang] ?? '';
	const r = renderMarkdown(src, { ...s.md, demote: /^#\s/m.test(src) });
	const opening = /^\s*(<h2\b[^>]*>[\s\S]*?<\/h2>)/.exec(r.html);
	if (opening) {
		return html`<section class="section" id="${id}" aria-labelledby="${r.headings[0].id}">
<div class="wrap split"><div class="section-head">${raw(opening[1])}</div><div class="prose prose-section">${raw(r.html.slice(opening[0].length))}</div></div>
</section>`;
	}
	return html`<section class="section" id="${id}"${r.headings[0] ? html` aria-labelledby="${r.headings[0].id}"` : ''}>
<div class="wrap"><div class="prose prose-section">${raw(r.html)}</div></div>
</section>`;
}

/** Section ids, reserved before any Markdown heading takes an id: "#faq" stays "#faq". */
export function sectionIds(sections: Section[], ids: Set<string>): string[] {
	return sections.map((x) => {
		const id = uniqueId(x.id ?? x.type, ids);
		ids.add(`${id}-title`);
		return id;
	});
}

export function renderSection(s: SectionCtx, x: Section, index: number, id: string): Html {
	switch (x.type) {
		case 'hero':
			return hero(s, x, id);
		case 'logos':
			return logos(s, x, id);
		case 'features':
			return features(s, x, id);
		case 'steps':
			return steps(s, x, id);
		case 'showcase':
			return showcase(s, x, id);
		case 'quote':
			return quote(s, x, id);
		case 'pricing':
			return pricing(s, x, id);
		case 'faq':
			return faq(s, x, id);
		case 'cta':
			return cta(s, x, id);
		case 'prose':
			return prose(s, x, id, index);
	}
}
