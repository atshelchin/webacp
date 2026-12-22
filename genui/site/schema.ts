// site.json: the landing page content and site settings a business writes (no code).
// Checked strictly; every error names the field, e.g.
//   sections[2].items[0].icon: unknown Lucide icon "sparkle" (did you mean "sparkles"?)
import { icons } from 'lucide';

export const LANGS = ['en', 'zh'] as const;
export type Lang = (typeof LANGS)[number];
/** A user-visible text: one value per language (a plain string in site.json means "the same for all"). */
export type Text = Record<Lang, string>;
export interface Link {
	label: Text;
	href: string;
}
/** A file in the app directory, per language (most images are the same for both). */
export type ImageRef = Record<Lang, string>;

export interface Hero {
	type: 'hero';
	id?: string;
	eyebrow?: Text;
	title: Text;
	subtitle: Text;
	primary: Link;
	secondary?: Link;
	/** A line under the buttons, e.g. what the person needs before they start. */
	note?: Text;
	/** A GenUI document (a .json file per language) people can use right on the page (site/play.ts). */
	play?: ImageRef;
	image?: ImageRef;
	/** The same picture laid out for a phone (shown below 600 px); `image` stays the default. */
	imagePhone?: ImageRef;
	imageAlt?: Text;
}
export interface Logos {
	type: 'logos';
	id?: string;
	title?: Text;
	items: { name: string; image: ImageRef }[];
}
export interface Features {
	type: 'features';
	id?: string;
	eyebrow?: Text;
	title: Text;
	subtitle?: Text;
	items: { icon?: string; title: Text; text: Text }[];
}
export interface Steps {
	type: 'steps';
	id?: string;
	eyebrow?: Text;
	title: Text;
	subtitle?: Text;
	/** `time`: how long the step takes, e.g. "2 min". */
	items: { title: Text; text: Text; time?: Text }[];
}
export interface Showcase {
	type: 'showcase';
	id?: string;
	eyebrow?: Text;
	title: Text;
	subtitle?: Text;
	items: { image: ImageRef; alt: Text; title: Text; text: Text }[];
}
export interface Quote {
	type: 'quote';
	id?: string;
	text: Text;
	author: string;
	role?: Text;
}
export interface Pricing {
	type: 'pricing';
	id?: string;
	eyebrow?: Text;
	title: Text;
	subtitle?: Text;
	note?: Text;
	plans: { name: Text; price: string; period?: Text; description?: Text; features: Text[]; cta: Link; featured: boolean }[];
}
export interface Faq {
	type: 'faq';
	id?: string;
	eyebrow?: Text;
	title: Text;
	subtitle?: Text;
	/** Answers are inline Markdown. */
	items: { q: Text; a: Text }[];
}
export interface Cta {
	type: 'cta';
	id?: string;
	title: Text;
	text?: Text;
	primary: Link;
	secondary?: Link;
}
export interface Prose {
	type: 'prose';
	id?: string;
	/** Markdown per language: a path to a .md file beside site.json, or the text itself. */
	markdown: Text;
}
export type Section = Hero | Logos | Features | Steps | Showcase | Quote | Pricing | Faq | Cta | Prose;
export type SectionType = Section['type'];
export const SECTION_TYPES: SectionType[] = ['hero', 'logos', 'features', 'steps', 'showcase', 'quote', 'pricing', 'faq', 'cta', 'prose'];

/** How the headings are set: the app's own sans, a book serif, or tight and heavy like a poster (system fonts only). */
export const LOOKS = ['plain', 'book', 'poster'] as const;
export type Look = (typeof LOOKS)[number];

export interface SiteConfig {
	look: Look;
	/** Default language first: it is served at "/", the other one at "/<lang>/". */
	languages: Lang[];
	/** Header links; omitted → "Docs" when there are docs. */
	nav?: Link[];
	/** The header's primary action; omitted → "Open the app" → /app/; null → none. */
	cta: Link | null;
	seo: { title: Text; description: Text; image?: ImageRef; keywords?: Text };
	docs: { title?: Text; description?: Text };
	sections: Section[];
	footer: { text?: Text; links: Link[] };
}

