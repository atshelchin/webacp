// The conversation's thread. Items are immutable objects with stable ids, so
// the thread diffs `items` by id and object identity: an unchanged item keeps
// its view untouched, a changed one is patched in place (`view.update`), a new
// one gets a view, a removed one is disposed. Nodes are moved only when out of
// order. Scrolling sticks to the bottom while the reader is there (within
// 48 px) and never moves them when they scrolled up; a button jumps back.
//
// What a person's action in a block led to is folded by one rule (../chat/fold.ts): the
// block answers in place; the thread shows an origin row only when the turn has something
// to read here (or did silent work), and never the steps one by one. Such a turn never
// moves the reader: sticking to the bottom stops where the block that started it would
// leave the top of the view, and the jump button says more came below.
//
// Long conversations: only the most recent part is rendered (a window, by items
// and turns); earlier parts come in as the reader scrolls near the top or asks
// for them, prepended without moving what is on screen. The engine keeps the
// whole conversation (blocks outside the window stay alive, unmounted, and take
// patches). CSS lets the browser skip items far from the viewport (chat.css).
//
// While the conversation is on its way (`c.loading`) the thread shows grey
// shapes of messages, a caption once the wait is noticeable, and an honest note
// with Retry when it fails or the computer is away.
import { foldThread, groupStart, startsTurn } from '../chat/fold.ts';
import type { Conversation, Item } from '../chat/types.ts';
import { t } from '../i18n/i18n.ts';
import { computed, signal } from '../signal.ts';
import type { Ctx } from './context.ts';
import { Scope, type View, dots, gButton, h, icon, iconButton, placeInOrder } from './dom.ts';
import { ITEM_VIEWS, type ItemPlace, type ItemView } from './items/index.ts';
import { type OriginView, originView } from './items/origin.ts';

const STICK_PX = 48;
/** Rendered when a conversation opens: this many items, or the last WINDOW_TURNS turns if that is more. */
export const WINDOW_ITEMS = 60;
const WINDOW_TURNS = 15;
/** Items added per step up. */
const PAGE = 60;
/** Earlier items load this far before the reader reaches the top. */
const NEAR_TOP = '600px 0px 0px 0px';
/** A caption appears only for waits longer than this (fast loads never flash one). */
const CAPTION_MS = 400;
/** A wait longer than this says so, with Retry. */
const SLOW_MS = 8000;

type Entry = { view: OriginView; place: null } | { view: ItemView; item: Item; place: ItemPlace };

export interface ThreadOptions {
	/** Items rendered when a conversation opens (Infinity: all of them). */
	window?: number;
}

export interface ThreadView extends View {
	/** Scroll to the latest (smoothly when idle and motion is allowed). */
	toBottom(smooth?: boolean): void;
	/** Bring an item into view (loading the part of the conversation it is in). */
	reveal(itemId: number): boolean;
	/** Bring the latest item containing `text` into view; false when there is none. */
	revealText(text: string): boolean;
}

/** The first rendered item. Streaming normally keeps its index; edits can move or remove it. */
type First = { id: number; at: number };

function locate(items: readonly Item[], first?: First) {
	if (!first) return -1;
	return items[first.at]?.id === first.id ? first.at : items.findIndex((item) => item.id === first.id);
}

/** `at`, moved back to the start of its turn (not further than one page), and never inside an
 * action's group (../chat/fold.ts groupStart, however far back it began). Every window start (the
 * first one, earlier parts, a reveal) comes from here. */
function turnStart(items: readonly Item[], at: number): number {
	let start = at < PAGE ? 0 : at;
	for (let i = at; i > 0 && at - i < PAGE; i--) {
		if (startsTurn(items[i]!)) {
			start = i;
			break;
		}
	}
	return groupStart(items, start);
}

/** Keep the reader's window, or choose one when a conversation opens or its content is replaced. */
export function windowStart(items: readonly Item[], limit: number, first?: First): number {
	const pinned = locate(items, first);
	if (pinned >= 0) return groupStart(items, pinned);
	if (!Number.isFinite(limit) || items.length <= limit) return 0;
	let turns = 0;
	let at = items.length - limit;
	for (let i = items.length - 1; i >= 0; i--) {
		if (startsTurn(items[i]!) && ++turns === WINDOW_TURNS) {
			at = Math.min(at, i);
			break;
		}
	}
	return turnStart(items, at);
}

