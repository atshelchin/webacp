// Markdown parsing for agent messages (no DOM here, so it is testable under Bun):
// the markdown-it instances, top-level block splitting for incremental rendering,
// link classification and fence helpers. Rendering to DOM lives in dom.ts. What web/
// uses too is in markdown-text.ts.
import type { MarkdownIt as Md, Token } from 'markdown-it';
import { validateUrl } from '../core/protocol.ts';
import { type ParsedBlock as Parsed, WINDOWS_PATH, isLocalPath } from './markdown-text.ts';

export type { Token };
export { isLocalPath, parseBlocks, reparseFrom } from './markdown-text.ts';
export type ParsedBlock = Parsed<Token>;

/** Fence languages drawn as rich blocks instead of code. */
export const RICH_FENCES = ['mermaid', 'chart', 'graph', 'genui'] as const;
export type RichFence = (typeof RICH_FENCES)[number];

export const isRichFence = (lang: string): lang is RichFence => (RICH_FENCES as readonly string[]).includes(lang);

/** The language word of a fence's info string, lower-cased ("" when none). */
export function fenceLang(info: string): string {
	return (info.trim().split(/\s+/)[0] ?? '').toLowerCase().slice(0, 32);
}

// ---- Links --------------------------------------------------------------------

export type LinkTarget = { kind: 'external'; url: string } | { kind: 'file'; path: string } | null;

/** Decides what a Markdown link may become. `files`: local paths are files on the
 * person's computer (a chat with an agent); otherwise only file:// and Windows paths are,
 * and relative paths are same-origin links (an app's own document). `fuzzy`: linkified
 * text without a scheme (`www.example.com`), which markdown-it gives an http:// href:
 * upgraded to https. */
export function classifyHref(href: string, allowedOrigins?: readonly string[], fuzzy = false, files = true): LinkTarget {
	if (typeof href !== 'string' || !href || href.length > 4096) return null;
	if (isLocalPath(href) && (files || /^file:\/\//i.test(href) || WINDOWS_PATH.test(href) || href.startsWith('~/'))) {
		let path = href;
		if (/^file:\/\//i.test(href)) {
			try {
				path = decodeURIComponent(href.slice('file://'.length));
			} catch {
				return null;
			}
			if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1); // file:///C:/…
		}
		if (!path || /[\u0000-\u001f\u007f]/.test(path)) return null;
		return { kind: 'file', path };
	}
	if (href.startsWith('#') || href.startsWith('?')) return null; // in-page targets: nothing to go to here
	if (fuzzy && href.startsWith('http://')) href = `https://${href.slice('http://'.length)}`;
	const url = validateUrl(href, 'link', allowedOrigins);
	return url ? { kind: 'external', url } : null;
}

// ---- markdown-it ---------------------------------------------------------------

export interface TexmathPlugin {
	(md: Md, options: unknown): void;
}

/** markdown-it's constructor (./markdown-it.ts, a chunk of its own). */
export type MarkdownItClass = typeof import('markdown-it').default;

/** A markdown-it for agent text: no raw HTML, bare URLs linked, CommonMark line
 * breaks, GFM tables and strikethrough; math tokens only when `texmath` (with KaTeX
 * as its engine; we never call its renderer) is given. */
export function createMarkdown(MarkdownIt: MarkdownItClass, math?: { texmath: TexmathPlugin; katex: unknown }): Md {
	const md = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false, maxNesting: 20 });
	// Local file links survive markdown-it's link checks and keep their exact text.
	const validate = md.validateLink.bind(md);
	md.validateLink = (url: string) => (isLocalPath(url) ? !/^\s*(javascript|vbscript|data):/i.test(url) : validate(url));
	const normalize = md.normalizeLink.bind(md);
	md.normalizeLink = (url: string) => (isLocalPath(url) && !/^file:/i.test(url) ? url : normalize(url));
	md.linkify.set({ fuzzyEmail: false });
	if (math) md.use(math.texmath, { engine: math.katex, delimiters: ['dollars', 'brackets'] });
	return md;
}

/** Cheap check whether `text` may contain math, to decide whether to load KaTeX. */
export function mayHaveMath(text: string): boolean {
	return /\$\$[^$]*?[^\\$]\$\$|(?:^|[^\\\d$])\$(?:[^\s\\$]|\S[^\n$]*?[^\s\\$])\$(?!\d)|\\\(|\\\[/.test(text);
}

// ---- Top-level blocks ------------------------------------------------------------

/** Length of the common prefix of two strings. */
export function commonPrefix(a: string, b: string): number {
	if (b.startsWith(a)) return a.length;
	const n = Math.min(a.length, b.length);
	let i = 0;
	while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

/** True when the fence token's last source line closes it (same character, at least as
 * long as the opener). `lines` are the lines of the parsed source. */
export function fenceClosed(token: Token, lines: readonly string[]): boolean {
	const map = token.map;
	if (!map || map[1] - 1 <= map[0]) return false;
	const last = lines[map[1] - 1];
	if (last === undefined) return false;
	const m = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/.exec(last);
	const open = token.markup;
	return !!m && m[1][0] === open[0] && m[1].length >= open.length;
}

/** A task-list marker at the start of a list item's text: "[ ] " or "[x] ". */
export function taskMarker(text: string): { checked: boolean; length: number } | null {
	const m = /^\[([ xX])\](?:[ \t]+|$)/.exec(text);
	return m ? { checked: m[1] !== ' ', length: m[0].length } : null;
}
