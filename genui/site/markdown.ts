// Markdown for docs, prose sections and FAQ answers, rendered at build time:
// markdown-it with raw HTML off; links resolved and validated by the caller (https,
// same-site paths, mailto: — anything else becomes plain text); heading anchors with
// stable slugs; highlight.js classes (no inline styles); KaTeX as MathML (no inline
// styles, no fonts); tables (alignment as classes, not style=""); task lists.
import hljs from 'highlight.js/lib/common';
import katex from 'katex';
import MarkdownIt from 'markdown-it';
import { escape } from './html.ts';

type Token = ReturnType<InstanceType<typeof MarkdownIt>['parse']>[number];

export interface Heading {
	level: number;
	id: string;
	text: string;
}

export interface MarkdownContext {
	/** The final href for a link target, or null to render the link text only. */
	link(href: string): string | null;
	/** An image (src as written), or null to render its alt text only. */
	image(src: string): { src: string; width?: number; height?: number } | null;
	/** Ids already used on the page; heading ids are added to it. */
	ids: Set<string>;
	/** Shift headings down one level (the page already has its h1). */
	demote?: boolean;
	labels: { done: string; todo: string };
}

interface Env {
	ctx: MarkdownContext;
	headings: Heading[];
}
/** markdown-it's untyped env, as ours. */
const ours = (env: unknown) => env as Env;
const theirs = (env: Env) => env as unknown as Record<string, unknown>;

const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
// markdown-it already refuses javascript:, vbscript:, file: and data: URLs; the caller
// narrows that further (MarkdownContext.link).

/** A stable, readable id: lowercased words joined by "-" (letters of any script kept). */
export function slugify(text: string): string {
	const s = text
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, '')
		.trim()
		.replace(/[\s_]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
	return s || 'section';
}

export function uniqueId(base: string, ids: Set<string>): string {
	let id = base;
	for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
	ids.add(id);
	return id;
}

const inlineText = (t: Token): string => (t.children ?? []).map((c) => (c.type === 'text' || c.type === 'code_inline' ? c.content : c.type === 'image' ? inlineText(c) : '')).join('');

function math(tex: string, display: boolean): string {
	try {
		// MathML only: no inline styles and no web fonts (the site CSP allows neither).
		const out = katex.renderToString(tex, { output: 'mathml', displayMode: display, throwOnError: true, trust: false, strict: 'ignore', maxSize: 50, maxExpand: 500 });
		return out.replace(/\sstyle="[^"]*"/g, '');
	} catch {
		return `<code class="math-error">${escape(tex)}</code>`;
	}
}

// ---- Math: $…$ inline, $$…$$ blocks and ```math fences ------------------------

md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
	const src = state.src;
	const start = state.pos;
	if (src[start] !== '$' || src[start + 1] === '$') return false;
	const open = start + 1;
	if (open >= state.posMax || /\s/.test(src[open])) return false;
	let end = open;
	for (;;) {
		end = src.indexOf('$', end);
		if (end === -1 || end > state.posMax) return false;
		if (src[end - 1] === '\\') {
			end++;
			continue;
		}
		break;
	}
	// Pandoc's rule: no space inside the delimiters, no digit right after the closing one ("$5 and $10").
	if (end === open || /\s/.test(src[end - 1]) || /\d/.test(src[end + 1] ?? '')) return false;
	if (!silent) {
		const t = state.push('math_inline', 'math', 0);
		t.content = src.slice(open, end);
	}
	state.pos = end + 1;
	return true;
});

md.block.ruler.after('blockquote', 'math_block', (state, startLine, endLine, silent) => {
	const lineText = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
	if (state.sCount[startLine] - state.blkIndent >= 4) return false;
	const first = lineText(startLine);
	if (!first.startsWith('$$')) return false;
	let content: string;
	let next = startLine + 1;
	const rest = first.slice(2);
	if (rest.trimEnd().endsWith('$$') && rest.trim().length >= 2) content = rest.trimEnd().slice(0, -2);
	else {
		const lines = [rest];
		for (; next < endLine; next++) {
			const l = lineText(next);
			if (l.trimEnd().endsWith('$$')) {
				lines.push(l.trimEnd().slice(0, -2));
				next++;
				break;
			}
			lines.push(l);
		}
		content = lines.join('\n');
	}
	if (silent) return true;
	const t = state.push('math_block', 'math', 0);
	t.block = true;
	t.content = content.trim();
	t.map = [startLine, next];
	state.line = next;
	return true;
});