export type Result<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A file beside site.json: a relative path without scheme, `..`, query or whitespace. */
export const FILE = /^(?:\.\/)?(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/;
export const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const JSON_EXT = /\.json$/i;
const ID = /^[a-z][a-z0-9-]{0,40}$/;
/** Ids the page layout uses itself. */
export const RESERVED_IDS = new Set(['main', 'top', 'site-header', 'site-footer', 'menu', 'toc', 'toc-title', 'docs-nav']);

/** "arrow-right" → the Lucide node data, or undefined. */
export function lucideIcon(name: string): [string, Record<string, string | number | undefined>][] | undefined {
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return undefined;
	const pascal = name.replace(/(?:^|-)([a-z0-9])/g, (_, c: string) => c.toUpperCase());
	return Object.hasOwn(icons, pascal) ? (icons as Record<string, [string, Record<string, string | number | undefined>][]>)[pascal] : undefined;
}

const kebab = (pascal: string) =>
	pascal
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/([a-zA-Z])(\d)/g, '$1-$2')
		.toLowerCase();

function distance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		let prev = row[0];
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const next = row[j];
			row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
			prev = next;
		}
	}
	return row[b.length];
}

function suggestIcon(name: string): string | undefined {
	let best: string | undefined;
	let score = 4;
	for (const k of Object.keys(icons)) {
		const candidate = kebab(k);
		const d = distance(name, candidate);
		if (d < score && lucideIcon(candidate)) (score = d), (best = candidate);
	}
	return best;
}

