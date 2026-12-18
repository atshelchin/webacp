<script lang="ts">
	import { tick } from 'svelte';
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from './Icon.svelte';
	import { fade, pop, sheet } from './motion.ts';
	import Markdown from '../render/Markdown.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import type { Proposal } from '../coach/loop.ts';

	let { chat, proposal }: { chat: Chat; proposal: Proposal } = $props();
	let open = $state(false);
	let saving = $state(false);
	let dialog = $state<HTMLDivElement>();
	let opener: HTMLButtonElement;
	const t = $derived(ui($lang).proposal);

	/** The head's `Key: value` lines are shown as fields; the rest of the file (from its first `##`) as Markdown. */
	const body = $derived.by(() => {
		const text = proposal.text || '';
		const at = text.search(/^## /m);
		return at < 0 ? '' : text.slice(at).trim();
	});
	const fields = $derived(
		[
			[t.why, proposal.why],
			[t.changes, proposal.changes],
			[t.evidence, proposal.evidence],
			[t.note, proposal.note]
		].filter((f): f is [string, string] => !!f[1])
	);

	async function show() {
		open = true;
		await tick();
		dialog?.focus();
	}
	function close() {
		open = false;
		opener?.focus();
	}
	async function decide(answer: 'approved' | 'declined') {
		if (saving) return;
		saving = true;
		try {
			await chat.answerProposal(proposal, answer);
			open = false;
		} finally {
			saving = false;
		}
	}
	/** On a phone a sheet from the bottom, elsewhere a dialog that settles in place. */
	const phone = () => typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches;
	const enter = (node: Element, o: { out?: boolean } = {}) => (phone() ? sheet(node, o) : pop(node, o));
	/** Out of the sidebar: on phones it is a drawer that moves, and fixed boxes inside it would move with it. */
	const toBody = (node: HTMLElement) => {
		document.body.appendChild(node);
		return { destroy: () => node.remove() };
	};
</script>

<svelte:window onkeydown={(e) => { if (open && e.key === 'Escape') { e.preventDefault(); close(); } }} />

<button type="button" class="proposal" bind:this={opener} onclick={show} title={proposal.why ?? ''} aria-haspopup="dialog">
	<span class="tag">{t.prefix}</span>{proposal.title}
</button>

{#if open}
	<div class="backdrop" use:toBody in:fade out:fade={{ out: true }} role="presentation" onclick={(e) => e.target === e.currentTarget && close()}>
		<div class="dialog" bind:this={dialog} in:enter out:enter={{ out: true }} tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="proposal-title">
			<header>
				<span class="tag">{t.prefix}</span>
				<h3 id="proposal-title">{proposal.title}</h3>
				<button type="button" class="demo-icon" onclick={close} aria-label={t.close}><Icon name="x" size={16} /></button>
			</header>
			<div class="scroll">
				{#if proposal.date}<p class="date">{proposal.date}</p>{/if}
				{#if fields.length}
					<dl>
						{#each fields as [label, value] (label)}
							<dt>{label}</dt>
							<dd>{value}</dd>
						{/each}
					</dl>
				{/if}
				{#if body}<div class="body"><Markdown text={body} {chat} /></div>{/if}
			</div>
			<footer>
				<p class="meaning">{#if saving}<span role="status">{t.saving}</span>{:else}{t.meaning}{/if}</p>
				<button type="button" class="decline" disabled={saving} onclick={() => decide('declined')}>{t.decline}</button>
				<button type="button" class="approve" disabled={saving} onclick={() => decide('approved')}>{t.approve}</button>
			</footer>
		</div>
	</div>
{/if}

<style>
	.proposal {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
		padding: 2px 0;
		line-height: 1.4;
		font-weight: 550;
		border-radius: 4px;
	}
	.proposal:hover {
		color: var(--accent);
	}
	.proposal:focus-visible,
	.dialog button:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	@media (hover: none) and (pointer: coarse) {
		.proposal {
			padding: 10px 0;
		}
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
		flex: none;
	}
	.backdrop {
		position: fixed;
		inset: 0;
		z-index: 90;
		background: rgb(0 0 0 / 0.36);
		display: grid;
		place-items: center;
		padding: 20px;
	}
	.dialog {
		width: min(720px, 100%);
		max-height: 86dvh;
		display: flex;
		flex-direction: column;
		border: 1px solid var(--line);
		border-radius: 14px;
		background: var(--card);
		color: var(--text);
		box-shadow: var(--shadow-lg);
		outline: none;
		overflow: hidden;
	}
	header {
		display: flex;
		align-items: flex-start;
		gap: 4px;
		padding: 16px 14px 12px 20px;
		border-bottom: 1px solid var(--line);
	}
	header .tag {
		margin-top: 3px;
	}
	h3 {
		flex: 1;
		min-width: 0;
		margin: 0 4px 0 2px;
		font-size: 16px;
		font-weight: 650;
		line-height: 1.4;
		overflow-wrap: anywhere;
	}
	.scroll {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 14px 20px 18px;
		font-size: 14px;
		line-height: 1.6;
		overscroll-behavior: contain;
	}
	.date {
		margin: 0 0 10px;
		color: var(--muted);
		font-family: var(--mono);
		font-size: 12px;
	}
	dl {
		margin: 0;
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: 8px 14px;
	}
	dt {
		color: var(--muted);
		font-size: 13px;
		white-space: nowrap;
	}
	dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.body {
		margin-top: 16px;
		padding-top: 4px;
		border-top: 1px solid var(--line);
	}
	footer {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 8px;
		padding: 12px 16px;
		border-top: 1px solid var(--line);
	}
	.meaning {
		flex: 1;
		min-width: 0;
		margin: 0 8px 0 4px;
		color: var(--muted);
		font-size: 12.5px;
		line-height: 1.45;
	}
	footer button {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		padding: 8px 16px;
		border-radius: 8px;
		font-size: 14px;
		font-weight: 600;
		border: 1px solid var(--line);
	}
	.decline:hover:not(:disabled) {
		background: var(--hover);
	}
	.approve {
		background: var(--accent);
		border-color: var(--accent);
		color: #fff;
	}
	.approve:hover:not(:disabled) {
		filter: brightness(1.08);
	}
	footer button:disabled {
		cursor: wait;
		opacity: 0.6;
	}
	/* Phones: a sheet from the bottom, buttons big enough for a thumb, clear of the home bar. */
	@media (max-width: 640px) {
		.backdrop {
			padding: 0;
			place-items: end stretch;
		}
		.dialog {
			width: 100%;
			max-height: 92dvh;
			border-radius: 18px 18px 0 0;
			border-bottom: none;
		}
		footer {
			flex-wrap: wrap;
			padding: 10px 14px max(12px, env(safe-area-inset-bottom));
		}
		.meaning {
			flex-basis: 100%;
			margin: 0 2px 4px;
		}
		footer button {
			flex: 1;
			min-height: 48px;
			text-align: center;
			font-size: 16px;
		}
		.scroll {
			font-size: 15px;
		}
	}
</style>
