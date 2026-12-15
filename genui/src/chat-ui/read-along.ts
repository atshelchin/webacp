// Read-along in the thread: a reply's view turns what it shows into sentences
// (DOM text ranges, never the Markdown), the page highlights the sentence and the
// word being said with the CSS Custom Highlight API (no wrapping spans, the rich
// text DOM is never touched), keeps the word in view unless the person scrolled
// away, and shows a small player in the message being read. While a message is
// read, a tap on one of its sentences plays from there (paused: says the word).
import { RATES } from '../chat/read-along.ts';
import { type Span, languageFor, splitSentences, wordUnits } from '../chat/speech-text.ts';
import type { Hub } from '../chat/types.ts';
import type { SpeechSegment, SpeakerState } from '../chat/voice.ts';
import { t } from '../i18n/i18n.ts';
import { effect } from '../signal.ts';
import type { Ctx } from './context.ts';
import { h, icon, iconButton } from './dom.ts';
import '../i18n/i18n-more.ts';

/**
 * Set on the item element being read: it must be rendered for the highlight and
 * for Range.getClientRects() (thread styles must not skip it with content-visibility).
 */
export const READING_CLASS = 'c-ra-active';
const SENTENCE = 'c-ra-sentence';
const WORD = 'c-ra-word';
/** Table cells longer than this are not read (a table is read cell by cell). */
const MAX_CELL = 40;

// ---- what a reply shows, as sentences ---------------------------------------------------

interface Piece {
	node: Text;
	/** Offset of the node's text in its run. */
	at: number;
}
/** The text of one block (a paragraph, heading, list item, cell): its text nodes in order. */
interface Run {
	pieces: Piece[];
	text: string;
}
export interface DomSegment {
	run: Run;
	/** [start, end) of the sentence in its run's text. */
	start: number;
	end: number;
	seg: SpeechSegment;
}

const BLOCK = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'UL', 'OL', 'DL', 'DT', 'DD', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH']);
const INLINE = new Set(['A', 'EM', 'STRONG', 'S', 'DEL', 'B', 'I', 'U', 'MARK', 'SUB', 'SUP', 'SMALL', 'INS', 'ABBR', 'Q', 'KBD', 'CITE', 'DFN', 'BDI']);
/** Skipped elements that end the sentence before them (a figure between two paragraphs). */
const BLOCKISH = new Set(['DIV', 'PRE', 'FIGURE', 'HR', 'TABLE', 'SECTION', 'DETAILS', 'IFRAME', 'CANVAS', 'SVG', 'svg', 'IMG']);

function kind(el: Element): 'block' | 'inline' | 'skip' | 'break' {
	if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden')) return 'skip';
	const tag = el.tagName;
	const cls = el.classList;
	if (tag === 'BR') return 'break';
	if (BLOCK.has(tag)) return (tag === 'TD' || tag === 'TH') && (el.textContent ?? '').trim().length > MAX_CELL ? 'skip' : 'block';
	// Rich blocks group their pieces in plain divs; any other div is a code view, diagram or inline UI.
	if (tag === 'DIV') return cls.contains('g-rich-table') || cls.contains('g-rich-group') ? 'block' : 'skip';
	if (tag === 'CODE') return cls.contains('g-md-code') ? 'inline' : 'skip';
	if (tag === 'SPAN') return cls.contains('g-math') || cls.contains('g-rich-dots') || cls.contains('g-rich-img-missing') || cls.contains('katex') ? 'skip' : 'inline';
	if (tag === 'A') return /^\s*(https?:\/\/|www\.)/i.test(el.textContent ?? '') ? 'skip' : 'inline';
	return INLINE.has(tag) ? 'inline' : 'skip';
}

