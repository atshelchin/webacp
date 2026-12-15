// markdown-it token stream → DOM nodes created here (createElement / text nodes).
// Agent text never reaches an HTML parser: only tags from a fixed list are created,
// links and images pass classifyHref / validateUrl, and the only foreign markup is
// what KaTeX, highlight.js and mermaid produce, each contained in its own module.
import { icon } from '../icons/icons.ts';
import { validateUrl } from '../core/protocol.ts';
import type { RuntimeOptions } from '../core/runtime.ts';
import { codeBlock } from './code.ts';
import { MAX_EMBED_DEPTH, embedBlock, embedDepth, unreadable } from './embed.ts';
import { labels } from './labels.ts';
import { type Token, classifyHref, fenceClosed, fenceLang, isRichFence, taskMarker } from './markdown.ts';
import { renderMath } from './math.ts';
import { diagramBlock } from './diagram.ts';

export interface DomOptions {
	allowedOrigins?: readonly string[];
	/** Read at click time, so a later renderRich call can change the handlers. */
	handlers(): { onOpenFile?(path: string): void; onImageClick?(src: string, alt: string): void };
	hasOpenFile: boolean;
	hasImageClick: boolean;
	runtime?: Partial<RuntimeOptions>;
}

export interface BuildContext extends DomOptions {
	/** The text may still grow: unclosed fences are drawn as in progress. */
	streaming: boolean;
	/** Lines of the parsed source (to see whether a fence is closed). */
	lines: readonly string[];
	/** Teardown for what the block created (runtimes, diagrams). */
	cleanups: (() => void)[];
}

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
const INLINE_TAGS: Record<string, string> = { em_open: 'em', strong_open: 'strong', s_open: 's' };

const attr = (t: Token, name: string) => String(t.attrGet(name) ?? '');

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] => {
	const e = document.createElement(tag);
	if (className) e.className = className;
	return e;
};

function dots(): HTMLElement {
	const d = el('span', 'g-rich-dots');
	d.setAttribute('aria-hidden', 'true');
	d.append(el('i'), el('i'), el('i'));
	return d;
}

/** The calm placeholder of a rich block still being written. */
export function pending(kind: string): HTMLElement {
	const p = el('div', 'g-rich-pending');
	p.dataset.state = 'pending';
	p.setAttribute('role', 'status');
	const t = el('span');
	t.textContent = labels.drawing[kind] ?? labels.drawing.genui;
	p.append(dots(), t);
	return p;
}

/** Plain text of inline tokens (image alt text). */
function plain(tokens: readonly Token[] | null): string {
	let s = '';
	for (const t of tokens ?? []) s += t.children ? plain(t.children) : t.type === 'softbreak' || t.type === 'hardbreak' ? ' ' : t.content;
	return s;
}

function fileButton(path: string, ctx: DomOptions): HTMLElement {
	if (!ctx.hasOpenFile) {
		const s = el('span', 'g-rich-file');
		s.title = path;
		return s;
	}
	const b = el('button', 'g-rich-file g-link');
	b.type = 'button';
	b.title = labels.openFile.replace('{path}', path);
	b.addEventListener('click', (e) => {
		e.preventDefault();
		ctx.handlers().onOpenFile?.(path);
	});
	return b;
}

/** `text`: the link's first text token; a linkified URL written without a scheme is fuzzy. */
function link(t: Token, text: Token | undefined, ctx: DomOptions): HTMLElement {
	const href = attr(t, 'href');
	const fuzzy = t.markup === 'linkify' && !!text && !/^[a-z][a-z0-9+.-]*:/i.test(text.content);
	const target = classifyHref(href, ctx.allowedOrigins, fuzzy, ctx.hasOpenFile);
	if (!target) return el('span', 'g-rich-unlinked');
	if (target.kind === 'file') return fileButton(target.path, ctx);
	const a = el('a', 'g-link');
	a.href = target.url;
	a.target = '_blank';
	a.rel = 'noopener noreferrer';
	const title = attr(t, 'title');
	if (title) a.title = title.slice(0, 300);
	return a;
}

function image(t: Token, ctx: DomOptions): Node {
	const src = attr(t, 'src');
	const alt = plain(t.children).slice(0, 500);
	const local = classifyHref(src, ctx.allowedOrigins, false, ctx.hasOpenFile);
	if (local?.kind === 'file') {
		const b = fileButton(local.path, ctx);
		b.append(icon('image', { size: 14 }), document.createTextNode(alt || local.path));
		return b;
	}
	const url = validateUrl(src, 'image', ctx.allowedOrigins);
	if (!url) {
		const s = el('span', 'g-rich-img-missing');
		s.textContent = alt;
		return s;
	}
	const img = el('img', 'g-rich-img');
	img.alt = alt;
	img.loading = 'lazy';
	img.decoding = 'async';
	img.referrerPolicy = 'no-referrer';
	const title = attr(t, 'title');
	if (title) img.title = title.slice(0, 300);
	img.addEventListener('error', () => img.replaceWith(Object.assign(el('span', 'g-rich-img-missing'), { textContent: alt })), { once: true });
	img.src = url;
	if (!ctx.hasImageClick) return img;
	const b = el('button', 'g-rich-img-button');
	b.type = 'button';
	b.setAttribute('aria-label', alt ? `${labels.openImage}: ${alt}` : labels.openImage);
	b.append(img);
	b.addEventListener('click', () => ctx.handlers().onImageClick?.(url, alt));
	return b;
}

