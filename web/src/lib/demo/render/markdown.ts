// Markdown for the agent's replies. Raw HTML in a reply is shown as text
// (`html: false`): the agent's words never become markup in this page.
import { withoutLine } from '../files/path.ts';
export { withoutLine } from '../files/path.ts';
import MarkdownIt, { type Env, type MarkdownIt as Md } from 'markdown-it';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
// GenUI's, by relative path: it imports no packages, so web's checks need none of genui's.
import { isLocalPath, mayHaveMath, parseBlocks, reparseFrom } from '../../../../../genui/src/rich/markdown-text.ts';

for (const [name, lang] of Object.entries({ bash, css, diff, go, javascript, json, markdown, python, rust, sql, typescript, xml, yaml })) {
	hljs.registerLanguage(name, lang);
}
const aliases: Record<string, string> = { sh: 'bash', shell: 'bash', zsh: 'bash', js: 'javascript', ts: 'typescript', html: 'xml', svelte: 'xml', md: 'markdown', yml: 'yaml', py: 'python', rs: 'rust' };

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The path a link to a file on the person's computer names (isLocalPath: an absolute path, a Windows path,
 * file://, or a relative one, from the conversation's folder). Opened on the device by the page, not navigated to. */
function localPath(href: string): string {
	if (!href.startsWith('file://')) return withoutLine(safeDecode(href));
	const path = safeDecodeComponent(href.slice('file://'.length));
	return withoutLine(/^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path); // file:///C:/… is C:/…
}
const safeDecodeComponent = (s: string) => {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
};
const safeDecode = (s: string) => {
	try {
		return decodeURI(s);
	} catch {
		return s;
	}
};

/** The path in inline code that may name a file (`files/report.html`, `/Users/me/a.pdf`, `README.md:12`): it becomes a
 * link once the computer says the file is there. Not a command, not a web address. */
export function filePathIn(code: string): string | null {
	const s = withoutLine(code.trim());
	if (s.length < 3 || s.length > 400 || /[\n<>"|*?`$]/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.startsWith('-')) return null;
	// Absolute, from home, or explicitly relative (spaces allowed).
	if (/^(\/(?!\/)|~[\\/]|\.\.?[\\/]|[A-Za-z]:[\\/])/.test(s)) return s;
	if (/\s/.test(s)) return null;
	// Otherwise a relative path or a name with a file extension.
	return /^[^\\/]*[\p{L}\p{N}_-][^\\/]*(?:[\\/][^\\/]+)*\.[A-Za-z][A-Za-z0-9]{0,7}$/u.test(s) && /[\p{L}_-]/u.test(s.replace(/\.[^.]*$/, '')) ? s : null;
}

/** What math needs: KaTeX, and the markdown-it plugin that finds $…$ (both in ./math.ts). */
export type MathKit = { katex: unknown; texmath: (md: Md, options: unknown) => void };

function createMarkdown(math?: MathKit): Md {
	const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
	// $…$ and $$…$$, and \(…\) / \[…\]: math typeset by KaTeX (errors shown in place).
	if (math) md.use(math.texmath, { engine: math.katex, delimiters: ['dollars', 'brackets'], katexOptions: { throwOnError: false } });

	md.renderer.rules.fence = (tokens, idx) => {
		const token = tokens[idx];
		const label = token.info.trim().split(/\s+/)[0] ?? '';
		const lang = aliases[label] ?? label;
		const body = lang && hljs.getLanguage(lang) ? hljs.highlight(token.content, { language: lang, ignoreIllegals: true }).value : escape(token.content);
		const lineTotal = token.content ? token.content.replace(/\n$/, '').split('\n').length : 0;
		const collapse = lineTotal > 32;
		const meta = lineTotal > 1 ? ` · ${lineTotal}` : '';
		const footer = collapse ? `<button type="button" class="expand-code">Show all ${lineTotal} lines</button>` : '';
		return `<div class="code${collapse ? ' is-collapsible collapsed' : ''}" data-lines="${lineTotal}"><div class="code-head"><span class="code-lang">${escape(label || 'text')}${meta}</span><div class="code-btns"><button type="button" class="wrap-code" aria-pressed="false">Wrap</button><button type="button" class="copy-code">Copy</button></div></div><pre><code class="hljs">${body}</code></pre>${footer}</div>`;
	};

	// Let `file:` and Windows paths through as links (they become buttons).
	const defaultValidate = md.validateLink.bind(md);
	md.validateLink = (url: string) => /^[A-Za-z]:[\\/]/.test(url) || url.startsWith('file://') || defaultValidate(url);

	const defaultLink = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
	md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
		const href = String(tokens[idx].attrGet('href') ?? '');
		if (isLocalPath(href)) {
			tokens[idx].attrSet('data-webacp-file', localPath(href));
			tokens[idx].attrSet('href', '#');
		} else {
			tokens[idx].attrSet('target', '_blank');
			tokens[idx].attrSet('rel', 'noopener noreferrer');
		}
		return defaultLink(tokens, idx, options, env, self);
	};

	// Inline code that may name a file: marked for the page to check (`Markdown.svelte`).
	const defaultCode = md.renderer.rules.code_inline!;
	md.renderer.rules.code_inline = (tokens, idx, options, env, self) => {
		const path = filePathIn(tokens[idx].content);
		if (path) tokens[idx].attrSet('data-webacp-maybe', path);
		return defaultCode(tokens, idx, options, env, self);
	};
	return md;
}

// KaTeX is most of what rendering weighs, and most replies have no math: it is loaded
// the first time a text may have some. A text without math renders the same either way
// (texmath only acts on what it finds), so until then the plain instance is used.
const plain = createMarkdown();
let withMath: Md | null = null;
let mathLoading: Promise<void> | null = null;

/** Math from now on, for every text. */
export function useMath(kit: MathKit) {
	withMath ??= createMarkdown(kit);
}

/** Loads KaTeX (once; again after a failure, so a network blip is not for good). */
export function loadMath(): Promise<void> {
	mathLoading ??= import('./math.ts').then(useMath, (e) => {
		mathLoading = null;
		throw e;
	});
	return mathLoading;
}

/** `text` may have math and KaTeX is not here yet: render it once loadMath() is done. */
export const waitsForMath = (text: string) => !withMath && mayHaveMath(text);

const current = () => withMath ?? plain;

export const renderMarkdown = (text: string): string => current().render(text);

/** A text rendered block by block: its top-level blocks as markdown-it cuts them.
 * Joined, the blocks' HTML is exactly renderMarkdown(text). */
export interface Rendered {
	text: string;
	blocks: { start: number; firstLineEnd: number; html: string }[];
	md: Md;
	/** It defines a link reference, which can change any block before it: each render is whole. */
	whole: boolean;
}

/** Renders `text`, keeping the blocks of `prev` (an earlier render, usually of a shorter
 * text: a reply streaming in) that the change cannot reach. A block is final once the
 * first line of the block after it is complete and unchanged, since only that line
 * could have continued it (genui's reparseFrom); everything after is rendered again. */
export function renderBlocks(text: string, prev?: Rendered): Rendered {
	// markdown-it reads \r\n and \r as \n: so do the offsets here.
	if (text.includes('\r')) text = text.replace(/\r\n?/g, '\n');
	const md = current();
	// Only text added at the end keeps blocks (an edit elsewhere is rendered whole).
	let keep = prev && prev.md === md && !prev.whole && text.startsWith(prev.text) ? reparseFrom(prev.blocks, prev.text.length) : 0;
	// A display formula takes in every line up to its closing $$ or \], even blank lines
	// and lines that look like a list, which were blocks of their own until then: when
	// one of those marks is written, everything is rendered again.
	if (keep && md === withMath && /\$\$|\\\]/.test(text.slice(prev!.text.length - 1))) keep = 0;
	const from = keep ? prev!.blocks[keep].start : 0;
	const env: Env = {};
	const parsed = parseBlocks(md, text.slice(from), from, env).blocks;
	const whole = Object.keys(env.references ?? {}).length > 0;
	if (whole && keep) return renderBlocks(text);
	const blocks = keep ? prev!.blocks.slice(0, keep) : [];
	for (const b of parsed) blocks.push({ start: b.start, firstLineEnd: b.firstLineEnd, html: md.renderer.render(b.tokens, md.options, env) });
	return { text, blocks, md, whole };
}

