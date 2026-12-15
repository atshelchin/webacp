<script lang="ts">
	// An agent message: Markdown, with the figures it placed and the rich
	// blocks it wrote (charts, graphs, diagrams) drawn where they stand.
	// Parts are keyed by position, so a finished figure is not redrawn while
	// the rest of the message streams in.
	import Markdown from './Markdown.svelte';
	import GraphCard from './GraphCard.svelte';
	import ChartCard from './ChartCard.svelte';
	import MermaidBlock from './MermaidBlock.svelte';
	import WidgetFrame from './WidgetFrame.svelte';
	import { splitMessage } from './blocks.ts';
	import { PerFrame } from './frame.svelte.ts';
	import type { Chat } from '../chat/chat.svelte.ts';
	let { text, chat }: { text: string; chat: Chat } = $props();
	// While it streams, the message is cut and drawn once a frame, not once a chunk.
	const shown = new PerFrame(() => text);
	const parts = $derived(splitMessage(shown.current));
</script>

{#each parts as part, k (k)}
	{#if part.kind === 'markdown'}
		<Markdown text={part.text} {chat} />
	{:else if part.kind === 'figure'}
		{@const fig = chat.figure(part.id)}
		{#if fig?.kind === 'graph'}<div class="figure"><GraphCard spec={fig.spec} /></div>
		{:else if fig?.kind === 'chart'}<div class="figure"><ChartCard spec={fig.spec} /></div>
		{:else if fig?.kind === 'widget'}<div class="figure"><WidgetFrame title={fig.title} html={fig.html} onreply={(t) => chat.sendFromWidget(fig.title, t)} /></div>{/if}
	{:else if part.kind === 'graph'}
		<div class="figure">{#key part.source}<GraphCard spec={part.spec} />{/key}</div>
	{:else if part.kind === 'chart'}
		<div class="figure"><ChartCard spec={part.spec} /></div>
	{:else if part.kind === 'mermaid'}
		<div class="figure"><MermaidBlock source={part.source} /></div>
	{:else if part.kind === 'pending'}
		<div class="figure pending" class:broken={part.broken}>
			{#if part.broken}This {part.lang} could not be read (the JSON is not valid).{:else}<span class="dots"><i></i><i></i><i></i></span> Drawing the {part.lang === 'mermaid' ? 'diagram' : part.lang}…{/if}
		</div>
	{/if}
{/each}

<style>
	.figure {
		margin: 18px 0;
	}
	.pending {
		border: 1px dashed var(--line);
		border-radius: 16px;
		min-height: 64px;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 10px;
		color: var(--muted);
		font-size: 13px;
	}
	.pending.broken {
		color: var(--bad);
	}
	.dots {
		display: inline-flex;
		gap: 4px;
	}
	.dots i {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--muted);
		animation: blink 1.2s infinite ease-in-out;
	}
	.dots i:nth-child(2) {
		animation-delay: 0.15s;
	}
	.dots i:nth-child(3) {
		animation-delay: 0.3s;
	}
	@keyframes blink {
		0%,
		80%,
		100% {
			opacity: 0.25;
		}
		40% {
			opacity: 1;
		}
	}
</style>
