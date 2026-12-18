// Small DOM helpers for the chat page's views. Text is always set through
// textContent / text nodes: no helper here ever parses HTML.
import { type IconName, icon } from '../icons/icons.ts';
import { effect } from '../signal.ts';

type Child = Node | string | null | undefined | false;

/** An element with a class and children (strings become text nodes). */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]): HTMLElementTagNameMap[K] {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
	return e;
}

export function text(value: string): Text {
	return document.createTextNode(value);
}

/** A button (type=button) with an optional icon before its text. */
export function button(label: string, cls: string, onClick?: (e: MouseEvent) => void, iconName?: IconName): HTMLButtonElement {
	const b = h('button', cls);
	b.type = 'button';
	if (iconName) b.append(icon(iconName, { size: 16 }));
	if (label) b.append(h('span', 'c-label', label));
	if (onClick) b.addEventListener('click', onClick);
	return b;
}

/** A square icon-only button with an accessible name and a tooltip. */
export function iconButton(name: IconName, label: string, onClick?: (e: MouseEvent) => void, cls = 'c-icon-btn', size = 18): HTMLButtonElement {
	const b = h('button', cls);
	b.type = 'button';
	b.setAttribute('aria-label', label);
	b.title = label;
	b.append(icon(name, { size }));
	if (onClick) b.addEventListener('click', onClick);
	return b;
}

/** A design-system button (.g-button). */
export function gButton(label: string, variant: 'primary' | 'secondary' | 'ghost' | 'danger' = 'primary', onClick?: () => void): HTMLButtonElement {
	const b = h('button', 'g-button', label);
	b.type = 'button';
	if (variant !== 'primary') b.dataset.variant = variant;
	if (onClick) b.addEventListener('click', onClick);
	return b;
}

/** Text with `inline code` spans (backticks), e.g. hints that name a command. */
export function withCode(value: string, cls = ''): HTMLElement {
	const p = h('span', cls);
	value.split('`').forEach((part, i) => {
		if (!part) return;
		p.append(i % 2 ? h('code', 'c-code', part) : text(part));
	});
	return p;
}

/** A spinner ring (decorative). */
export function spinner(): HTMLElement {
	const s = h('span', 'c-spin');
	s.setAttribute('aria-hidden', 'true');
	return s;
}

/** The three-dot "working" mark. */
export function dots(): HTMLElement {
	const d = h('span', 'c-dots', h('i'), h('i'), h('i'));
	d.setAttribute('aria-hidden', 'true');
	return d;
}

/** Collects what a view must undo: effects, listeners, timers, child views. */
export class Scope {
	#cleanups: (() => void)[] = [];
	#disposed = false;
	get disposed() {
		return this.#disposed;
	}
	add(fn: () => void): void {
		if (this.#disposed) fn();
		else this.#cleanups.push(fn);
	}
	effect(fn: () => void | (() => void)): void {
		this.add(effect(fn));
	}
	on<K extends keyof HTMLElementEventMap>(target: EventTarget, type: K | string, fn: (e: any) => void, options?: AddEventListenerOptions | boolean): void {
		target.addEventListener(type, fn, options);
		this.add(() => target.removeEventListener(type, fn, options));
	}
	timeout(fn: () => void, ms: number): void {
		const t = setTimeout(fn, ms);
		this.add(() => clearTimeout(t));
	}
	interval(fn: () => void, ms: number): () => void {
		const t = setInterval(fn, ms);
		const stop = () => clearInterval(t);
		this.add(stop);
		return stop;
	}
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const fn of this.#cleanups.splice(0).reverse()) {
			try {
				fn();
			} catch (e) {
				console.warn('[chat-ui] cleanup failed', e);
			}
		}
	}
}

/** What every view returns. */
export interface View {
	el: HTMLElement;
	dispose(): void;
}