md.renderer.rules.math_inline = (tokens, idx) => math(tokens[idx].content, false);
md.renderer.rules.math_block = (tokens, idx) => `<div class="math">${math(tokens[idx].content, true)}</div>\n`;

// ---- Code ------------------------------------------------------------------------

function code(content: string, lang: string): string {
	if (lang === 'math') return `<div class="math">${math(content, true)}</div>\n`;
	const def = lang ? hljs.getLanguage(lang) : undefined;
	const body = def ? hljs.highlight(content, { language: lang, ignoreIllegals: true }).value : escape(content);
	const label = def?.name ?? lang;
	const head = label ? `<div class="code-label">${escape(label)}</div>` : '';
	return `<div class="code">${head}<pre tabindex="0"><code class="hljs${def ? ` language-${escape(lang)}` : ''}">${body}</code></pre></div>\n`;
}
md.renderer.rules.fence = (tokens, idx) => code(tokens[idx].content, tokens[idx].info.trim().split(/\s+/)[0]?.toLowerCase() ?? '');
md.renderer.rules.code_block = (tokens, idx) => code(tokens[idx].content, '');

// ---- Tables: alignment as classes; a scroll wrapper -----------------------------

md.renderer.rules.table_open = () => '<div class="table-wrap" tabindex="0"><table>\n';
md.renderer.rules.table_close = () => '</table></div>\n';

// ---- Images ----------------------------------------------------------------------

md.renderer.rules.image = (tokens, idx, options, env) => {
	const t = tokens[idx];
	const alt = md.renderer.renderInlineAsText(t.children ?? [], options, env);
	const img = ours(env).ctx.image(String(t.attrGet('src') ?? ''));
	if (!img) return escape(alt);
	const size = img.width && img.height ? ` width="${img.width}" height="${img.height}"` : '';
	return `<img src="${escape(img.src)}" alt="${escape(alt)}"${size} loading="lazy" decoding="async" />`;
};

// ---- Links -----------------------------------------------------------------------

md.renderer.rules.link_open = (tokens, idx, options, env, self) => (tokens[idx].meta?.drop ? '' : self.renderToken(tokens, idx, options));
md.renderer.rules.link_close = (tokens, idx, options, env, self) => (tokens[idx].meta?.drop ? '' : self.renderToken(tokens, idx, options));

md.renderer.rules.task = (tokens, idx, _o, env) => {
	const done = tokens[idx].meta?.done;
	const { labels } = ours(env).ctx;
	return `<span class="task-box" data-done="${done ? 'true' : 'false'}" aria-hidden="true"></span><span class="visually-hidden">${escape(done ? labels.done : labels.todo)} </span>`;
};

