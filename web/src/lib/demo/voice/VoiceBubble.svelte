<script lang="ts">
	// A voice message the person sent: play it back.
	import Icon from '../ui/Icon.svelte';
	import { formatSeconds } from './voice.ts';
	let { url, seconds }: { url: string; seconds: number } = $props();
	let audio: HTMLAudioElement | undefined = $state();
	let playing = $state(false);
	let at = $state(0);
	// A recording from before a reload (its blob URL is gone): nothing to play.
	let lost = $state(false);
	const bars = Array.from({ length: 28 }, (_, i) => 30 + Math.round(60 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.45))));
</script>

<div class="voice-bubble">
	<button onclick={() => (playing ? audio?.pause() : audio?.play())} aria-label={playing ? 'Pause' : 'Play the voice message'} disabled={lost} title={lost ? 'The recording is not kept after a reload' : undefined}>
		<Icon name={playing ? 'pause' : 'play'} size={15} />
	</button>
	<div class="bars" aria-hidden="true">
		{#each bars as h, i (i)}<i style:height="{h}%" class:done={i / bars.length < at / Math.max(seconds, 0.1)}></i>{/each}
	</div>
	<span class="len">{lost ? 'not kept' : formatSeconds(playing ? at : seconds)}</span>
	<audio bind:this={audio} src={url} onplay={() => (playing = true)} onpause={() => (playing = false)} onended={() => ((playing = false), (at = 0))} ontimeupdate={(e) => (at = e.currentTarget.currentTime)} onerror={() => (lost = true)}></audio>
</div>

<style>
	.voice-bubble {
		display: flex;
		align-items: center;
		gap: 10px;
		background: var(--bubble);
		border-radius: 20px;
		padding: 8px 14px 8px 8px;
		min-width: 200px;
	}
	button:disabled {
		opacity: 0.35;
		cursor: default;
	}
	button {
		all: unset;
		cursor: pointer;
		width: 32px;
		height: 32px;
		border-radius: 50%;
		display: grid;
		place-items: center;
		background: var(--text);
		color: var(--bg);
		flex: none;
	}
	.bars {
		flex: 1;
		height: 26px;
		display: flex;
		align-items: center;
		gap: 2px;
	}
	.bars i {
		flex: 1;
		max-width: 3px;
		border-radius: 2px;
		background: var(--muted);
		opacity: 0.5;
	}
	.bars i.done {
		background: var(--text);
		opacity: 1;
	}
	.len {
		font-size: 12.5px;
		color: var(--muted);
		font-variant-numeric: tabular-nums;
	}
</style>
