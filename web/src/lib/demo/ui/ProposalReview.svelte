<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from './Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import type { Proposal } from '../coach/loop.ts';

	let { chat, proposal }: { chat: Chat; proposal: Proposal } = $props();
	let open = $state(false);
	let saving = $state(false);
	const t = $derived(ui($lang).proposal);

	async function decide(answer: 'approved' | 'declined') {
		if (saving) return;
		saving = true;
		try {
			await chat.answerProposal(proposal, answer);
		} finally {
			saving = false;
		}
	}
</script>

<!-- The parent keys this review by its text. An edit closes the previous
     review. Mount the full document only when the person wants to see it. -->
<details class="proposal" bind:open>
	<summary title={proposal.why ?? ''}>
		<span class="chev"><Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} /></span>
		<span class="name"><span class="tag">{t.prefix}</span>{proposal.title}</span>
	</summary>
	{#if open}
		<div class="body">{proposal.text || proposal.changes || proposal.evidence || proposal.why || ''}</div>
		<div class="actions">
			<button disabled={saving} onclick={() => decide('approved')}>{t.approve}</button>
			<button disabled={saving} onclick={() => decide('declined')}>{t.decline}</button>
			{#if saving}<span role="status">{t.saving}</span>{/if}
		</div>
	{/if}
</details>

<style>
	.proposal {
		overflow-wrap: anywhere;
	}
	summary {
		cursor: pointer;
		list-style: none;
		display: flex;
		align-items: flex-start;
		gap: 4px;
		padding: 2px 0;
		line-height: 1.4;
	}
	@media (hover: none) and (pointer: coarse) {
		summary {
			padding: 10px 0;
		}
	}
	summary::-webkit-details-marker {
		display: none;
	}
	.chev {
		flex: none;
		display: inline-flex;
		height: 1.4em;
		align-items: center;
		color: var(--muted);
	}
	.name {
		min-width: 0;
		font-weight: 550;
	}
	.proposal:not([open]) .name {
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.tag {
		display: inline-block;
		margin-right: 6px;
		padding: 0 5px;
		border-radius: 4px;
		background: color-mix(in srgb, var(--accent) 12%, transparent);
		color: var(--accent);
		font-size: 11px;
		font-weight: 600;
		line-height: 17px;
		vertical-align: 1px;
	}
	.body {
		white-space: pre-wrap;
		margin: 6px 0;
		line-height: 1.5;
	}
	.actions {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 12px;
		color: var(--muted);
	}
	button {
		background: none;
		border: 0;
		padding: 6px 0;
		font: inherit;
		color: inherit;
		cursor: pointer;
	}
	button:first-child {
		color: var(--accent);
		font-weight: 550;
	}
	button:disabled {
		cursor: wait;
		opacity: 0.6;
	}
	button:focus-visible, summary:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
</style>
