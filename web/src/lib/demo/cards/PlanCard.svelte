<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import type { PlanEntry } from '../chat/chat.svelte.ts';
	let { entries }: { entries: PlanEntry[] } = $props();
	const t = $derived(ui($lang).thread);
	const done = $derived(entries.filter((e) => e.status === 'completed').length);
</script>

<div class="plan">
	<div class="head"><Icon name="list" size={15} /> {t.planProgress(done, entries.length)}</div>
	<ul>
		{#each entries as entry, i (i)}
			<li class={entry.status}>
				<span class="box">{#if entry.status === 'completed'}<Icon name="check" size={12} />{/if}</span>
				{entry.content}
			</li>
		{/each}
	</ul>
</div>

<style>
	.plan {
		border: 1px solid var(--line);
		border-radius: 12px;
		padding: 12px 16px;
	}
	.head {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 13px;
		color: var(--muted);
		margin-bottom: 8px;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 6px;
		font-size: 14px;
	}
	li {
		display: flex;
		gap: 10px;
		align-items: flex-start;
		line-height: 1.5;
	}
	.box {
		flex: none;
		width: 16px;
		height: 16px;
		margin-top: 2px;
		border: 1.5px solid var(--faint);
		border-radius: 5px;
		display: grid;
		place-items: center;
	}
	li.in_progress .box {
		border-color: var(--accent);
		box-shadow: inset 0 0 0 3px var(--bg);
		background: var(--accent);
	}
	li.completed {
		color: var(--muted);
		text-decoration: line-through;
	}
	li.completed .box {
		border-color: var(--ok);
		background: var(--ok);
		color: #fff;
	}
</style>