/** https URL, mailto:, a path on this site ("/docs/") or an anchor ("#faq"). */
export function validHref(v: string): boolean {
	if (/\s/.test(v) || v.length > 500) return false;
	if (/^#[A-Za-z][\w-]*$/.test(v)) return true;
	if (/^\/(?!\/)/.test(v)) return !/[\\]/.test(v) && !/(?:^|\/)\.\.?(?:\/|$)/.test(v);
	if (/^mailto:[^@\s]+@[^@\s]+$/i.test(v)) return true;
	if (!/^https:\/\//i.test(v)) return false;
	try {
		const u = new URL(v);
		return u.protocol === 'https:' && !u.username && !u.password;
	} catch {
		return false;
	}
}

export function validateSite(raw: unknown): Result<SiteConfig> {
	const errs: string[] = [];
	const err = (at: string, msg: string) => void errs.push(`${at}: ${msg}`);
	if (!isObject(raw)) return { ok: false, errors: ['must be a JSON object'] };

	const obj = (v: unknown, at: string, keys: string[]): Record<string, unknown> | undefined => {
		if (!isObject(v)) return err(at, 'must be an object'), undefined;
		for (const k of Object.keys(v)) if (!keys.includes(k)) err(at, `unknown field "${k}" (expected ${keys.join(', ')})`);
		return v;
	};
	const list = (v: unknown, at: string, min: number, max: number): unknown[] => {
		if (!Array.isArray(v)) return err(at, `must be a list of ${min}–${max} entries`), [];
		if (v.length < min || v.length > max) err(at, `must have ${min === max ? min : `${min}–${max}`} entries (it has ${v.length})`);
		return v.slice(0, max);
	};

	// Languages come first: every text is checked against them.
	let languages: Lang[] = ['en', 'zh'];
	if (raw.languages !== undefined) {
		const l = raw.languages;
		if (!Array.isArray(l) || !l.length || l.length > LANGS.length || !l.every((x) => LANGS.includes(x)) || new Set(l).size !== l.length) {
			err('languages', 'must list "en" and/or "zh", the default language first, e.g. ["en", "zh"]');
		} else languages = l as Lang[];
	}
	const fill = (partial: Partial<Text>): Text => {
		const base = partial[languages[0]] ?? '';
		return { en: partial.en ?? base, zh: partial.zh ?? base };
	};

	function text(v: unknown, at: string, max: number): Text | undefined;
	function text(v: unknown, at: string, max: number, required: false): Text | undefined;
	function text(v: unknown, at: string, max: number, required = true): Text | undefined {
		if (v === undefined) {
			if (required) err(at, 'is required');
			return undefined;
		}
		const one = (s: unknown, where: string): string | undefined => {
			if (typeof s !== 'string' || !s.trim()) return err(where, 'must be a non-empty text'), undefined;
			if (s.length > max) return err(where, `is too long (${s.length} characters, at most ${max})`), undefined;
			return s;
		};
		if (typeof v === 'string') {
			const s = one(v, at);
			return s === undefined ? undefined : { en: s, zh: s };
		}
		if (!isObject(v)) return err(at, 'must be a text, or {"en": "…", "zh": "…"}'), undefined;
		const out: Partial<Text> = {};
		for (const k of Object.keys(v)) if (!LANGS.includes(k as Lang)) err(at, `unknown language "${k}" (expected ${LANGS.join(', ')})`);
		for (const lang of languages) {
			if (v[lang] === undefined) err(at, `missing "${lang}" (give one value per language, or a plain string for all)`);
			else out[lang] = one(v[lang], `${at}.${lang}`);
		}
		for (const lang of LANGS) if (!languages.includes(lang) && v[lang] !== undefined) out[lang] = one(v[lang], `${at}.${lang}`);
		return languages.every((lang) => out[lang] !== undefined) ? fill(out) : undefined;
	}
	const req = <T>(v: T | undefined): T => v as T; // errors were recorded; the value is only used when there are none

	const href = (v: unknown, at: string): string => {
		if (typeof v !== 'string' || !validHref(v)) {
			err(at, 'must be an https:// URL, a path on this site starting with "/" (e.g. "/docs/"), "#section-id" or "mailto:…"');
			return '';
		}
		return v;
	};
	const link = (v: unknown, at: string): Link => {
		const o = obj(v, at, ['label', 'href']);
		return { label: req(text(o?.label, `${at}.label`, 60)), href: o ? href(o.href, `${at}.href`) : '' };
	};
	const links = (v: unknown, at: string, max: number): Link[] => list(v, at, 0, max).map((x, i) => link(x, `${at}[${i}]`));
	const image = (v: unknown, at: string, required = true, ext = IMAGE_EXT): ImageRef | undefined => {
		if (v === undefined && !required) return undefined;
		const one = (s: unknown, where: string) => {
			if (typeof s !== 'string' || !FILE.test(s) || !ext.test(s)) return err(where, ext === IMAGE_EXT ? 'must be an image file beside site.json (.png, .jpg, .gif, .webp or .svg), e.g. "./hero.svg"' : 'must be a .json file beside site.json, e.g. "./play.json"'), '';
			return s;
		};
		if (typeof v === 'string') {
			const file = one(v, at);
			return { en: file, zh: file };
		}
		if (isObject(v)) {
			const out: Partial<Text> = {};
			for (const k of Object.keys(v)) if (!LANGS.includes(k as Lang)) err(at, `unknown language "${k}"`);
			for (const lang of languages) out[lang] = v[lang] === undefined ? (err(at, `missing "${lang}"`), '') : one(v[lang], `${at}.${lang}`);
			return fill(out);
		}
		err(at, `must be ${ext === IMAGE_EXT ? 'an image file beside site.json, e.g. "./hero.svg"' : 'a .json file beside site.json, e.g. "./play.json"'} (or one per language: {"en": …, "zh": …})`);
		return undefined;
	};
	const bool = (v: unknown, at: string): boolean => {
		if (v === undefined) return false;
		if (typeof v !== 'boolean') return err(at, 'must be true or false'), false;
		return v;
	};
	const plain = (v: unknown, at: string, max: number): string => {
		if (typeof v !== 'string' || !v.trim() || v.length > max) return err(at, `must be a non-empty string of at most ${max} characters`), '';
		return v;
	};

	const top = obj(raw, 'top level', ['$schema', 'languages', 'look', 'nav', 'cta', 'seo', 'docs', 'sections', 'footer']) ?? {};

	const look = (top.look ?? 'plain') as Look;
	if (!LOOKS.includes(look)) err('look', `must be one of ${LOOKS.map((x) => JSON.stringify(x)).join(', ')}`);

	const nav = top.nav === undefined ? undefined : links(top.nav, 'nav', 6);
	const cta = top.cta === undefined ? { label: { en: 'Open the app', zh: '打开应用' }, href: '/app/' } : top.cta === null ? null : link(top.cta, 'cta');

	const s = obj(top.seo, 'seo', ['title', 'description', 'image', 'keywords']);
	const seo: SiteConfig['seo'] = {
		title: req(text(s?.title, 'seo.title', 70)),
		description: req(text(s?.description, 'seo.description', 200)),
		image: image(s?.image, 'seo.image', false),
		keywords: text(s?.keywords, 'seo.keywords', 200, false),
	};
	if (seo.image && Object.values(seo.image).some((p) => p.endsWith('.svg'))) err('seo.image', 'must be a .png or .jpg (social networks do not show SVG previews); 1200×630 is ideal');

	const d = top.docs === undefined ? {} : obj(top.docs, 'docs', ['title', 'description']);
	const docs = { title: text(d?.title, 'docs.title', 60, false), description: text(d?.description, 'docs.description', 200, false) };

	const sections: Section[] = [];
	const ids = new Set<string>();
	const raws = list(top.sections, 'sections', 1, 30);
	for (const [i, rv] of raws.entries()) {
		const at = `sections[${i}]`;
		if (!isObject(rv)) {
			err(at, 'must be an object with a "type"');
			continue;
		}
		const type = rv.type as SectionType;
		if (!SECTION_TYPES.includes(type)) {
			err(`${at}.type`, `must be one of ${SECTION_TYPES.map((t) => JSON.stringify(t)).join(', ')}`);
			continue;
		}
		const KEYS: Record<SectionType, string[]> = {
			hero: ['eyebrow', 'title', 'subtitle', 'primary', 'secondary', 'note', 'play', 'image', 'imagePhone', 'imageAlt'],
			logos: ['title', 'items'],
			features: ['eyebrow', 'title', 'subtitle', 'items'],
			steps: ['eyebrow', 'title', 'subtitle', 'items'],
			showcase: ['eyebrow', 'title', 'subtitle', 'items'],
			quote: ['text', 'author', 'role'],
			pricing: ['eyebrow', 'title', 'subtitle', 'note', 'plans'],
			faq: ['eyebrow', 'title', 'subtitle', 'items'],
			cta: ['title', 'text', 'primary', 'secondary'],
			prose: ['markdown'],
		};
		const o = obj(rv, at, ['type', 'id', ...KEYS[type]])!;
		let id: string | undefined;
		if (o.id !== undefined) {
			if (typeof o.id !== 'string' || !ID.test(o.id) || RESERVED_IDS.has(o.id)) err(`${at}.id`, `must be lowercase letters, digits and "-" (not ${[...RESERVED_IDS].join(', ')})`);
			else if (ids.has(o.id)) err(`${at}.id`, `"${o.id}" is used by another section`);
			else ids.add((id = o.id));
		}
		const head = () => ({ eyebrow: text(o.eyebrow, `${at}.eyebrow`, 60, false), title: req(text(o.title, `${at}.title`, 120)), subtitle: text(o.subtitle, `${at}.subtitle`, 300, false) });
		const items = (key: string, min: number, max: number) => list(o[key], `${at}.${key}`, min, max).map((x, j) => ({ v: x, at: `${at}.${key}[${j}]` }));
		switch (type) {
			case 'hero': {
				if (i !== 0) err(`${at}.type`, 'the hero must be the first section');
				const img = image(o.image, `${at}.image`, false);
				if (img && o.imageAlt === undefined) err(`${at}.imageAlt`, 'is required with an image (describe what it shows)');
				const phone = image(o.imagePhone, `${at}.imagePhone`, false);
				const play = image(o.play, `${at}.play`, false, JSON_EXT);
				if (play && img) err(`${at}.play`, 'takes the place of "image": give one of them');
				if (phone && !img) err(`${at}.imagePhone`, 'needs "image" too (the phone picture is a variant of it)');
				sections.push({
					type,
					id,
					eyebrow: text(o.eyebrow, `${at}.eyebrow`, 60, false),
					title: req(text(o.title, `${at}.title`, 120)),
					subtitle: req(text(o.subtitle, `${at}.subtitle`, 300)),
					primary: link(o.primary, `${at}.primary`),
					secondary: o.secondary === undefined ? undefined : link(o.secondary, `${at}.secondary`),
					note: text(o.note, `${at}.note`, 200, false),
					play,
					image: img,
					imagePhone: phone,
					imageAlt: text(o.imageAlt, `${at}.imageAlt`, 200, false),
				});
				break;
			}
			case 'logos':
				sections.push({
					type,
					id,
					title: text(o.title, `${at}.title`, 120, false),
					items: items('items', 1, 12).map(({ v, at }) => {
						const x = obj(v, at, ['name', 'image']);
						return { name: plain(x?.name, `${at}.name`, 60), image: req(image(x?.image, `${at}.image`)) };
					}),
				});
				break;
			case 'features':
				sections.push({
					type,
					id,
					...head(),
					items: items('items', 1, 12).map(({ v, at }) => {
						const x = obj(v, at, ['icon', 'title', 'text']);
						const name = typeof x?.icon === 'string' ? x.icon : '';
						if (x?.icon !== undefined && !lucideIcon(name)) {
							const hint = typeof x?.icon === 'string' ? suggestIcon(name) : undefined;
							err(`${at}.icon`, `unknown Lucide icon ${JSON.stringify(x?.icon ?? null)}${hint ? ` (did you mean "${hint}"?)` : ''}; names are listed at https://lucide.dev/icons`);
						}
						return { icon: name || undefined, title: req(text(x?.title, `${at}.title`, 80)), text: req(text(x?.text, `${at}.text`, 400)) };
					}),
				});
				break;
			case 'steps':
				sections.push({
					type,
					id,
					...head(),
					items: items('items', 2, 8).map(({ v, at }) => {
						const x = obj(v, at, ['title', 'text', 'time']);
						return { title: req(text(x?.title, `${at}.title`, 80)), text: req(text(x?.text, `${at}.text`, 400)), time: text(x?.time, `${at}.time`, 30, false) };
					}),
				});
				break;
			case 'showcase':
				sections.push({
					type,
					id,
					...head(),
					items: items('items', 1, 8).map(({ v, at }) => {
						const x = obj(v, at, ['image', 'alt', 'title', 'text']);
						return { image: req(image(x?.image, `${at}.image`)), alt: req(text(x?.alt, `${at}.alt`, 200)), title: req(text(x?.title, `${at}.title`, 80)), text: req(text(x?.text, `${at}.text`, 600)) };
					}),
				});
				break;
			case 'quote':
				sections.push({ type, id, text: req(text(o.text, `${at}.text`, 600)), author: plain(o.author, `${at}.author`, 80), role: text(o.role, `${at}.role`, 120, false) });
				break;
			case 'pricing': {
				const plans = items('plans', 1, 4).map(({ v, at }) => {
					const x = obj(v, at, ['name', 'price', 'period', 'description', 'features', 'cta', 'featured']);
					return {
						name: req(text(x?.name, `${at}.name`, 40)),
						price: plain(x?.price, `${at}.price`, 20),
						period: text(x?.period, `${at}.period`, 30, false),
						description: text(x?.description, `${at}.description`, 200, false),
						features: list(x?.features ?? [], `${at}.features`, 0, 12).map((f, k) => req(text(f, `${at}.features[${k}]`, 120))),
						cta: link(x?.cta, `${at}.cta`),
						featured: bool(x?.featured, `${at}.featured`),
					};
				});
				if (plans.filter((p) => p.featured).length > 1) err(`${at}.plans`, 'at most one plan can be "featured"');
				sections.push({ type, id, ...head(), note: text(o.note, `${at}.note`, 300, false), plans });
				break;
			}
			case 'faq':
				sections.push({
					type,
					id,
					...head(),
					items: items('items', 1, 20).map(({ v, at }) => {
						const x = obj(v, at, ['q', 'a']);
						return { q: req(text(x?.q, `${at}.q`, 200)), a: req(text(x?.a, `${at}.a`, 1500)) };
					}),
				});
				break;
			case 'cta':
				sections.push({
					type,
					id,
					title: req(text(o.title, `${at}.title`, 120)),
					text: text(o.text, `${at}.text`, 300, false),
					primary: link(o.primary, `${at}.primary`),
					secondary: o.secondary === undefined ? undefined : link(o.secondary, `${at}.secondary`),
				});
				break;
			case 'prose':
				sections.push({ type, id, markdown: req(text(o.markdown, `${at}.markdown`, 50_000)) });
				break;
		}
	}

	const f = top.footer === undefined ? {} : obj(top.footer, 'footer', ['text', 'links']);
	const footer = { text: text(f?.text, 'footer.text', 300, false), links: f?.links === undefined ? [] : links(f.links, 'footer.links', 12) };

	if (errs.length) return { ok: false, errors: errs };
	return { ok: true, value: { languages, look, nav, cta, seo, docs, sections, footer } };
}
