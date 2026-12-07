<script lang="ts">
	import Icon from './Icon.svelte';
	import type { Chat, HistoryEntry } from './chat.svelte.ts';
	let { chat, onpick = () => {} }: { chat: Chat; onpick?: () => void } = $props();
	let settings = $state(false);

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

	<nav class="history" aria-label="Conversations">
		{#each groups as group (group.label)}
			<div class="group">{group.label}</div>
			{#each group.entries as entry (entry.sessionId)}
				<div class="entry" class:current={entry.sessionId === chat.conversation}>
					<button class="open" onclick={() => (chat.openHistory(entry), onpick())} title="{entry.agentName} · {entry.record ? 'kept in the app’s folder on your computer' : entry.cwd}"
						>{#if entry.record}<span class="kept"><Icon name="data" size={12} /></span>{/if}{entry.title}</button
					>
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
				{#if chat.device}
					<label
						>Replies read aloud by
						<select value={chat.voiceOut} onchange={(e) => chat.setVoiceOut(e.currentTarget.value as 'computer' | 'browser')}>
							<option value="computer" disabled={!chat.speechEngine}>Your computer's voice{chat.speechEngine ? ` (${chat.speechEngine})` : ' (none found)'}</option>
							<option value="browser">This browser's voice</option>
						</select>
					</label>
				{/if}
				<label>Relay <input bind:value={chat.relay} spellcheck="false" /></label>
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
