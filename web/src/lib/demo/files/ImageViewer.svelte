<script lang="ts">
	// An image of the conversation, full screen: fit to the screen, then zoom
	// (wheel, pinch, double click or tap, buttons) and pan (drag). Esc, the
	// backdrop or × close it.
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	let { src, alt = '', onclose }: { src: string; alt?: string; onclose: () => void } = $props();
	const t = $derived(ui($lang).imageViewer);

	let scale = $state(1);
	let x = $state(0);
	let y = $state(0);
	let rotation = $state(0);
	let copied = $state(false);
	let stage: HTMLDivElement | undefined = $state();
	let imgEl: HTMLImageElement | undefined = $state();
	const MIN = 1;
	const MAX = 8;

	function fit() {
		scale = 1;
		x = 0;
		y = 0;
		rotation = 0;
	}
	function rotate() {
		rotation = (rotation + 90) % 360;
	}
	async function copyImage() {
		if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return;
		try {
			let blob: Blob | null = null;
			if (imgEl && imgEl.naturalWidth > 0) {
				const canvas = document.createElement('canvas');
				canvas.width = imgEl.naturalWidth;
				canvas.height = imgEl.naturalHeight;
				const ctx = canvas.getContext('2d');
				if (ctx) {
					ctx.drawImage(imgEl, 0, 0);
					blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
				}
			}
			if (!blob) {
				const res = await fetch(src);
				const fetched = await res.blob();
				if (fetched.type === 'image/png') blob = fetched;
			}
			if (!blob) return;
			await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// clipboard or cross-origin image blocked: download remains available
		}
	}

	const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
	/** Zoom to `next`, keeping the point (cx, cy) of the stage where it is. */
	function zoomAt(next: number, cx: number, cy: number) {
		next = clamp(next, MIN, MAX);
		const box = stage!.getBoundingClientRect();
		const px = cx - box.left - box.width / 2;
		const py = cy - box.top - box.height / 2;
		x = px - ((px - x) * next) / scale;
		y = py - ((py - y) * next) / scale;
		scale = next;
		if (scale === 1) x = y = 0;
	}
	function zoomCenter(factor: number) {
		const box = stage!.getBoundingClientRect();
		zoomAt(scale * factor, box.left + box.width / 2, box.top + box.height / 2);
	}

	function onWheel(e: WheelEvent) {
		e.preventDefault();
		zoomAt(scale * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
	}

	// Drag to pan; two fingers to pinch.
	const pointers = new Map<number, { x: number; y: number }>();
	let pinch: { dist: number; scale: number } | null = null;
	let moved = false;
	let lastTap = 0;
	function onDown(e: PointerEvent) {
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		moved = false;
		if (pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale };
		}
	}
	function onMove(e: PointerEvent) {
		const prev = pointers.get(e.pointerId);
		if (!prev) return;
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pinch && pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			zoomAt((pinch.scale * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.dist, (a.x + b.x) / 2, (a.y + b.y) / 2);
			moved = true;
		} else if (scale > 1) {
			x += e.clientX - prev.x;
			y += e.clientY - prev.y;
			moved = moved || Math.abs(e.clientX - prev.x) + Math.abs(e.clientY - prev.y) > 2;
		}
	}
	function onUp(e: PointerEvent) {
		pointers.delete(e.pointerId);
		if (pointers.size < 2) pinch = null;
		if (moved || pointers.size) return;
		// A double tap or click: zoom in there, or back to fit.
		const now = Date.now();
		if (now - lastTap < 300) {
			zoomAt(scale > 1 ? 1 : 2.5, e.clientX, e.clientY);
			lastTap = 0;
		} else lastTap = now;
	}

	$effect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				onclose();
			} else if (e.key === '+' || e.key === '=') {
				e.preventDefault();
				e.stopPropagation();
				zoomCenter(1.4);
			} else if (e.key === '-') {
				e.preventDefault();
				e.stopPropagation();
				zoomCenter(1 / 1.4);
			} else if (e.key === '0') {
				e.preventDefault();
				e.stopPropagation();
				fit();
			} else if ((e.key === 'r' || e.key === 'R') && !e.metaKey && !e.ctrlKey && !e.altKey) {
				e.preventDefault();
				e.stopPropagation();
				rotate();
			}
		};
		window.addEventListener('keydown', onKey, true);
		document.documentElement.style.overflow = 'hidden';
		return () => {
			window.removeEventListener('keydown', onKey, true);
			document.documentElement.style.overflow = '';
		};
	});
