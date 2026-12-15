// A code block: header (language or file name + Copy), a scrollable <pre>, highlighting
// applied in place. Shared by Markdown fences and the `code` component.
import { icon } from '../icons/icons.ts';
import { highlightInto } from './highlight.ts';
import { labels } from './labels.ts';
import { whenNear } from './near.ts';

export interface CodeView {
	el: HTMLElement;
	/** The <code> element. */
	code: HTMLElement;
	/** Replaces the text (and highlights it unless `live`). */
	set(text: string, live?: boolean): void;
	/** Appends text while it streams in (no highlighting until `set` without live). */
	append(text: string): void;
	readonly text: string;
}

async function copyText(text: string, from: HTMLElement): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		// No clipboard API (insecure context, permissions): select the text and use the legacy command.
		const sel = getSelection();
		if (!sel) return false;
		const range = document.createRange();
		range.selectNodeContents(from);
		sel.removeAllRanges();
		sel.addRange(range);
		try {
			return document.execCommand('copy');
		} finally {
			sel.removeAllRanges();
		}
	}
}

/** `lang`: the fence's language word (highlighted when supported, shown in the header);
 * `label` (e.g. a file name) is shown instead of the language when given. */
export function codeBlock(text: string, lang: string, o: { label?: string; live?: boolean } = {}): CodeView {
	const el = document.createElement('figure');
	el.className = 'g-rich-code';
	const head = document.createElement('div');
	head.className = 'g-rich-code-head';
	const name = document.createElement(o.label ? 'figcaption' : 'span');
	name.className = 'g-rich-code-lang';
	name.textContent = o.label || lang || labels.plainText;
	if (lang) el.dataset.lang = lang;
	const copy = document.createElement('button');
	copy.type = 'button';
	copy.className = 'g-rich-copy';
	const word = document.createElement('span');
	word.textContent = labels.copy;
	word.setAttribute('aria-live', 'polite');
	copy.append(icon('copy', { size: 14 }), word);
	copy.title = labels.copyCode;
	head.append(name, copy);
	const pre = document.createElement('pre');
	pre.className = 'g-rich-pre';
	pre.tabIndex = 0;
	const code = document.createElement('code');
	code.className = 'g-rich-code-text';
	pre.append(code);
	el.append(head, pre);

	let source = '';
	let timer: ReturnType<typeof setTimeout> | undefined;
	let waiting = () => {};
	copy.addEventListener('click', async () => {
		const ok = await copyText(source, code);
		clearTimeout(timer);
		word.textContent = ok ? labels.copied : labels.copyFailed;
		copy.replaceChild(icon(ok ? 'check' : 'x', { size: 14 }), copy.firstChild!);
		copy.dataset.state = ok ? 'copied' : 'failed';
		timer = setTimeout(() => {
			word.textContent = labels.copy;
			copy.replaceChild(icon('copy', { size: 14 }), copy.firstChild!);
			delete copy.dataset.state;
		}, 1500);
	});

	const view: CodeView = {
		el,
		code,
		get text() {
			return source;
		},
		set(next, live = false) {
			if (next === source && code.classList.contains('hljs')) return;
			source = next;
			code.classList.remove('hljs');
			code.textContent = next;
			waiting();
			if (!live && lang) waiting = whenNear(code, () => highlightInto(code, next, lang));
		},
		append(more) {
			if (!more) return;
			waiting();
			source += more;
			code.classList.remove('hljs');
			code.append(more);
		},
	};
	view.set(text, o.live);
	return view;
}
