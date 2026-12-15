// The conversation's options behind the composer's options button: folder,
// model, thinking effort, permissions (pickers.ts `optionRows`). One design on
// every screen: compact rows (label, current value, chevron); a row opens its
// choices in place with a back button; choosing goes back to the rows, which
// show the new value, and the panel stays open. Wide screens get a popover
// anchored to the button, phones a bottom sheet; both are bounded in height and
// scroll inside.
// Keys: Esc steps back (choices → rows → closed), ↑/↓ move, → opens a row,
// ← goes back. Outside clicks, Tab out of the popover, resizing it and switching
// conversations close it; focus goes back to the button.
import type { Conversation } from '../chat/types.ts';
import type { Ctx } from './context.ts';
import { type MenuEntry, Scope, h, icon } from './dom.ts';
import { type OptionRow, optionRows } from './pickers.ts';
import { PHONE, dragToClose } from './sheet-drag.ts';
import { warmFolders } from './surfaces.ts';
import '../i18n/i18n-more.ts';

/** Longer choice lists show the current choice first. */
const LONG_LIST = 6;

export interface OptionsPanel {
	close(focusAnchor?: boolean): void;
}

let current: OptionsPanel | null = null;

/** The open options panel, if any. */
export const openOptionsPanel = () => current;

export function openOptions(ctx: Ctx, c: Conversation, anchor: HTMLButtonElement): OptionsPanel {
	current?.close();
	// Its Folder row opens the folder picker (a chunk): on its way while the person looks.
	if (c.cwd.peek() || c.hasAppFolder.peek()) warmFolders();
	const { s } = ctx;
	const scope = new Scope();
	const sheet = typeof matchMedia === 'function' && matchMedia(PHONE).matches;
	const body = h('div', 'c-options-body');
	let root: HTMLElement;
	if (sheet) {
		const d = h('dialog', 'c-sheet c-options-sheet');
		const grabber = h('button', 'c-grabber');
		grabber.type = 'button';
		grabber.setAttribute('aria-label', s.close);
		grabber.addEventListener('click', () => panel.close(true));
		d.append(grabber, body);
		d.addEventListener('click', (e) => e.target === d && panel.close(true));
		d.addEventListener('close', () => panel.close(true));
		dragToClose(d, grabber, () => panel.close(true));
		document.body.append(d);
		root = d;
	} else {
		root = h('div', 'c-options');
		root.append(body);
		// Right after the button: Tab goes from it into the popover and on to the rest of the bar.
		anchor.after(root);
	}
	root.setAttribute('role', 'dialog');
	root.setAttribute('aria-label', s.conversationOptions);
	anchor.setAttribute('aria-expanded', 'true');
	let open: OptionRow | null = null;
	let rows: OptionRow[] = [];
	let loading = 0;

	const place = () => {
		if (sheet) return;
		// Over the composer's box, never over what is being typed; as tall as the room there.
		const r = anchor.getBoundingClientRect();
		const box = (anchor.closest('.c-box') ?? anchor).getBoundingClientRect();
		const vw = document.documentElement.clientWidth;
		const vh = window.innerHeight;
		const room = { above: box.top - 16, below: vh - box.bottom - 16 };
		root.style.maxHeight = '';
		const natural = root.offsetHeight;
		const above = natural <= room.above || room.above >= room.below;
		root.style.maxHeight = `${Math.min(vh * 0.7, Math.max(120, above ? room.above : room.below))}px`;
		const height = root.offsetHeight;
		root.style.left = `${Math.max(8, Math.min(r.left, vw - root.offsetWidth - 8))}px`;
		root.style.top = `${Math.max(8, above ? box.top - height - 8 : box.bottom + 8)}px`;
	};

	const focusables = () => [...body.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];

	function showRows(focusKey?: string) {
		open = null;
		root.classList.remove('c-options-wide');
		const list = h('div', 'c-options-rows');
		for (const row of rows) {
			const b = h('button', 'c-opt-row', icon(row.icon, { size: 16 }), h('span', 'c-opt-label', row.label), h('span', 'c-opt-value', row.value), icon('chevron-right', { size: 15 }));
			b.type = 'button';
			b.dataset.key = row.key;
			b.disabled = !!row.disabled;
			if (row.hint) b.title = row.hint;
			b.setAttribute('aria-label', `${row.label}: ${row.value}`);
			b.setAttribute('aria-haspopup', 'true');
			b.addEventListener('click', () => void showChoices(row));
			list.append(b);
		}
		body.replaceChildren(list);
		place();
		const target = (focusKey && focusables().find((b) => b.dataset.key === focusKey)) || focusables()[0];
		target?.focus();
	}

	async function showChoices(row: OptionRow) {
		if (row.open) {
			// A panel of its own (the folder picker) takes the options' place.
			panel.close();
			row.open(anchor);
			return;
		}
		open = row;
		const ticket = ++loading;
		const back = h('button', 'c-opt-back', icon('chevron-left', { size: 16 }), h('span', '', row.label));
		back.type = 'button';
		back.setAttribute('aria-label', `${s.optionsBack}: ${row.label}`);
		back.addEventListener('click', () => showRows(row.key));
		const list = h('div', 'c-options-choices');
		list.setAttribute('role', 'menu');
		list.setAttribute('aria-label', row.label);
		list.append(h('div', 'c-menu-note', s.optionsLoading));
		body.replaceChildren(back, list);
		root.classList.toggle('c-options-wide', !!row.wide);
		place();
		back.focus();
		const entries = (await row.entries?.()) ?? [];
		if (ticket !== loading || open !== row || scope.disposed) return;
		list.replaceChildren(...choiceNodes(entries, row));
		place();
		const checked = list.querySelector<HTMLButtonElement>('[aria-checked="true"]');
		(checked ?? focusables()[1] ?? back).focus();
		checked?.scrollIntoView({ block: 'nearest' });
	}

	function choiceNodes(entries: MenuEntry[], row: OptionRow): HTMLElement[] {
		let list = entries;
		const choices = entries.filter((e) => !e.note && !e.separator);
		// A long flat list (9 models…): the current one first.
		if (!row.wide && choices.length > LONG_LIST) list = [...choices.filter((e) => e.checked), ...choices.filter((e) => !e.checked)];
		const nodes: HTMLElement[] = [];
		for (const e of list) {
			if (e.separator) {
				if (nodes.length) nodes.push(h('div', 'c-menu-sep'));
				continue;
			}
			if (e.note) {
				nodes.push(h('div', 'c-menu-note', e.label));
				continue;
			}
			const b = h('button', 'c-opt-choice');
			b.type = 'button';
			b.setAttribute('role', 'menuitemradio');
			b.setAttribute('aria-checked', String(!!e.checked));
			b.disabled = !!e.disabled;
			if (e.icon) b.append(icon(e.icon, { size: 16 }));
			b.append(h('span', 'c-opt-name', e.label));
			if (e.hint) b.append(h('span', 'c-opt-about', e.hint));
			b.append(e.checked ? icon('check', { size: 15 }) : h('span', 'c-opt-check'));
			if (e.hint) b.title = `${e.label}: ${e.hint}`;
			b.addEventListener('click', () => {
				e.run?.();
				showRows(row.key);
			});
			nodes.push(b);
		}
		return nodes;
	}

	// The rows follow the conversation (a choice, a session starting, going offline).
	scope.effect(() => {
		rows = optionRows(ctx, c);
		if (open) {
			if (!rows.some((r) => r.key === open!.key)) showRows();
			return;
		}
		const inside = root.contains(document.activeElement);
		showRows(inside ? (document.activeElement as HTMLElement).dataset.key : undefined);
	});

	scope.on(root, 'keydown', (e: KeyboardEvent) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			if (open) showRows(open.key);
			else panel.close(true);
		} else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			const all = focusables();
			const i = all.indexOf(document.activeElement as HTMLButtonElement);
			all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1) + all.length) % all.length]?.focus();
		} else if (e.key === 'ArrowRight' && !open) {
			const row = rows.find((r) => r.key === (document.activeElement as HTMLElement).dataset.key);
			if (row && !row.disabled) {
				e.preventDefault();
				void showChoices(row);
			}
		} else if (e.key === 'ArrowLeft' && open) {
			e.preventDefault();
			showRows(open.key);
		}
	});
	if (!sheet) {
		scope.on(document, 'pointerdown', (e: PointerEvent) => {
			if (!root.contains(e.target as Node) && !anchor.contains(e.target as Node)) panel.close();
		}, true);
		scope.on(root, 'focusout', (e: FocusEvent) => {
			const next = e.relatedTarget as Node | null;
			// Focus leaving for somewhere else on the page (Tab past the end, a click elsewhere).
			if (next && !root.contains(next) && next !== anchor) panel.close();
		});
		scope.on(window, 'resize', () => panel.close());
	}

	const panel: OptionsPanel = {
		close(focusAnchor = false) {
			if (scope.disposed) return;
			scope.dispose();
			if (root instanceof HTMLDialogElement && root.open) root.close();
			root.remove();
			anchor.setAttribute('aria-expanded', 'false');
			if (current === panel) current = null;
			if ((focusAnchor || sheet) && anchor.isConnected) anchor.focus();
		},
	};
	current = panel;
	if (root instanceof HTMLDialogElement) root.showModal();
	return panel;
}