/** Inline tokens (the children of an `inline` token) into `parent`. */
export function renderInline(children: readonly Token[], parent: Node, ctx: DomOptions): void {
	const stack: Node[] = [parent];
	for (let k = 0; k < children.length; k++) {
		const t = children[k];
		const top = stack[stack.length - 1];
		switch (t.type) {
			case 'text':
			case 'text_special':
			case 'html_inline':
				if (t.content) top.appendChild(document.createTextNode(t.content));
				break;
			case 'softbreak':
				top.appendChild(document.createTextNode('\n'));
				break;
			case 'hardbreak':
				top.appendChild(el('br'));
				break;
			case 'code_inline': {
				const c = el('code', 'g-md-code');
				c.textContent = t.content;
				top.appendChild(c);
				break;
			}
			case 'em_open':
			case 'strong_open':
			case 's_open': {
				const e = document.createElement(INLINE_TAGS[t.type]);
				top.appendChild(e);
				stack.push(e);
				break;
			}
			case 'link_open': {
				const a = link(t, children[k + 1], ctx);
				top.appendChild(a);
				stack.push(a);
				break;
			}
			case 'em_close':
			case 'strong_close':
			case 's_close':
			case 'link_close':
				if (stack.length > 1) stack.pop();
				break;
			case 'image':
				top.appendChild(image(t, ctx));
				break;
			case 'math_inline':
				top.appendChild(renderMath(t.content, false));
				break;
			case 'math_inline_double':
				top.appendChild(renderMath(t.content, true));
				break;
			default:
				if (t.content) top.appendChild(document.createTextNode(t.content));
		}
	}
}

function fence(t: Token, ctx: BuildContext): Node {
	const lang = fenceLang(t.info);
	const closed = !ctx.streaming || fenceClosed(t, ctx.lines);
	const content = t.content.endsWith('\n') ? t.content.slice(0, -1) : t.content;
	if (isRichFence(lang) && embedDepth() < MAX_EMBED_DEPTH) {
		if (!closed) return pending(lang);
		if (lang === 'mermaid') {
			const view = diagramBlock(content);
			ctx.cleanups.push(view.dispose);
			return view.el;
		}
		try {
			const view = embedBlock(lang, content, ctx);
			ctx.cleanups.push(view.dispose);
			return view.el;
		} catch (e) {
			return unreadable(lang, (e as Error).message);
		}
	}
	const view = codeBlock(content, lang, { live: !closed });
	return view.el;
}

/** Builds one top-level block (or any token run) and returns its nodes. */
export function buildTokens(tokens: readonly Token[], ctx: BuildContext): DocumentFragment {
	const root = document.createDocumentFragment();
	const stack: Node[] = [root];
	const top = () => stack[stack.length - 1];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		switch (t.type) {
			case 'inline':
				renderInline(t.children ?? [], top(), ctx);
				break;
			case 'fence':
				top().appendChild(fence(t, ctx));
				break;
			case 'code_block':
				top().appendChild(codeBlock(t.content.replace(/\n$/, ''), '').el);
				break;
			case 'hr':
				top().appendChild(el('hr'));
				break;
			case 'math_block':
			case 'math_block_eqno':
				top().appendChild(renderMath(t.content, true, t.type === 'math_block_eqno' ? t.info.slice(0, 20) : ''));
				break;
			default:
				if (t.nesting === 1) {
					if (t.hidden || !BLOCK_TAGS.has(t.tag)) {
						stack.push(top()); // tight-list paragraphs: no <p>
						continue;
					}
					const e = document.createElement(t.tag);
					if (t.tag === 'table') {
						const wrap = el('div', 'g-rich-table');
						wrap.tabIndex = 0;
						wrap.setAttribute('role', 'region');
						wrap.setAttribute('aria-label', labels.table);
						wrap.append(e);
						top().appendChild(wrap);
					} else top().appendChild(e);
					if (t.tag === 'ol') {
						const start = t.attrGet('start') === null ? 1 : Number(attr(t, 'start'));
						if (Number.isInteger(start) && start !== 1 && start >= 0 && start < 1e9) (e as HTMLOListElement).start = start;
					}
					if (t.tag === 'th' || t.tag === 'td') {
						const align = /text-align:(left|right|center)/.exec(attr(t, 'style'))?.[1];
						if (align) e.dataset.align = align;
						if (t.tag === 'th') e.setAttribute('scope', 'col');
					}
					if (t.tag === 'li') taskItem(tokens, i, e);
					stack.push(e);
				} else if (t.nesting === -1) {
					const done = stack.pop();
					if ((t.tag === 'ul' || t.tag === 'ol') && done instanceof HTMLElement && done.querySelector(':scope > li.g-task')) done.classList.add('g-tasks');
					if (stack.length === 0) stack.push(root);
				} else if (t.content) {
					top().appendChild(document.createTextNode(t.content));
				}
		}
	}
	return root;
}

/** `- [ ] text` / `- [x] text`: a disabled checkbox, the marker removed from the text. */
function taskItem(tokens: readonly Token[], i: number, li: HTMLElement): void {
	const inline = tokens[i + 1]?.type === 'paragraph_open' ? tokens[i + 2] : undefined;
	const first = inline?.type === 'inline' ? inline.children?.[0] : undefined;
	if (!first || first.type !== 'text') return;
	const mark = taskMarker(first.content);
	if (!mark) return;
	first.content = first.content.slice(mark.length);
	li.classList.add('g-task');
	// A read-only checkbox the stylesheet can draw legibly (a disabled <input> is greyed out).
	const box = el('span', 'g-task-box');
	box.setAttribute('role', 'checkbox');
	box.setAttribute('aria-checked', String(mark.checked));
	box.setAttribute('aria-readonly', 'true');
	if (mark.checked) box.append(icon('check', { size: 12 }));
	li.dataset.checked = String(mark.checked);
	li.append(box);
}
