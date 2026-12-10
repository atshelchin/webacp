<script lang="ts">
	import AccountPanel from './AccountPanel.svelte';
	import Icon from './Icon.svelte';
	import { permission as notifyPermission, supported as notifySupported } from './notifications.ts';
	import type { Chat, HistoryEntry } from './chat.svelte.ts';
	let { chat, onpick = () => {} }: { chat: Chat; onpick?: () => void } = $props();
	let settings = $state(false);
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

	const groups = $derived.by(() => {
		const startOfDay = new Date().setHours(0, 0, 0, 0);
		const week = startOfDay - 6 * 86_400_000;
		const out: { label: string; entries: HistoryEntry[] }[] = [
			{ label: 'Today', entries: [] },
			{ label: 'Previous 7 days', entries: [] },
			{ label: 'Older', entries: [] }
		];
		for (const h of chat.history) out[h.updated >= startOfDay ? 0 : h.updated >= week ? 1 : 2].entries.push(h);
		return out.filter((g) => g.entries.length);
	});
</script>

<aside class="sidebar">
	<div class="top">
		<a class="brand" href="/">webacp</a>
		<button class="new" onclick={() => (chat.newChat(), onpick())} disabled={!chat.device}>
			<Icon name="plus" size={16} /> New chat
		</button>
	</div>

	{#if chat.device && canAskNotify}
		<div class="notify-hint">
			<div class="nh-title"><Icon name="bell" size={15} /> Get told when a conversation needs you</div>
			<div class="nh-sub">Even with this app in another tab.</div>
			<div class="row">
				<button class="link" onclick={turnOn}>Turn on</button>
				<button class="link muted" onclick={notNow}>Not now</button>
			</div>
		</div>
	{/if}

	{#if chat.inAppFolder && (chat.goals.length || chat.proposals.some((p) => p.status === 'open'))}
		<section class="loop" aria-label="This app's goals">
			{#each chat.goals as goal (goal.file)}
				<div class="goal">
					<div class="goal-head">
						<span class="goal-title" title={goal.doneWhen ?? ''}>{goal.title}</span>
						{#if goal.steps.total}<span class="count" title="Steps verified">{goal.steps.verified}/{goal.steps.total}</span>{/if}
					</div>
					{#if goal.kind}<div class="line kind" title={goal.feedback ?? ''}>{goal.kind}</div>{/if}
					{#each goal.waiting as step (step)}<div class="line waiting">Your turn: {step}</div>{/each}
					{#each goal.toVerify as step (step)}<div class="line verify">To check: {step}</div>{/each}
					{#if goal.recheck?.due}<div class="line due">Recheck: {goal.recheck.text.replace(/^\d{4}-\d{2}-\d{2}\s*/, '')}</div>{/if}
				</div>
			{/each}
			{#each chat.proposals.filter((p) => p.status === 'open') as proposal (proposal.file)}
				<div class="proposal">
					<div class="p-title" title={proposal.text}>Proposal: {proposal.title}</div>
					{#if proposal.why}<div class="line">{proposal.why}</div>{/if}
					<div class="p-actions">
						<button class="link" onclick={() => chat.answerProposal(proposal, 'approved')}>Approve</button>
						<button class="link muted" onclick={() => chat.answerProposal(proposal, 'declined')}>Decline</button>
					</div>
				</div>
			{/each}
		</section>
	{/if}

	<nav class="history" aria-label="Conversations">
		{#each groups as group (group.label)}
			<div class="group">{group.label}</div>
			{#each group.entries as entry (entry.sessionId)}
				{@const live = chat.hub.liveOf(entry.sessionId)}
				{@const ed = editing?.id === entry.sessionId ? editing : null}
				<div class="entry" class:current={entry.sessionId === chat.conversation}>
					{#if ed}
						<input class="rename" bind:value={ed.draft} use:focusSelect aria-label="Conversation title" spellcheck="false"
							onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitEdit(); } else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); } }}
							onblur={commitEdit} />
					{:else}
						<button class="open" onclick={() => (chat.openHistory(entry), onpick())} title="{entry.agentName} · {entry.record ? 'kept in the app’s folder on your computer' : entry.cwd}"
							>{#if live}<span class="live {live}" title={live === 'waiting' ? 'Waiting for you' : live === 'busy' ? 'Working' : 'Running'}></span>{/if}{#if entry.record}<span class="kept"><Icon name="data" size={12} /></span>{/if}{entry.title}</button
						>
						<button class="rename-btn" onclick={() => startEdit(entry)} aria-label="Rename this conversation" title="Rename"><Icon name="pencil" size={13} /></button>
					{/if}
					<button class="forget" onclick={() => chat.forgetHistory(entry)} aria-label="Remove from the list"><Icon name="x" size={13} /></button>
				</div>
			{/each}
		{:else}
			{#if chat.device}<p class="empty">Your conversations with this computer show up here. Click one to reopen it.</p>{/if}
		{/each}
	</nav>

	<div class="bottom">
		{#if chat.pairing && chat.device}
			<div class="devices">
				<span class="dot" class:on={chat.status === 'online'} class:off={chat.status === 'offline'}></span>
				<Icon name="computer" size={15} />
				<select value={chat.device.id} onchange={(e) => chat.selectDevice(e.currentTarget.value)} aria-label="Computer">
					{#each chat.pairing.devices as d (d.id)}
						<option value={d.id}>{chat.deviceLabel(d)}{chat.online[d.id] === false ? ' (offline)' : ''}</option>
					{/each}
				</select>
			</div>
			<div class="actions">
				<button class="link" onclick={() => chat.beginPairing(true)}>Add a computer</button>
				<button class="link" onclick={() => (settings = !settings)}>Settings</button>
			</div>
		{/if}
		{#if settings || !chat.device}
			<form class="settings" onsubmit={(e) => (e.preventDefault(), chat.init())}>
				<AccountPanel {chat} />
				{#if chat.device}
					<label
						>Replies read aloud by
						<select value={chat.voiceOut} onchange={(e) => chat.setVoiceOut(e.currentTarget.value as 'computer' | 'browser')}>
							<option value="computer" disabled={!chat.speechEngine}>Your computer's voice{chat.speechEngine ? ` (${chat.speechEngine})` : ' (none found)'}</option>
							<option value="browser">This browser's voice</option>
						</select>
					</label>
					<label
						>Voice messages heard by
						<select value={chat.voiceIn} onchange={(e) => chat.setVoiceIn(e.currentTarget.value as 'computer' | 'browser')}>
							<option value="browser" disabled={!chat.listener.supported}>This browser (downloads 240 MB once)</option>
							<option value="computer">Your computer</option>
						</select>
						{#if chat.voiceIn === 'browser' && chat.listener.state === 'loading'}
							<span class="hint">Getting the speech model… {Math.round(chat.listener.progress * 100)}%</span>
						{:else if chat.voiceIn === 'browser' && chat.listener.state === 'failed'}
							<span class="hint warn">Could not get it ({chat.listener.error}): your computer hears them</span>
						{/if}
					</label>
				{/if}
				<label>Relay <input bind:value={chat.relay} spellcheck="false" /></label>
				<label
					>Notifications
					{#if notifyState === 'granted'}
						<span class="hint">On</span>
					{:else if notifyState === 'denied'}
						<span class="hint warn">Blocked in this browser</span>
					{:else if notifyState === 'unsupported'}
						<span class="hint">Not available here</span>
					{:else}
						<button type="button" class="link" onclick={turnOn}>Turn on</button>
					{/if}
				</label>
				<div class="row">
					<button type="submit" class="secondary small">Use relay</button>
					{#if chat.device}<button type="button" class="link danger" onclick={() => chat.forgetDevice()}>Forget this computer</button>{/if}
				</div>
			</form>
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
	.brand {
		font-weight: 700;
		font-size: 17px;
		color: var(--text);
		text-decoration: none;
		padding: 4px 8px;
	}
	.new {
		display: flex;
		align-items: center;
		gap: 8px;
		justify-content: flex-start;
		background: transparent;
		color: var(--text);
		border: 1px solid var(--line);
		border-radius: 10px;
		padding: 8px 10px;
		font-weight: 550;
	}
	.new:hover:not(:disabled) {
		background: var(--hover);
	}
	.history {
		flex: 1;
		overflow-y: auto;
		margin: 0 -4px;
		padding: 0 4px;
	}
	.group {
		font-size: 12px;
		color: var(--muted);
		padding: 14px 8px 6px;
		font-weight: 550;
	}
	.entry {
		display: flex;
		align-items: center;
		border-radius: 8px;
	}
	.entry:hover,
	.entry.current {
		background: var(--hover);
	}
	.open {
		all: unset;
		flex: 1;
		min-width: 0;
		padding: 7px 8px;
		font-size: 14px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		cursor: pointer;
	}
	.loop {
		margin: 4px 10px 8px;
		padding: 10px;
		border: 1px solid var(--line);
		border-radius: 12px;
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
	.goal-title,
	.p-title {
		flex: 1;
		min-width: 0;
		font-weight: 550;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.count {
		color: var(--muted);
		font-size: 12px;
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
	.p-actions {
		display: flex;
		gap: 12px;
		margin-top: 4px;
	}
	.p-actions .link {
		color: var(--accent);
		font-weight: 550;
	}
	.p-actions .link.muted {
		color: var(--muted);
		font-weight: 400;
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
	.forget {
		all: unset;
		cursor: pointer;
		padding: 4px 8px;
		color: var(--muted);
		visibility: hidden;
		display: flex;
	}
	.entry:hover .forget {
		visibility: visible;
	}
	.rename {
		all: unset;
		flex: 1;
		min-width: 0;
		margin: 2px 4px;
		padding: 5px 7px;
		font-size: 14px;
		border: 1px solid var(--accent);
		border-radius: 6px;
		background: var(--bg);
		color: var(--text);
	}
	.rename-btn {
		all: unset;
		cursor: pointer;
		padding: 4px 6px;
		color: var(--muted);
		visibility: hidden;
		display: flex;
	}
	.entry:hover .rename-btn,
	.entry:focus-within .rename-btn {
		visibility: visible;
	}
	@media (hover: none) {
		.rename-btn {
			visibility: visible;
		}
	}
	.notify-hint {
		margin: 4px 10px 8px;
		padding: 10px 12px;
		border: 1px solid var(--line);
		border-radius: 12px;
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
	.hint {
		color: var(--muted);
		font-weight: 400;
	}
	.hint.warn {
		color: var(--warn);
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
	.devices {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 0 6px;
		color: var(--muted);
	}
	.devices select {
		all: unset;
		flex: 1;
		min-width: 0;
		font-size: 14px;
		font-weight: 550;
		color: var(--text);
		cursor: pointer;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--faint);
		flex: none;
	}
	.dot.on {
		background: var(--ok);
	}
	.dot.off {
		background: var(--warn);
	}
	.actions {
		display: flex;
		gap: 14px;
		padding: 0 6px;
	}
	.link {
		all: unset;
		cursor: pointer;
		font-size: 13px;
		color: var(--muted);
	}
	.link:hover {
		color: var(--text);
	}
	.link.danger:hover {
		color: var(--bad);
	}
	.settings {
		display: grid;
		gap: 8px;
		padding: 4px 6px;
	}
	.settings label {
		display: grid;
		gap: 4px;
		font-size: 12px;
		color: var(--muted);
	}
	.settings input {
		font-size: 12.5px;
		font-family: var(--mono);
	}
	.row {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.small {
		padding: 5px 10px;
		font-size: 12.5px;
	}
</style>
