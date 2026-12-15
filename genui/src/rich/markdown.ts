// Markdown parsing for agent messages (no DOM here, so it is testable under Bun):
// the markdown-it instances, top-level block splitting for incremental rendering,
// link classification and fence helpers. Rendering to DOM lives in dom.ts.
import type { Env, MarkdownIt as Md, Token } from 'markdown-it';
import { validateUrl } from '../core/protocol.ts';

export type { Token };

/** Fence languages drawn as rich blocks instead of code. */
export const RICH_FENCES = ['mermaid', 'chart', 'graph', 'genui'] as const;
export type RichFence = (typeof RICH_FENCES)[number];

export const isRichFence = (lang: string): lang is RichFence => (RICH_FENCES as readonly string[]).includes(lang);

/** The language word of a fence's info string, lower-cased ("" when none). */
export function fenceLang(info: string): string {
	return (info.trim().split(/\s+/)[0] ?? '').toLowerCase().slice(0, 32);
}

// ---- Links --------------------------------------------------------------------

const WINDOWS_PATH = /^[A-Za-z]:[\\/]/;

/** An href that names a file on the person's computer rather than a web page: an
 * absolute POSIX path, a Windows path, `~/…`, `file://…`, or a relative path such as
 * `src/app.ts:12` (relative to the agent's working directory). */
export function isLocalPath(href: string): boolean {
	if (!href || href.startsWith('//') || href.startsWith('#') || href.startsWith('?')) return false;
	if (href.startsWith('/') || href.startsWith('~/') || WINDOWS_PATH.test(href) || /^file:\/\//i.test(href)) return true;
	return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href); // no scheme: relative path
}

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

export interface ParsedBlock {
	/** The tokens of one top-level block (an open…close run, or a single token). */
	tokens: Token[];
	/** Offsets in the full text: the block's first line start … its end (exclusive). */
	start: number;
	end: number;
	/** Offset of the newline ending the block's first line, -1 when that line is unterminated. */
	firstLineEnd: number;
	source: string;
}

/** Parses `src` (which starts at offset `base` of the whole text) and cuts the token
 * stream into top-level blocks with their source ranges. */
export function parseBlocks(md: Md, src: string, base: number, env: Env): { blocks: ParsedBlock[]; lines: string[] } {
	const tokens = md.parse(src, env);
	const lines = src.split('\n');
	const starts: number[] = new Array(lines.length + 1);
	starts[0] = 0;
	for (let i = 0; i < lines.length; i++) starts[i + 1] = starts[i] + lines[i].length + 1;
	const at = (line: number) => Math.min(starts[Math.min(line, lines.length)], src.length);
	const blocks: ParsedBlock[] = [];
	for (let i = 0; i < tokens.length; ) {
		let j = i;
		if (tokens[i].nesting === 1) while (j + 1 < tokens.length && !(tokens[j].level === 0 && tokens[j].nesting === -1)) j++;
		const map = tokens[i].map ?? [0, lines.length];
		const start = at(map[0]);
		const end = at(map[1]);
		const nl = src.indexOf('\n', start);
		blocks.push({ tokens: tokens.slice(i, j + 1), start: base + start, end: base + end, firstLineEnd: nl < 0 ? -1 : base + nl, source: src.slice(start, end) });
		i = j + 1;
	}
	return { blocks, lines };
}

/** Length of the common prefix of two strings. */
export function commonPrefix(a: string, b: string): number {
	if (b.startsWith(a)) return a.length;
	const n = Math.min(a.length, b.length);
	let i = 0;
	while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

/** Index of the first block that must be parsed again when the text changed after
 * offset `unchanged`: a block is final once the first line of the block after it is
 * complete (newline included) and unchanged, since only that line could still have
 * continued it (lazy paragraph lines, setext underlines, list items…). */
export function reparseFrom(blocks: readonly Pick<ParsedBlock, 'firstLineEnd'>[], unchanged: number): number {
	let m = 0;
	for (let i = 1; i < blocks.length; i++) {
		const nl = blocks[i].firstLineEnd;
		if (nl >= 0 && nl < unchanged) m = i;
		else break;
	}
	return m;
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
