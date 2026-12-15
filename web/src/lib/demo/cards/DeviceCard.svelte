<script lang="ts">
	import Icon from '../ui/Icon.svelte';
	import type { DeviceAction, ToolResult } from '../tools/tools.ts';
	let {
		request,
		outcome,
		agent,
		onfinish
	}: { request: DeviceAction; outcome?: string; agent: string; onfinish: (outcome: string, result: ToolResult) => void } = $props();

	const MAX_SIDE = 1280;
	const MAX_TEXT = 100_000;
	let video: HTMLVideoElement | undefined = $state();
	let stream: MediaStream | null = $state(null);
	let pending = $state<symbol>();
	let picked: FileList | null = $state(null);
	let error = $state('');

	const refuse = (why: string) => onfinish(why, { content: [{ type: 'text', text: `The person declined: ${why}.` }], isError: true });

	const stop = (camera: MediaStream) => camera.getTracks().forEach((track) => track.stop());
	function releaseCamera() {
		pending = undefined;
		if (stream) stop(stream);
		stream = null;
	}

	$effect(() => {
		// A declined or remotely cancelled card stays in the transcript.
		if (!outcome && request.action === 'camera') return releaseCamera;
	});

	async function startCamera() {
		if (request.action !== 'camera' || outcome || pending || stream) return;
		const attempt = Symbol();
		pending = attempt;
		error = '';
		try {
			const camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: request.facing ?? 'user' }, audio: false });
			if (pending !== attempt) return stop(camera);
			stream = camera;
		} catch (e: any) {
			if (pending === attempt) error = `Camera unavailable: ${e?.message ?? e}`;
		} finally {
			if (pending === attempt) pending = undefined;
		}
	}

	function shrink(source: CanvasImageSource, width: number, height: number): string {
		const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
		const canvas = document.createElement('canvas');
		canvas.width = Math.round(width * scale);
		canvas.height = Math.round(height * scale);
		canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height);
		return canvas.toDataURL('image/jpeg', 0.85);
	}

	const imageContent = (dataUrl: string) => ({ type: 'image', mimeType: 'image/jpeg', data: dataUrl.split(',')[1] });

	function capture() {
		if (!video) return;
		const dataUrl = shrink(video, video.videoWidth, video.videoHeight);
		releaseCamera();
		onfinish('Photo sent', { content: [imageContent(dataUrl), { type: 'text', text: 'A photo the person just took.' }] });
	}

	async function sendFiles() {
		if (!picked?.length) return;
		const content: any[] = [];
		for (const file of picked) {
			if (file.type.startsWith('image/')) {
				const bitmap = await createImageBitmap(file);
				content.push({ type: 'text', text: `Image ${file.name} (${file.type}, ${file.size} bytes):` }, imageContent(shrink(bitmap, bitmap.width, bitmap.height)));
			} else if (/^text\/|json|xml|csv|javascript|typescript|yaml|markdown/.test(file.type) || /\.(txt|md|csv|json|ts|js|py|rs|go|html|css|yml|yaml|xml|toml|log)$/i.test(file.name)) {
				const body = await file.text();
				const cut = body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT)}\n[cut to ${MAX_TEXT} of ${body.length} characters]` : body;
				content.push({ type: 'text', text: `File ${file.name}:\n\n${cut}` });
			} else {
				content.push({ type: 'text', text: `File ${file.name}: ${file.type || 'unknown type'}, ${file.size} bytes (not readable as text or image).` });
			}
		}
		onfinish(`${picked.length} file${picked.length > 1 ? 's' : ''} sent`, { content });
	}

	function openLink() {
		if (request.action !== 'open_url') return;
		window.open(request.url, '_blank', 'noopener,noreferrer');
		onfinish('Opened', { content: [{ type: 'text', text: 'The person opened the link.' }] });
	}

	const titles = { camera: 'wants to take a photo', files: 'asks you to choose files', open_url: 'wants to open a link' };
</script>

<div class="device" class:done={!!outcome}>
	<div class="head"><Icon name={request.action === 'open_url' ? 'globe' : request.action === 'files' ? 'file' : 'computer'} size={15} /> {agent} {titles[request.action]}</div>

	{#if outcome}
		<p class="outcome">{outcome}</p>
	{:else if request.action === 'camera'}
		{#if stream}
			<!-- svelte-ignore a11y_media_has_caption -->
			<video bind:this={video} srcobject={stream} autoplay playsinline muted></video>
			<div class="actions">
				<button class="secondary" onclick={() => refuse('cancelled the photo')}>Cancel</button>
				<button onclick={capture}>Take photo</button>
			</div>
		{:else}
			<p>Nothing is captured until you press the shutter. The photo goes to the agent on your computer.</p>
			{#if error}<p class="error">{error}</p>{/if}
			<div class="actions">
				<button class="secondary" onclick={() => refuse('did not turn the camera on')}>Not now</button>
				<button onclick={startCamera} disabled={!!pending}>Turn on the camera</button>
			</div>
		{/if}
	{:else if request.action === 'files'}
		<input type="file" accept={request.accept} multiple={request.multiple} onchange={(e) => (picked = e.currentTarget.files)} />
		<div class="actions">
			<button class="secondary" onclick={() => refuse('did not choose files')}>Not now</button>
			<button onclick={sendFiles} disabled={!picked?.length}>Send to the agent</button>
		</div>
	{:else if request.action === 'open_url'}
		<p class="url">{request.url}</p>
		<div class="actions">
			<button class="secondary" onclick={() => refuse('did not open the link')}>Don't open</button>
			<button onclick={openLink}>Open in a new tab</button>
		</div>
	{/if}
</div>

<style>
	.device {
		border: 1px solid var(--accent-line);
		background: var(--accent-soft);
		border-radius: 14px;
		padding: 14px 16px;
		display: grid;
		gap: 10px;
	}
	.device.done {
		background: var(--bg);
		border-color: var(--line);
	}
	.head {
		display: flex;
		align-items: center;
		gap: 6px;
		font-weight: 600;
		font-size: 14.5px;
	}
	p {
		margin: 0;
		font-size: 14px;
		color: var(--muted);
	}
	.outcome {
		color: var(--text);
	}
	.error {
		color: var(--bad);
	}
	.url {
		font-family: var(--mono);
		font-size: 13px;
		color: var(--text);
		overflow-wrap: anywhere;
	}
	video {
		width: 100%;
		max-height: 360px;
		border-radius: 10px;
		background: #000;
	}
	.actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}
	.actions button {
		border-radius: 999px;
		padding: 7px 16px;
	}
</style>