// Shared by all rows and paints: identity tells the view whether its place changed.
const ordinary = { streaming: false, replyEnd: false, latest: false };
const streaming = { ...ordinary, streaming: true };
const replyEnd = { ...ordinary, replyEnd: true };
const latest = { ...replyEnd, latest: true };

/** The last agent text before the person's next turn (or the end, once the turn is over).
 * Places are relative to the window, even when it is deep in a long transcript. */
export function replyPlaces(items: readonly Item[], busy: boolean, from: number) {
	const where = new Array<ItemPlace>(items.length - from).fill(ordinary);
	let turn: Item | undefined;
	let boundary = !busy;
	let end = latest;
	for (let i = items.length - 1; i >= from; i--) {
		const item = items[i]!;
		if (startsTurn(item)) {
			turn ??= item;
			boundary = true;
		}
		// Quiet rows and the blocks a reply ends with keep the text above them its reply's end.
		else if ((item.kind === 'tool' && item.own) || item.kind === 'ui' || item.kind === 'form') continue;
		else {
			if (item.kind === 'agent' && boundary) {
				where[i - from] = end;
				end = replyEnd;
			}
			boundary = false;
		}
	}
	if (busy && where.length) where[where.length - 1] = streaming;
	return { where, turn };
}

/** Grey shapes of a few messages, and a caption slot (shared with the frame before the engine is ready). */
export function threadSkeleton(label: string): { el: HTMLElement; caption: HTMLElement } {
	const el = h('div', 'c-skel c-skel-in');
	el.setAttribute('aria-busy', 'true');
	el.setAttribute('aria-label', label);
	const bar = (cls = '') => h('i', `c-skel-bar ${cls}`.trim());
	for (const lines of [3, 4]) {
		const turn = h('div', 'c-skel-turn', bar('c-skel-user'));
		for (let i = 0; i < lines; i++) turn.append(bar());
		el.append(turn);
	}
	const caption = h('div', 'c-skel-caption');
	caption.setAttribute('role', 'status');
	caption.setAttribute('aria-live', 'polite');
	caption.hidden = true;
	el.append(caption);
	return { el, caption };
}

