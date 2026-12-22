// The folder picker ("Work in", from the options' Folder row) and the share
// tree ("Share another…"). Wide screens: a popover over the composer, like the
// options; phones: a bottom sheet with a bounded height that scrolls inside.
//
// Picker: a filter that also takes a typed path (~/… or /…), recent folders,
// this app's own folder, breadcrumbs from "Shared", one row per folder (open it;
// Use / Current), a new folder, sharing another folder, and "Work in <name>".
// Listings already seen show at once and are refreshed behind. Keys: ↑/↓ move
// between the filter and the rows, Enter opens (or goes to a typed path),
// Backspace on an empty filter goes up, Esc closes (or leaves naming / the tree).
//
// Share tree: the computer's folders (names only, `browse`), opened level by
// level, with "place" pills (home, disks) and a filter that keeps matches and
// the way to them. ↑/↓ move, → opens, ← closes (or goes to the parent), Enter
// shares, Esc goes back to the picker.
//
// Rows are keyed by path and patched, never rebuilt: a listing refreshed while
// the pointer is down on a row must not replace that row.
import type { BrowseList, Conversation, FolderList } from '../chat/types.ts';
import { t } from '../i18n/i18n.ts';
import { computed } from '../signal.ts';
import type { Ctx } from './context.ts';
import { Scope, h, icon, iconButton, placeInOrder, spinner, touchDevice } from './dom.ts';
import { PHONE, dragToClose } from './sheet-drag.ts';
import '../i18n/i18n-more.ts';

/** Listings seen, by device and path (`''`: the shared roots): shown at once next time. */
const cache = new Map<string, FolderList>();
let current: { close(focus?: boolean): void } | null = null;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lastPart = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const short = (path: string) => path.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || path;
const isTyped = (q: string) => /^(\/|~|[A-Za-z]:\\)/.test(q);

/** The open folder picker, if any. */
export const openFolderPanel = () => current;

