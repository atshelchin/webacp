<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
	import { atLeast, message, type Chat } from '../chat/chat.svelte.ts';
	import Icon from '../ui/Icon.svelte';
	import AgentSetupRow from './AgentSetupRow.svelte';

	let {
		chat,
		onterminal,
		onrefresh
	}: {
		chat: Chat;
		onterminal: () => void;
		onrefresh?: () => void;
	} = $props();

	let busy = $state(false);
	let note = $state('');
	let copiedOrigin = $state(false);
	const t = $derived(ui($lang).settings.agents);
	const origin = typeof location !== 'undefined' ? location.origin : 'https://webacp.dev';
	const configSnippet = $derived(`manage_origins = ["${origin}"]`);

	async function copyOriginSnippet() {
		try {
			await navigator.clipboard.writeText(configSnippet);
			copiedOrigin = true;
			setTimeout(() => (copiedOrigin = false), 1500);
		} catch {
			// selectable manually
		}
	}

	async function refresh() {
		busy = true;
		note = '';
		try {
			await chat.loadManage();
			await chat.refreshAgents();
			onrefresh?.();
		} catch (e) {
			note = message(e);
		} finally {
			busy = false;
		}
	}

	async function restart() {
		busy = true;
		note = '';
		try {
			await chat.restartComputer();
		} catch (e) {
			note = message(e);
		} finally {
			busy = false;
		}
	}
</script>

<div class="agents-panel">
	{#if chat.status !== 'online'}
		<p class="hint">{t.offline}</p>
	{:else if chat.info && !chat.info.manage}
		{#if !atLeast(chat.info.version, '0.6.0')}
			<p class="hint">{t.unsupported(chat.info.version)}</p>
		{:else}
			<div class="origin-box">
				<p class="hint">{t.originDenied(origin)}</p>
				<div class="snippet-row">
					<code>{configSnippet}</code>
					<button type="button" class="secondary small" onclick={copyOriginSnippet}>
						<Icon name={copiedOrigin ? 'check' : 'copy'} size={13} />
						{copiedOrigin ? t.copied : t.copy}
					</button>
				</div>
			</div>
		{/if}
	{:else if chat.manageLoading && !chat.managedAgents.length}
		<p class="hint">{t.loading}</p>
	{:else}
		<div class="toolbar">
			{#if chat.manageOs}
				<span class="os-tag">{chat.manageOs} · webacp {chat.info?.version}</span>
			{/if}
			<span class="spacer"></span>
			<button type="button" class="secondary small" onclick={onterminal}>
				<Icon name="terminal" size={13} /> {t.openTerminal}
			</button>
			<button type="button" class="secondary small" disabled={busy} onclick={refresh}>
				<Icon name="reload" size={13} /> {t.refresh}
			</button>
			<button type="button" class="secondary small" disabled={busy} onclick={restart}>
				{t.restart}
			</button>
		</div>

		{#if note || chat.manageNote}
			<p class="note" role="status">{note || chat.manageNote}</p>
		{/if}

		<ul class="demo-settings-list agents">
			{#each chat.managedAgents as a (a.id)}
				<AgentSetupRow {a} {chat} {onterminal} />
			{/each}
		</ul>
	{/if}
</div>

<style>
	.agents-panel {
		display: grid;
		gap: 12px;
	}
	.toolbar {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.os-tag {
		font-family: var(--mono);
		font-size: 12px;
		color: var(--muted);
	}
	.spacer {
		flex: 1;
	}
	.small {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 5px 10px;
		font-size: 12.5px;
	}
	.hint {
		margin: 0;
		font-size: 13px;
		color: var(--muted);
		line-height: 1.55;
	}
	.origin-box {
		display: grid;
		gap: 10px;
		padding: 12px 14px;
		border-radius: 8px;
		background: var(--panel);
		border: 1px solid var(--line);
	}
	.snippet-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 8px 10px;
		border-radius: 6px;
		background: var(--code-bg);
		color: var(--code-fg);
		flex-wrap: wrap;
	}
	.snippet-row code {
		font-size: 12.5px;
		user-select: all;
		word-break: break-all;
	}
	.note {
		margin: 0;
		padding: 8px 10px;
		border-radius: 6px;
		background: var(--panel);
		border: 1px solid var(--line);
		font-size: 12.5px;
		color: var(--muted);
	}
</style>
