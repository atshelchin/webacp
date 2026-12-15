// Markdown for the agent's replies. Raw HTML in a reply is shown as text
// (`html: false`): the agent's words never become markup in this page.
import MarkdownIt from 'markdown-it';
// @ts-expect-error: no types are published for markdown-it-texmath
import texmath from 'markdown-it-texmath';
import katex from 'katex';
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

for (const [name, lang] of Object.entries({ bash, css, diff, go, javascript, json, markdown, python, rust, sql, typescript, xml, yaml })) {
	hljs.registerLanguage(name, lang);
}
const aliases: Record<string, string> = { sh: 'bash', shell: 'bash', zsh: 'bash', js: 'javascript', ts: 'typescript', html: 'xml', svelte: 'xml', md: 'markdown', yml: 'yaml', py: 'python', rs: 'rust' };

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
// $…$ and $$…$$, and \(…\) / \[…\]: math typeset by KaTeX (errors shown in place).
md.use(texmath, { engine: katex, delimiters: ['dollars', 'brackets'], katexOptions: { throwOnError: false } });

md.renderer.rules.fence = (tokens, idx) => {
	const token = tokens[idx];
	const label = token.info.trim().split(/\s+/)[0] ?? '';
	const lang = aliases[label] ?? label;
	const body = lang && hljs.getLanguage(lang) ? hljs.highlight(token.content, { language: lang, ignoreIllegals: true }).value : escape(token.content);
	return `<div class="code"><div class="code-head"><span>${escape(label || 'text')}</span><button type="button" class="copy-code">Copy</button></div><pre><code class="hljs">${body}</code></pre></div>`;
};

/** A path without the line number an agent may put after it (`src/a.rs:12`, `a.md#L3-L9`). */
export const withoutLine = (path: string) => path.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/, '').replace(/(?<=[^\s:]):\d+(?::\d+)?$/, '');

/** A link to a file on the person's computer: an absolute path, a Windows path, file://, or a relative one (from the
 * conversation's folder: a web address has a scheme). Opened on the device by the page, not navigated to. */
const isLocalPath = (href: string) =>
	/^\/(?!\/)/.test(href) || /^[A-Za-z]:[\\/]/.test(href) || href.startsWith('file://') || (href !== '' && !/^([a-z][a-z0-9+.-]*:|\/\/|#|\?)/i.test(href));
const localPath = (href: string) => withoutLine(href.startsWith('file://') ? decodeURIComponent(href.slice('file://'.length)) : safeDecode(href));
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

export const renderMarkdown = (text: string): string => md.render(text);

/** Copy buttons inside rendered Markdown (one listener per container). */
export function copyCodeButtons(node: HTMLElement) {
	const onClick = async (event: MouseEvent) => {
		const button = (event.target as HTMLElement).closest('.copy-code');
		if (!button) return;
		const code = button.closest('.code')?.querySelector('pre')?.textContent ?? '';
		await navigator.clipboard.writeText(code);
		button.textContent = 'Copied';
		setTimeout(() => (button.textContent = 'Copy'), 1500);
	};
	node.addEventListener('click', onClick);
	return { destroy: () => node.removeEventListener('click', onClick) };
}
