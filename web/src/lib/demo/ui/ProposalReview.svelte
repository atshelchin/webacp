<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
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
	<summary>
		<strong>{t.prefix}: {proposal.title}</strong>
		{#if !open && proposal.why}<span>{proposal.why}</span>{/if}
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
		padding: 4px 0;
	}
	summary strong {
		font-weight: 550;
	}
	summary span {
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		color: var(--muted);
		margin-top: 3px;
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
