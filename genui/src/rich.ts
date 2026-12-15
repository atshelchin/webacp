// Rich message text: Markdown (markdown-it, no raw HTML) rendered from its token stream
// into DOM nodes we create, with math (KaTeX), highlighted code, Mermaid diagrams and
// inline GenUI blocks (```chart, ```graph, ```genui). Heavy libraries load on demand.
//
// Incremental: a container keeps its top-level blocks. When the text grows (streaming),
// blocks before the changed tail keep their DOM nodes untouched; only the tail is parsed
// and rebuilt, and a rebuilt block whose source is unchanged keeps its node too (finished
// figures are never recreated). An open code fence grows in place.
//
// markdown-it is a chunk of its own, preloaded next to the entry (loadMarkdown; the
// build adds a modulepreload for it). Text drawn before it is there shows as plain
// paragraphs and is redrawn in place, in one step, when it comes.
import { registerGuide } from './guides.ts';
import type { RuntimeOptions } from './runtime.ts';
import { type CodeView, codeBlock } from './rich/code.ts';
import { type BuildContext, buildTokens } from './rich/dom.ts';
import { type RichLabels, labels } from './rich/labels.ts';
import { type MarkdownItClass, type ParsedBlock, commonPrefix, createMarkdown, fenceClosed, fenceLang, isRichFence, mayHaveMath, parseBlocks, reparseFrom } from './rich/markdown.ts';
import { cancelMath, loadMath, mathLoaded } from './rich/math.ts';

export interface RichOptions {
	/** The text is still arriving: the last block may be incomplete. */
	streaming?: boolean;
	/** Origins allowed for absolute https URLs (links, images); empty: any https origin. */
	allowedOrigins?: readonly string[];
	/** A link to a local file (e.g. `src/app.ts:12`) was activated. */
	onOpenFile?(path: string): void;
	/** An image was clicked (e.g. to open a viewer). */
	onImageClick?(src: string, alt: string): void;
	/** Options for the runtimes of inline ```genui / ```chart / ```graph blocks, e.g. a
	 * `transport` so their `dispatch` actions reach the agent, `capabilities`, `confirm`,
	 * `onToast`. `mount` is ignored; `allowedOrigins` above wins. */
	runtime?: Partial<RuntimeOptions>;
}

/** Text beyond this many characters is cut off with a visible note. */
export const MAX_RICH_TEXT = 1_000_000;

interface Block {
	key: string;
	start: number;
	firstLineEnd: number;
	el: Node;
	cleanups: (() => void)[];
	/** An unclosed top-level code fence that grows in place while streaming. */
	live?: { view: CodeView; markup: string; info: string; content: string };
}

interface State {
	text: string;
	truncated: boolean;
	streaming: boolean;
	math: boolean;
	optionsKey: string;
	options: RichOptions;
	blocks: Block[];
	/** markdown-it env: link reference definitions, kept across partial parses. */
	env: Record<string, unknown>;
	note: HTMLElement | null;
	onMath?: () => void;
	/** Drawn as plain paragraphs (markdown-it not loaded yet); redrawn when it is. */
	plain: boolean;
	onMarkdown?: () => void;
	input: string;
}

const states = new WeakMap<HTMLElement, State>();
let mdPlain: ReturnType<typeof createMarkdown> | null = null;
let mdMath: ReturnType<typeof createMarkdown> | null = null;
let MarkdownIt: MarkdownItClass | null = null;
let mdLoading: Promise<void> | null = null;
const mdWaiting = new Set<() => void>();

/** Starts loading markdown-it (once; again after a failure). The page calls it first thing. */
export function loadMarkdown(): Promise<void> {
	mdLoading ??= import('./rich/markdown-it.ts').then(
		(m) => {
			MarkdownIt = m.default;
			const waiting = [...mdWaiting];
			mdWaiting.clear();
			for (const fn of waiting) fn();
		},
		(e) => {
			// The next render asks again (a network blip must not leave text plain for good).
			mdLoading = null;
			throw e;
		},
	);
	return mdLoading;
}

/** markdown-it is there: rich text renders at once. */
export const markdownLoaded = () => !!MarkdownIt;

function markdown() {
	if (!MarkdownIt) return null;
	const math = mathLoaded();
	if (math) return (mdMath ??= createMarkdown(MarkdownIt, math));
	return (mdPlain ??= createMarkdown(MarkdownIt));
}

