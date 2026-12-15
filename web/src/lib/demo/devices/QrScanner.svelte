<script lang="ts">
	// Scan the QR code `webacp link` shows on a computer that already has
	// webacp: the page reads the invitation itself (any app can, see
	// docs/PROTOCOL.md 2.2.1), with the camera or from a photo of it. The
	// invitation's format is the shared client's (clients/ts/invitation.ts);
	// reading the code is GenUI's detector (the browser's own, else jsQR with
	// its version-23 table corrected, with a pass for codes shown in a
	// terminal and a ladder of attempts for photos).
	import { onMount } from 'svelte';
	import { parseInvitation } from '../../../../../clients/ts/invitation.ts';
	import { type QrDetector, createQrDetector } from '../../../../../genui/src/scan/qr-detect.ts';
	import Icon from '../ui/Icon.svelte';
	let { onresult, onclose }: { onresult: (invite: string, relay?: string) => void; onclose: () => void } = $props();

	let video: HTMLVideoElement | undefined = $state();
	let problem = $state('');
	let stream: MediaStream | null = null;
	let frame = 0;
	let done = false;
	let photo: AbortController | undefined;

	let detect: Promise<QrDetector> | null = null;
	const detector = () =>
		(detect ??= createQrDetector().catch((error) => {
			detect = null;
			throw error;
		}));

	function found(text: string | null): boolean {
		if (!text || done) return false;
		const parsed = parseInvitation(text);
		if (!parsed) {
			problem = 'That QR code is not a webacp invitation.';
			return false;
		}
		stop();
		onresult(parsed.invite, parsed.relay);
		return true;
	}

	async function start() {
		try {
			stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
			// Permission can be granted after the scanner has already closed.
			if (done || !video) return releaseCamera();
			video.srcObject = stream;
			await video.play();
			if (done) return;
			const run = await detector();
			const tick = async () => {
				if (done || !video) return;
				if (video.readyState >= 2) {
					try {
						found(await run.detect(video, video.videoWidth, video.videoHeight));
					} catch {
						/* a frame that could not be read */
					}
				}
				if (!done) frame = requestAnimationFrame(tick);
			};
			void tick();
		} catch (error) {
			releaseCamera();
			if (done) return;
			problem = `The camera is not available (${error instanceof Error ? error.message : error}). Choose a photo of the QR code instead.`;
		}
	}

	async function fromPhoto(file: File | undefined) {
		if (!file || done) return;
		photo?.abort();
		photo = new AbortController();
		const { signal } = photo;
		let bitmap: ImageBitmap | undefined;
		try {
			bitmap = await createImageBitmap(file);
			if (signal.aborted) return;
			const run = await detector();
			if (signal.aborted) return;
			const text = await run.readPhoto(bitmap, { signal });
			if (!signal.aborted && !found(text)) problem ||= 'No QR code found in that picture.';
		} catch (error) {
			if (signal.aborted) return;
			problem = `Could not read that picture: ${error instanceof Error ? error.message : error}`;
		} finally {
			bitmap?.close();
		}
	}

	function releaseCamera() {
		cancelAnimationFrame(frame);
		stream?.getTracks().forEach((t) => t.stop());
		if (video && video.srcObject) video.srcObject = null;
		stream = null;
	}

	function stop() {
		done = true;
		photo?.abort();
		releaseCamera();
	}

	onMount(() => {
		void start();
		return stop;
	});
</script>

<div class="scanner" role="dialog" aria-modal="true" aria-label="Scan the QR code">
	<div class="top">
		<strong>Scan the QR code</strong>
		<button class="x" onclick={() => (stop(), onclose())} aria-label="Close"><Icon name="x" size={20} /></button>
	</div>
	<div class="view">
		<!-- svelte-ignore a11y_media_has_caption -->
		<video bind:this={video} playsinline muted></video>
		<div class="frame" aria-hidden="true"></div>
	</div>
	<p class="how">On the computer that already has webacp, run <code>webacp link</code> and point this camera at the code it shows.</p>
	{#if problem}<p class="problem">{problem}</p>{/if}
	<label class="photo">
		<Icon name="file" size={15} /> Choose a photo of it
		<input type="file" accept="image/*" hidden onchange={(e) => fromPhoto(e.currentTarget.files?.[0])} />
	</label>
</div>

<style>
	.scanner {
		position: fixed;
		inset: 0;
		z-index: 40;
		background: #0b0b0d;
		color: #fff;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 14px;
		padding: max(14px, env(safe-area-inset-top)) 18px max(18px, env(safe-area-inset-bottom));
	}
	.top {
		width: 100%;
		display: flex;
		justify-content: space-between;
		align-items: center;
	}
	.x {
		all: unset;
		cursor: pointer;
		display: grid;
		place-items: center;
		width: 40px;
		height: 40px;
		border-radius: 50%;
		background: rgba(255, 255, 255, 0.12);
	}
	.view {
		position: relative;
		width: min(100%, 460px);
		aspect-ratio: 1;
		border-radius: 18px;
		overflow: hidden;
		background: #000;
		margin-top: auto;
	}
	video {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.frame {
		position: absolute;
		inset: 14%;
		border: 3px solid rgba(255, 255, 255, 0.85);
		border-radius: 16px;
		box-shadow: 0 0 0 999px rgba(0, 0, 0, 0.35);
	}
	.how {
		max-width: 460px;
		text-align: center;
		font-size: 14px;
		color: rgba(255, 255, 255, 0.75);
		margin: 0;
	}
	.how code {
		color: #fff;
	}
	.problem {
		color: #ff9b9b;
		font-size: 13.5px;
		margin: 0;
		text-align: center;
		max-width: 460px;
	}
	.photo {
		margin-bottom: auto;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		cursor: pointer;
		font-size: 14px;
		padding: 9px 16px;
		border-radius: 999px;
		background: rgba(255, 255, 255, 0.12);
	}
</style>