</script>

<div class="viewer" role="dialog" aria-modal="true" aria-label={alt || t.dialogLabel}>
	<div class="tools">
		<button type="button" onclick={() => zoomCenter(1 / 1.4)} disabled={scale <= MIN} aria-label={t.zoomOut} title="{t.zoomOut} (−)">−</button>
		<span class="pct">{Math.round(scale * 100)}%</span>
		<button type="button" onclick={() => zoomCenter(1.4)} disabled={scale >= MAX} aria-label={t.zoomIn} title="{t.zoomIn} (+)">+</button>
		<button type="button" onclick={fit} aria-label={t.fit} title="{t.fit} (0)"><Icon name="expand" size={15} /></button>
		<button type="button" onclick={rotate} aria-label={t.rotate} title="{t.rotate} (R)"><Icon name="reload" size={15} /></button>
		<button type="button" onclick={() => void copyImage()} aria-label={copied ? t.copiedImage : t.copyImage} title={copied ? t.copiedImage : t.copyImage}><Icon name={copied ? 'check' : 'copy'} size={15} /></button>
		<a href={src} download={alt || 'image'} target="_blank" rel="noreferrer" aria-label={t.download} title={t.download}><Icon name="arrow-down" size={16} /></a>
		<button type="button" onclick={onclose} aria-label={t.close} title="{t.close} (Esc)"><Icon name="x" size={18} /></button>
	</div>
	<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
	<div
		class="stage"
		bind:this={stage}
		onwheel={onWheel}
		onpointerdown={onDown}
		onpointermove={onMove}
		onpointerup={onUp}
		onpointercancel={onUp}
		onclick={(e) => e.target === e.currentTarget && scale === 1 && onclose()}
		class:zoomed={scale > 1}
	>
		<img bind:this={imgEl} {src} {alt} draggable="false" style:transform="translate({x}px, {y}px) scale({scale}) rotate({rotation}deg)" />
	</div>
	{#if alt}<div class="caption">{alt}</div>{/if}
</div>

<style>
	.viewer {
		position: fixed;
		inset: 0;
		z-index: 50;
		background: rgb(8 9 12 / 0.92);
		display: flex;
		flex-direction: column;
		animation: fade 0.15s ease-out;
		padding-top: env(safe-area-inset-top);
		padding-bottom: env(safe-area-inset-bottom);
	}
	@keyframes fade {
		from {
			opacity: 0;
		}
	}
	.tools {
		display: flex;
		justify-content: flex-end;
		align-items: center;
		gap: 4px;
		padding: 10px 12px;
		color: #fff;
		flex: none;
	}
	.tools button,
	.tools a {
		all: unset;
		cursor: pointer;
		width: 38px;
		height: 38px;
		border-radius: 10px;
		display: grid;
		place-items: center;
		font-size: 20px;
		color: #fff;
	}
	.tools button:hover,
	.tools a:hover {
		background: rgb(255 255 255 / 0.12);
	}
	.tools button:disabled {
		opacity: 0.35;
		cursor: default;
	}
	.pct {
		min-width: 48px;
		text-align: center;
		font-size: 13px;
		font-variant-numeric: tabular-nums;
		color: rgb(255 255 255 / 0.75);
	}
	.stage {
		flex: 1;
		min-height: 0;
		display: grid;
		place-items: center;
		overflow: hidden;
		touch-action: none;
		cursor: zoom-in;
		user-select: none;
	}
	.stage.zoomed {
		cursor: grab;
	}
	.stage.zoomed:active {
		cursor: grabbing;
	}
	img {
		max-width: calc(100vw - 32px);
		max-height: calc(100dvh - 120px);
		object-fit: contain;
		transform-origin: center;
		transition: transform 0.06s linear;
		border-radius: 4px;
		box-shadow: 0 20px 60px rgb(0 0 0 / 0.5);
		pointer-events: none;
	}
	.caption {
		text-align: center;
		color: rgb(255 255 255 / 0.7);
		font-size: 13px;
		padding: 8px 16px 14px;
	}
</style>
