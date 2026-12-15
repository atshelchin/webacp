<script lang="ts">
	// A computer whose webacp is too old to update itself (before 0.1.2):
	// the one command that updates it. From then on it keeps itself current.
	import Icon from '../ui/Icon.svelte';
	import { updateCommands } from '../../../../../clients/ts/install.ts';
	import { atLeast, type Chat } from '../chat/chat.svelte.ts';
	let { chat, device, version, why }: { chat: Chat; device: string; version: string; why: string } = $props();
	const commands = $derived(updateCommands(chat.relay));
	const done = $derived(atLeast(chat.info?.version, '0.1.2'));
	let copied = $state('');
	async function copy(text: string) {
		await navigator.clipboard.writeText(text);
		copied = text;
		setTimeout(() => (copied = ''), 1500);
	}
</script>

<div class="card" class:done>
	{#if done}
		<div class="head"><Icon name="check" size={16} /> webacp on {device} is now {chat.info?.version}, and keeps itself up to date. Send it again.</div>
	{:else}
		<div class="head"><Icon name="computer" size={16} /> {why} need a newer webacp on {device} (it has {version}).</div>
		<p>Run this once on it; from then on webacp updates itself, and this page updates it when needed:</p>
		{#each [commands.unix, commands.windows] as command, i (command)}
			<div class="cmd">
				<span class="os">{i ? 'Windows' : 'macOS / Linux'}</span>
				<code>{command}</code>
				<button onclick={() => copy(command)} aria-label="Copy"><Icon name={copied === command ? 'check' : 'copy'} size={14} /></button>
			</div>
		{/each}
		<p class="small">This page notices when it is done.</p>
	{/if}
</div>

<style>
	.card {
		border: 1px solid var(--accent-line);
		background: var(--accent-soft);
		border-radius: 12px;
		padding: 14px 16px;
		display: grid;
		gap: 8px;
		font-size: 14px;
	}
	.card.done {
		border-color: color-mix(in srgb, var(--ok) 35%, transparent);
		background: transparent;
		color: var(--ok);
	}
	.head {
		display: flex;
		align-items: center;
		gap: 8px;
		font-weight: 550;
	}
	p {
		margin: 0;
		color: var(--muted);
	}
	.small {
		font-size: 12.5px;
	}
	.cmd {
		display: flex;
		align-items: center;
		gap: 8px;
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 6px 6px 6px 10px;
		min-width: 0;
	}
	.os {
		font-size: 11px;
		color: var(--muted);
		white-space: nowrap;
	}
	code {
		flex: 1;
		min-width: 0;
		font-family: var(--mono);
		font-size: 12.5px;
		overflow-x: auto;
		white-space: nowrap;
	}
	button {
		all: unset;
		cursor: pointer;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 6px;
		color: var(--muted);
	}
	button:hover {
		background: var(--hover);
		color: var(--text);
	}
</style>