/** Before markdown-it is there: the text as paragraphs (split at blank lines), as text nodes. */
function plainBlocks(src: string): Block[] {
	const blocks: Block[] = [];
	const re = /\n[ \t]*\n\s*/g;
	let start = 0;
	const add = (end: number) => {
		const source = src.slice(start, end);
		if (!source.trim()) return;
		const p = document.createElement('p');
		p.textContent = source.trim();
		const nl = src.indexOf('\n', start);
		// The key never matches a parsed block: the upgrade replaces every one of them.
		blocks.push({ key: `\u0001plain\u0000${source}`, start, firstLineEnd: nl < 0 || nl >= end ? -1 : nl, el: p, cleanups: [] });
	};
	for (let m = re.exec(src); m; m = re.exec(src)) {
		add(m.index);
		start = m.index + m[0].length;
	}
	add(src.length);
	return blocks;
}

const optionsKey = (o: RichOptions) => JSON.stringify([o.allowedOrigins ?? null, !!o.onOpenFile, !!o.onImageClick, !!o.runtime]);

const fenceText = (content: string) => (content.endsWith('\n') ? content.slice(0, -1) : content);

/** A block's identity: its source, plus what else changes how it renders. */
function keyOf(p: ParsedBlock, lines: readonly string[], streaming: boolean, math: boolean): string {
	let key = p.source;
	if (streaming && p.tokens.some((t) => t.type === 'fence' && !fenceClosed(t, lines))) key += '\u0000open';
	if (math && mayHaveMath(p.source)) key += '\u0000math';
	return key;
}

function dispose(b: Block): void {
	for (const fn of b.cleanups) {
		try {
			fn();
		} catch (e) {
			console.warn('[rich] cleanup failed', e);
		}
	}
	b.cleanups = [];
	b.el.parentNode?.removeChild(b.el);
}

function build(p: ParsedBlock, key: string, lines: readonly string[], st: State): Block {
	const block: Block = { key, start: p.start, firstLineEnd: p.firstLineEnd, el: null as unknown as Node, cleanups: [] };
	const t = p.tokens[0];
	if (p.tokens.length === 1 && t.type === 'fence' && !isRichFence(fenceLang(t.info)) && st.streaming && !fenceClosed(t, lines)) {
		const view = codeBlock(fenceText(t.content), fenceLang(t.info), { live: true });
		block.live = { view, markup: t.markup, info: t.info, content: t.content };
		block.el = view.el;
		return block;
	}
	const ctx: BuildContext = {
		allowedOrigins: st.options.allowedOrigins,
		handlers: () => st.options,
		hasOpenFile: !!st.options.onOpenFile,
		hasImageClick: !!st.options.onImageClick,
		runtime: st.options.runtime,
		streaming: st.streaming,
		lines,
		cleanups: block.cleanups,
	};
	let frag: DocumentFragment;
	try {
		frag = buildTokens(p.tokens, ctx);
	} catch (e) {
		// Never leave a hole: show the block's source as text.
		console.warn('[rich] could not render a block', e);
		frag = document.createDocumentFragment();
		const pre = document.createElement('p');
		pre.textContent = p.source;
		frag.append(pre);
	}
	if (frag.childNodes.length === 1) block.el = frag.firstChild!;
	else {
		const group = document.createElement('div');
		group.className = 'g-rich-group';
		group.append(frag);
		block.el = group;
	}
	return block;
}

/** Grows an open code fence in place; false when `p` is not its continuation. */
function grow(b: Block, p: ParsedBlock, key: string, lines: readonly string[], st: State): boolean {
	const live = b.live;
	const t = p.tokens[0];
	if (!live || p.tokens.length !== 1 || t.type !== 'fence' || t.markup !== live.markup || t.info !== live.info || !t.content.startsWith(live.content)) return false;
	const next = fenceText(t.content);
	const open = st.streaming && !fenceClosed(t, lines);
	if (open && next.startsWith(live.view.text)) live.view.append(next.slice(live.view.text.length));
	else live.view.set(next, open);
	live.content = t.content;
	if (!open) b.live = undefined;
	b.key = key;
	b.start = p.start;
	b.firstLineEnd = p.firstLineEnd;
	return true;
}

/** Renders `text` into `container`. Calling it again on the same container with a longer
 * text while streaming is cheap: finished blocks are kept, not recreated. */