/** Copies `value`; false when the browser refused. */
export async function copyText(value: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(value);
		return true;
	} catch {
		try {
			const area = h('textarea', 'c-offscreen');
			area.value = value;
			document.body.append(area);
			area.select();
			const ok = document.execCommand?.('copy') ?? false;
			area.remove();
			return ok;
		} catch {
			return false;
		}
	}
}

/** A copy button that shows a check for a moment after copying. */
export function copyButton(get: () => string, labels: { copy: string; copied: string }, withText = false, cls = 'c-icon-btn c-small'): HTMLButtonElement {
	const b = h('button', cls);
	b.type = 'button';
	const show = (done: boolean) => {
		b.replaceChildren(icon(done ? 'check' : 'copy', { size: withText ? 14 : 15 }));
		if (withText) b.append(h('span', 'c-label', done ? labels.copied : labels.copy));
		b.setAttribute('aria-label', done ? labels.copied : labels.copy);
		b.title = labels.copy;
		b.toggleAttribute('data-done', done);
	};
	show(false);
	let timer = 0;
	b.addEventListener('click', async () => {
		if (!(await copyText(get()))) return;
		show(true);
		clearTimeout(timer);
		timer = window.setTimeout(() => show(false), 1500);
	});
	return b;
}

/** A native modal dialog in the design system's style; removed from the page when closed. */
export function modal(title: string, options: { size?: 'sm' | 'md' | 'lg'; onClose?: () => void; closeLabel?: string; cls?: string } = {}) {
	const d = h('dialog', `g-dialog c-dialog ${options.cls ?? ''}`.trim());
	d.dataset.size = options.size ?? 'md';
	const head = h('header', 'g-dialog-head');
	const heading = h('h2', 'g-dialog-title', title);
	heading.id = `c-dlg-${Math.random().toString(36).slice(2)}`;
	d.setAttribute('aria-labelledby', heading.id);
	const x = h('button', 'g-close', '×');
	x.type = 'button';
	x.setAttribute('aria-label', options.closeLabel ?? 'Close');
	x.addEventListener('click', () => d.close());
	head.append(heading, x);
	const body = h('div', 'g-dialog-body');
	d.append(head, body);
	// A click on the backdrop (the dialog box itself, outside its content) closes it.
	d.addEventListener('click', (e) => {
		if (e.target !== d) return;
		const r = d.getBoundingClientRect();
		const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
		if (!inside || (e.clientX === 0 && e.clientY === 0)) d.close();
	});
	d.addEventListener('close', () => {
		d.remove();
		options.onClose?.();
	});
	document.body.append(d);
	return { dialog: d, body, heading, show: () => d.showModal(), close: () => d.open && d.close() };
}

export interface MenuEntry {
	label: string;
	icon?: IconName;
	run?: () => void;
	disabled?: boolean;
	/** A non-interactive line (heading or explanation). */
	note?: boolean;
	checked?: boolean;
	danger?: boolean;
	hint?: string;
	separator?: boolean;
}

let openMenu: (() => void) | null = null;

/** A dropdown anchored to `anchor`, built when it opens. Esc, outside clicks and choosing close it;
 * ↑/↓ move between items. `place`: below (default) or above the anchor. */
