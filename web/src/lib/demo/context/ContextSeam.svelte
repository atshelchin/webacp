<script lang="ts">
	// A line in the conversation where the model was given something the chat
	// does not show (`_webacp/context/seams`, docs/PROTOCOL.md §3.16): how many
	// things, by whom, how much, and whether a rule found something in them.
	// It opens the inspector on exactly those items.
	import { lang, ui } from '#lib/i18n.ts';
	import { rise } from '../ui/motion.ts';
	import { type Author, type ContextSeam, seamAuthors, shortCount } from '../../../../../clients/ts/context.ts';

	let {
		seam,
		agentName,
		later = false,
		still = false,
		onopen
	}: {
		seam: ContextSeam;
		agentName: string;
		/** The context starts further down than the conversation: a new session took it over, or the agent summed up what came before. */
		later?: boolean;
		still?: boolean;
		onopen: (seam: ContextSeam) => void;
	} = $props();
	const t = $derived(ui($lang).context);
	const count = $derived(seam.ids.length);
	const authors = $derived(seamAuthors(seam));
	// Only notes of the agent's own with nothing found in them: said in fewer words.
	const routine = $derived(seam.turn > 0 && !seam.flagged && authors.every((a) => a.author === 'agent'));
	const authorName = (author: Author) => (author === 'agent' ? agentName : t.authors[author].name);
	const lead = $derived(seam.turn === 0 ? (later ? t.seams.startLater(count) : t.seams.start(count)) : routine ? t.seams.routine(agentName, count) : t.seams.turn(count));
</script>

<button type="button" class="seam {seam.worst ?? ''}" class:routine onclick={() => onopen(seam)} title={t.seams.open} in:rise|global={{ on: !still }}>
	<span class="rule" aria-hidden="true"></span>
	<span class="words">
		{#if seam.flagged && seam.worst}<span class="pill {seam.worst}">{t.seams.flagged(seam.flagged)}</span>{/if}
		<span class="lead">{lead}</span>
		{#if !routine}
			{#each authors as a (a.author)}
				<span class="who"><span class="dot k-{a.author}" aria-hidden="true"></span>{authorName(a.author)} <span class="num">{a.items}</span></span>
			{/each}
		{/if}
		<span class="size num">{t.tokens(shortCount(seam.tokens))}</span>
	</span>
	<span class="rule" aria-hidden="true"></span>
</button>

<style>
	.seam {
		--k-agent: var(--c5);
		--k-webacp: var(--c1);
		--k-app: var(--c4);
		--k-installed: var(--c2);
		--k-world: var(--c6);
		--k-unknown: var(--warn);
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		margin: 6px 0 2px;
		padding: 3px 0;
		border: 0;
		background: none;
		color: var(--faint);
		font: inherit;
		font-size: 12px;
		line-height: 1.5;
		text-align: center;
		cursor: pointer;
		border-radius: 8px;
		transition: color 0.15s ease;
	}
	.seam:hover,
	.seam:focus-visible {
		color: var(--muted);
	}
	.seam:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.rule {
		flex: 1;
		min-width: 12px;
		height: 1px;
		background: var(--line);
	}
	/* A seam with a finding is drawn in the finding's colour: it is the reason to look. */
	.seam.review .rule { background: color-mix(in srgb, var(--warn) 45%, var(--line)); }
	.seam.danger .rule { background: color-mix(in srgb, var(--bad) 45%, var(--line)); }
	.words {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		column-gap: 10px;
		row-gap: 1px;
		max-width: 86%;
	}
	/* The sentence on a line of its own, evenly broken; who and how much under it. */
	.seam:not(.routine) .lead {
		flex: 0 0 100%;
		text-wrap: balance;
	}
	.seam:hover .lead {
		text-decoration: underline;
		text-underline-offset: 3px;
		text-decoration-color: var(--line);
	}
	.who {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		white-space: nowrap;
	}
	.dot { flex: none; width: 8px; height: 8px; border-radius: 2.5px; }
	.k-agent { background: var(--k-agent); }
	.k-webacp { background: var(--k-webacp); }
	.k-app { background: var(--k-app); }
	.k-installed { background: var(--k-installed); }
	.k-world { background: var(--k-world); }
	.k-unknown { background: var(--k-unknown); }
	.num { font-variant-numeric: tabular-nums; }
	.size { white-space: nowrap; }
	.routine .size { display: none; }
	.pill { font-size: 11px; line-height: 17px; padding: 0 6px; border-radius: 999px; font-weight: 600; white-space: nowrap; }
	.pill.danger { background: color-mix(in srgb, var(--bad) 14%, transparent); color: var(--bad); }
	.pill.review { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
	@media (prefers-reduced-motion: reduce) {
		.seam { transition: none; }
	}
</style>
