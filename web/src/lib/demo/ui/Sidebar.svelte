<script lang="ts">
	import './controls.css';
	import { onDestroy } from 'svelte';
	import { groupHistory } from '../../../../../clients/ts/history.ts';
	import { lang, setLang, ui } from '#lib/i18n.ts';
	import Icon from './Icon.svelte';
	import { drawer, fade, fold, sheet } from './motion.ts';
	import LogoMark from '#lib/LogoMark.svelte';
	import ProposalReview from './ProposalReview.svelte';
	import { permission as notifyPermission, supported as notifySupported } from '../chat/notifications.ts';
	import { pinnedMap, splitPinnedHistory, togglePin, unpin } from '../chat/pinned.ts';
	import { said, type Chat, type HistoryEntry } from '../chat/chat.svelte.ts';
	let {
		chat,
		width = 276,
		defaultWidth = 276,
		onresize,
		onpick = () => {},
		onopenpalette
	}: {
		chat: Chat;
		width?: number;
		defaultWidth?: number;
		onresize?: (w: number, persist?: boolean) => void;
		onpick?: () => void;
		onopenpalette?: () => void;
	} = $props();
	let resizing = $state(false);
	let dragStartX = 0;
	let dragStartW = 276;
	function startResize(e: PointerEvent) {
		if (!onresize) return;
		e.preventDefault();
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		resizing = true;
		dragStartX = e.clientX;
		dragStartW = width;
	}
	function moveResize(e: PointerEvent) {
		if (!resizing || !onresize) return;
		onresize(dragStartW + (e.clientX - dragStartX), false);
	}
	function endResize(e: PointerEvent) {
		if (!resizing || !onresize) return;
		resizing = false;
		onresize(dragStartW + (e.clientX - dragStartX), true);
	}
	let filterQuery = $state('');
	let refreshing = $state(false);
	async function refresh() {
		refreshing = true;
		try {
			await chat.loadLoop();
		} finally {
			refreshing = false;
		}
	}
	/** The conversation being renamed (by sessionId, and its draft). */
	let editing = $state<{ id: string; draft: string } | null>(null);
	/** A one-time nudge to allow notifications, and the current permission. */
	let notifyHint = $state(localStorage.getItem('webacp.notifyHint') === '1');
	let notifyState = $state(notifyPermission());
	const canAskNotify = $derived(notifySupported() && notifyState === 'default' && !notifyHint);
	const notNow = () => {
		localStorage.setItem('webacp.notifyHint', '1');
		notifyHint = true;
	};
	async function turnOn() {
		await chat.enableNotifications();
		notifyState = notifyPermission();
		notifyHint = true;
	}
	const startEdit = (entry: HistoryEntry) => (editing = { id: entry.sessionId, draft: entry.title });
	/** A touch screen: no hover, no keyboard shortcuts; a conversation's actions are in a sheet. */
	const touch = typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
	/** A phone's drawer (fixed over the page): it slides; beside the page it just is there. */
	const overlay = () => typeof window !== 'undefined' && window.matchMedia('(max-width: 860px)').matches;
	/** The conversation whose actions sheet is open (touch). */
	let actionsFor = $state<HistoryEntry | null>(null);
	let pressTimer: ReturnType<typeof setTimeout> | undefined;
	let pressed = false;
	function pressStart(entry: HistoryEntry, e: PointerEvent) {
		if (e.pointerType !== 'touch') return;
		pressed = false;
		clearTimeout(pressTimer);
		pressTimer = setTimeout(() => {
			pressed = true;
			navigator.vibrate?.(10);
			actionsFor = entry;
		}, 500);
	}
	const pressEnd = () => clearTimeout(pressTimer);
	/** A title as words: no Markdown marks around them. */
	const plainTitle = (text: string) =>
		text
			.replace(/^\s*(#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/, '')
			.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
			.replace(/(^|[^\p{L}\p{N}])(\*\*|__|\*|_|`+|~~)(\S(?:.*?\S)?)\2(?=[^\p{L}\p{N}]|$)/gu, '$1$3')
			.replace(/\s+/g, ' ')
			.trim();
	const cancelEdit = () => (editing = null);
	function commitEdit() {
		if (!editing) return;
		const { id, draft } = editing;
		editing = null;
		chat.renameConversation(id, draft);
	}
	const focusSelect = (node: HTMLInputElement) => {
		node.focus();
		node.select();
	};

	const t = $derived(ui($lang).sidebar);
	const deviceKey = $derived(chat.device?.id ?? 'default');
	const pinnedIds = $derived($pinnedMap[deviceKey] ?? []);

	let pendingForget = $state<{ entry: HistoryEntry; deviceKey: string; timer: ReturnType<typeof setTimeout> } | null>(null);
	function commitForget(pending: { entry: HistoryEntry; deviceKey: string; timer: ReturnType<typeof setTimeout> }) {
		clearTimeout(pending.timer);
		unpin(pending.deviceKey, pending.entry.sessionId);
		chat.forgetHistory(pending.entry);
	}
	function requestForget(entry: HistoryEntry) {
		if (pendingForget) {
			commitForget(pendingForget);
			pendingForget = null;
		}
		const dk = deviceKey;
		const timer = setTimeout(() => {
			if (pendingForget?.entry.sessionId === entry.sessionId) {
				const done = pendingForget;
				pendingForget = null;
				commitForget(done);
			}
		}, 5000);
		pendingForget = { entry, deviceKey: dk, timer };
	}
	function undoForget() {
		if (!pendingForget) return;
		clearTimeout(pendingForget.timer);
		pendingForget = null;
	}
	onDestroy(() => {
		if (pendingForget) {
			const done = pendingForget;
			pendingForget = null;
			commitForget(done);
		}
	});

	const filteredHistory = $derived.by(() => {
		const q = filterQuery.trim().toLowerCase();
		const hiding = pendingForget?.entry.sessionId;
		return chat.history.filter((h) => {
			if (h.sessionId === hiding) return false;
			if (!q) return true;
			const hay = `${said(h.title)} ${h.agentName ?? ''} ${h.cwd ?? ''}`.toLowerCase();
			return hay.includes(q);
		});
	});
	/** Goals and proposals: a group at the top of the list, closed until the person opens it. */
	let loopOpen = $state(localStorage.getItem('webacp.goalsOpen') === '1');
	function toggleLoop() {
		loopOpen = !loopOpen;
		localStorage.setItem('webacp.goalsOpen', loopOpen ? '1' : '0');
	}
	const openProposals = $derived(chat.proposals.filter((p) => p.status === 'open'));
	const showLoop = $derived(chat.inAppFolder && !filterQuery.trim() && !!(chat.s.loopWarning || chat.goals.length || openProposals.length));
	/** What waits on the person: steps that are theirs, proposals to answer, a goal due a recheck. */
	const needs = $derived(chat.goals.reduce((n, g) => n + g.waiting.length + (g.recheck?.due ? 1 : 0), 0) + openProposals.length);
	/** A row's second line only says what sets it apart: the agent most conversations use is not news. */
	const varies = $derived.by(() => {
		const count = new Map<string, number>();
		for (const h of chat.history) count.set(h.agentName ?? '', (count.get(h.agentName ?? '') ?? 0) + 1);
		const usual = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
		const dirs = new Set(chat.history.map((h) => (h.record ? '' : (h.cwd ?? ''))));
		const kept = new Set(chat.history.map((h) => !!h.record));
		return { agent: (name?: string) => !!name && name !== usual, dir: dirs.size > 1, kept: kept.size > 1 };
	});
	const groups = $derived.by(() => {
		const { pinned, rest } = splitPinnedHistory(filteredHistory, pinnedIds);
		const dated = groupHistory(rest, Date.now(), {
			today: t.today,
			week: t.week,
			older: t.older
		});
		return pinned.length ? [{ label: t.pinnedGroup, entries: pinned }, ...dated] : dated;
	});
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape' && actionsFor) { e.preventDefault(); actionsFor = null; } }} />

<aside class="sidebar" class:resizing class:touch in:drawer|global={{ on: overlay() }} out:drawer|global={{ on: overlay(), out: true }}>
	<div class="top">
		<div class="brand-row">
			<a class="brand" href="/"><LogoMark size={20} /><span>webacp</span></a>
			<div class="lang-switch" role="group" aria-label="Language">
				<button type="button" class="lang-btn" aria-pressed={$lang === 'en'} onclick={() => setLang('en')}>EN</button>
				<span class="lang-sep" aria-hidden="true">/</span>
				<button type="button" class="lang-btn" aria-pressed={$lang === 'zh'} onclick={() => setLang('zh')}>中文</button>
			</div>
		</div>
		<button type="button" class="new" onclick={() => (chat.newChat(), onpick())} disabled={!chat.device}>
			<Icon name="plus" size={16} /> {t.newChat}
		</button>
		{#if chat.device}
			<div class="search-row">
				<Icon name="search" size={14} />
				<input
					type="search"
					bind:value={filterQuery}
					placeholder={touch ? t.searchTouch : t.searchPlaceholder}
					aria-label={touch ? t.searchTouch : t.searchPlaceholder}
					onkeydown={(e) => {
						if (e.key === 'Escape' && filterQuery) {
							e.stopPropagation();
							filterQuery = '';
						}
					}}
				/>
				{#if onopenpalette && !touch}
					<button type="button" class="kbd-btn" onclick={onopenpalette} title={t.openPalette}>⌘K</button>
				{/if}
			</div>
		{/if}
	</div>

	<nav class="history" aria-label={t.navLabel}>
		{#if showLoop}
			<button type="button" class="group group-toggle" aria-expanded={loopOpen} onclick={toggleLoop}>
				<span class="chev" class:open={loopOpen}><Icon name="chevron-right" size={12} /></span>
				<span class="group-name">{t.goalsGroup}</span>
				{#if chat.s.loopWarning}<span class="warn-dot" title={chat.s.loopWarning}></span>{/if}
				{#if needs}<span class="needs" title={t.needsYou(needs)}>{needs}</span>{/if}
			</button>
			{#if loopOpen}
				<section class="loop" aria-label={t.goalsLabel} in:fold out:fold={{ out: true }}>
					{#if chat.s.loopWarning}
						<div class="warning" role="status">
							{chat.s.loopWarning}
							<button type="button" class="link demo-link" disabled={refreshing || chat.status !== 'online'} onclick={refresh}>{refreshing ? t.refreshing : t.refresh}</button>
						</div>
					{/if}
					{#each chat.goals as goal (goal.file)}
						<div class="goal">
							<div class="goal-head">
								<span class="goal-title demo-truncate" title={[goal.title, goal.kind, goal.doneWhen].filter(Boolean).join('\n')}>{goal.title}</span>
								{#if goal.steps.total}<span class="count" title={t.stepsVerified}>{goal.steps.verified}/{goal.steps.total}</span>{/if}
							</div>
							{#each goal.waiting as step}<div class="line waiting" title={step}>{t.yourTurn(step)}</div>{/each}
							{#each goal.toVerify as step}<div class="line verify" title={step}>{t.toCheck(step)}</div>{/each}
							{#if goal.recheck?.due}<div class="line due">{t.recheck(goal.recheck.text.replace(/^\d{4}-\d{2}-\d{2}\s*/, ''))}</div>{/if}
						</div>
					{/each}
					{#each openProposals as proposal (proposal.file)}
						<div out:fold={{ out: true }}>
							{#key proposal.text}
								<ProposalReview {chat} {proposal} />
							{/key}
						</div>
					{/each}
				</section>
			{/if}
		{/if}
		{#each groups as group (group.label)}
			<div class="group">{group.label}</div>
			{#each group.entries as entry (entry.sessionId)}
				{@const live = chat.hub.liveOf(entry.sessionId)}
				{@const ed = editing?.id === entry.sessionId ? editing : null}
				{@const pinned = pinnedIds.includes(entry.sessionId)}
				<div class="entry" class:current={entry.sessionId === chat.conversation} class:waiting={live === 'waiting'} class:pinned out:fold={{ out: true, on: pendingForget?.entry.sessionId === entry.sessionId }}>
					{#if ed}
						<input class="rename" bind:value={ed.draft} use:focusSelect aria-label={t.convTitleLabel} spellcheck="false"
							onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitEdit(); } else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); } }}
							onblur={commitEdit} />
					{:else}
						{@const fullTitle = plainTitle(said(entry.title))}
						{@const dirName = !entry.record && entry.cwd ? entry.cwd.split(/[\\/]/).filter(Boolean).at(-1) : ''}
						<button type="button" class="open" onclick={(e) => { if (pressed) { pressed = false; e.preventDefault(); return; } chat.openHistory(entry); onpick(); }} ondblclick={() => startEdit(entry)}
							onpointerdown={(e) => pressStart(entry, e)} onpointerup={pressEnd} onpointercancel={pressEnd} onpointerleave={pressEnd} oncontextmenu={(e) => touch && e.preventDefault()} title="{fullTitle}{'\n'}{[entry.agentName, entry.record ? t.keptInAppFolder : entry.cwd].filter(Boolean).join(' · ')}"
							><span class="entry-top"
								>{#if live}<span class="live {live}" title={live === 'waiting' ? t.liveWaiting : live === 'busy' ? t.liveBusy : t.liveRunning}></span>{/if}<span class="entry-title demo-truncate">{fullTitle}</span></span
							>{#if (varies.agent(entry.agentName)) || (varies.dir && dirName) || (varies.kept && entry.record)}<span class="entry-sub"
								>{#if varies.kept && entry.record}<span class="kept"><Icon name="data" size={11} /></span>{/if}{#if varies.agent(entry.agentName)}<span class="agent-tag demo-truncate">{entry.agentName}</span>{/if}{#if varies.dir && dirName}<span class="dir-tag demo-truncate">{varies.agent(entry.agentName) ? '· ' : ''}{dirName}</span>{/if}</span
							>{/if}</button
						>
						{#if touch}
							<button type="button" class="row-more" onclick={() => (actionsFor = entry)} aria-label={t.moreLabel(fullTitle)} aria-haspopup="dialog"><span aria-hidden="true">⋯</span></button>
						{/if}
						<div class="entry-actions">
							<button type="button" class="pin-btn" class:on={pinned} onclick={() => togglePin(deviceKey, entry.sessionId)} aria-label={pinned ? t.unpinLabel : t.pinLabel} title={pinned ? t.unpin : t.pin}><Icon name="pin" size={12} /></button>
							<button type="button" class="rename-btn" onclick={() => startEdit(entry)} aria-label={t.renameLabel} title={t.rename}><Icon name="pencil" size={13} /></button>
							<button type="button" class="forget" onclick={() => requestForget(entry)} aria-label={t.removeLabel}><Icon name="x" size={13} /></button>
						</div>
					{/if}
				</div>
			{/each}
		{:else}
			{#if chat.device}<p class="empty">{filterQuery.trim() ? t.noMatches : t.empty}</p>{/if}
		{/each}
	</nav>

	{#if chat.device && canAskNotify}
		<div class="notify-hint">
			<Icon name="bell" size={15} />
			<span class="nh-text">{t.notifyShort}</span>
			<button type="button" class="nh-on" onclick={turnOn}>{t.turnOn}</button>
			<button type="button" class="nh-x" onclick={notNow} aria-label={t.notNow} title={t.notNow}><Icon name="x" size={14} /></button>
		</div>
	{/if}

	{#if pendingForget}
		<div class="undo-bar" role="status">
			<span class="undo-text demo-truncate">{t.removedUndo(said(pendingForget.entry.title))}</span>
			<button type="button" class="undo-btn" onclick={undoForget}><Icon name="undo" size={12} /> {t.undo}</button>
		</div>
	{/if}

	<div class="bottom">
		{#if chat.pairing && chat.device}
			<div class="device-card">
				<span class="dot demo-presence" class:on={chat.status === 'online'} class:off={chat.status === 'offline'}></span>
				<Icon name="computer" size={14} />
				<select value={chat.device.id} onchange={(e) => chat.selectDevice(e.currentTarget.value)} aria-label={t.computerLabel}>
					{#each chat.pairing.devices as d (d.id)}
						<option value={d.id} selected={d.id === chat.device.id}>{chat.deviceLabel(d)}{chat.online[d.id] === false ? t.offlineSuffix : ''}</option>
					{/each}
				</select>
				<button type="button" class="demo-icon add-dev" onclick={() => (chat.beginPairing(true), onpick())} aria-label={t.addComputer} title={t.addComputer}>
					<Icon name="plus" size={14} />
				</button>
			</div>
			<div class="footer-btns">
				<button type="button" class="foot-btn" onclick={() => (chat.settingsTab = 'computer')}>
					<Icon name="settings" size={14} /> <span>{t.settings}</span>
				</button>
				{#if chat.info?.manage && chat.status === 'online'}
					<button type="button" class="foot-btn" onclick={() => ((chat.terminalOpen = !chat.terminalOpen), onpick())}>
						<Icon name="terminal" size={14} /> <span>{t.terminal}</span>
					</button>
				{/if}
			</div>
		{:else}
			<div class="footer-btns">
				<button type="button" class="foot-btn" onclick={() => (chat.settingsTab = chat.account ? 'account' : 'connection')}>
					<Icon name="settings" size={14} /> <span>{t.settings}</span>
				</button>
			</div>
		{/if}
	</div>
	{#if actionsFor}
		{@const entry = actionsFor}
		{@const pinned = pinnedIds.includes(entry.sessionId)}
		<button type="button" class="sheet-scrim" aria-label={t.notNow} onclick={() => (actionsFor = null)} in:fade out:fade={{ out: true }}></button>
		<div class="row-sheet" role="dialog" in:sheet out:sheet={{ out: true }} aria-modal="true" aria-label={t.moreLabel(plainTitle(said(entry.title)))}>
			<span class="grip" aria-hidden="true"></span>
			<p class="sheet-title demo-truncate">{plainTitle(said(entry.title))}</p>
			<button type="button" onclick={() => { actionsFor = null; startEdit(entry); }}><Icon name="pencil" size={18} /> {t.rename}</button>
			<button type="button" onclick={() => { actionsFor = null; togglePin(deviceKey, entry.sessionId); }}><Icon name="pin" size={18} /> {pinned ? t.unpin : t.pin}</button>
			<button type="button" class="danger" onclick={() => { actionsFor = null; requestForget(entry); }}><Icon name="trash" size={18} /> {t.removeLabel}</button>
		</div>
	{/if}
	{#if onresize}
		<div
			class="sidebar-resizer"
			role="separator"
			aria-orientation="vertical"
			aria-label={t.resizeSidebar}
			title={t.resizeSidebar}
			onpointerdown={startResize}
			onpointermove={moveResize}
			onpointerup={endResize}
			onpointercancel={endResize}
			ondblclick={() => onresize(defaultWidth, true)}
		></div>
	{/if}
</aside>

<style>
	.sidebar {
		position: relative;
		background: var(--sidebar);
		border-right: 1px solid var(--line);
		display: flex;
		flex-direction: column;
		min-height: 0;
		padding: 12px 10px;
		gap: 10px;
	}
	.sidebar.resizing {
		user-select: none;
	}
	.sidebar-resizer {
		position: absolute;
		top: 0;
		right: -3px;
		bottom: 0;
		width: 6px;
		cursor: ew-resize;
		z-index: 5;
		touch-action: none;
	}
	.sidebar-resizer::after {
		content: '';
		position: absolute;
		inset: 0 2px;
		background: transparent;
		transition: background-color 140ms ease;
	}
	.sidebar-resizer:hover::after,
	.sidebar.resizing .sidebar-resizer::after {
		background: var(--accent);
	}
	@media (max-width: 860px) {
		.sidebar-resizer {
			display: none;
		}
	}
	.top {
		display: grid;
		gap: 10px;
	}
	.brand-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 2px 6px;
	}
	.brand {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-weight: 700;
		font-size: 17px;
		letter-spacing: -0.03em;
		color: var(--text);
		text-decoration: none;
	}
	.lang-switch {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		padding: 2px 6px;
		border: 1px solid var(--line);
		border-radius: 4px;
		font-family: var(--mono);
		font-size: 12px;
	}
	.lang-btn {
		border: none;
		background: transparent;
		color: var(--muted);
		padding: 1px 3px;
		font: inherit;
		font-weight: 500;
		cursor: pointer;
		border-radius: 2px;
	}
	.lang-btn[aria-pressed='true'] {
		color: var(--text);
		font-weight: 700;
	}
	.lang-btn:hover {
		color: var(--text);
	}
	.lang-sep {
		color: var(--line-strong);
	}
	.new {
		display: flex;
		align-items: center;
		gap: 8px;
		justify-content: flex-start;
		background: var(--card);
		color: var(--text);
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 8px 10px;
		font-weight: 550;
		font-size: 13.5px;
	}
	.new:hover:not(:disabled) {
		background: var(--hover);
		border-color: var(--line-strong);
	}
	.search-row {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 4px 6px 4px 9px;
		border: 1px solid var(--line);
		border-radius: 6px;
		background: var(--card);
		color: var(--muted);
	}
	.search-row:focus-within {
		border-color: var(--accent);
	}
	.search-row input {
		all: unset;
		flex: 1;
		min-width: 0;
		font-size: 12.5px;
		color: var(--text);
	}
	.search-row input::placeholder {
		color: var(--muted);
	}
	.kbd-btn {
		all: unset;
		cursor: pointer;
		font-family: var(--mono);
		font-size: 10.5px;
		font-weight: 600;
		padding: 1px 5px;
		border-radius: 4px;
		border: 1px solid var(--line);
		color: var(--muted);
		background: var(--panel);
	}
	.kbd-btn:hover {
		color: var(--text);
		border-color: var(--line-strong);
	}
	.history {
		flex: 1;
		overflow-y: auto;
		margin: 0 -4px;
		padding: 0 4px;
	}
	.group {
		font-family: var(--mono);
		font-size: 12px;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
		padding: 14px 8px 6px;
		font-weight: 600;
	}
	.entry {
		position: relative;
		--entry-bg: var(--sidebar);
		display: flex;
		align-items: center;
		border-radius: 7px;
	}
	.entry:hover,
	.entry.current {
		--entry-bg: var(--hover);
		background: var(--hover);
	}
	.entry.current .entry-title {
		font-weight: 550;
	}
	.entry.waiting {
		--entry-bg: color-mix(in srgb, #e5a00d 10%, var(--sidebar));
		background: var(--entry-bg);
	}
	.open {
		all: unset;
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: 6px 8px;
		cursor: pointer;
	}
	.entry-top {
		display: flex;
		align-items: center;
		min-width: 0;
	}
	.entry-title {
		flex: 1;
		min-width: 0;
		font-size: 13.5px;
		line-height: 1.35;
	}
	.entry-sub {
		display: flex;
		align-items: center;
		gap: 5px;
		min-width: 0;
		font-size: 12px;
		line-height: 1.25;
		color: var(--muted);
	}
	.agent-tag,
	.dir-tag {
		min-width: 0;
	}
	.group-toggle {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		display: flex;
		align-items: center;
		gap: 5px;
		font-family: var(--mono);
		font-size: 12px;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
		padding: 8px 8px 6px;
		font-weight: 600;
		cursor: pointer;
		border-radius: 6px;
	}
	.group-toggle:hover {
		color: var(--text);
	}
	.group-toggle:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.chev {
		display: inline-flex;
		transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.chev.open {
		transform: rotate(90deg);
	}
	@media (prefers-reduced-motion: reduce) {
		.chev {
			transition: none;
		}
	}
	.group-name {
		flex: 1;
		min-width: 0;
	}
	.needs {
		min-width: 18px;
		height: 18px;
		box-sizing: border-box;
		padding: 0 5px;
		border-radius: 9px;
		background: var(--accent);
		color: #fff;
		font-size: 11px;
		line-height: 18px;
		text-align: center;
		letter-spacing: 0;
		font-variant-numeric: tabular-nums;
	}
	.warn-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--warn);
	}
	.loop {
		margin: 0 4px 4px;
		padding: 4px 4px 4px 9px;
		border-left: 2px solid var(--line);
		display: flex;
		flex-direction: column;
		gap: 9px;
		font-size: 13px;
	}
	.goal-head {
		display: flex;
		align-items: baseline;
		gap: 8px;
	}
	.warning {
		overflow-wrap: anywhere;
		color: var(--warn);
	}
	.goal-title {
		flex: 1;
		min-width: 0;
		font-weight: 550;
	}
	.count {
		color: var(--muted);
		font-family: var(--mono);
		font-size: 11.5px;
		font-variant-numeric: tabular-nums;
	}
	.line {
		color: var(--muted);
		font-size: 12.5px;
		margin-top: 3px;
		display: -webkit-box;
		-webkit-line-clamp: 1;
		line-clamp: 1;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.line.waiting {
		color: var(--accent);
	}
	.live {
		display: inline-block;
		width: 7px;
		height: 7px;
		border-radius: 50%;
		margin-right: 7px;
		vertical-align: 1px;
		background: var(--muted);
	}
	.live.busy {
		background: var(--accent);
		animation: pulse 1.2s ease-in-out infinite;
	}
	.live.waiting {
		background: #e5a00d;
	}
	@keyframes pulse {
		50% {
			opacity: 0.35;
		}
	}
	.kept {
		display: inline-flex;
		color: var(--muted);
		flex: none;
	}
	.entry-actions {
		position: absolute;
		right: 4px;
		top: 50%;
		transform: translateY(-50%);
		display: inline-flex;
		align-items: center;
		gap: 1px;
		padding: 2px 2px 2px 18px;
		border-radius: 6px;
		background: linear-gradient(90deg, transparent 0%, var(--entry-bg) 28%, var(--entry-bg) 100%);
		opacity: 0;
		pointer-events: none;
		transition: opacity 120ms ease;
	}
	.entry:hover .entry-actions,
	.entry:focus-within .entry-actions {
		opacity: 1;
		pointer-events: auto;
	}
	.forget,
	.rename-btn,
	.pin-btn {
		all: unset;
		cursor: pointer;
		padding: 4px 5px;
		border-radius: 4px;
		color: var(--muted);
		display: flex;
		align-items: center;
	}
	.pin-btn.on {
		color: var(--accent);
	}
	.pin-btn:hover,
	.rename-btn:hover,
	.forget:hover {
		color: var(--text);
		background: color-mix(in srgb, var(--text) 7%, transparent);
	}
	.undo-bar {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 7px 10px;
		border: 1px solid var(--line);
		border-radius: 6px;
		background: var(--card);
		font-size: 12.5px;
	}
	.undo-text {
		flex: 1;
		min-width: 0;
		color: var(--muted);
	}
	.undo-btn {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-weight: 600;
		color: var(--accent);
		flex: none;
	}
	.undo-btn:hover {
		text-decoration: underline;
	}
	.rename {
		all: unset;
		flex: 1;
		min-width: 0;
		margin: 2px 4px;
		padding: 5px 7px;
		font-size: 13.5px;
		border: 1px solid var(--accent);
		border-radius: 6px;
		background: var(--card);
		color: var(--text);
	}
	/* Touch: the actions are in a sheet (⋯ or a long press), and everything is big enough for a finger. */
	.row-more {
		all: unset;
		flex: none;
		width: 44px;
		height: 44px;
		display: grid;
		place-items: center;
		border-radius: 10px;
		color: var(--muted);
		font-size: 20px;
		line-height: 1;
		-webkit-tap-highlight-color: transparent;
	}
	.row-more:active {
		background: color-mix(in srgb, var(--text) 8%, transparent);
	}
	.sidebar.touch .entry-actions {
		display: none;
	}
	.sidebar.touch .open {
		padding: 9px 4px 9px 10px;
		-webkit-touch-callout: none;
		user-select: none;
		-webkit-user-select: none;
	}
	.sidebar.touch .entry-title {
		font-size: 15px;
	}
	.sidebar.touch .group-toggle {
		min-height: 44px;
		font-size: 13px;
	}
	.sidebar.touch .new,
	.sidebar.touch .search-row {
		min-height: 44px;
		box-sizing: border-box;
	}
	.sidebar.touch .new {
		font-size: 15px;
	}
	.sidebar.touch .search-row input {
		font-size: 16px;
	}
	.sidebar.touch .lang-switch {
		padding: 0 2px;
	}
	.sidebar.touch .lang-btn {
		min-width: 44px;
		min-height: 44px;
		font-size: 13px;
	}
	.sidebar.touch .foot-btn {
		min-height: 44px;
		font-size: 14px;
	}
	.sidebar.touch .device-card {
		min-height: 44px;
		box-sizing: border-box;
	}
	.sidebar.touch .device-card select {
		font-size: 15px;
		height: 40px;
		line-height: 40px;
	}
	.sidebar.touch .add-dev {
		width: 44px;
		height: 44px;
		margin: -4px -4px -4px 0;
	}
	.sidebar.touch .notify-hint {
		font-size: 13.5px;
	}
	.sidebar.touch .nh-on {
		padding: 10px 8px;
	}
	.sidebar.touch .nh-on {
		min-height: 44px;
		box-sizing: border-box;
	}
	.sidebar.touch .nh-x {
		width: 44px;
		height: 44px;
	}
	.sheet-scrim {
		all: unset;
		position: fixed;
		inset: 0;
		z-index: 80;
		background: rgb(0 0 0 / 0.3);
	}
	.row-sheet {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		z-index: 81;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		padding: 8px 12px max(14px, env(safe-area-inset-bottom));
		background: var(--card);
		border-radius: 20px 20px 0 0;
		box-shadow: var(--shadow-lg);
	}
	.row-sheet .grip {
		align-self: center;
		width: 36px;
		height: 5px;
		border-radius: 3px;
		background: var(--line-strong);
		margin-bottom: 6px;
	}
	.sheet-title {
		margin: 4px 8px 8px;
		font-size: 14px;
		color: var(--muted);
	}
	.row-sheet button {
		all: unset;
		display: flex;
		align-items: center;
		gap: 14px;
		min-height: 52px;
		padding: 0 10px;
		border-radius: 12px;
		font-size: 16px;
		color: var(--text);
		cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}
	.row-sheet button:active {
		background: var(--panel);
	}
	.row-sheet button.danger {
		color: var(--bad);
	}
	/* Short screens (a phone on its side): the whole drawer scrolls, the list never shrinks to nothing. */
	@media (max-height: 520px) {
		.sidebar {
			overflow-y: auto;
		}
		.history {
			flex: none;
			overflow: visible;
		}
	}
	/* Asked once, quietly, under the list: a line with "Turn on" and ×. */
	.notify-hint {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 4px 6px 10px;
		border-radius: 8px;
		background: var(--panel);
		color: var(--muted);
		font-size: 12.5px;
	}
	.nh-text {
		flex: 1;
		min-width: 0;
		line-height: 1.35;
	}
	.nh-on {
		all: unset;
		cursor: pointer;
		flex: none;
		font-weight: 600;
		color: var(--accent);
		padding: 4px 6px;
		border-radius: 6px;
	}
	.nh-x {
		all: unset;
		cursor: pointer;
		flex: none;
		display: grid;
		place-items: center;
		width: 26px;
		height: 26px;
		border-radius: 6px;
	}
	.nh-on:hover,
	.nh-x:hover {
		background: var(--hover);
		color: var(--text);
	}
	.nh-on:focus-visible,
	.nh-x:focus-visible {
		outline: 2px solid var(--accent);
	}
	.empty {
		font-size: 13px;
		color: var(--muted);
		padding: 8px;
		line-height: 1.5;
	}
	.bottom {
		border-top: 1px solid var(--line);
		padding-top: 10px;
		display: grid;
		gap: 8px;
	}
	.device-card {
		display: flex;
		align-items: center;
		gap: 7px;
		padding: 5px 6px 5px 9px;
		border: 1px solid var(--line);
		border-radius: 6px;
		background: var(--card);
		color: var(--muted);
	}
	.device-card select {
		all: unset;
		flex: 1;
		min-width: 0;
		font-size: 13px;
		font-weight: 600;
		color: var(--text);
		cursor: pointer;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.add-dev {
		width: 24px;
		height: 24px;
		flex: none;
	}
	.dot.off {
		background: var(--warn);
	}
	.footer-btns {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.foot-btn {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		flex: 1;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		padding: 6px 10px;
		border-radius: 6px;
		font-size: 12.5px;
		font-weight: 500;
		color: var(--muted);
		border: 1px solid transparent;
	}
	.foot-btn:hover {
		background: var(--hover);
		color: var(--text);
	}
	.foot-btn:focus-visible, .link:focus-visible, .open:focus-visible, .forget:focus-visible, .rename-btn:focus-visible, .pin-btn:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	.row {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
</style>
