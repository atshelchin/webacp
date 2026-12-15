<script lang="ts">
	// Scan the QR code `webacp link` shows on a computer that already has
	// webacp: the page reads the invitation itself (any app can, see
	// docs/PROTOCOL.md 2.2.1), with the camera or from a photo of it.
	import Icon from '../ui/Icon.svelte';
	let { onresult, onclose }: { onresult: (invite: string, relay?: string) => void; onclose: () => void } = $props();

	let video: HTMLVideoElement | undefined = $state();
	let problem = $state('');
	let stream: MediaStream | null = null;
	let frame = 0;
	let done = false;
	const canvas = document.createElement('canvas');

	/** The invitation in a scanned text: `webacp:join?invite=…&relay=…`, or a
	 * link with `#join=…` (from `webacp link --app`). */
	export function parseInvitation(text: string): { invite: string; relay?: string } | null {
		const trimmed = text.trim();
		let params: URLSearchParams | null = null;
		if (trimmed.startsWith('webacp:join?')) params = new URLSearchParams(trimmed.slice('webacp:join?'.length));
		else {
			try {
				const url = new URL(trimmed);
				params = new URLSearchParams(url.hash.slice(1) || url.search.slice(1));
				if (params.has('join')) params.set('invite', params.get('join')!);
			} catch {
				return null;
			}
		}
		const invite = params.get('invite');
		if (!invite || !/^[A-Za-z0-9_-]{16,64}$/.test(invite)) return null;
		const relay = params.get('relay') ?? undefined;
		return { invite, relay: relay && /^wss?:\/\//.test(relay) ? relay : undefined };
	}

	type Detect = (source: CanvasImageSource, width: number, height: number) => Promise<string | null>;
	let detect: Detect | null = null;

	async function detector(): Promise<Detect> {
		if (detect) return detect;
		const native = (window as any).BarcodeDetector;
		if (native && (await native.getSupportedFormats?.())?.includes('qr_code')) {
			const d = new native({ formats: ['qr_code'] });
			detect = async (source) => (await d.detect(source))[0]?.rawValue ?? null;
		} else {
			const jsQR = (await import('jsqr')).default;
			detect = async (source, width, height) => {
				const scale = Math.min(1, 800 / Math.max(width, height));
				canvas.width = Math.round(width * scale);
				canvas.height = Math.round(height * scale);
				const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
				ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
				const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
				return jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
			};
		}
		return detect;
	}

	function found(text: string | null): boolean {
		if (!text || done) return false;
		const parsed = parseInvitation(text);
		if (!parsed) {
			problem = 'That QR code is not a webacp invitation.';
			return false;
		}
		done = true;
		stop();
		onresult(parsed.invite, parsed.relay);
		return true;
	}

	async function start() {
		try {
			stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
			if (!video) return;
			video.srcObject = stream;
			await video.play();
			const run = await detector();
			let busy = false;
			const tick = async () => {
				if (done || !video) return;
				if (!busy && video.readyState >= 2) {
					busy = true;
					try {
						found(await run(video, video.videoWidth, video.videoHeight));
					} catch {
						/* a frame that could not be read */
					}
					busy = false;
				}
				frame = requestAnimationFrame(tick);
			};
			tick();
		} catch (error) {
			problem = `The camera is not available (${error instanceof Error ? error.message : error}). Choose a photo of the QR code instead.`;
		}
	}

	async function fromPhoto(file: File | undefined) {
		if (!file) return;
		try {
			const bitmap = await createImageBitmap(file);
			const text = await (await detector())(bitmap, bitmap.width, bitmap.height);
			if (!found(text)) problem ||= 'No QR code found in that picture.';
		} catch (error) {
			problem = `Could not read that picture: ${error instanceof Error ? error.message : error}`;
		}
	}

	function stop() {
		cancelAnimationFrame(frame);
		stream?.getTracks().forEach((t) => t.stop());
		stream = null;
	}

	$effect(() => {
		start();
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