export function openMenuAt(anchor: HTMLElement, entries: MenuEntry[], options: { place?: 'below' | 'above'; align?: 'start' | 'end'; label?: string; cls?: string } = {}): () => void {
	openMenu?.();
	const list = h('div', `c-menu ${options.cls ?? ''}`.trim());
	list.setAttribute('role', 'menu');
	if (options.label) list.setAttribute('aria-label', options.label);
	for (const entry of entries) {
		if (entry.separator) {
			list.append(h('div', 'c-menu-sep'));
			continue;
		}
		if (entry.note) {
			list.append(h('div', 'c-menu-note', entry.label));
			continue;
		}
		const b = h('button', `c-menu-item${entry.danger ? ' c-danger' : ''}`);
		b.type = 'button';
		b.setAttribute('role', entry.checked === undefined ? 'menuitem' : 'menuitemradio');
		if (entry.checked !== undefined) b.setAttribute('aria-checked', String(entry.checked));
		b.disabled = !!entry.disabled;
		if (entry.icon) b.append(icon(entry.icon, { size: 16 }));
		const words = h('span', 'c-menu-words', h('span', 'c-menu-label', entry.label));
		if (entry.hint) words.append(h('span', 'c-menu-hint', entry.hint));
		b.append(words);
		if (entry.checked) b.append(icon('check', { size: 15 }));
		b.addEventListener('click', () => {
			close(true);
			entry.run?.();
		});
		list.append(b);
	}
	// Phones: the same menu as a bottom sheet over a dimmed page (a handle to drag it away), not a dropdown.
	const sheet = typeof matchMedia === 'function' && matchMedia(SHEET).matches;
	const scrim = sheet ? h('div', 'c-menu-scrim') : null;
	if (sheet) {
		list.classList.add('c-menu-sheet');
		const grab = h('div', 'c-menu-grab');
		grab.setAttribute('aria-hidden', 'true');
		list.prepend(grab);
		grabToClose(list, grab, () => close(true));
		document.body.append(scrim!);
	}
	document.body.append(list);
	const place = () => {
		if (sheet) return;
		const r = anchor.getBoundingClientRect();
		const w = list.offsetWidth;
		const hgt = list.offsetHeight;
		const vw = document.documentElement.clientWidth;
		const vh = window.innerHeight;
		let left = options.align === 'end' ? r.right - w : r.left;
		left = Math.max(8, Math.min(left, vw - w - 8));
		const above = options.place === 'above' ? r.top - hgt - 6 >= 8 || r.bottom + hgt + 6 > vh : r.bottom + hgt + 6 > vh && r.top - hgt - 6 >= 8;
		const top = above ? r.top - hgt - 6 : r.bottom + 6;
		list.style.left = `${left}px`;
		list.style.top = `${Math.max(8, top)}px`;
	};
	place();
	anchor.setAttribute('aria-expanded', 'true');
	const items = () => [...list.querySelectorAll<HTMLButtonElement>('.c-menu-item:not(:disabled)')];
	const onKey = (e: KeyboardEvent) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			close(true);
		} else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			const all = items();
			const i = all.indexOf(document.activeElement as HTMLButtonElement);
			all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1) + all.length) % all.length]?.focus();
		} else if (e.key === 'Tab') close(false);
	};
	const outside = (e: Event) => {
		if (!list.contains(e.target as Node) && !anchor.contains(e.target as Node)) close(false);
	};
	const onScroll = (e: Event) => {
		if (!sheet && !list.contains(e.target as Node)) close(false);
	};
	let closed = false;
	function close(focus: boolean) {
		if (closed) return;
		closed = true;
		openMenu = null;
		list.remove();
		scrim?.remove();
		anchor.setAttribute('aria-expanded', 'false');
		document.removeEventListener('pointerdown', outside, true);
		document.removeEventListener('keydown', onKey, true);
		window.removeEventListener('resize', onResize);
		document.removeEventListener('scroll', onScroll, true);
		if (focus && anchor.isConnected) anchor.focus();
	}
	// A phone's resizes (the address bar, the keyboard) do not move a sheet: it stays.
	const onResize = () => !sheet && close(false);
	document.addEventListener('pointerdown', outside, true);
	document.addEventListener('keydown', onKey, true);
	window.addEventListener('resize', onResize);
	document.addEventListener('scroll', onScroll, true);
	openMenu = () => close(false);
	const first = items().find((b) => b.getAttribute('aria-checked') === 'true') ?? items()[0];
	// A touch does not need a focus ring on the first row; the keyboard does.
	if (sheet && touchDevice()) list.tabIndex = -1, list.focus({ preventScroll: true });
	else first?.focus();
	return () => close(false);
}

/** Phones: menus open as bottom sheets. */
const SHEET = '(max-width: 640px)';