md.core.ruler.push('genui_site', (state) => {
	const env = ours(state.env);
	const { ctx } = env;
	const tokens = state.tokens;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.type === 'heading_open') {
			const inline = tokens[i + 1];
			const text = inlineText(inline).trim();
			const level = Math.min(6, Number(t.tag.slice(1)) + (ctx.demote ? 1 : 0));
			const id = uniqueId(slugify(text), ctx.ids);
			t.tag = tokens[i + 2].tag = `h${level}`;
			t.attrSet('id', id);
			env.headings.push({ level, id, text });
			// The heading text links to itself (a stable, shareable anchor).
			const open = new state.Token('link_open', 'a', 1);
			open.attrs = [['href', `#${id}`], ['class', 'anchor']];
			const close = new state.Token('link_close', 'a', -1);
			const children = inline.children ?? [];
			// Links inside a heading would nest; keep their text only.
			for (const c of children) if (c.type === 'link_open' || c.type === 'link_close') c.meta = { ...(c.meta ?? {}), drop: true };
			inline.children = [open, ...children, close];
			continue;
		}
		if ((t.type === 'th_open' || t.type === 'td_open') && t.attrGet('style')) {
			const align = /text-align:(\w+)/.exec(String(t.attrGet('style') ?? ''))?.[1];
			t.attrs = (t.attrs ?? []).filter(([k]) => k !== 'style');
			if (align) t.attrJoin('class', `align-${align}`);
			continue;
		}
		if (t.type === 'inline' && t.children) {
			// Task list items: "[ ] " / "[x] " at the start of a list item's first paragraph.
			if (tokens[i - 1]?.type === 'paragraph_open' && tokens[i - 2]?.type === 'list_item_open') {
				const first = t.children[0];
				const m = first?.type === 'text' ? /^\[([ xX])\]\s+/.exec(first.content) : null;
				if (m) {
					first.content = first.content.slice(m[0].length);
					const box = new state.Token('task', '', 0);
					box.meta = { done: m[1] !== ' ' };
					t.children.unshift(box);
					tokens[i - 2].attrJoin('class', 'task');
					for (let j = i - 3; j >= 0; j--) {
						if ((tokens[j].type === 'bullet_list_open' || tokens[j].type === 'ordered_list_open') && tokens[j].level === tokens[i - 2].level - 1) {
							if (!String(tokens[j].attrGet('class') ?? '').includes('tasks')) tokens[j].attrJoin('class', 'tasks');
							break;
						}
					}
				}
			}
			const stack: Token[] = [];
			for (const c of t.children) {
				if (c.type === 'link_open') {
					stack.push(c);
					if (c.meta?.drop) continue;
					const href = ctx.link(String(c.attrGet('href') ?? ''));
					if (href === null) c.meta = { drop: true };
					else {
						c.attrSet('href', href);
						if (/^https?:/i.test(href)) c.attrSet('rel', 'noopener noreferrer');
					}
				} else if (c.type === 'link_close') {
					const open = stack.pop();
					if (open?.meta?.drop) c.meta = { drop: true };
				}
			}
		}
	}
});

export interface Rendered {
	html: string;
	headings: Heading[];
	/** The first paragraph as plain text (a default description). */
	summary: string;
}

export function renderMarkdown(src: string, ctx: MarkdownContext): Rendered {
	const env: Env = { ctx, headings: [] };
	const tokens = md.parse(src, theirs(env));
	const p = tokens.findIndex((t) => t.type === 'paragraph_open');
	const summary = p >= 0 ? inlineText(tokens[p + 1]).replace(/\s+/g, ' ').trim() : '';
	return { html: md.renderer.render(tokens, md.options, theirs(env)), headings: env.headings, summary };
}

export function renderInline(src: string, ctx: MarkdownContext): string {
	return md.renderInline(src, theirs({ ctx, headings: [] }));
}

// ---- Front matter -----------------------------------------------------------------

export interface FrontMatter {
	title?: string;
	description?: string;
	order?: number;
	slug?: string;
}

/** `---\nkey: value\n---` at the top of a docs page: title, description, order, slug. */
export function frontMatter(src: string, at: string, errors: string[]): { data: FrontMatter; body: string } {
	const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
	if (!m) {
		errors.push(`${at}: needs front matter at the top: ---, title: …, description: …, order: 1, ---`);
		return { data: {}, body: src };
	}
	const data: FrontMatter = {};
	for (const [n, line] of m[1].split(/\r?\n/).entries()) {
		if (!line.trim() || line.trim().startsWith('#')) continue;
		const kv = /^([A-Za-z]+):\s*(.*?)\s*$/.exec(line);
		if (!kv) {
			errors.push(`${at}: front matter line ${n + 2} must be "key: value"`);
			continue;
		}
		const [, key, rawValue] = kv;
		const value = /^(["'])(.*)\1$/.exec(rawValue)?.[2] ?? rawValue;
		if (key === 'title' || key === 'description') {
			const max = key === 'title' ? 70 : 200;
			if (!value || value.length > max) errors.push(`${at}: ${key} must be a text of 1–${max} characters`);
			else data[key] = value;
		} else if (key === 'order') {
			if (!/^-?\d{1,4}$/.test(value)) errors.push(`${at}: order must be a whole number`);
			else data.order = Number(value);
		} else if (key === 'slug') {
			if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) errors.push(`${at}: slug must be lowercase letters, digits and "-", e.g. "getting-started"`);
			else data.slug = value;
		} else errors.push(`${at}: unknown front matter key "${key}" (expected title, description, order, slug)`);
	}
	if (!data.title) errors.push(`${at}: front matter needs a title`);
	return { data, body: src.slice(m[0].length) };
}