export function createThread(ctx: Ctx, c: Conversation, options: ThreadOptions = {}): ThreadView {
	const { s } = ctx;
	const scope = new Scope();
	const limit = options.window ?? WINDOW_ITEMS;
	const el = h('div', 'c-thread-view');
	const scroller = h('div', 'c-scroller');
	scroller.tabIndex = -1;
	const top = h('div', 'c-thread-top');
	const content = h('div', 'c-thread');
	content.setAttribute('role', 'log');
	content.setAttribute('aria-label', s.threadLabel);
	// Diagrams and highlighting in messages do their work only near the viewport (rich/near.ts).
	content.dataset.lazyRich = '';
	const earlierButton = h('button', 'c-earlier-btn', icon('chevron-up', { size: 15 }), h('span', '', s.earlier));
	earlierButton.type = 'button';
	const earlier = h('div', 'c-earlier', earlierButton);
	earlier.hidden = true;
	const footer = h('div', 'c-thread-foot');
	const status = h('div', 'c-sr');
	status.setAttribute('role', 'status');
	status.setAttribute('aria-live', 'polite');
	content.append(earlier, footer);
	scroller.append(top, content);
	const jump = iconButton('arrow-down', s.jumpLatest, () => toBottom(true), 'c-jump');
	el.append(scroller, jump, status);

	/** Views by row key (`i<item id>`, `o<action id>`, see foldThread). */
	const entries = new Map<string, Entry>();
	/** Which row shows an item (folded steps and actions: their origin row), from the last paint. */
	const owner = new Map<number, string>();
	const atBottom = signal(true);
	const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
	/** The first rendered item (undefined: the window is not chosen yet). */
	let first: First | undefined;
	/** The block a turn in progress was started from: following the bottom stops where it would leave the view's top. */
	let anchor: HTMLElement | null = null;

	// A scroll event arrives later. The reply may already have grown again
	// by then, so compare with where we put the reader, not the new bottom.
	let pinned: number | null = null;
	function pin(top: number) {
		scroller.scrollTop = top;
		pinned = scroller.scrollTop;
	}

	function toBottom(smooth = false) {
		anchor = null;
		const top = scroller.scrollHeight;
		// A smooth scroll targets a fixed position. During streaming its first
		// frames would look like scrolling away, leaving new text below it.
		if (smooth && !reduced && !c.busy.peek()) scroller.scrollTo({ top, behavior: 'smooth' });
		else {
			atBottom.set(true);
			pin(top);
		}
	}
	/** A pointer is down in the thread: nothing moves under it until it is up (a press lands where it began). */
	let held = false;
	const release = () => {
		if (!held) return;
		held = false;
		requestAnimationFrame(stick);
	};
	const stick = () => {
		if (held || !atBottom.peek()) return;
		const bottom = scroller.scrollHeight - scroller.clientHeight;
		let top = bottom;
		if (anchor?.isConnected) {
			// Where the block's top would reach the top of the view: no further.
			const limit = scroller.scrollTop + anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
			top = Math.min(bottom, Math.max(scroller.scrollTop, limit));
		}
		if (Math.abs(scroller.scrollTop - top) >= 1) pin(top);
		// Held back by the block: more is below, the jump button says so.
		if (bottom - top >= STICK_PX) atBottom.set(false);
	};
	scope.on(scroller, 'scroll', () => {
		const top = scroller.scrollTop;
		if (top !== pinned) atBottom.set(scroller.scrollHeight - top - scroller.clientHeight < STICK_PX);
		pinned = null;
	}, { passive: true });
	scope.on(content, 'pointerdown', () => (held = true));
	scope.on(window, 'pointerup', release);
	scope.on(window, 'pointercancel', release);
	// Wait for layout. A mutation callback can run before a pending scroll
	// event and undo the reader's movement. Most tokens change no height.
	const sizes = new ResizeObserver(stick);
	sizes.observe(top);
	sizes.observe(content);
	sizes.observe(scroller);
	scope.add(() => sizes.disconnect());
	scope.effect(() => {
		const hide = atBottom.get();
		if (hide && document.activeElement === jump) scroller.focus({ preventScroll: true });
		jump.hidden = hide;
	});

	// A file opened from a link comes at the end, perhaps far below the link: go there, or the press seems to do nothing.
	let opened = c.opened.peek();
	scope.effect(() => {
		const now = c.opened.get();
		if (now !== opened) requestAnimationFrame(() => toBottom(true));
		opened = now;
	});

	/** The element that shows item `id` now (its own view, or the origin row it is folded into). */
	const viewOf = (id: number): HTMLElement | undefined => {
		const key = owner.get(id);
		return key === undefined ? undefined : entries.get(key)?.view.el;
	};

	// Where the model was given something this chat does not show (./seams.ts): read on the
	// computer when the conversation is shown and after each turn, drawn under the message it
	// came with. The module comes with the first reading; before it there are no lines.
	let seams: { placed: import('../../../clients/ts/context.ts').PlacedSeams; started: Map<string, import('../../../clients/ts/context.ts').SubagentBrief>; views: typeof import('./seams.ts') } | null = null;
	/** The lines on screen, by what says one seam from another. */
	const seamLines = new Map<string, HTMLElement>();
	let seamsFor = '';
	let wasBusy = false;
	scope.effect(() => {
		const busy = c.busy.get();
		const session = c.conversationId.get();
		const can = !!ctx.hub.info.get()?.features?.includes('context');
		const ended = wasBusy && !busy;
		wasBusy = busy;
		if (!session || !can || busy || (!ended && seamsFor === session)) return;
		seamsFor = session;
		void import('./seams.ts')
			.then(async (views) => ({ views, ...(await views.readPlaced(c, session)) }))
			.then(
				(read) => {
					if (c.conversationId.peek() !== session) return;
					seams = read;
					paint();
				},
				// An older computer, or one that is away: the thread is the thread, without lines.
				() => {},
			);
	});

	let lastUser = -1;
	/** The thread has been on screen once: from then on a new item may come in with a short rise. */
	let shown = false;
	function paint(earlierStart?: number) {
		const items = c.items.peek();
		const created: HTMLElement[] = [];
		// Each of the person's messages by its place among them: what seams are placed by.
		const said = new Map<number, number>();
		if (seams) for (const item of items) if (item.kind === 'user') said.set(item.id, said.size);
		const lines = new Set<string>();
		const line = (seam: import('../../../clients/ts/context.ts').ContextSeam, later = false): HTMLElement => {
			const key = seams!.views.seamKey(seam, later);
			lines.add(key);
			let el = seamLines.get(key);
			if (!el) {
				el = seams!.views.seamLine(ctx, c, seam, later);
				seamLines.set(key, el);
				created.push(el);
			}
			return el;
		};
		// Under a tool call that started a subagent: what that one was given, which no seam holds.
		const startedBy = (calls: readonly Item[]): HTMLElement[] =>
			calls.flatMap((call) => {
				const one = seams && call.kind === 'tool' ? seams.started.get(call.callId) : undefined;
				if (!one?.requests) return [];
				const key = seams!.views.startedKey(one);
				lines.add(key);
				let el = seamLines.get(key);
				if (!el) {
					el = seams!.views.startedLine(ctx, one);
					seamLines.set(key, el);
					created.push(el);
				}
				return [el];
			});
		const busy = c.busy.peek();
		const start = earlierStart ?? windowStart(items, limit, first);
		first = items[start] && { id: items[start]!.id, at: start };
		earlier.hidden = start === 0;
		const { where, turn } = replyPlaces(items, busy, start);
		const live = busy ? (items.at(-1)?.id ?? 0) : 0;
		const rows = foldThread(items, start);
		const seen = new Set<string>();
		const nodes: HTMLElement[] = [earlier];
		owner.clear();
		const drop = (key: string, entry: Entry) => {
			entry.view.dispose();
			entry.view.el.remove();
			entries.delete(key);
		};
		for (const row of rows) {
			seen.add(row.key);
			let entry = entries.get(row.key);
			if (row.kind === 'origin') {
				owner.set(row.action.id, row.key);
				for (const step of row.steps) owner.set(step.id, row.key);
				if (row.last !== row.action) owner.set(row.last.id, row.key);
				if (!entry || entry.place !== null) {
					if (entry) drop(row.key, entry);
					entry = { view: originView(row, live, ctx, c, revealBlock), place: null };
					entry.view.el.dataset.itemId = String(row.action.id);
					entries.set(row.key, entry);
				} else {
					entry.view.update(row, live);
				}
				nodes.push(entry.view.el, ...startedBy(row.steps));
				continue;
			}
			const item = row.item;
			owner.set(item.id, row.key);
			const place = where[row.at - start]!;
			if (entry && (entry.place === null || entry.item.kind !== item.kind)) {
				drop(row.key, entry);
				entry = undefined;
			}
			if (!entry) {
				const factory = ITEM_VIEWS[item.kind] as (item: Item, place: ItemPlace, ctx: Ctx, c: Conversation) => ItemView;
				entry = { view: factory(item, place, ctx, c), item, place };
				entry.view.el.dataset.itemId = String(item.id);
				created.push(entry.view.el);
				entries.set(row.key, entry);
			} else if (entry.item !== item || entry.place !== place) {
				entry.item = item;
				entry.place = place;
				entry.view.update(item, place);
			}
			const at = seams && item.kind === 'user' ? (said.get(item.id) ?? -1) : -1;
			if (seams?.placed.start && at === seams.placed.startAt) nodes.push(line(seams.placed.start, at > 0));
			nodes.push(entry.view.el, ...startedBy([item]));
			if (seams && at >= 0) for (const seam of seams.placed.under.get(at) ?? []) nodes.push(line(seam));
		}
		if (seams && !busy) for (const seam of seams.placed.loose) nodes.push(line(seam));
		for (const [key, entry] of entries) if (!seen.has(key)) drop(key, entry);
		for (const [key, el] of seamLines) {
			if (lines.has(key)) continue;
			el.remove();
			seamLines.delete(key);
		}
		placeInOrder(content, nodes, footer);
		// A message arriving as it happens rises in; a whole thread (opened, switched, older ones) does not.
		if (shown && earlierStart === undefined && created.length <= 2 && !reduced) {
			for (const el of created) {
				el.classList.add('c-enter');
				el.addEventListener('animationend', () => el.classList.remove('c-enter'), { once: true });
			}
		}
		shown = true;
		// A new message from the person brings the latest into view. An action in a block does
		// not: the block answers in place, and the view stays where the person works.
		if (turn && turn.id !== lastUser) {
			if (lastUser !== -1) {
				if (turn.kind === 'user') queueMicrotask(() => toBottom());
				else anchor = blockOf(turn);
			}
			lastUser = turn.id;
		}
	}

	/** The view of the block an action came from (or, for an inline block, the item holding the focus). */
	function blockOf(action: Item): HTMLElement | null {
		if (action.kind !== 'action') return null;
		const items = c.items.peek();
		const block = action.documentId === null ? undefined : items.find((i) => (i.kind === 'ui' || i.kind === 'form') && i.documentId === action.documentId);
		const key = block && owner.get(block.id);
		const el = key ? entries.get(key)?.view.el : undefined;
		if (el) return el;
		const focused = document.activeElement;
		return focused && content.contains(focused) ? (focused.closest<HTMLElement>('.c-item') ?? null) : null;
	}

	/** Brings the block `documentId` into view (an origin row's link). */
	function revealBlock(documentId: string) {
		const block = c.items.peek().find((i) => (i.kind === 'ui' || i.kind === 'form') && i.documentId === documentId);
		if (block) reveal(block.id);
	}
	scope.effect(() => {
		c.items.get();
		c.busy.get();
		paint();
	});

	/** Moves the window's start to `next` and renders, keeping `anchor` where it is on screen. */
	function extendTo(next: number, at: number) {
		const items = c.items.peek();
		if (at <= 0 || next >= at) return;
		let anchor: HTMLElement | undefined;
		for (let i = at; i < items.length && !anchor; i++) anchor = viewOf(items[i]!.id);
		const before = anchor?.getBoundingClientRect().top ?? 0;
		atBottom.set(false);
		paint(next);
		// Laid out once at their real size (not skipped by content-visibility), so their
		// remembered sizes are true when the reader scrolls up to them.
		const fresh = new Set<HTMLElement>();
		for (let i = next; i < at; i++) {
			const view = viewOf(items[i]!.id);
			if (view) (view.toggleAttribute('data-fresh', true), fresh.add(view));
		}
		if (anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - before;
		requestAnimationFrame(() => requestAnimationFrame(() => fresh.forEach((v) => v.removeAttribute('data-fresh'))));
	}
	const showEarlier = () => {
		const items = c.items.peek();
		const at = locate(items, first);
		if (at > 0) extendTo(turnStart(items, Math.max(0, at - PAGE)), at);
	};
	earlierButton.addEventListener('click', showEarlier);
	let armed = false;
	const near = new IntersectionObserver(
		(seen) => {
			if (!armed || earlier.hidden || !seen.some((e) => e.isIntersecting)) return;
			showEarlier();
			// Still near the top (short messages): the next part too, a frame later.
			requestAnimationFrame(() => {
				const r = earlier.getBoundingClientRect();
				if (!earlier.hidden && r.bottom > scroller.getBoundingClientRect().top - 600) showEarlier();
			});
		},
		{ root: scroller, rootMargin: NEAR_TOP },
	);
	near.observe(earlier);
	scope.add(() => near.disconnect());

	let revealed = false;
	function reveal(itemId: number, at = c.items.peek().findIndex((item) => item.id === itemId)): boolean {
		revealed = true;
		const items = c.items.peek();
		if (at < 0) return false;
		const start = locate(items, first);
		if (start > 0 && at < start) extendTo(turnStart(items, at), start);
		// Folded into an origin row: that row; an action that left no row: its block.
		const item = items[at]!;
		const block = item.kind === 'action' && item.documentId !== null ? items.find((i) => (i.kind === 'ui' || i.kind === 'form') && i.documentId === item.documentId) : undefined;
		const view = viewOf(itemId) ?? (block && viewOf(block.id));
		if (!view) return false;
		atBottom.set(false);
		view.toggleAttribute('data-fresh', true);
		view.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
		view.classList.remove('c-reveal');
		void view.offsetWidth;
		view.classList.add('c-reveal');
		setTimeout(() => (view.classList.remove('c-reveal'), view.removeAttribute('data-fresh')), 1700);
		return true;
	}
	function revealText(text: string): boolean {
		const q = text.trim().toLowerCase();
		if (!q) return false;
		const items = c.items.peek();
		for (let i = items.length - 1; i >= 0; i--) {
			const item = items[i]!;
			const words = item.kind === 'user' || item.kind === 'agent' ? item.text : item.kind === 'action' ? (item.label ?? '') : '';
			if (words.toLowerCase().includes(q)) return reveal(item.id, i);
		}
		return false;
	}

	/** The turn under way was started by an action in a block: that block shows it works, not the thread's foot. */
	const inPlace = computed(() => {
		const items = c.items.get();
		for (let i = items.length - 1; i >= 0; i--) if (startsTurn(items[i]!)) return items[i]!.kind === 'action';
		return false;
	});
	// The footer: working dots, starting, updating; and what a screen reader hears.
	scope.effect(() => {
		const busy = c.busy.get();
		const quiet = inPlace.get();
		const waiting = !!c.waitingItem.get();
		const starting = c.phase.get() === 'starting' && !c.warming.get();
		const updating = c.updating.get();
		const agent = c.agentName.get() || c.agent.get()?.name || s.theAgent;
		const computer = ctx.hub.info.get()?.name ?? s.yourComputer;
		const rows: HTMLElement[] = [];
		let said = '';
		if (updating) rows.push(h('div', 'c-working', dots(), h('span', '', (said = t(s.updatingOn, { computer })))));
		if (starting) rows.push(h('div', 'c-working', dots(), h('span', '', (said = t(s.starting, { agent })))));
		else if (busy && !waiting) {
			if (!quiet) rows.push(h('div', 'c-working', dots()));
			said = s.working;
		} else if (waiting) said = s.statWaiting;
		footer.replaceChildren(...rows);
		if (status.textContent !== said) status.textContent = said;
	});

	// ---- on its way: grey shapes, a caption, an honest note --------------------------------
	const hasItems = computed(() => c.items.get().length > 0);
	let loadScope = new Scope();
	scope.add(() => loadScope.dispose());
	let shownLoad = '';
	let caption: HTMLElement = h('div');
	let captionText: HTMLElement = h('span');
	scope.effect(() => {
		const load = c.loading.get();
		const empty = !hasItems.get();
		const offline = c.indicator.get() === 'offline';
		const computer = ctx.hub.info.get()?.name ?? ctx.hub.device.get()?.label ?? s.yourComputer;
		content.toggleAttribute('aria-busy', !!load && !load.failed);
		const key = !empty ? (offline ? 'offline' : '') : !load ? '' : load.failed ? `failed:${load.failed}:${load.error ?? ''}` : 'loading';
		if (key === 'loading' && shownLoad === 'loading') return updateCaption(load!, computer);
		if (key === shownLoad) return;
		shownLoad = key;
		loadScope.dispose();
		loadScope = new Scope();
		top.replaceChildren();
		top.hidden = !key;
		if (key === 'offline') {
			const note = h('div', 'c-offline-note', icon('laptop', { size: 16 }), h('span', '', s.offlineLocal));
			note.setAttribute('role', 'status');
			top.append(note);
		} else if (key === 'loading') {
			const skel = threadSkeleton(s.threadLoading);
			top.append(skel.el);
			caption = skel.caption;
			updateCaption(load!, computer);
			const timer = setTimeout(() => (caption.hidden = false), CAPTION_MS);
			const slow = setTimeout(() => {
				if (shownLoad !== 'loading') return;
				caption.append(h('span', '', t(s.loadingSlow, { computer })), gButton(s.retry, 'secondary', () => c.reconnect(true)));
				caption.hidden = false;
			}, SLOW_MS);
			loadScope.add(() => (clearTimeout(timer), clearTimeout(slow)));
		} else if (key.startsWith('failed:')) {
			const note = h('div', 'c-load-note');
			note.setAttribute('role', 'alert');
			if (load!.failed === 'offline') note.append(h('div', 'c-load-row', icon('laptop', { size: 16 }), h('span', '', s.offlineNothing)));
			else {
				const alert = h('div', 'g-alert');
				alert.dataset.tone = 'error';
				const mark = h('span', 'g-alert-icon');
				mark.setAttribute('aria-hidden', 'true');
				const body = h('div', 'g-alert-body', h('div', 'g-alert-title', s.loadFailed));
				if (load!.error) body.append(h('div', 'g-alert-text', load!.error));
				alert.append(mark, body);
				note.append(alert);
			}
			note.append(gButton(s.retry, 'secondary', () => c.retryLoad()));
			top.append(h('div', 'c-skel', note));
		}
	});
	function updateCaption(load: NonNullable<ReturnType<typeof c.loading.peek>>, computer: string) {
		const words = load.from === 'browser' ? s.loadingLocal : t(s.loadingFrom, { computer });
		const count = load.read > 0 ? t(s.loadingRead, { count: load.read.toLocaleString(ctx.lang === 'zh' ? 'zh-CN' : 'en') }) : '';
		const next = count ? `${words} · ${count}` : words;
		if (!captionText.isConnected || captionText.parentNode !== caption) {
			captionText = h('span', 'c-skel-count');
			const spin = h('span', 'c-spin');
			spin.setAttribute('aria-hidden', 'true');
			caption.prepend(spin, captionText);
		}
		if (captionText.textContent !== next) captionText.textContent = next;
	}

	requestAnimationFrame(() => {
		if (!revealed) toBottom();
		// Earlier parts load when the reader scrolls up, not while the view settles.
		requestAnimationFrame(() => (armed = true));
	});

	return {
		el,
		toBottom,
		reveal,
		revealText,
		dispose() {
			scope.dispose();
			for (const entry of entries.values()) entry.view.dispose();
			entries.clear();
		},
	};
}