/** The readable text of a rich container, block by block: code, figures, diagrams, UI blocks, math, URL-like links and long table cells are left out. */
export function readableRuns(root: Node): Run[] {
	const runs: Run[] = [];
	let cur: Run = { pieces: [], text: '' };
	const flush = () => {
		if (cur.pieces.length && /[\p{L}\p{N}]/u.test(cur.text)) runs.push(cur);
		cur = { pieces: [], text: '' };
	};
	const walk = (parent: Node) => {
		for (let n = parent.firstChild; n; n = n.nextSibling) {
			if (n.nodeType === 3) {
				const node = n as Text;
				if (!node.data) continue;
				cur.pieces.push({ node, at: cur.text.length });
				cur.text += node.data;
				continue;
			}
			if (n.nodeType !== 1) continue;
			const el = n as Element;
			const k = kind(el);
			if (k === 'break') flush();
			else if (k === 'skip') {
				if (BLOCKISH.has(el.tagName)) flush();
			} else if (k === 'block') {
				flush();
				walk(el);
				flush();
			} else walk(el);
		}
	};
	walk(root);
	flush();
	return runs;
}

/** A reply's sentences as segments for the speaker, each with its DOM run (index = reading order). */
export function domSegments(root: Node, item: number, lang: string): DomSegment[] {
	const out: DomSegment[] = [];
	for (const run of readableRuns(root)) {
		// Same length: offsets stay valid. A soft line break inside a paragraph is a space.
		const text = run.text.replace(/\s/g, ' ');
		for (const s of splitSentences(text, lang)) {
			const piece = text.slice(s.start, s.end);
			out.push({ run, start: s.start, end: s.end, seg: { text: piece, lang: languageFor(piece, lang), item, index: out.length } });
		}
	}
	return out;
}

function point(run: Run, offset: number, end: boolean): [Text, number] | null {
	const list = run.pieces;
	let lo = 0;
	let hi = list.length - 1;
	// The last piece starting before the offset (an end offset stays in the piece it closes).
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (list[mid]!.at < offset || (!end && list[mid]!.at === offset)) lo = mid;
		else hi = mid - 1;
	}
	const p = list[lo];
	if (!p || !p.node.isConnected) return null;
	return [p.node, Math.max(0, Math.min(p.node.data.length, offset - p.at))];
}

/** A Range over [from, to) of a run; null when its nodes left the page (a re-rendered block). */
export function runRange(run: Run, from: number, to: number): Range | null {
	const a = point(run, from, false);
	const b = point(run, Math.max(from, to), true);
	if (!a || !b) return null;
	try {
		const r = document.createRange();
		r.setStart(a[0], a[1]);
		r.setEnd(b[0], b[1]);
		return r;
	} catch {
		return null;
	}
}

/** Where a tap landed: the sentence and (if on one) the word. */
export function hitTest(segments: readonly DomSegment[], node: Node, offset: number): { index: number; unit: number } | null {
	let run: Run | undefined;
	let at = -1;
	for (let i = 0; i < segments.length; i++) {
		const s = segments[i]!;
		if (s.run !== run) {
			// Sentences in one paragraph share its text nodes. Locate the caret once.
			if (at >= 0) break;
			run = s.run;
			const piece = run.pieces.find((p) => p.node === node);
			if (piece) at = piece.at + offset;
		}
		if (at < s.start || at > s.end) continue;
		// Adjacent sentences (e.g. Chinese): the shared caret starts the next one.
		if (at === s.end && segments[i + 1]?.run === run && segments[i + 1]?.start === at) continue;
		const rel = at - s.start;
		const units: Span[] = wordUnits(s.seg.text, s.seg.lang);
		return { index: s.seg.index!, unit: units.findIndex((u) => rel >= u.start && rel < u.end) };
	}
	return null;
}

// ---- the page's read-along: one per hub ------------------------------------------------------

interface Handle {
	id: number;
	el: HTMLElement;
	body: HTMLElement;
	text: string;
	streaming: boolean;
	version: number;
	cache: { version: number; list: DomSegment[] } | null;
}

const controllers = new WeakMap<Hub, Controller>();

class Controller {
	#ctx: Ctx;
	#views = new Map<number, Handle>();
	#active: Handle | null = null;
	#player: ReturnType<typeof buildPlayer> | null = null;
	#mark: HTMLElement | null = null;
	#frame = 0;
	#following = true;
	#wasOut = false;
	#scroller: HTMLElement | null = null;
	#observer: MutationObserver | null = null;
	/** The read message's text and the scroller: a reflow (a picture or figure growing, a new width) moves the sentence. */
	#resize: ResizeObserver | null = null;
	#detach: (() => void)[] = [];
	#word: { index: number; start: number; end: number } | null = null;
	#highlights: { sentence: Highlight; word: Highlight } | null = null;

