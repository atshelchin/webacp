// Code highlighting. highlight.js (core + a fixed language set) is one lazy chunk,
// loaded the first time a code block names a language we support. Its HTML output is
// never given to an HTML parser: parseHljs() reads it with a strict grammar that knows
// only `<span class="hljs-…">`, `</span>`, text and the five escapes highlight.js
// writes; everything else stays literal text. toDom() then builds the spans.

/** Canonical language → aliases (all lower case). Keep in step with hljs.ts. */
const LANGUAGES: Record<string, string[]> = {
	bash: ['sh', 'shell', 'zsh', 'bash'],
	shell: ['console', 'shellsession'],
	c: ['h'],
	cpp: ['c++', 'cc', 'cxx', 'hpp', 'hh'],
	csharp: ['cs', 'c#'],
	css: [],
	scss: [],
	diff: ['patch'],
	dockerfile: ['docker'],
	go: ['golang'],
	graphql: ['gql'],
	ini: ['toml', 'cfg', 'conf'],
	java: [],
	javascript: ['js', 'jsx', 'mjs', 'cjs', 'node'],
	json: ['jsonc', 'json5'],
	kotlin: ['kt', 'kts'],
	markdown: ['md', 'mdx'],
	php: [],
	python: ['py', 'python3'],
	ruby: ['rb'],
	rust: ['rs'],
	sql: ['postgres', 'postgresql', 'mysql', 'sqlite'],
	swift: [],
	typescript: ['ts', 'tsx', 'mts', 'cts'],
	xml: ['html', 'xhtml', 'svg', 'svelte', 'vue', 'plist'],
	yaml: ['yml'],
};

const CANONICAL = new Map<string, string>();
for (const [name, aliases] of Object.entries(LANGUAGES)) {
	CANONICAL.set(name, name);
	for (const a of aliases) CANONICAL.set(a, name);
}

/** The highlight.js language for a fence label, or null when we do not highlight it. */
export function languageOf(label: string): string | null {
	return CANONICAL.get(label.trim().toLowerCase()) ?? null;
}

export const LANGUAGE_NAMES = Object.keys(LANGUAGES);

// ---- Strict reader of highlight.js output ------------------------------------------

export type HNode = string | { classes: string[]; children: HNode[] };

const MAX_DEPTH = 24;
const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'", '&#39;': "'" };
const SPAN_OPEN = /^<span class="([^"<>]*)">/;
const CLASS_RE = /^hljs-[a-z_-]+$/;

/** Parses highlight.js HTML into spans (only `hljs-*` classes kept) and text. */
export function parseHljs(html: string): HNode[] {
	const root: HNode[] = [];
	const stack: HNode[][] = [root];
	let text = '';
	const flush = () => {
		if (text) stack[stack.length - 1].push(text);
		text = '';
	};
	for (let i = 0; i < html.length; ) {
		const c = html[i];
		if (c === '<') {
			const open = SPAN_OPEN.exec(html.slice(i, i + 200));
			if (open && stack.length <= MAX_DEPTH) {
				flush();
				const node = { classes: open[1].split(/\s+/).filter((k) => CLASS_RE.test(k)), children: [] as HNode[] };
				stack[stack.length - 1].push(node);
				stack.push(node.children);
				i += open[0].length;
				continue;
			}
			if (html.startsWith('</span>', i) && stack.length > 1) {
				flush();
				stack.pop();
				i += 7;
				continue;
			}
		} else if (c === '&') {
			const end = html.indexOf(';', i);
			const entity = end > i && end - i < 8 ? html.slice(i, end + 1) : '';
			if (Object.hasOwn(ENTITIES, entity)) {
				text += ENTITIES[entity];
				i += entity.length;
				continue;
			}
		}
		text += c;
		i++;
	}
	flush();
	return root;
}

/** Builds the parsed nodes as DOM: `span` elements with class names, and text. */
export function toDom(nodes: HNode[], doc: Document = document): DocumentFragment {
	const frag = doc.createDocumentFragment();
	const add = (parent: Node, list: HNode[]) => {
		for (const n of list) {
			if (typeof n === 'string') parent.appendChild(doc.createTextNode(n));
			else if (!n.classes.length) add(parent, n.children);
			else {
				const span = doc.createElement('span');
				span.className = n.classes.join(' ');
				add(span, n.children);
				parent.appendChild(span);
			}
		}
	};
	add(frag, nodes);
	return frag;
}

// ---- Lazy loading ---------------------------------------------------------------------

interface Highlighter {
	highlight(code: string, language: string): string | null;
}

let engine: Highlighter | null = null;
let loading: Promise<Highlighter | null> | null = null;

/** Highlighting more than this is skipped (plain text): it would stall the page. */
export const MAX_HIGHLIGHT = 100_000;

export function loadHighlighter(): Promise<Highlighter | null> {
	loading ??= import('./hljs.ts').then(
		(m) => (engine = m),
		(e) => {
			console.warn('[rich] highlight.js failed to load', e);
			loading = null;
			return null;
		},
	);
	return loading;
}

const cache = new Map<string, HNode[]>();

function highlightNodes(h: Highlighter, code: string, language: string): HNode[] | null {
	const key = `${language}\n${code}`;
	let nodes = cache.get(key);
	if (!nodes) {
		const html = h.highlight(code, language);
		if (html === null) return null;
		nodes = parseHljs(html);
		if (cache.size >= 64) cache.delete(cache.keys().next().value!);
		cache.set(key, nodes);
	}
	return nodes;
}

/** Highlights `code` into the `code` element: synchronously when highlight.js is loaded
 * (no flash when a block is rebuilt), otherwise once it is. `done` is told whether it
 * was highlighted. Does nothing when the element's text changed meanwhile. */
export function highlightInto(el: HTMLElement, code: string, label: string, done?: (ok: boolean) => void): void {
	const language = languageOf(label);
	if (!language || code.length > MAX_HIGHLIGHT) return done?.(false);
	const apply = (h: Highlighter | null) => {
		const nodes = h && highlightNodes(h, code, language);
		if (!nodes || el.textContent !== code) return done?.(false);
		el.replaceChildren(toDom(nodes, el.ownerDocument));
		el.classList.add('hljs');
		done?.(true);
	};
	if (engine) apply(engine);
	else void loadHighlighter().then(apply);
}
