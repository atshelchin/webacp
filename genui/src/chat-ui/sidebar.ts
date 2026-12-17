// The sidebar: new chat, this app's goals and proposals (when the conversation
// works in the app's folder), search, the conversation history (Today / Previous
// 7 days / Older, with live dots, rename and remove), and at the bottom the
// computer, "Add a computer", "Settings", the account and a QR scan button.
import type { HistoryEntry, SearchHit } from '../chat/types.ts';
import { t } from '../i18n/i18n.ts';
import { openScanner, scannerAvailable } from '../scan/scan.ts';
import { computed } from '../signal.ts';
import { shortAddress } from '../account/account.ts';
import type { Ctx } from './context.ts';
import { type MenuEntry, Scope, type View, gButton, h, icon, iconButton, menuButton, modal, placeInOrder, shortcut, touchDevice } from './dom.ts';

export interface SidebarOptions {
	collapse(): void;
	newChat(): void;
	addComputer(): void;
}

export function createSidebar(ctx: Ctx, o: SidebarOptions): View & { search(): void } {
	const { s, hub } = ctx;
	const scope = new Scope();
	const el = h('aside', 'c-sidebar');
	el.setAttribute('aria-label', s.sidebar);

	// ---- top --------------------------------------------------------------------
	const brand = h('div', 'c-brand');
	if (ctx.app.brand.logo) {
		const logo = h('img', 'c-brand-logo');
		logo.src = ctx.app.brand.logo;
		logo.alt = '';
		brand.append(logo);
	}
	brand.append(h('span', 'c-brand-name', ctx.app.brand.name));
	const searchToggle = iconButton('search', s.search, () => setSearching(!searching), 'c-icon-btn');
	searchToggle.setAttribute('aria-pressed', 'false');
	searchToggle.setAttribute('aria-keyshortcuts', 'Meta+K Control+K');
	if (!touchDevice()) searchToggle.title += ` (${shortcut('K')})`;
	const collapse = iconButton('panel-left', s.toggleSidebar, o.collapse, 'c-icon-btn c-collapse');
	const top = h('div', 'c-side-top', brand, h('div', 'c-side-tools', searchToggle, collapse));
	const newChat = h('button', 'c-new-chat', h('span', 'c-new-plus', icon('plus', { size: 15 })), h('span', '', s.newChat));
	newChat.type = 'button';
	newChat.addEventListener('click', () => o.newChat());
	newChat.setAttribute('aria-keyshortcuts', 'Meta+Shift+O Control+Shift+O');
	if (!touchDevice()) newChat.title = `${s.newChat} (${shortcut('O', true)})`;

	// ---- goals and proposals (the app's folder, §3.11): ./goals.ts, a chunk loaded when there are any ----
	const loop = h('section', 'c-loop');
	loop.hidden = true;
	let goalsPanel: View | null = null;
	let goalsAsked = false;
	scope.add(() => goalsPanel?.dispose());
	scope.effect(() => {
		const c = hub.current.get();
		const any = !!hub.device.get() && c.inAppFolder.get() && (hub.goals.get().length > 0 || hub.proposals.get().some((p) => p.status === 'open'));
		if (!any || goalsPanel || goalsAsked) return;
		goalsAsked = true;
		import('./goals.ts').then(
			(m) => {
				if (scope.disposed) return;
				goalsPanel = m.createGoals(ctx, loop);
			},
			() => (goalsAsked = false), // asked again when the list changes
		);
	});

	// ---- search -------------------------------------------------------------------
	const searchBox = h('div', 'c-search');
	const searchInput = h('input', 'c-search-input');
	searchInput.type = 'search';
	searchInput.placeholder = s.searchPlaceholder;
	searchInput.setAttribute('aria-label', s.searchLabel);
	searchBox.append(icon('search', { size: 15 }), searchInput);
	searchBox.hidden = true;
	const results = h('div', 'c-results');
	results.setAttribute('aria-live', 'polite');
	results.hidden = true;
	let searching = false;
	let debounce = 0;
	let query = 0;
	function cancelSearch() {
		++query;
		clearTimeout(debounce);
		results.replaceChildren();
	}
	function setSearching(on: boolean) {
		searching = on;
		searchToggle.setAttribute('aria-pressed', String(on));
		searchBox.hidden = !on;
		results.hidden = !on;
		history.hidden = on;
		if (on) searchInput.focus();
		else {
			searchInput.value = '';
			cancelSearch();
		}
	}
	searchInput.addEventListener('input', () => {
		cancelSearch();
		const q = searchInput.value.trim();
		if (q) debounce = window.setTimeout(() => void runSearch(q, query), 150);
	});
	searchInput.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			setSearching(false);
			searchToggle.focus();
		}
	});
	scope.add(cancelSearch);
	async function runSearch(q: string, mine: number) {
		const hits = await hub.search(q).catch(() => [] as SearchHit[]);
		if (mine !== query) return;
		if (!hits.length) return results.replaceChildren(h('p', 'c-side-empty', s.searchNone));
		results.replaceChildren(
			...hits.map((hit) => {
				const b = h('button', 'c-result', h('span', 'c-result-title', hit.entry.title || s.newChat));
				b.type = 'button';
				if (hit.snippet) b.append(h('span', 'c-result-snippet', hit.snippet));
				b.addEventListener('click', () => {
					// A hit in the text: that message, in the part of the conversation it is in.
					void hub.openHistory(hit.entry).then(() => hit.where === 'text' && ctx.reveal(q));
					ctx.picked();
				});
				return b;
			}),
		);
	}

	// ---- history --------------------------------------------------------------------
	const history = h('nav', 'c-history');
	history.setAttribute('aria-label', s.historyLabel);
	let editing: string | null = null;
	/** Re-runs when any conversation's liveness changes (liveOf reads without tracking). */
	const liveness = computed(() =>
		hub.conversations
			.get()
			.map((c) => `${c.conversationId.get()}:${c.waitingItem.get() ? 'w' : ''}${c.busy.get() ? 'b' : ''}${c.live.get() ? 'l' : ''}`)
			.join('|') + `#${[...hub.unseenRuns.get()].join('|')}`,
	);

	/** One row per conversation, kept across updates (keyed by session): a change patches
	 * its text and marks, so a row under the pointer is never replaced mid-click. */
	interface Row {
		entry: HistoryEntry;
		wrap: HTMLElement;
		open: HTMLButtonElement;
		title: HTMLElement;
		dot: HTMLElement | null;
		live: string | null;
		renaming: boolean;
	}
	const rows = new Map<string, Row>();
	const groupHeads = new Map<string, HTMLElement>();
	const empty = h('p', 'c-side-empty', s.historyEmpty);
	// The first list is not known yet (this browser's is being read, or the computer's merged in).
	const skeleton = h('div', 'c-hist-skel c-skel-in', h('i'), h('i'), h('i'), h('i'), h('i'), h('i'));
	skeleton.setAttribute('role', 'status');
	skeleton.setAttribute('aria-label', s.historyLoading);
	const sync = h('div', 'c-sync');
	sync.setAttribute('role', 'status');
	sync.hidden = true;

	function makeRow(entry: HistoryEntry): Row {
		const wrap = h('div', 'c-hist');
		wrap.dataset.session = entry.sessionId;
		const open = h('button', 'c-hist-open');
		open.type = 'button';
		const title = h('span', 'c-hist-title');
		open.append(title);
		const r: Row = { entry, wrap, open, title, dot: null, live: null, renaming: false };
		open.addEventListener('click', () => {
			void hub.openHistory(r.entry);
			ctx.picked();
		});
		const rename = iconButton('pencil', s.rename, () => startRename(r), 'c-hist-act', 14);
		const remove = iconButton('x', s.remove, () => {
			hub.forget(r.entry.sessionId);
			ctx.toast(s.removed, 'info');
		}, 'c-hist-act', 14);
		remove.title = s.removeHint;
		wrap.append(open, h('div', 'c-hist-acts', rename, remove));
		return r;
	}

	function startRename(r: Row) {
		editing = r.entry.sessionId;
		r.renaming = true;
		const field = h('input', 'c-rename');
		field.value = r.entry.title;
		field.setAttribute('aria-label', s.renameLabel);
		field.spellcheck = false;
		const kept = [...r.wrap.childNodes];
		let done = false;
		const finish = (save: boolean) => {
			if (done) return;
			done = true;
			editing = null;
			r.renaming = false;
			const text = field.value.trim();
			r.wrap.replaceChildren(...kept);
			if (save && text && text !== r.entry.title) hub.rename(r.entry.sessionId, text);
			paintHistory();
		};
		field.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') (e.preventDefault(), finish(true));
			else if (e.key === 'Escape') (e.preventDefault(), finish(false));
		});
		field.addEventListener('blur', () => finish(true));
		r.wrap.replaceChildren(field);
		queueMicrotask(() => (field.focus(), field.select()));
	}

	function patchRow(r: Row, entry: HistoryEntry, current: string) {
		r.entry = entry;
		if (r.renaming) return; // never pull the input from under the person
		const isCurrent = entry.sessionId === current;
		r.wrap.toggleAttribute('data-current', isCurrent);
		if (isCurrent) r.open.setAttribute('aria-current', 'page');
		else r.open.removeAttribute('aria-current');
		const title = entry.title || s.newChat;
		if (r.title.textContent !== title) r.title.textContent = title;
		const tip = `${entry.agentName} · ${entry.record ? s.keptInApp : entry.cwd}`;
		if (r.open.title !== tip) r.open.title = tip;
		// A scheduled task's run: marked as one, and until it is opened, as a result not seen yet.
		r.wrap.toggleAttribute('data-task', !!entry.task);
		const live = hub.liveOf(entry.sessionId) ?? (hub.unseenRuns.peek().has(entry.sessionId) ? 'unseen' : null);
		if (live === r.live) return;
		r.live = live;
		if (!live) {
			r.dot?.remove();
			r.dot = null;
			return;
		}
		if (!r.dot) {
			r.dot = h('span', 'c-live');
			r.dot.setAttribute('role', 'img');
			r.open.prepend(r.dot);
		}
		const words = live === 'waiting' ? s.liveWaiting : live === 'busy' ? s.liveBusy : live === 'unseen' ? s.liveUnseen : s.liveLive;
		r.dot.dataset.live = live;
		r.dot.title = words;
		r.dot.setAttribute('aria-label', words);
	}

	/** Puts `nodes` in `history` in order, moving only nodes out of place. */
	function arrange(nodes: HTMLElement[]) {
		const now = history.children;
		for (let i = 0; i < nodes.length; i++) if (now[i] !== nodes[i]) history.insertBefore(nodes[i]!, now[i] ?? null);
		while (history.children.length > nodes.length) history.lastElementChild!.remove();
	}

	function paintHistory() {
		const groups = hub.historyGroups.peek();
		const current = hub.current.peek().conversationId.peek();
		const nodes: HTMLElement[] = [];
		const seen = new Set<string>();
		for (const g of groups) {
			if (!g.entries.length) continue;
			let head = groupHeads.get(g.key);
			if (!head) groupHeads.set(g.key, (head = h('h2', 'c-group')));
			if (head.textContent !== g.label) head.textContent = g.label;
			nodes.push(head);
			for (const entry of g.entries) {
				seen.add(entry.sessionId);
				let r = rows.get(entry.sessionId);
				if (!r) rows.set(entry.sessionId, (r = makeRow(entry)));
				patchRow(r, entry, current);
				nodes.push(r.wrap);
			}
		}
		for (const [id, r] of rows) if (!seen.has(id) && !r.renaming) rows.delete(id);
		if (!nodes.length) {
			// Empty only when it truly is: the computer's list was merged in, or cannot be now.
			const away = ['offline', 'closed', 'unpaired'].includes(hub.current.peek().indicator.peek());
			if (!hub.ready.peek() || (hub.device.peek() && !hub.listed.peek() && !away)) nodes.push(skeleton);
			else if (hub.device.peek()) nodes.push(empty);
		}
		history.setAttribute('aria-busy', String(nodes[0] === skeleton));
		// Moving the row being renamed would blur its input: the order waits until it is done.
		if (!editing) arrange(nodes);
	}
	scope.effect(() => {
		hub.historyGroups.get();
		hub.current.get().conversationId.get();
		hub.device.get();
		hub.ready.get();
		hub.listed.get();
		hub.current.get().indicator.get();
		liveness.get();
		paintHistory();
	});
	scope.effect(() => {
		const on = hub.syncing.get() && hub.history.get().length > 0;
		sync.hidden = !on;
		if (!on) return sync.replaceChildren();
		const spin = h('span', 'c-spin');
		spin.setAttribute('aria-hidden', 'true');
		sync.replaceChildren(spin, h('span', '', t(s.historySyncing, { computer: hub.info.get()?.name ?? hub.device.get()?.label ?? s.yourComputer })));
	});

	// ---- bottom ------------------------------------------------------------------------
	const bottom = h('div', 'c-side-bottom');
	const deviceButton = h('button', 'c-side-row c-device-row');
	deviceButton.type = 'button';
	menuButton(deviceButton, () => deviceEntries(), { place: 'above', label: s.computerLabel });
	const add = h('button', 'c-side-row', icon('plus', { size: 16 }), h('span', '', s.addComputer));
	add.type = 'button';
	add.addEventListener('click', () => o.addComputer());
	const settings = h('button', 'c-side-row', icon('settings', { size: 16 }), h('span', '', s.settings));
	settings.type = 'button';
	settings.addEventListener('click', () => ctx.openSettings(settings));
	ctx.warm(settings, 'settings');
	const accountRow = h('div', 'c-account-row');
	bottom.append(deviceButton, add, settings, accountRow);

	function deviceEntries(): MenuEntry[] {
		const list = hub.devices.peek();
		return [
			{ note: true, label: s.switchComputer },
			...list.map((d) => ({
				label: d.label,
				hint: [d.online === false ? s.offlineShort : d.online ? s.onlineShort : '', hub.accountView.peek().state === 'ready' ? (d.via === 'account' ? s.viaAccount : s.viaPairing) : ''].filter(Boolean).join(' · ') || undefined,
				icon: 'laptop' as const,
				checked: d.current,
				run: () => void hub.selectDevice(d.id),
			})),
			{ separator: true, label: '' },
			{ label: s.addComputer, icon: 'plus', run: () => o.addComputer() },
		];
	}

	let deviceId: string | undefined;
	scope.effect(() => {
		const device = hub.device.get();
		if (searching && device?.id !== deviceId) setSearching(false);
		deviceId = device?.id;
		deviceButton.hidden = !device;
		add.hidden = !device;
		newChat.hidden = !device;
		searchToggle.hidden = !device;
		if (!device) return;
		const c = hub.current.get();
		const status = c.status.get();
		const dot = h('span', 'c-dot');
		dot.dataset.tone = status === 'online' ? 'ok' : status === 'offline' ? 'warn' : status === 'connecting' ? 'wait' : 'off';
		deviceButton.replaceChildren(dot, icon('laptop', { size: 16 }), h('span', 'c-device-name', device.label), icon('chevron-down', { size: 14 }));
		deviceButton.setAttribute('aria-label', `${s.computerLabel}: ${device.label}`);
	});

	// account + QR
	// Scanning a code: a row like the others (a code from another computer, or text for the message).
	const qr = scannerAvailable() ? h('button', 'c-side-row c-scan-row', icon('scan-line', { size: 16 }), h('span', '', s.scanQr)) : null;
	if (qr) {
		qr.type = 'button';
		qr.addEventListener('click', () => void scan());
		settings.before(qr);
	}
	async function scan() {
		const r = await openScanner({ kinds: ['qr'], title: s.scanQr });
		if (r?.kind !== 'qr' || hub.join(r.text)) return;
		const m = modal(s.scanQrTitle, { size: 'sm', closeLabel: s.close });
		const put = gButton(s.scanPutIn, 'primary', () => (m.close(), ctx.fill(r.text)));
		m.body.append(h('p', 'c-dialog-text', s.scanNotInvite), h('pre', 'c-pre c-scroll', r.text), h('div', 'c-dialog-actions', gButton(s.cancel, 'secondary', () => m.close()), put));
		m.show();
		put.focus();
	}
	const account = ctx.account;
	scope.effect(() => {
		const parts: HTMLElement[] = [];
		const summary = account?.summary.get();
		if (account && summary?.signedIn && summary.address) {
			const b = h('button', 'c-account');
			b.type = 'button';
			const badge = h('span', 'c-plan-badge', summary.badge);
			badge.toggleAttribute('data-active', summary.active);
			b.append(avatar(summary.address), h('span', 'c-account-address', shortAddress(summary.address)), badge);
			b.setAttribute('aria-label', t(s.accountMenu, { address: shortAddress(summary.address), plan: summary.plan }));
			menuButton(
				b,
				() => [
					{ note: true, label: summary.plan },
					...(summary.sandbox ? [{ note: true, label: s.ruleSandbox }] : []),
					{ label: summary.active ? s.renewOrUpgrade : s.plans, icon: 'credit-card' as const, run: () => account.openPlans() },
					{ label: s.signOut, icon: 'log-out' as const, run: () => account.signOut() },
				],
				{ place: 'above', label: s.account },
			);
			parts.push(b);
		} else if (account && summary) {
			const b = h('button', 'c-account c-sign-in', icon('log-in', { size: 16 }), h('span', '', s.signIn));
			b.type = 'button';
			b.addEventListener('click', () => account.signIn());
			parts.push(b);
		} else parts.push(h('div', 'c-account-space'));
		accountRow.replaceChildren(...parts);
		accountRow.hidden = parts.length === 1 && parts[0]!.classList.contains('c-account-space');
	});

	el.append(top, newChat, loop, searchBox, results, sync, history, bottom);
	return { el, search: () => setSearching(true), dispose: () => scope.dispose() };
}

/** The Nimiq identicon of an address (loaded on demand; a hexagon placeholder until then). */
function avatar(address: string): HTMLElement {
	const wrap = h('span', 'g-identicon c-avatar');
	wrap.dataset.shape = 'circle';
	wrap.setAttribute('aria-hidden', 'true');
	const img = h('img', 'g-identicon-img');
	img.alt = '';
	wrap.append(img);
	void import('../algo/identicon.ts')
		.then(({ identicon }) => identicon.dataUrl(address.toLowerCase()))
		.then((url) => {
			img.src = url;
			wrap.setAttribute('data-loaded', '');
		})
		.catch(() => {});
	return wrap;
}
