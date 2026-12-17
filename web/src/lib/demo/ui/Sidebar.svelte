<script lang="ts">
	import './controls.css';
	import { onDestroy } from 'svelte';
	import { groupHistory } from '../../../../../clients/ts/history.ts';
	import { lang, setLang, ui } from '#lib/i18n.ts';
	import Icon from './Icon.svelte';
	import LogoMark from '#lib/LogoMark.svelte';
	import ProposalReview from './ProposalReview.svelte';
	import { permission as notifyPermission, supported as notifySupported } from '../chat/notifications.ts';
	import { pinnedMap, splitPinnedHistory, togglePin, unpin } from '../chat/pinned.ts';
	import { said, type Chat, type HistoryEntry } from '../chat/chat.svelte.ts';
	let { chat, onpick = () => {}, onopenpalette }: { chat: Chat; onpick?: () => void; onopenpalette?: () => void } = $props();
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

<aside class="sidebar">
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
					placeholder={t.searchPlaceholder}
					aria-label={t.searchPlaceholder}
					onkeydown={(e) => {
						if (e.key === 'Escape' && filterQuery) {
							e.stopPropagation();
							filterQuery = '';
						}
					}}
				/>
				{#if onopenpalette}
					<button type="button" class="kbd-btn" onclick={onopenpalette} title={t.openPalette}>⌘K</button>
				{/if}
			</div>
		{/if}
	</div>

	{#if chat.device && canAskNotify}
		<div class="notify-hint">
			<div class="nh-title"><Icon name="bell" size={15} /> {t.notifyTitle}</div>
			<div class="nh-sub">{t.notifySub}</div>
			<div class="row">
				<button type="button" class="link demo-link" onclick={turnOn}>{t.turnOn}</button>
				<button type="button" class="link muted demo-link" onclick={notNow}>{t.notNow}</button>
			</div>
		</div>
	{/if}

	{#if chat.inAppFolder && (chat.s.loopWarning || chat.goals.length || chat.proposals.some((p) => p.status === 'open'))}
		<section class="loop" aria-label={t.goalsLabel}>
			{#if chat.s.loopWarning}
				<div class="warning" role="status">
					{chat.s.loopWarning}
					<button type="button" class="link demo-link" disabled={refreshing || chat.status !== 'online'} onclick={refresh}>{refreshing ? t.refreshing : t.refresh}</button>
				</div>
			{/if}
			{#each chat.goals as goal (goal.file)}
				<div class="goal">
					<div class="goal-head">
						<span class="goal-title demo-truncate" title={goal.doneWhen ?? ''}>{goal.title}</span>
						{#if goal.steps.total}<span class="count" title={t.stepsVerified}>{goal.steps.verified}/{goal.steps.total}</span>{/if}
					</div>
					{#if goal.kind}<div class="line kind" title={goal.feedback ?? ''}>{goal.kind}</div>{/if}
					{#each goal.waiting as step}<div class="line waiting">{t.yourTurn(step)}</div>{/each}
					{#each goal.toVerify as step}<div class="line verify">{t.toCheck(step)}</div>{/each}
					{#if goal.recheck?.due}<div class="line due">{t.recheck(goal.recheck.text.replace(/^\d{4}-\d{2}-\d{2}\s*/, ''))}</div>{/if}
				</div>
			{/each}
			{#each chat.proposals.filter((p) => p.status === 'open') as proposal (proposal.file)}
				{#key proposal.text}
					<ProposalReview {chat} {proposal} />
				{/key}
			{/each}
		</section>
	{/if}

	<nav class="history" aria-label={t.navLabel}>
		{#each groups as group (group.label)}
			<div class="group">{group.label}</div>
			{#each group.entries as entry (entry.sessionId)}
				{@const live = chat.hub.liveOf(entry.sessionId)}
				{@const ed = editing?.id === entry.sessionId ? editing : null}
				{@const pinned = pinnedIds.includes(entry.sessionId)}
				<div class="entry" class:current={entry.sessionId === chat.conversation} class:waiting={live === 'waiting'} class:pinned>
					{#if ed}
						<input class="rename" bind:value={ed.draft} use:focusSelect aria-label={t.convTitleLabel} spellcheck="false"
							onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitEdit(); } else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); } }}
							onblur={commitEdit} />
					{:else}
						<button type="button" class="open" onclick={() => (chat.openHistory(entry), onpick())} ondblclick={() => startEdit(entry)} title="{entry.agentName} · {entry.record ? t.keptInAppFolder : entry.cwd}"
							>{#if live}<span class="live {live}" title={live === 'waiting' ? t.liveWaiting : live === 'busy' ? t.liveBusy : t.liveRunning}></span>{/if}{#if entry.record}<span class="kept"><Icon name="data" size={12} /></span>{/if}<span class="entry-title demo-truncate">{said(entry.title)}</span>{#if entry.agentName}<span class="agent-tag">{entry.agentName}</span>{/if}</button
						>
						<button type="button" class="pin-btn" class:on={pinned} onclick={() => togglePin(deviceKey, entry.sessionId)} aria-label={pinned ? t.unpinLabel : t.pinLabel} title={pinned ? t.unpin : t.pin}><Icon name="pin" size={12} /></button>
						<button type="button" class="rename-btn" onclick={() => startEdit(entry)} aria-label={t.renameLabel} title={t.rename}><Icon name="pencil" size={13} /></button>
					{/if}
					<button type="button" class="forget" onclick={() => requestForget(entry)} aria-label={t.removeLabel}><Icon name="x" size={13} /></button>
				</div>
			{/each}
		{:else}
			{#if chat.device}<p class="empty">{filterQuery.trim() ? t.noMatches : t.empty}</p>{/if}
		{/each}
	</nav>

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
</aside>

<style>
	.sidebar {
		background: var(--sidebar);
		border-right: 1px solid var(--line);
		display: flex;
		flex-direction: column;
		min-height: 0;
		padding: 12px 10px;
		gap: 10px;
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
		font-size: 11px;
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
		font-size: 11px;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
		padding: 14px 8px 6px;
		font-weight: 600;
	}
	.entry {
		display: flex;
		align-items: center;
		border-radius: 6px;
	}
	.entry:hover,
	.entry.current {
		background: var(--hover);
	}
	.entry.current .open {
		font-weight: 550;
	}
	.entry.waiting {
		background: color-mix(in srgb, #e5a00d 10%, transparent);
	}
	.open {
		all: unset;
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		padding: 7px 8px;
		font-size: 13.5px;
		cursor: pointer;
	}
	.entry-title {
		flex: 1;
		min-width: 0;
	}
	.agent-tag {
		font-size: 10.5px;
		color: var(--muted);
		margin-left: 6px;
		max-width: 68px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		flex: none;
	}
	.loop {
		margin: 4px 4px 8px;
		padding: 10px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--card);
		display: flex;
		flex-direction: column;
		gap: 10px;
		font-size: 13px;
		max-height: 40vh;
		overflow-y: auto;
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
		-webkit-line-clamp: 2;
		line-clamp: 2;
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
		vertical-align: -1px;
		margin-right: 6px;
		color: var(--muted);
	}
	.forget,
	.rename-btn,
	.pin-btn {
		all: unset;
		cursor: pointer;
		padding: 4px 6px;
		color: var(--muted);
		visibility: hidden;
		display: flex;
		align-items: center;
	}
	.pin-btn.on {
		visibility: visible;
		color: var(--accent);
	}
	.entry:hover :is(.forget, .rename-btn, .pin-btn),
	.entry:focus-within :is(.forget, .rename-btn, .pin-btn) {
		visibility: visible;
	}
	.pin-btn:hover,
	.rename-btn:hover,
	.forget:hover {
		color: var(--text);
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
	@media (hover: none) {
		.forget,
		.rename-btn,
		.pin-btn {
			visibility: visible;
		}
	}
	.notify-hint {
		margin: 4px 4px 8px;
		padding: 10px 12px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--card);
		display: grid;
		gap: 6px;
		font-size: 13px;
	}
	.nh-title {
		display: flex;
		align-items: center;
		gap: 6px;
		font-weight: 550;
	}
	.nh-sub {
		color: var(--muted);
		font-size: 12.5px;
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
