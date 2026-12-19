<script lang="ts">
	// Under a tool call that started a subagent: the subagent talked to the
	// model on its own, and nothing of what it was given is in this chat or in
	// this conversation's context (docs/PROTOCOL.md §3.16, "Subagents"). The
	// line says how much that was and whether a rule found something in it,
	// and opens the inspector on that subagent's own account.
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import { rise } from '../ui/motion.ts';
	import { shortCount, type SubagentBrief } from '../../../../../clients/ts/context.ts';

	let { one, still = false, onopen }: { one: SubagentBrief; still?: boolean; onopen: (one: SubagentBrief) => void } = $props();
	const t = $derived(ui($lang).context);
	const flagged = $derived((one.review ?? 0) + (one.danger ?? 0));
	const worst = $derived(one.danger ? 'danger' : one.review ? 'review' : '');
</script>

<button type="button" class="started {worst}" onclick={() => onopen(one)} title={t.subagents.open} in:rise|global={{ on: !still }}>
	<span class="mark" aria-hidden="true"><Icon name="scan" size={13} /></span>
	<span class="words">
		<span class="lead">{t.subagents.started(one.type, one.items ?? 0)}</span>
		<span class="size num">{t.tokens(shortCount(one.tokens ?? 0))}</span>
		{#if flagged && worst}<span class="pill {worst}">{t.seams.flagged(flagged)}</span>{/if}
	</span>
</button>

<style>
	/* Tied to the call above it: it starts under the call's own left edge, not across the thread like a seam. */
	.started {
		display: flex;
		align-items: flex-start;
		gap: 7px;
		width: fit-content;
		max-width: 100%;
		/* The thread's gap is between things; this belongs to the call. */
		margin: -8px 0 0 14px;
		padding: 2px 8px 2px 12px;
		border: 0;
		border-left: 1px solid var(--line);
		background: none;
		color: var(--faint);
		font: inherit;
		font-size: 12px;
		line-height: 1.5;
		text-align: left;
		cursor: pointer;
		transition: color 0.15s ease;
	}
	.started.review { border-left-color: color-mix(in srgb, var(--warn) 55%, var(--line)); }
	.started.danger { border-left-color: color-mix(in srgb, var(--bad) 55%, var(--line)); }
	.started:hover,
	.started:focus-visible {
		color: var(--muted);
	}
	.started:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
		border-radius: 4px;
	}
	.mark { flex: none; display: flex; height: 18px; align-items: center; }
	.words {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		column-gap: 9px;
		row-gap: 1px;
		min-width: 0;
	}
	.started:hover .lead {
		text-decoration: underline;
		text-underline-offset: 3px;
		text-decoration-color: var(--line);
	}
	.num { font-variant-numeric: tabular-nums; }
	.size { white-space: nowrap; }
	.pill { font-size: 11px; line-height: 17px; padding: 0 6px; border-radius: 999px; font-weight: 600; white-space: nowrap; }
	.pill.danger { background: color-mix(in srgb, var(--bad) 14%, transparent); color: var(--bad); }
	.pill.review { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
	@media (prefers-reduced-motion: reduce) {
		.started { transition: none; }
	}
</style>