/** A sheet follows a downward drag on its handle and closes past 70 px. */
function grabToClose(sheet: HTMLElement, handle: HTMLElement, close: () => void) {
	let start = -1;
	handle.addEventListener('pointerdown', (e) => {
		start = e.clientY;
		handle.setPointerCapture(e.pointerId);
	});
	handle.addEventListener('pointermove', (e) => {
		if (start >= 0) sheet.style.transform = `translateY(${Math.max(0, e.clientY - start)}px)`;
	});
	const end = (e: PointerEvent) => {
		if (start < 0) return;
		const moved = e.clientY - start;
		start = -1;
		sheet.style.transform = '';
		if (moved > 70) close();
	};
	handle.addEventListener('pointerup', end);
	handle.addEventListener('pointercancel', end);
}

/** A button that toggles a menu built by `entries()` each time it opens. */
export function menuButton(anchor: HTMLButtonElement, entries: () => MenuEntry[], options: Parameters<typeof openMenuAt>[2] = {}): void {
	anchor.setAttribute('aria-haspopup', 'menu');
	anchor.setAttribute('aria-expanded', 'false');
	let close: (() => void) | null = null;
	anchor.addEventListener('click', () => {
		if (anchor.getAttribute('aria-expanded') === 'true' && close) return close();
		close = openMenuAt(anchor, entries(), options);
	});
}

/** m:ss */
export function clock(seconds: number): string {
	const s = Math.max(0, Math.round(seconds));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A keyboard shortcut as this computer writes it: ⌘⇧O on a Mac, Ctrl+Shift+O elsewhere. */
export function shortcut(key: string, shift = false): string {
	const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
	return mac ? `⌘${shift ? '⇧' : ''}${key}` : `Ctrl+${shift ? 'Shift+' : ''}${key}`;
}

/** Whether the device has a touch screen and no fine pointer (Enter makes a new line there). */
export const touchDevice = () => typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches;

/**
 * A finger held still on `el` for about half a second runs `run` (a phone's way to
 * the actions a mouse finds on hover). A move, a lift or a scroll cancels it; the
 * click that follows a long press is swallowed.
 */
export function onLongPress(el: HTMLElement, run: () => void, ms = 450): void {
	let timer = 0;
	let start: { x: number; y: number } | null = null;
	let fired = false;
	const cancel = () => {
		clearTimeout(timer);
		start = null;
	};
	el.addEventListener('pointerdown', (e) => {
		if (e.pointerType !== 'touch') return;
		fired = false;
		start = { x: e.clientX, y: e.clientY };
		timer = window.setTimeout(() => {
			start = null;
			fired = true;
			navigator.vibrate?.(8);
			run();
		}, ms);
	});
	el.addEventListener('pointermove', (e) => {
		if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
	});
	for (const type of ['pointerup', 'pointercancel', 'pointerleave'] as const) el.addEventListener(type, cancel);
	el.addEventListener('contextmenu', (e) => {
		if (fired || start) e.preventDefault();
	});
	el.addEventListener(
		'click',
		(e) => {
			if (!fired) return;
			fired = false;
			e.preventDefault();
			e.stopPropagation();
		},
		true,
	);
}

/** The options as shown and numbered everywhere (card, keys 1–9, call): allow, then reject, "always" last.
 * In the agent's order "always" may come first, and a habitual "1" would grant it for good. */
export function permissionOrder<T extends { kind: string }>(options: readonly T[]): T[] {
	const rank = (kind: string) => (kind === 'allow_always' ? 2 : kind.startsWith('reject') ? 1 : 0);
	return [...options].sort((a, b) => rank(a.kind) - rank(b.kind));
}

/** Places `list` in `parent` in order, moving only nodes that are out of place. */
export function placeInOrder(parent: Node, nodes: Node[], before: Node | null = null): void {
	let ref: Node | null = before;
	for (let i = nodes.length - 1; i >= 0; i--) {
		const n = nodes[i]!;
		if (n.parentNode !== parent || n.nextSibling !== ref) parent.insertBefore(n, ref);
		ref = n;
	}
}

export { icon };
export type { IconName };
