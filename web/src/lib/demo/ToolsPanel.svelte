<script lang="ts">
	import Icon from './Icon.svelte';
	import type { Chat } from './chat.svelte.ts';
	let { chat, onclose }: { chat: Chat; onclose: () => void } = $props();
</script>

<aside class="panel">
	<div class="head">
		<h2>Page tools</h2>
		<button class="close" onclick={onclose} aria-label="Close"><Icon name="x" size={16} /></button>
	</div>
	<p class="intro">
		This page registers two tools with <code>_webacp/tools/register</code>. The agent on your computer calls them
		like any MCP tool, and they run here, in the page.
	</p>
	<div class="tool">
		<code>get_page_note</code>
		<p>Reads this note:</p>
		<textarea bind:value={chat.note} rows="4"></textarea>
	</div>
	<div class="tool">
		<code>show_toast</code>
		<p>Shows a message in this page.</p>
	</div>
	<h3>Calls</h3>
	{#if chat.toolLog.length}
		<ul class="log">
			{#each chat.toolLog.slice(0, 20) as entry, i (i)}
				<li><span class="at">{entry.at}</span> <code>{entry.name}</code> <span class="detail">{entry.detail}</span></li>
			{/each}
		</ul>
	{:else}
		<p class="intro">None yet. Try: “Read my page note and show me a one-line summary as a toast.”</p>
	{/if}
</aside>

<style>
	.panel {
		border-left: 1px solid var(--line);
		background: var(--sidebar);
		padding: 14px 16px;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	h2 {
		margin: 0;
		font-size: 15px;
	}
	h3 {
		margin: 8px 0 0;
		font-size: 13px;
		color: var(--muted);
		font-weight: 600;
	}
	.close {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		display: flex;
	}
	.intro {
		margin: 0;
		font-size: 13px;
		color: var(--muted);
		line-height: 1.55;
	}
	.tool {
		border: 1px solid var(--line);
		background: var(--bg);
		border-radius: 10px;
		padding: 10px 12px;
		display: grid;
		gap: 6px;
	}
	.tool p {
		margin: 0;
		font-size: 13px;
		color: var(--muted);
	}
	.tool textarea {
		font-size: 13px;
		resize: vertical;
	}
	.log {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 6px;
		font-size: 12.5px;
	}
	.at {
		color: var(--muted);
	}
	.detail {
		color: var(--muted);
		overflow-wrap: anywhere;
	}
</style>