export function openFolderPicker(ctx: Ctx, c: Conversation, anchor: HTMLElement): void {
	current?.close();
	const { s, hub } = ctx;
	const scope = new Scope();
	const sheet = typeof matchMedia === 'function' && matchMedia(PHONE).matches;
	const device = hub.device.peek()?.id ?? '';
	const key = (path: string | null) => `${device}|${path ?? ''}`;
	const lockRoots = () => !!hub.info.peek()?.lockRoots;

	// ---- the frame: a popover or a sheet ----------------------------------------------
	const inProject = ctx.app.chat?.folder === 'project';
	const title = h('h2', 'c-fold-title', inProject ? s.folderProject : s.folderWorkIn);
	title.tabIndex = -1;
	let escAt = -1e9;
	title.id = `c-fold-${Math.random().toString(36).slice(2)}`;
	const closeBtn = iconButton('x', s.close, () => close(true), 'c-icon-btn c-small');
	const head = h('div', 'c-fold-head', title, closeBtn);
	const pickView = h('div', 'c-fold-view');
	const shareView = h('div', 'c-fold-view');
	shareView.hidden = true;
	const body = h('div', 'c-fold-body', head, pickView, shareView);
	let root: HTMLElement;
	if (sheet) {
		const d = h('dialog', 'c-sheet c-fold-sheet');
		const grabber = h('button', 'c-grabber');
		grabber.type = 'button';
		grabber.setAttribute('aria-label', s.close);
		grabber.tabIndex = -1;
		grabber.addEventListener('click', () => close(true));
		d.append(grabber, body);
		d.addEventListener('click', (e) => e.target === d && close(true));
		// Esc is handled on keydown; a close request without a key (Android's back) steps back too.
		d.addEventListener('cancel', (e) => {
			e.preventDefault();
			if (performance.now() - escAt > 100) escape();
		});
		dragToClose(d, grabber, () => close(true));
		document.body.append(d);
		root = d;
	} else {
		root = h('div', 'c-fold-pop');
		root.append(body);
		anchor.after(root);
	}
	root.classList.add('c-fold');
	root.toggleAttribute('data-project', inProject);
	root.setAttribute('role', 'dialog');
	root.setAttribute('aria-labelledby', title.id);

	// ---- picker state -------------------------------------------------------------------
	let list: FolderList | null = null;
	let loading = false;
	let problem = '';
	let legacy = false;
	let naming = false;
	let ticket = 0;

	// ---- picker DOM (built once) ---------------------------------------------------------
	const filter = h('input', 'c-fold-input');
	filter.type = 'text';
	filter.placeholder = s.folderFilter;
	filter.setAttribute('aria-label', s.folderFilter);
	filter.spellcheck = false;
	filter.autocomplete = 'off';
	filter.setAttribute('autocapitalize', 'off');
	const spin = spinner();
	const search = h('div', 'c-fold-search', icon('search', { size: 15 }), filter, spin);

	const recentBox = h('div', 'c-fold-recent');
	recentBox.setAttribute('role', 'group');
	recentBox.setAttribute('aria-label', s.folderRecent);
	const roots = () => hub.info.peek()?.roots ?? [];
	const workspace = hub.info.peek()?.workspace;
	const recent = hub.recentFolders
		.peek()
		.filter((p) => p && p !== c.cwd.peek() && p !== workspace && roots().some((r) => p === r || p.startsWith(`${r}/`) || p.startsWith(`${r}\\`)))
		.slice(0, 5);
	for (const path of recent) {
		const b = h('button', 'c-fold-pill', icon('clock', { size: 13 }), h('span', '', short(path)));
		b.type = 'button';
		b.title = t(s.folderUseHint, { path });
		b.addEventListener('click', () => void pick(path));
		recentBox.append(b);
	}

	const appUse = h('span', 'c-fold-app-use');
	const appRow = h('button', 'c-fold-app', icon('database', { size: 17 }), h('span', 'c-fold-app-text', h('span', 'c-fold-app-name', s.folderApp), h('span', 'c-fold-app-sub', s.folderAppSub)), appUse);
	appRow.type = 'button';
	appRow.addEventListener('click', () => void useApp());

	const crumbs = h('nav', 'c-fold-crumbs');
	crumbs.setAttribute('aria-label', s.folderWhere);
	let crumbKey = '\u0000';

	const rows = h('div', 'c-fold-rows');
	rows.setAttribute('role', 'group');
	rows.setAttribute('aria-label', s.folderList);
	const openTyped = h('button', 'c-fold-typed', icon('folder-open', { size: 16 }), h('span', 'c-fold-name'));
	openTyped.type = 'button';
	openTyped.addEventListener('click', () => void goTo(filter.value.trim()));
	const shareTyped = h('button', 'c-fold-typed', icon('plus', { size: 16 }), h('span', 'c-fold-name'));
	shareTyped.type = 'button';
	shareTyped.addEventListener('click', () => void shareTypedPath(filter.value.trim()));
	const note = h('p', 'c-fold-msg');
	const problemLine = h('p', 'c-fold-problem');
	problemLine.setAttribute('role', 'alert');
	interface Row {
		path: string;
		wrap: HTMLElement;
		open: HTMLButtonElement;
		name: HTMLElement;
		use: HTMLButtonElement;
	}
	const rowMap = new Map<string, Row>();
	function rowFor(path: string): Row {
		let r = rowMap.get(path);
		if (r) return r;
		const name = h('span', 'c-fold-name');
		const open = h('button', 'c-fold-open', icon('folder', { size: 16 }), name);
		open.type = 'button';
		open.addEventListener('click', () => void openPath(path));
		const use = h('button', 'c-fold-use');
		use.type = 'button';
		use.addEventListener('click', () => void pick(path));
		const wrap = h('div', 'c-fold-row', open, use);
		wrap.dataset.path = path;
		r = { path, wrap, open, name, use };
		rowMap.set(path, r);
		return r;
	}

	const newName = h('input', 'c-fold-input c-fold-newname');
	newName.type = 'text';
	newName.placeholder = s.folderNewName;
	newName.setAttribute('aria-label', s.folderNewName);
	newName.spellcheck = false;
	newName.setAttribute('autocapitalize', 'off');
	const create = h('button', 'g-button c-fold-create', s.folderCreate);
	create.type = 'submit';
	const namingForm = h('form', 'c-fold-naming', newName, create);
	namingForm.hidden = true;
	namingForm.addEventListener('submit', (e) => (e.preventDefault(), void makeFolder()));

	const newFolder = h('button', 'c-fold-link', icon('plus', { size: 14 }), h('span', '', s.folderNew));
	newFolder.type = 'button';
	newFolder.setAttribute('aria-expanded', 'false');
	newFolder.addEventListener('click', () => setNaming(!naming));
	const shareAnother = h('button', 'c-fold-link', icon('folder', { size: 14 }), h('span', '', s.folderShareAnother));
	shareAnother.type = 'button';
	shareAnother.addEventListener('click', () => void showShare());
	const primary = h('button', 'g-button c-fold-primary');
	primary.type = 'button';
	primary.addEventListener('click', () => list?.path && void pick(list.path));
	const foot = h('div', 'c-fold-foot', newFolder, shareAnother, h('span', 'c-spacer'), primary);
	const chatNote = h('p', 'c-fold-note', s.folderNewChat);
	// Only webacp.dev may share more of the computer (PROTOCOL §3.9): an app's page says so, with the way there.
	const more = h('a', 'c-link', s.folderShareMore);
	more.href = 'https://webacp.dev/app';
	more.target = '_blank';
	more.rel = 'noopener';
	const sharedNote = h('p', 'c-fold-note', s.folderSharedOnly, ' ', more);

	// A computer before 0.1.2 cannot list folders: the path is typed.
	const legacyBox = h('div', 'c-fold-legacy');
	legacyBox.hidden = true;
	const legacyInput = h('input', 'g-input c-fold-legacy-input');
	legacyInput.placeholder = c.cwd.peek();
	legacyInput.setAttribute('aria-label', s.folderUseThis);
	legacyInput.spellcheck = false;
	const legacyUse = h('button', 'g-button', s.folderUseThis);
	legacyUse.type = 'button';
	legacyUse.addEventListener('click', () => void pick(legacyInput.value.trim() || c.cwd.peek()));
	legacyBox.append(h('p', 'c-fold-msg', s.folderLegacy), legacyInput, legacyUse);

	rows.append(openTyped, shareTyped, note, problemLine);
	pickView.append(search, recentBox, appRow, crumbs, rows, namingForm, foot, chatNote, sharedNote, legacyBox);

	// ---- painting -------------------------------------------------------------------------
	const home = () => list?.home ?? cache.get(key(null))?.home ?? '';
	const tilde = (path: string) => {
		const at = home();
		return at && (path === at || path.startsWith(`${at}/`)) ? `~${path.slice(at.length)}` : path;
	};
	const rootOf = (path: string) => roots().filter((r) => path === r || path.startsWith(`${r}/`) || path.startsWith(`${r}\\`)).sort((a, b) => b.length - a.length)[0];
	const set = (el: HTMLElement, hidden: boolean) => el.hidden !== hidden && (el.hidden = hidden);
	const words = (el: HTMLElement, value: string) => el.textContent !== value && (el.textContent = value);
	const shownFolders = () => {
		const q = filter.value.trim().toLowerCase();
		const folders = list?.folders ?? [];
		return q && !isTyped(q) ? folders.filter((f) => f.name.toLowerCase().includes(q)) : folders;
	};

	function paint() {
		if (scope.disposed) return;
		const q = filter.value.trim();
		const typed = isTyped(q);
		set(spin, !loading);
		set(legacyBox, !legacy);
		for (const el of [search, crumbs, rows, foot]) set(el, legacy);
		set(recentBox, legacy || !!q || !recent.length);
		set(appRow, legacy || inProject || !!q || !c.hasAppFolder.peek());
		const inApp = c.inAppFolder.peek();
		appRow.toggleAttribute('data-current', inApp);
		words(appUse, inApp ? s.folderCurrent : s.folderUse);
		appRow.title = hub.info.peek()?.workspace ?? '';
		appRow.setAttribute('aria-label', `${s.folderApp}: ${inApp ? s.folderCurrent : s.folderUse}`);
		paintCrumbs();
		// typed path rows
		set(openTyped, !typed);
		set(shareTyped, !typed || lockRoots());
		words(openTyped.lastElementChild as HTMLElement, t(s.folderOpenPath, { path: q }));
		words(shareTyped.lastElementChild as HTMLElement, t(s.folderSharePath, { path: q }));
		// folder rows
		const cwd = c.cwd.peek();
		const nodes: HTMLElement[] = [openTyped, shareTyped];
		const folders = typed ? [] : shownFolders();
		const seen = new Set<string>();
		for (const f of folders) {
			const r = rowFor(f.path);
			seen.add(f.path);
			words(r.name, list?.path ? f.name : tilde(f.path));
			r.open.title = f.path;
			const here = f.path === cwd && !inApp;
			r.wrap.toggleAttribute('data-current', here);
			words(r.use, here ? s.folderCurrent : s.folderUse);
			r.use.title = t(s.folderUseHint, { path: f.path });
			r.use.setAttribute('aria-label', `${here ? s.folderCurrent : s.folderUse}: ${f.name || f.path}`);
			nodes.push(r.wrap);
		}
		for (const [path, r] of rowMap) if (!seen.has(path)) (r.wrap.remove(), rowMap.delete(path));
		let msg = '';
		if (!typed && list && !loading && !folders.length) msg = q ? t(s.folderNoMatch, { query: q }) : list.path ? s.folderEmpty : s.noFolders;
		else if (!typed && list?.truncated) msg = s.folderTruncated;
		words(note, msg);
		set(note, !msg);
		words(problemLine, problem);
		set(problemLine, !problem);
		nodes.push(note, problemLine);
		placeInOrder(rows, nodes);
		// footer
		// (A new folder is no project to ask about.)
		set(newFolder, inProject || !list?.path);
		set(shareAnother, lockRoots());
		set(primary, !list?.path);
		if (list?.path) words(primary, t(list.path === cwd && !inApp ? s.folderKeep : s.folderWorkInName, { name: lastPart(list.path) }));
		primary.title = list?.path ?? '';
		set(namingForm, !naming || !list?.path);
		set(chatNote, legacy || c.items.peek().length === 0);
		set(sharedNote, legacy || !lockRoots());
		place();
	}

	function paintCrumbs() {
		const path = list?.path ?? null;
		if (path === crumbKey) return;
		crumbKey = path ?? '';
		const shared = h('button', 'c-fold-crumb', s.folderShared);
		shared.type = 'button';
		shared.addEventListener('click', () => void openPath(null));
		const parts: Node[] = [shared];
		if (path) {
			const top = rootOf(path) ?? path;
			const named = tilde(top);
			const trail = [{ name: named.startsWith('~') ? named : `…/${short(top)}`, path: top }];
			let at = top;
			for (const part of path.slice(top.length).split(/[\\/]/).filter(Boolean)) trail.push({ name: part, path: (at = `${at}/${part}`) });
			for (const c of trail) {
				const b = h('button', 'c-fold-crumb', c.name);
				b.type = 'button';
				b.title = c.path;
				b.addEventListener('click', () => void openPath(c.path));
				parts.push(icon('chevron-right', { size: 13 }), b);
			}
		}
		const last = parts.at(-1) as HTMLElement;
		last.setAttribute('aria-current', 'location');
		crumbs.replaceChildren(...parts);
		crumbs.scrollLeft = crumbs.scrollWidth;
	}

	// ---- actions ---------------------------------------------------------------------------
	async function openPath(path: string | null, keepFilter = false) {
		const mine = ++ticket;
		problem = '';
		if (!keepFilter) filter.value = '';
		const known = cache.get(key(path));
		if (known) list = known;
		else loading = true;
		paint();
		try {
			const fresh = await c.listFolders(path);
			cache.set(key(path), fresh);
			if (fresh.path && fresh.path !== path) cache.set(key(fresh.path), fresh);
			if (mine !== ticket) return;
			list = fresh;
		} catch (e) {
			if (mine !== ticket) return;
			if (/Unknown webacp method/i.test(message(e))) legacy = true;
			else problem = message(e);
		} finally {
			if (mine === ticket) {
				loading = false;
				paint();
				// The row that was pressed left with the old listing: keep the keys in the picker.
				if (shareView.hidden && !root.contains(document.activeElement)) filter.focus({ preventScroll: true });
			}
		}
	}

	async function goTo(typed: string) {
		if (!typed) return;
		const mine = ++ticket;
		problem = '';
		loading = true;
		paint();
		try {
			const listed = await c.listFolders(typed);
			if (mine !== ticket) return;
			if (listed.path) cache.set(key(listed.path), listed);
			list = listed;
			filter.value = '';
		} catch {
			if (mine !== ticket) return;
			problem = t(lockRoots() ? s.folderNotSharedLocked : s.folderNotShared, { path: typed });
		} finally {
			if (mine === ticket) {
				loading = false;
				paint();
			}
		}
	}

	async function shareTypedPath(typed: string) {
		if (!typed) return;
		problem = '';
		try {
			const added = await c.addRoot(typed);
			cache.delete(key(null));
			await openPath(added);
		} catch (e) {
			problem = message(e);
			paint();
		}
	}

	async function pick(path: string) {
		problem = '';
		try {
			await c.useFolder(path);
			close(true);
		} catch (e) {
			problem = message(e);
			paint();
		}
	}

	async function useApp() {
		problem = '';
		try {
			if (!c.inAppFolder.peek()) await c.useAppFolder();
			close(true);
		} catch (e) {
			problem = message(e);
			paint();
		}
	}

	function setNaming(on: boolean) {
		naming = on;
		newFolder.setAttribute('aria-expanded', String(on));
		if (!on) newName.value = '';
		paint();
		if (on) newName.focus();
	}

	async function makeFolder() {
		const name = newName.value.trim();
		if (!list?.path || !name) return;
		const parent = list.path;
		create.disabled = true;
		problem = '';
		try {
			const made = await c.createFolder(parent, name);
			cache.delete(key(parent));
			setNaming(false);
			await openPath(made);
			filter.focus();
		} catch (e) {
			problem = message(e);
			paint();
		} finally {
			create.disabled = false;
		}
	}

	// ---- keys ---------------------------------------------------------------------------------
	const stops = () => [filter, ...[...rows.querySelectorAll<HTMLButtonElement>('.c-fold-typed, .c-fold-open')].filter((b) => !b.hidden && !(b.parentElement as HTMLElement).hidden)];
	scope.on(pickView, 'keydown', (e: KeyboardEvent) => {
		if (e.isComposing) return;
		const target = e.target as HTMLElement;
		if (target === newName) {
			if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				setNaming(false);
				newFolder.focus();
			}
			return;
		}
		const onStop = target === filter || target.classList.contains('c-fold-open') || target.classList.contains('c-fold-typed');
		if (!onStop) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			const all = stops();
			const i = all.indexOf(target as HTMLInputElement);
			const next = all[Math.max(0, Math.min(all.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
			next?.focus();
			next?.scrollIntoView({ block: 'nearest' });
		} else if (e.key === 'Enter' && target === filter) {
			e.preventDefault();
			const q = filter.value.trim();
			if (isTyped(q)) void goTo(q);
			else {
				const only = shownFolders();
				if (only.length === 1) void openPath(only[0]!.path);
			}
		} else if (e.key === 'Backspace' && !filter.value && list?.path) {
			e.preventDefault();
			// Keys stay in the picker; a row the person moved to meanwhile (the refreshed listing came late) keeps the focus.
			void openPath(list.parent && rootOf(list.path) !== list.path ? list.parent : null).then(() => root.contains(document.activeElement) || filter.focus());
		} else if (target !== filter && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
			// Typing on a row filters.
			filter.focus();
		}
	});
	scope.on(filter, 'input', () => paint());

	function escape() {
		if (!shareView.hidden) return backToPick();
		if (naming) {
			setNaming(false);
			newFolder.focus();
			return;
		}
		close(true);
	}
	scope.on(root, 'keydown', (e: KeyboardEvent) => {
		if (e.key !== 'Escape' || e.defaultPrevented) return;
		escAt = performance.now();
		e.preventDefault();
		e.stopPropagation();
		escape();
	});

	// ---- the share tree ----------------------------------------------------------------------
	interface TreeNode {
		name: string;
		path: string;
		shared: boolean;
		kind?: string;
		depth: number;
		open: boolean;
		loading: boolean;
		children: TreeNode[] | null;
	}
	let tree: TreeNode[] = [];
	let selected: string | null = null;
	let sharing = false;
	let treeProblem = '';
	let treeStarted = false;
	const back = iconButton('chevron-left', s.optionsBack, () => backToPick(), 'c-icon-btn c-small c-fold-back');
	const shareTitle = h('h3', 'c-fold-title', s.shareTitle);
	const about = h('p', 'c-fold-about', s.shareAbout);
	const unsupported = h('p', 'c-fold-about', s.shareUnsupported);
	unsupported.hidden = true;
	const treeFilter = h('input', 'c-fold-input');
	treeFilter.type = 'text';
	treeFilter.placeholder = s.folderFilter;
	treeFilter.setAttribute('aria-label', s.folderFilter);
	treeFilter.spellcheck = false;
	treeFilter.autocomplete = 'off';
	treeFilter.setAttribute('autocapitalize', 'off');
	const treeSpin = spinner();
	const treeSearch = h('div', 'c-fold-search', icon('search', { size: 15 }), treeFilter, treeSpin);
	const places = h('div', 'c-fold-recent c-fold-places');
	places.setAttribute('role', 'group');
	places.setAttribute('aria-label', s.sharePlaces);
	const treeBox = h('div', 'c-fold-rows c-fold-tree');
	treeBox.setAttribute('role', 'tree');
	treeBox.setAttribute('aria-label', s.shareTree);
	const shareTypedRow = h('button', 'c-fold-typed', icon('plus', { size: 16 }), h('span', 'c-fold-name'));
	shareTypedRow.type = 'button';
	shareTypedRow.addEventListener('click', () => void share(treeFilter.value.trim()));
	const treeProblemLine = h('p', 'c-fold-problem');
	treeProblemLine.setAttribute('role', 'alert');
	const where = h('span', 'c-fold-where');
	const whereText = h('span', '');
	whereText.dir = 'ltr';
	where.append(whereText);
	const shareBtn = h('button', 'g-button c-fold-primary');
	shareBtn.type = 'button';
	shareBtn.addEventListener('click', () => selected && void share(selected));
	const treeFoot = h('div', 'c-fold-foot', where, shareBtn);
	shareView.append(h('div', 'c-fold-head c-fold-subhead', back, shareTitle), about, unsupported, treeSearch, places, treeBox, treeFoot);

	interface TreeRow {
		wrap: HTMLElement;
		twisty: HTMLButtonElement;
		item: HTMLButtonElement;
		name: HTMLElement;
		badge: HTMLElement;
		none: HTMLElement;
	}
	const treeRows = new Map<string, TreeRow>();
	const placeButtons = new Map<string, HTMLButtonElement>();
	const nodeAt = (path: string | null) => {
		const find = (nodes: TreeNode[]): TreeNode | undefined => {
			for (const n of nodes) {
				if (n.path === path) return n;
				const inner = n.children && find(n.children);
				if (inner) return inner;
			}
		};
		return path ? find(tree) : undefined;
	};
	const parentOf = (node: TreeNode): TreeNode | undefined => {
		const find = (nodes: TreeNode[], up?: TreeNode): TreeNode | undefined => {
			for (const n of nodes) {
				if (n === node) return up;
				const inner = n.children && find(n.children, n);
				if (inner) return inner;
			}
		};
		return find(tree);
	};
	const matches = (n: TreeNode, q: string): boolean => n.name.toLowerCase().includes(q) || (n.open && !!n.children?.some((x) => matches(x, q)));
	function visible(): TreeNode[] {
		const q = treeFilter.value.trim().toLowerCase();
		const out: TreeNode[] = [];
		const walk = (nodes: TreeNode[]) => {
			for (const n of nodes) {
				if (q && !matches(n, q)) continue;
				out.push(n);
				if (n.open && n.children) walk(n.children);
			}
		};
		if (!isTyped(q)) walk(tree);
		return out;
	}

	function treeRowFor(n: TreeNode): TreeRow {
		let r = treeRows.get(n.path);
		if (r) return r;
		const twisty = h('button', 'c-fold-twisty');
		twisty.type = 'button';
		twisty.tabIndex = -1;
		twisty.addEventListener('click', () => {
			const node = nodeAt(n.path);
			if (node) void toggle(node);
		});
		const name = h('span', 'c-fold-name');
		const badge = h('span', 'c-fold-badge', s.shareBadge);
		const item = h('button', 'c-fold-item', icon(n.kind === 'home' ? 'house' : n.kind ? 'server' : 'folder', { size: 16 }), name, badge);
		item.type = 'button';
		item.setAttribute('role', 'treeitem');
		item.addEventListener('click', () => select(n.path));
		item.addEventListener('dblclick', () => {
			const node = nodeAt(n.path);
			if (node) void toggle(node);
		});
		const none = h('div', 'c-fold-none', s.shareNone);
		const wrap = h('div', 'c-fold-trow', twisty, item);
		wrap.dataset.path = n.path;
		r = { wrap, twisty, item, name, badge, none };
		treeRows.set(n.path, r);
		return r;
	}

	function paintTree() {
		if (scope.disposed) return;
		const q = treeFilter.value.trim();
		const typed = isTyped(q);
		set(treeSpin, !tree.some(function busy(n): boolean {
			return n.loading || !!n.children?.some(busy);
		}));
		set(shareTypedRow, !typed);
		words(shareTypedRow.lastElementChild as HTMLElement, t(s.shareTyped, { path: q }));
		// places: home and the disks
		set(places, tree.length < 2 || !!q);
		for (const p of tree) {
			let b = placeButtons.get(p.path);
			if (!b) {
				b = h('button', 'c-fold-pill', icon(p.kind === 'home' ? 'house' : 'server', { size: 13 }), h('span', '', p.name));
				b.type = 'button';
				b.title = p.path;
				b.addEventListener('click', () => void jump(p.path));
				placeButtons.set(p.path, b);
				places.append(b);
			}
			b.setAttribute('aria-pressed', String(p.open));
		}
		const shown = visible();
		const nodes: HTMLElement[] = [shareTypedRow];
		const seen = new Set<string>();
		if (selected && !shown.some((n) => n.path === selected)) selected = null;
		const focusPath = selected ?? shown[0]?.path;
		for (const n of shown) {
			const r = treeRowFor(n);
			seen.add(n.path);
			r.wrap.style.setProperty('--depth', String(n.depth));
			r.none.style.setProperty('--depth', String(n.depth + 1));
			words(r.name, n.name);
			r.item.title = n.path;
			set(r.badge, !n.shared);
			r.item.setAttribute('aria-level', String(n.depth + 1));
			r.item.setAttribute('aria-expanded', String(n.open));
			r.item.setAttribute('aria-selected', String(n.path === selected));
			r.item.tabIndex = n.path === focusPath ? 0 : -1;
			r.wrap.toggleAttribute('data-selected', n.path === selected);
			r.twisty.toggleAttribute('data-open', n.open);
			r.twisty.setAttribute('aria-label', t(n.open ? s.shareCollapse : s.shareExpand, { name: n.name }));
			const twistyKey = n.loading ? 'spin' : 'chev';
			if (r.twisty.dataset.show !== twistyKey) {
				r.twisty.dataset.show = twistyKey;
				r.twisty.replaceChildren(n.loading ? spinner() : icon('chevron-right', { size: 14 }));
			}
			nodes.push(r.wrap);
			if (n.open && n.children && !n.children.length && !n.loading) nodes.push(r.none);
		}
		for (const [path, r] of treeRows) if (!seen.has(path)) (r.wrap.remove(), r.none.remove(), treeRows.delete(path));
		for (const r of treeRows.values()) if (!nodes.includes(r.none)) r.none.remove();
		words(treeProblemLine, treeProblem);
		set(treeProblemLine, !treeProblem);
		nodes.push(treeProblemLine);
		placeInOrder(treeBox, nodes);
		const chosen = selected ? nodeAt(selected) : undefined;
		words(whereText, chosen ? chosen.path : s.shareChoose);
		where.title = chosen?.path ?? '';
		where.toggleAttribute('data-empty', !chosen);
		shareBtn.disabled = !chosen || chosen.shared || sharing;
		words(shareBtn, chosen?.shared ? s.shareAlready : sharing ? s.sharing : chosen ? t(s.shareNamed, { name: chosen.name }) : s.shareShort);
		place();
	}

	async function load(node: TreeNode | null): Promise<TreeNode[]> {
		const listed: BrowseList = await c.browse(node?.path ?? null);
		return listed.folders.map((f) => ({ name: f.name, path: f.path, shared: f.shared, ...(f.kind ? { kind: f.kind } : {}), depth: node ? node.depth + 1 : 0, open: false, loading: false, children: null }));
	}

	async function toggle(node: TreeNode) {
		if (node.open) {
			node.open = false;
			return paintTree();
		}
		node.open = true;
		if (!node.children) {
			node.loading = true;
			paintTree();
			try {
				node.children = await load(node);
			} catch (e) {
				treeProblem = message(e);
				node.open = false;
			} finally {
				node.loading = false;
			}
		}
		paintTree();
	}

	function select(path: string, focus = false) {
		selected = path;
		treeProblem = '';
		paintTree();
		const r = treeRows.get(path);
		if (focus) r?.item.focus();
		r?.wrap.scrollIntoView({ block: 'nearest' });
	}

	async function jump(path: string) {
		for (const r of tree) if (r.path !== path) r.open = false;
		treeFilter.value = '';
		const spot = tree.find((r) => r.path === path);
		if (!spot) return;
		if (!spot.open) await toggle(spot);
		select(path);
		const r = treeRows.get(path);
		if (r) treeBox.scrollTop += r.wrap.getBoundingClientRect().top - treeBox.getBoundingClientRect().top;
	}

	async function share(path: string) {
		if (!path || sharing) return;
		sharing = true;
		treeProblem = '';
		paintTree();
		try {
			const added = await c.addRoot(path);
			sharing = false;
			cache.delete(key(null));
			backToPick(false);
			await openPath(added);
			filter.focus();
		} catch (e) {
			sharing = false;
			treeProblem = message(e);
			paintTree();
		}
	}

	scope.on(shareView, 'keydown', (e: KeyboardEvent) => {
		if (e.isComposing) return;
		const target = e.target as HTMLElement;
		const inTree = target.classList.contains('c-fold-item');
		if (target !== treeFilter && !inTree) return;
		const shown = visible();
		const i = shown.findIndex((n) => n.path === selected);
		const chosen = i >= 0 ? shown[i] : undefined;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault();
			const next = shown[Math.max(0, Math.min(shown.length - 1, i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1)))];
			if (e.key === 'ArrowUp' && i <= 0 && inTree) return treeFilter.focus();
			if (next) select(next.path, true);
		} else if (e.key === 'ArrowRight' && inTree && chosen) {
			e.preventDefault();
			if (!chosen.open) void toggle(chosen);
			else if (chosen.children?.[0]) select(chosen.children[0].path, true);
		} else if (e.key === 'ArrowLeft' && inTree && chosen) {
			e.preventDefault();
			if (chosen.open) void toggle(chosen);
			else {
				const up = parentOf(chosen);
				if (up) select(up.path, true);
			}
		} else if (e.key === 'Enter') {
			e.preventDefault();
			const q = treeFilter.value.trim();
			if (target === treeFilter && isTyped(q)) void share(q);
			else if (chosen && !chosen.shared) void share(chosen.path);
		}
	});
	scope.on(treeFilter, 'input', () => paintTree());

	async function showShare() {
		pickView.hidden = true;
		head.hidden = true;
		shareView.hidden = false;
		root.setAttribute('aria-labelledby', shareTitle.id || (shareTitle.id = `${title.id}-share`));
		paintTree();
		if (!touchDevice()) treeFilter.focus();
		else back.focus();
		if (treeStarted) return;
		treeStarted = true;
		try {
			tree = await load(null);
			// Home open from the start: most folders people share are there.
			const home = tree.find((r) => r.kind === 'home');
			if (home) await toggle(home);
		} catch (e) {
			if (/Unknown webacp method/i.test(message(e))) unsupported.hidden = false;
			else treeProblem = message(e);
		}
		paintTree();
	}

	function backToPick(focus = true) {
		shareView.hidden = true;
		pickView.hidden = false;
		head.hidden = false;
		root.setAttribute('aria-labelledby', title.id);
		paint();
		if (focus) shareAnother.focus();
	}

	// ---- placement and closing --------------------------------------------------------------
	function place() {
		if (sheet || scope.disposed) return;
		const box = (anchor.closest('.c-box') ?? anchor).getBoundingClientRect();
		const r = anchor.getBoundingClientRect();
		const vw = document.documentElement.clientWidth;
		const vh = window.innerHeight;
		const room = { above: box.top - 16, below: vh - box.bottom - 16 };
		const tall = Math.min(600, vh - 32);
		const enough = Math.min(tall, 460);
		root.style.left = `${Math.max(8, Math.min(r.left - 8, vw - root.offsetWidth - 8))}px`;
		// Anchored by its edge next to the composer: a taller listing grows away from it.
		if (room.above >= enough || (room.above >= room.below && room.above >= 360)) {
			root.style.maxHeight = `${Math.min(tall, room.above)}px`;
			root.style.top = '';
			root.style.bottom = `${vh - box.top + 8}px`;
		} else if (room.below >= enough) {
			root.style.maxHeight = `${Math.min(tall, room.below)}px`;
			root.style.bottom = '';
			root.style.top = `${box.bottom + 8}px`;
		} else {
			// The composer in the middle of the screen (an empty conversation): over it, centred.
			root.style.maxHeight = `${tall}px`;
			root.style.bottom = '';
			root.style.top = `${Math.max(16, (vh - tall) / 2)}px`;
		}
	}

	function close(focusAnchor = false) {
		if (scope.disposed) return;
		scope.dispose();
		if (root instanceof HTMLDialogElement && root.open) root.close();
		root.remove();
		if (current === panel) current = null;
		if ((focusAnchor || sheet) && anchor.isConnected) anchor.focus();
	}
	const panel = { close };
	current = panel;

	if (!sheet) {
		scope.on(document, 'pointerdown', (e: PointerEvent) => {
			if (!root.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
		}, true);
		scope.on(root, 'focusout', (e: FocusEvent) => {
			const next = e.relatedTarget as Node | null;
			if (next && !root.contains(next) && next !== anchor) close();
		});
		scope.on(window, 'resize', () => place());
	}
	// Another conversation on screen, or this one going offline: the picker is for this one.
	let first = true;
	scope.effect(() => {
		const shownNow = hub.current.get();
		const online = c.status.get() === 'online';
		if (first) return void (first = false);
		if (shownNow !== c || !online) queueMicrotask(() => close());
	});
	const going = computed(() => c.items.get().length > 0);
	scope.effect(() => {
		// The folder, the app folder and whether a chat is going change the rows' marks.
		c.cwd.get();
		c.inAppFolder.get();
		going.get();
		queueMicrotask(() => (shareView.hidden ? paint() : undefined));
	});

	if (root instanceof HTMLDialogElement) root.showModal();
	// The app's own folder is not among the shared ones: start at the top.
	// (An app about a project, with one folder shared: what is in it.)
	void openPath(c.inAppFolder.peek() ? null : c.cwd.peek() || (inProject && roots().length === 1 ? roots()[0]! : null));
	// Typing filters at once on a computer; on a phone the keyboard would cover the list.
	if (!touchDevice()) filter.focus({ preventScroll: true });
	else title.focus();
}