export function renderRich(container: HTMLElement, text: string, options: RichOptions = {}): void {
	const input = typeof text === 'string' ? text : String(text ?? '');
	let src = input.length > MAX_RICH_TEXT ? input.slice(0, MAX_RICH_TEXT) : input;
	const truncated = src.length < input.length;
	if (src.includes('\r')) src = src.replace(/\r\n?/g, '\n');
	const streaming = !!options.streaming;
	const okey = optionsKey(options);
	let st = states.get(container);
	if (!st) {
		st = { text: '', truncated: false, streaming, math: false, optionsKey: okey, options, blocks: [], env: {}, note: null, plain: false, input: '' };
		states.set(container, st);
		container.replaceChildren();
		container.classList.add('g-rich');
	}
	const state = st;
	state.options = options;
	state.input = input;
	const math = !!mathLoaded();
	const md = markdown();
	if (state.text === src && state.optionsKey === okey && state.streaming === streaming && state.math === math && state.truncated === truncated && state.plain === !md) return;

	if (!md) {
		if (!state.onMarkdown) {
			state.onMarkdown = () => {
				state.onMarkdown = undefined;
				if (states.get(container) === state) renderRich(container, state.input, state.options);
			};
			mdWaiting.add(state.onMarkdown);
		}
		loadMarkdown().catch(() => {});
	}

	if (!math && !state.onMath && mayHaveMath(src)) {
		state.onMath = () => {
			state.onMath = undefined;
			if (states.get(container) === state) renderRich(container, state.input, state.options);
		};
		loadMath(state.onMath);
	}

	let m = 0;
	if (state.optionsKey !== okey) {
		for (const b of state.blocks) dispose(b);
		state.blocks = [];
		state.env = {};
	} else if (state.math === math && !state.plain && md) {
		m = reparseFrom(state.blocks, commonPrefix(state.text, src));
	}
	state.optionsKey = okey;
	state.streaming = streaming;
	state.math = math;
	state.text = src;
	state.truncated = truncated;
	state.plain = !md;

	const from = m === 0 ? 0 : state.blocks[m].start;
	const old = state.blocks.slice(m);
	if (!md) {
		for (const b of old) dispose(b);
		state.blocks = plainBlocks(src);
		place(container, state, truncated);
		return;
	}
	const { blocks: parsed, lines } = parseBlocks(md, src.slice(from), from, state.env);
	const reusable = new Map<string, Block[]>();
	for (const b of old) {
		if (b.live) continue;
		const list = reusable.get(b.key);
		if (list) list.push(b);
		else reusable.set(b.key, [b]);
	}
	const used = new Set<Block>();
	const next = state.blocks.slice(0, m);
	parsed.forEach((p, i) => {
		const key = keyOf(p, lines, streaming, math);
		const same = reusable.get(key)?.find((b) => !used.has(b));
		if (same) {
			same.start = p.start;
			same.firstLineEnd = p.firstLineEnd;
			used.add(same);
			next.push(same);
			return;
		}
		const prev = old[i];
		if (prev?.live && !used.has(prev) && grow(prev, p, key, lines, state)) {
			used.add(prev);
			next.push(prev);
			return;
		}
		next.push(build(p, key, lines, state));
	});
	for (const b of old) if (!used.has(b)) dispose(b);
	state.blocks = next;
	place(container, state, truncated);
}

/** Puts the blocks (and the truncation note) in order, moving only nodes out of place. */
function place(container: HTMLElement, state: State, truncated: boolean): void {
	const next = state.blocks;
	if (truncated && !state.note) {
		state.note = document.createElement('p');
		state.note.className = 'g-rich-note';
		state.note.textContent = labels.truncated;
	}
	if (!truncated && state.note) {
		state.note.remove();
		state.note = null;
	}
	if (state.note && state.note.parentNode !== container) container.append(state.note);
	let ref: Node | null = state.note;
	for (let i = next.length - 1; i >= 0; i--) {
		const node = next[i].el;
		if (node.parentNode !== container || node.nextSibling !== ref) container.insertBefore(node, ref);
		ref = node;
	}
}

/** Releases what renderRich attached to `container`: inline runtimes, diagrams, pending
 * loads. Call it before discarding the container (the DOM is left as it is, except that
 * inline UIs are emptied). */
export function disposeRich(container: HTMLElement): void {
	const st = states.get(container);
	if (!st) return;
	states.delete(container);
	if (st.onMath) cancelMath(st.onMath);
	if (st.onMarkdown) mdWaiting.delete(st.onMarkdown);
	for (const b of st.blocks) {
		for (const fn of b.cleanups) {
			try {
				fn();
			} catch (e) {
				console.warn('[rich] cleanup failed', e);
			}
		}
		b.cleanups = [];
	}
}

/** Localizes the visible strings of rich content (Copy, Copied, placeholders…). */
export function setRichLabels(next: Partial<RichLabels>): void {
	const { drawing, unreadable, ...flat } = next;
	Object.assign(labels, flat);
	if (drawing) Object.assign(labels.drawing, drawing);
	if (unreadable) Object.assign(labels.unreadable, unreadable);
}

registerGuide('rich', 'Rich message text: Markdown, math, code, diagrams, charts and inline UI', async () => (await import('./rich/guide.ts')).RICH_GUIDE());
