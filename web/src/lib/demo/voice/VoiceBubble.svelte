<script lang="ts">
	// A voice message the person sent: play it back.
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import { formatSeconds } from './voice.ts';
	let { url, seconds }: { url: string; seconds: number } = $props();
	let audio: HTMLAudioElement | undefined = $state();
	let playing = $state(false);
	let at = $state(0);
	// A recording from before a reload (its blob URL is gone): nothing to play.
	let lost = $state(false);
	const t = $derived(ui($lang).voiceBubble);
	const FALLBACK_BARS = Array.from({ length: 28 }, (_, i) => 30 + Math.round(60 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.45))));
	let bars = $state<number[]>(FALLBACK_BARS);

	$effect(() => {
		let cancelled = false;
		lost = false;
		at = 0;
		if (!url || (!url.startsWith('blob:') && !url.startsWith('data:'))) {
			bars = FALLBACK_BARS;
			return;
		}
		fetch(url)
			.then((r) => r.arrayBuffer())
			.then((buf) => {
				if (cancelled || buf.byteLength < 44) return;
				const view = new DataView(buf);
				let pos = 12;
				let dataOffset = 44;
				let dataSize = buf.byteLength - 44;
				while (pos + 8 <= buf.byteLength) {
					const id = String.fromCharCode(view.getUint8(pos), view.getUint8(pos + 1), view.getUint8(pos + 2), view.getUint8(pos + 3));
					const len = view.getUint32(pos + 4, true);
					if (id === 'data') {
						dataOffset = pos + 8;
						dataSize = Math.min(len, buf.byteLength - dataOffset);
						break;
					}
					pos += 8 + len;
				}
				const sampleCount = Math.floor(dataSize / 2);
				if (sampleCount < 28) return;
				const pcm = new Int16Array(buf, dataOffset, sampleCount);
				const bins = new Array<number>(28);
				const step = Math.floor(sampleCount / 28);
				let maxRms = 0.01;
				for (let b = 0; b < 28; b++) {
					let sum = 0;
					const start = b * step;
					const end = b === 27 ? sampleCount : start + step;
					for (let j = start; j < end; j++) {
						const s = pcm[j] / 32768;
						sum += s * s;
					}
					const rms = Math.sqrt(sum / Math.max(1, end - start));
					bins[b] = rms;
					if (rms > maxRms) maxRms = rms;
				}
				if (!cancelled) {
					bars = bins.map((v) => Math.max(22, Math.min(100, Math.round(22 + (v / maxRms) * 78))));
				}
			})
			.catch(() => {
				if (!cancelled) bars = FALLBACK_BARS;
			});
		return () => {
			cancelled = true;
		};
	});

	function seek(event: MouseEvent) {
		if (lost || !audio) return;
		const el = event.currentTarget as HTMLElement;
		const rect = el.getBoundingClientRect();
		if (!rect.width) return;
		const frac = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
		const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : seconds;
		audio.currentTime = frac * dur;
		at = audio.currentTime;
	}
</script>

<div class="voice-bubble">
	<button onclick={() => (playing ? audio?.pause() : audio?.play())} aria-label={playing ? t.pause : t.play} disabled={lost} title={lost ? t.notKeptTitle : undefined}>
		<Icon name={playing ? 'pause' : 'play'} size={15} />
	</button>
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_interactive_supports_focus -->
	<div class="bars" class:seekable={!lost} role="slider" aria-label={t.seek} aria-valuemin={0} aria-valuemax={Math.round(seconds)} aria-valuenow={Math.round(at)} onclick={seek}>
		{#each bars as h, i (i)}<i style:height="{h}%" class:done={i / bars.length < at / Math.max(seconds, 0.1)}></i>{/each}
	</div>
	<span class="len">{lost ? t.notKept : formatSeconds(playing ? at : seconds)}</span>
	<audio bind:this={audio} src={url} onplay={() => (playing = true)} onpause={() => (playing = false)} onended={() => ((playing = false), (at = 0))} ontimeupdate={(e) => (at = e.currentTarget.currentTime)} onerror={() => (lost = true)}></audio>
</div>

<style>
	.voice-bubble {
		display: flex;
		align-items: center;
		gap: 10px;
		background: var(--bubble);
		border: 1px solid var(--line);
		border-radius: 20px;
		padding: 7px 14px 7px 7px;
		min-width: 210px;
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
		transition: transform 120ms ease, opacity 120ms ease;
	}
	button:not(:disabled):hover {
		opacity: 0.88;
		transform: scale(1.04);
	}
	.bars {
		flex: 1;
		height: 26px;
		display: flex;
		align-items: center;
		gap: 2px;
	}
	.bars.seekable {
		cursor: pointer;
	}
	.bars i {
		flex: 1;
		max-width: 3px;
		border-radius: 2px;
		background: var(--muted);
		opacity: 0.55;
		transition: opacity 80ms ease, background-color 80ms ease;
	}
	.bars i.done {
		background: var(--accent);
		opacity: 1;
	}
	.len {
		font-size: 12px;
		color: var(--muted);
		font-variant-numeric: tabular-nums;
	}
</style>