export type CodeBlockLabels = {
	copy: string;
	copied: string;
	wrap?: string;
	unwrap?: string;
	collapse?: string;
	showAllLines?: (n: number) => string;
};

/** Code block toolbar buttons inside rendered Markdown (one listener per container). */
export function copyCodeButtons(node: HTMLElement, labels?: () => CodeBlockLabels) {
	const currentLabels = () => ({
		copy: 'Copy',
		copied: 'Copied',
		wrap: 'Wrap',
		unwrap: 'No wrap',
		collapse: 'Collapse',
		showAllLines: (n: number) => `Show all ${n} lines`,
		...labels?.()
	});
	const onClick = async (event: MouseEvent) => {
		const target = event.target as HTMLElement;
		const copyBtn = target.closest('.copy-code');
		if (copyBtn) {
			const code = copyBtn.closest('.code')?.querySelector('pre')?.textContent ?? '';
			await navigator.clipboard.writeText(code);
			const l = currentLabels();
			copyBtn.textContent = l.copied;
			setTimeout(() => (copyBtn.textContent = currentLabels().copy), 1500);
			return;
		}
		const wrapBtn = target.closest('.wrap-code');
		if (wrapBtn) {
			const box = wrapBtn.closest('.code');
			if (!box) return;
			const wrapped = box.classList.toggle('wrapped');
			wrapBtn.setAttribute('aria-pressed', String(wrapped));
			const l = currentLabels();
			wrapBtn.textContent = wrapped ? l.unwrap : l.wrap;
			return;
		}
		const expandBtn = target.closest('.expand-code');
		if (expandBtn) {
			const box = expandBtn.closest<HTMLElement>('.code');
			if (!box) return;
			const collapsed = box.classList.toggle('collapsed');
			const n = Number(box.dataset.lines || 0);
			const l = currentLabels();
			expandBtn.textContent = collapsed ? l.showAllLines(n) : l.collapse;
		}
	};
	node.addEventListener('click', onClick);
	return { destroy: () => node.removeEventListener('click', onClick) };
}