	constructor(ctx: Ctx) {
		this.#ctx = ctx;
		const ra = ctx.hub.readAlong;
		if (typeof CSS !== 'undefined' && (CSS as { highlights?: unknown }).highlights && typeof Highlight === 'function') {
			const sentence = new Highlight();
			const word = new Highlight();
			word.priority = 1;
			this.#highlights = { sentence, word };
		}
		effect(() => {
			const id = ctx.hub.speakingId.get();
			this.#activate(this.#views.get(id) ?? null);
		});
		effect(() => {
			const p = ra.progress.get();
			if (!p) this.#word = null;
			else if (p.unit >= 0) this.#word = { index: p.segment.index ?? -1, start: p.start, end: p.end };
			else if (p.edge === 'start') this.#word = null;
			// At once, not at the next frame: the bar, the word and the follow target are never a frame
			// behind the reading (a new sentence would show the last one's place for that frame).
			this.#paintNow();
		});
		effect(() => {
			const state = ra.state.get();
			this.#player?.update(state);
		});
	}

	add(handle: Handle) {
		this.#views.set(handle.id, handle);
		if (this.#ctx.hub.speakingId.peek() === handle.id) this.#activate(handle);
		return ctx_source(handle, (h) => this.segments(h));
	}

	remove(handle: Handle) {
		if (this.#views.get(handle.id) === handle) this.#views.delete(handle.id);
		if (this.#active === handle) this.#activate(null);
	}

	painted(handle: Handle) {
		handle.version++;
		if (this.#active === handle) {
			this.#observer?.takeRecords(); // this paint already accounts for these DOM changes
			this.#ctx.hub.readAlong.changed(handle.id);
			this.#schedule();
		}
	}

	segments(handle: Handle): DomSegment[] {
		if (handle.cache?.version !== handle.version) handle.cache = { version: handle.version, list: domSegments(handle.body, handle.id, this.#ctx.hub.readAlong.language()) };
		return handle.cache.list;
	}

	#activate(next: Handle | null) {
		const prev = this.#active;
		if (prev === next) return;
		if (prev) {
			prev.el.classList.remove(READING_CLASS);
			prev.body.removeAttribute('data-read-along');
			for (const off of this.#detach.splice(0)) off();
			this.#observer?.disconnect();
			this.#resize?.disconnect();
		}
		this.#active = next;
		this.#word = null;
		this.#following = true;
		this.#wasOut = false;
		if (!next) {
			this.#clear();
			if (this.#player) this.#player.el.hidden = true;
			return;
		}
		next.el.classList.add(READING_CLASS);
		next.body.setAttribute('data-read-along', '');
		this.#player ??= buildPlayer(this.#ctx, () => this.#follow(true));
		this.#player.el.hidden = false;
		this.#player.update(this.#ctx.hub.readAlong.state.peek());
		next.el.append(this.#player.el);
		// A block re-rendered outside a paint (math arriving later): its old ranges are gone.
		this.#observer ??= new MutationObserver(() => {
			const a = this.#active;
			if (a) (a.version++, this.#schedule());
		});
		this.#observer.observe(next.body, { childList: true });
		// Placed from the layout of the moment: placed again whenever that layout changes, before that
		// frame is drawn (resize observers run after layout, before paint; the bar changes no size).
		if (typeof ResizeObserver === 'function') this.#resize ??= new ResizeObserver(() => this.#paintNow());
		this.#resize?.observe(next.body);
		const tap = (e: MouseEvent) => this.#tap(e);
		next.body.addEventListener('click', tap);
		this.#detach.push(() => next.body.removeEventListener('click', tap));
		this.#scroller = (next.el.closest('.c-scroller') as HTMLElement | null) ?? scrollParent(next.el);
		const sc = this.#scroller;
		if (sc) this.#resize?.observe(sc);
		if (sc) {
			const away = () => {
				if (!this.#following) return;
				this.#following = false;
				this.#wasOut = false;
				this.#player?.following(false);
			};
			const keys = (e: KeyboardEvent) => {
				if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(e.key) && !(e.target as Element)?.closest?.('input, textarea, select, [contenteditable]')) away();
			};
			const bar = (e: PointerEvent) => e.target === sc && away();
			sc.addEventListener('wheel', away, { passive: true });
			sc.addEventListener('touchmove', away, { passive: true });
			sc.addEventListener('keydown', keys);
			sc.addEventListener('pointerdown', bar);
			this.#detach.push(() => {
				sc.removeEventListener('wheel', away);
				sc.removeEventListener('touchmove', away);
				sc.removeEventListener('keydown', keys);
				sc.removeEventListener('pointerdown', bar);
			});
		}
		this.#player.following(true);
		this.#schedule();
	}

	#paintNow() {
		if (this.#frame) {
			if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.#frame);
			else clearTimeout(this.#frame);
			this.#frame = 0;
		}
		this.#paint();
	}

	#schedule() {
		if (this.#frame) return;
		const run = () => {
			this.#frame = 0;
			this.#paint();
		};
		this.#frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : (setTimeout(run, 16) as unknown as number);
	}

	#clear() {
		if (this.#highlights) {
			this.#highlights.sentence.clear();
			this.#highlights.word.clear();
		}
		if (this.#mark) this.#mark.hidden = true;
	}

	#paint() {
		const a = this.#active;
		const p = this.#ctx.hub.readAlong.progress.peek();
		if (!a || !p || p.segment.item !== a.id || p.segment.index === undefined) return this.#clear();
		// A later block may still be growing. Keep the spoken sentence while its nodes survive.
		let seg = a.cache?.list[p.segment.index];
		if (!seg || seg.seg.text !== p.segment.text) seg = this.segments(a)[p.segment.index];
		let sentence = seg ? runRange(seg.run, seg.start, seg.end) : null;
		if (seg && !sentence) {
			// Stale nodes: segment the shown DOM again (never throw on an old range).
			a.version++;
			seg = this.segments(a)[p.segment.index];
			sentence = seg ? runRange(seg.run, seg.start, seg.end) : null;
		}
		if (!seg || !sentence) return this.#clear();
		const w = this.#word && this.#word.index === p.segment.index ? this.#word : null;
		const len = seg.end - seg.start;
		const word = w ? runRange(seg.run, seg.start + Math.min(w.start, len), seg.start + Math.min(w.end, len)) : null;
		if (this.#highlights) {
			const { sentence: hs, word: hw } = this.#highlights;
			hs.clear();
			hs.add(sentence);
			hw.clear();
			if (word) hw.add(word);
			if (CSS.highlights.get(SENTENCE) !== hs) CSS.highlights.set(SENTENCE, hs);
			if (CSS.highlights.get(WORD) !== hw) CSS.highlights.set(WORD, hw);
		} else this.#gutter(a, sentence);
		this.#player?.count(p.at + 1, this.#ctx.hub.readAlong.state.peek().count);
		this.#follow(false, word ?? sentence);
	}

	/** Without the Highlight API: a bar beside the sentence (the rich text is never changed). */
	#gutter(a: Handle, range: Range) {
		const rects = [...range.getClientRects()].filter((r) => r.height > 0);
		if (!rects.length) return;
		this.#mark ??= h('span', 'c-ra-mark');
		this.#mark.setAttribute('aria-hidden', 'true');
		if (this.#mark.parentNode !== a.el) a.el.append(this.#mark);
		const box = a.el.getBoundingClientRect();
		const top = Math.min(...rects.map((r) => r.top));
		const bottom = Math.max(...rects.map((r) => r.bottom));
		this.#mark.style.top = `${top - box.top}px`;
		this.#mark.style.height = `${bottom - top}px`;
		this.#mark.hidden = false;
	}

	#follow(force: boolean, range?: Range | null) {
		const a = this.#active;
		const sc = this.#scroller;
		if (!a || !sc) return;
		if (force) {
			this.#following = true;
			this.#wasOut = false;
			this.#player?.following(true);
		}
		if (!range) {
			const p = this.#ctx.hub.readAlong.progress.peek();
			const seg = p?.segment.index !== undefined ? this.segments(a)[p.segment.index] : undefined;
			range = seg ? runRange(seg.run, seg.start, seg.end) : null;
		}
		if (!range) return;
		const r = range.getBoundingClientRect();
		if (!r.width && !r.height) return;
		const view = sc.getBoundingClientRect();
		const below = (this.#player?.el.offsetHeight ?? 0) + 28;
		const inView = r.top >= view.top + 48 && r.bottom <= view.bottom - below;
		if (!this.#following) {
			if (!inView) this.#wasOut = true;
			else if (this.#wasOut) {
				// Reading came back into what they look at: follow again.
				this.#following = true;
				this.#player?.following(true);
			}
			return;
		}
		if (inView) return;
		// The thread keeps a streaming reply's end in view while the reader sits at the bottom: let it.
		if (a.el.hasAttribute('data-streaming') && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 48) return;
		const top = Math.max(0, sc.scrollTop + (r.top - view.top) - view.height * 0.3);
		sc.scrollTo({ top, behavior: reducedMotion() ? 'auto' : 'smooth' });
	}

	#tap(e: MouseEvent) {
		const a = this.#active;
		if (!a || e.button !== 0 || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		const target = e.target as Element | null;
		if (target?.closest?.('a, button, input, select, textarea, summary, label, [contenteditable], pre, .g-math, .g-rich-code')) return;
		const sel = document.getSelection();
		if (sel && !sel.isCollapsed && a.body.contains(sel.anchorNode)) return; // they selected text
		const caret = caretAt(e.clientX, e.clientY);
		const segments = this.segments(a);
		// Beside the text (the caret is an element): the first sentence of the tapped block.
		const hit = (caret && hitTest(segments, caret.node, caret.offset)) || firstIn(segments, target);
		if (!hit) return;
		const ra = this.#ctx.hub.readAlong;
		const status = ra.state.peek().status;
		this.#follow(true, null);
		if ((status === 'paused' || status === 'idle') && hit.unit >= 0) ra.word(a.id, hit.index, hit.unit);
		else ra.playFrom(a.id, hit.index);
	}
}

function firstIn(segments: readonly DomSegment[], el: Element | null): { index: number; unit: number } | null {
	if (!el) return null;
	const s = segments.find((x, i) => x.run !== segments[i - 1]?.run && x.run.pieces.some((p) => el.contains(p.node)));
	return s ? { index: s.seg.index!, unit: -1 } : null;
}

function ctx_source(handle: Handle, segments: (h: Handle) => DomSegment[]) {
	return { painted: () => handle.text, segments: () => segments(handle).map((s) => s.seg) };
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function scrollParent(el: HTMLElement): HTMLElement | null {
	for (let p = el.parentElement; p; p = p.parentElement) {
		const o = getComputedStyle(p).overflowY;
		if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
	}
	return (document.scrollingElement as HTMLElement | null) ?? null;
}

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
	const d = document as Document & { caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null; caretRangeFromPoint?(x: number, y: number): Range | null };
	if (d.caretPositionFromPoint) {
		const p = d.caretPositionFromPoint(x, y);
		return p ? { node: p.offsetNode, offset: p.offset } : null;
	}
	const r = d.caretRangeFromPoint?.(x, y);
	return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

// ---- the player ------------------------------------------------------------------------------

/** Built once; updates only change text and attributes (a button under the pointer is never replaced). */
function buildPlayer(ctx: Ctx, follow: () => void) {
	const { s } = ctx;
	const ra = ctx.hub.readAlong;
	const el = h('div', 'c-ra-player');
	el.setAttribute('role', 'group');
	el.setAttribute('aria-label', s.raPlayer);
	const btn = (name: Parameters<typeof icon>[0], label: string, fn: () => void, cls = '') => iconButton(name, label, fn, `c-icon-btn c-small c-ra-btn${cls ? ` ${cls}` : ''}`, 16);
	const prev = btn('chevron-left', s.raPrev, () => ra.prev());
	const play = h('button', 'c-icon-btn c-ra-btn c-ra-play');
	play.type = 'button';
	const playIcon = icon('play', { size: 17 });
	const pauseIcon = icon('pause', { size: 17 });
	play.append(playIcon, pauseIcon);
	play.addEventListener('click', () => ra.toggle());
	const next = btn('chevron-right', s.raNext, () => ra.next());
	const repeat = btn('rotate-ccw', s.raRepeat, () => ra.replay());
	const loop = btn('refresh-cw', s.raLoop, () => ra.setLoop(!ra.state.peek().loop), 'c-ra-loop');
	const speed = h('button', 'c-ra-speed');
	speed.type = 'button';
	speed.addEventListener('click', () => {
		const now = ra.rate.peek();
		const i = RATES.indexOf(now as (typeof RATES)[number]);
		ra.setRate(RATES[(i + 1) % RATES.length]!);
	});
	const count = h('span', 'c-ra-count');
	const followBtn = btn('arrow-down', s.raFollow, follow, 'c-ra-follow');
	followBtn.hidden = true;
	const close = btn('x', s.stopReading, () => ra.stop(), 'c-ra-close');
	el.append(prev, play, next, h('span', 'c-ra-sep'), repeat, loop, speed, count, followBtn, close);
	el.addEventListener('keydown', (e) => {
		if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
			e.preventDefault();
			ra.toggle();
		} else if (e.key === 'ArrowLeft') {
			e.preventDefault();
			ra.prev();
		} else if (e.key === 'ArrowRight') {
			e.preventDefault();
			ra.next();
		}
	});
	// A focused button would click again on Space's keyup.
	el.addEventListener('keyup', (e) => e.key === ' ' && e.preventDefault());
	let shownCount = '';
	const api = {
		el,
		update(state: SpeakerState) {
			const playing = state.status === 'playing' || state.status === 'loading' || state.status === 'waiting';
			playIcon.toggleAttribute('hidden', playing);
			pauseIcon.toggleAttribute('hidden', !playing);
			const label = playing ? s.raPause : s.raPlay;
			if (play.getAttribute('aria-label') !== label) (play.setAttribute('aria-label', label), (play.title = label));
			play.toggleAttribute('data-loading', state.status === 'loading');
			loop.setAttribute('aria-pressed', String(state.loop));
			prev.disabled = state.count === 0;
			next.disabled = state.at + 1 >= state.count;
			const rate = `${state.rate}×`;
			if (speed.textContent !== rate) {
				speed.textContent = rate;
				speed.setAttribute('aria-label', t(s.raSpeed, { rate }));
				speed.title = t(s.raSpeed, { rate });
			}
			api.count(Math.min(state.at + 1, state.count), state.count);
		},
		count(n: number, total: number) {
			const words = total ? `${n}/${total}` : '';
			if (words === shownCount) return;
			shownCount = words;
			count.textContent = words;
			count.title = total ? t(s.raCount, { n, total }) : '';
		},
		following(on: boolean) {
			followBtn.hidden = on;
		},
	};
	return api;
}

// ---- for a reply's view ------------------------------------------------------------------------

export interface ReadAlongHook {
	/** After each paint of the reply (its text, still streaming or not). */
	painted(text: string, streaming: boolean): void;
	dispose(): void;
}

/** Joins one agent reply's view to the page's read-along. */
export function attachReadAlong(ctx: Ctx, id: number, el: HTMLElement, body: HTMLElement): ReadAlongHook {
	let controller = controllers.get(ctx.hub);
	if (!controller) controllers.set(ctx.hub, (controller = new Controller(ctx)));
	const c = controller;
	const handle: Handle = { id, el, body, text: '', streaming: false, version: 0, cache: null };
	const unregister = ctx.hub.readAlong.register(id, c.add(handle));
	return {
		painted(text, streaming) {
			handle.text = text;
			handle.streaming = streaming;
			c.painted(handle);
		},
		dispose() {
			unregister();
			c.remove(handle);
		},
	};
}
