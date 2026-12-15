<script lang="ts">
	import Icon from '../ui/Icon.svelte';
	import Markdown from '../render/Markdown.svelte';
	let { text, started, ended }: { text: string; started: number; ended?: number } = $props();
	let open = $state(false);
	let now = $state(Date.now());
	$effect(() => {
		if (ended) return;
		const timer = setInterval(() => (now = Date.now()), 500);
		return () => clearInterval(timer);
	});
	const seconds = $derived(Math.max(1, Math.round(((ended ?? now) - started) / 1000)));
</script>

<div class="thought">
	<button class="toggle" onclick={() => (open = !open)} aria-expanded={open}>
		<span class:live={!ended}>{ended ? `Thought for ${seconds}s` : 'Thinking…'}</span>
		<Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
	</button>
	{#if open}<div class="body"><Markdown {text} /></div>{/if}
</div>

<style>
	.toggle {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--muted);
		font-size: 14px;
	}
	.toggle:hover {
		color: var(--text);
	}
	.live {
		background: linear-gradient(90deg, var(--muted) 30%, var(--text) 50%, var(--muted) 70%);
		background-size: 200% 100%;
		-webkit-background-clip: text;
		background-clip: text;
		color: transparent;
		animation: shimmer 1.6s linear infinite;
	}
	@keyframes shimmer {
		from {
			background-position: 100% 0;
		}
		to {
			background-position: -100% 0;
		}
	}
	.body {
		margin-top: 8px;
		padding-left: 12px;
		border-left: 2px solid var(--line);
		color: var(--muted);
		font-size: 14px;
	}
</style>
