<script lang="ts">
	import './requests.css';
	import { untrack } from 'svelte';
	import { lang, ui } from '#lib/i18n.ts';
	import { cutText, jpeg } from '../../../../../clients/ts/attachments.ts';
	import { formatSize, inferAttachmentMime, isText, MAX_BINARY_BYTES } from '../files/files.ts';
	import Icon from '../ui/Icon.svelte';
	import type { DeviceAction, ToolResult } from '../tools/tools.ts';
	let {
		request,
		outcome,
		agent,
		uploadFile,
		onfinish
	}: {
		request: DeviceAction;
		outcome?: string;
		agent: string;
		uploadFile?: (file: File) => Promise<{ path: string; mime: string; size: number } | null>;
		onfinish: (outcome: string, result: ToolResult) => void;
	} = $props();

	const MAX_SIDE = 1280;
	const MAX_TEXT = 100_000;
	let video: HTMLVideoElement | undefined = $state();
	let stream: MediaStream | null = $state(null);
	let pending = $state<symbol>();
	let facing = $state<'user' | 'environment'>(untrack(() => (request.action === 'camera' && request.facing === 'environment' ? 'environment' : 'user')));
	let picked: FileList | null = $state(null);
	let fileInput: HTMLInputElement | undefined = $state();
	let draggingFiles = $state(false);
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

	async function startCamera(nextFacing?: 'user' | 'environment') {
		if (request.action !== 'camera' || outcome || pending) return;
		if (nextFacing) {
			facing = nextFacing;
			releaseCamera();
		} else if (stream) {
			return;
		}
		const attempt = Symbol();
		pending = attempt;
		error = '';
		try {
			const camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing }, audio: false });
			if (pending !== attempt) return stop(camera);
			stream = camera;
		} catch (e: any) {
			if (pending === attempt) error = t.cameraUnavailable(e?.message ?? String(e));
		} finally {
			if (pending === attempt) pending = undefined;
		}
	}

	function shrink(source: CanvasImageSource, width: number, height: number): string {
		return jpeg(source, width, height, MAX_SIDE, 0.85);
	}

	const imageContent = (dataUrl: string) => ({ type: 'image', mimeType: 'image/jpeg', data: dataUrl.split(',')[1] });

	function capture() {
		if (!video) return;
		const dataUrl = shrink(video, video.videoWidth, video.videoHeight);
		releaseCamera();
		onfinish(t.photoSent, { content: [imageContent(dataUrl), { type: 'text', text: 'A photo the person just took.' }] });
	}

	async function sendFiles() {
		if (!picked?.length) return;
		const content: any[] = [];
		for (const file of picked) {
			if (file.type.startsWith('image/')) {
				const bitmap = await createImageBitmap(file);
				content.push({ type: 'text', text: `Image ${file.name} (${file.type}, ${file.size} bytes):` }, imageContent(shrink(bitmap, bitmap.width, bitmap.height)));
			} else if (isText({ type: file.type, name: file.name })) {
				const cut = cutText(await file.text(), MAX_TEXT);
				content.push({ type: 'text', text: `File ${file.name}:\n\n${cut}` });
			} else {
				const mime = inferAttachmentMime(file.name, file.type);
				const saved = uploadFile && file.size <= MAX_BINARY_BYTES ? await uploadFile(file) : null;
				if (saved?.path) {
					content.push({ type: 'text', text: `File ${file.name} (${saved.mime || mime}, ${saved.size} bytes), saved on this computer at ${saved.path}` });
				} else {
					content.push({ type: 'text', text: `File ${file.name}: ${mime || 'unknown type'}, ${file.size} bytes (not readable as text or image).` });
				}
			}
		}
		onfinish(t.filesSent(picked.length), { content });
	}

	function openLink() {
		if (request.action !== 'open_url') return;
		window.open(request.url, '_blank', 'noopener,noreferrer');
		onfinish(t.opened, { content: [{ type: 'text', text: 'The person opened the link.' }] });
	}

	const t = $derived(ui($lang).cards);
	const titles = $derived({ camera: t.cameraTitle, files: t.filesTitle, open_url: t.openUrlTitle });
</script>

<div class="device demo-question" class:done={!!outcome}>
	<div class="head"><Icon name={request.action === 'open_url' ? 'globe' : request.action === 'files' ? 'file' : 'computer'} size={15} /> {agent} {titles[request.action]}</div>

	{#if outcome}
		<p class="outcome">{outcome}</p>
	{:else if request.action === 'camera'}
		{#if stream}
			<!-- svelte-ignore a11y_media_has_caption -->
			<video bind:this={video} srcobject={stream} autoplay playsinline muted></video>
			<div class="actions">
				<button type="button" class="secondary" onclick={() => refuse(t.cancelledPhoto)}>{t.cancel}</button>
				<button type="button" class="secondary flip-btn" onclick={() => void startCamera(facing === 'user' ? 'environment' : 'user')} disabled={!!pending} aria-label={t.flipCamera} title={t.flipCamera}>
					<Icon name="switch-camera" size={15} />
				</button>
				<button type="button" onclick={capture}>{t.takePhoto}</button>
			</div>
		{:else}
			<p>{t.cameraNote}</p>
			{#if error}<p class="error">{error}</p>{/if}
			<div class="actions">
				<button type="button" class="secondary" onclick={() => refuse(t.cameraNotTurnedOn)}>{t.notNow}</button>
				<button type="button" onclick={() => void startCamera()} disabled={!!pending}>{t.turnOnCamera}</button>
			</div>
		{/if}
	{:else if request.action === 'files'}
		<input bind:this={fileInput} class="sr-file" type="file" accept={request.accept} multiple={request.multiple} onchange={(e) => (picked = e.currentTarget.files)} />
		<button
			type="button"
			class="file-drop"
			class:dragging={draggingFiles}
			onclick={() => fileInput?.click()}
			ondragenter={(e) => { e.preventDefault(); draggingFiles = true; }}
			ondragover={(e) => { e.preventDefault(); draggingFiles = true; }}
			ondragleave={() => (draggingFiles = false)}
			ondrop={(e) => {
				e.preventDefault();
				draggingFiles = false;
				if (e.dataTransfer?.files.length) picked = e.dataTransfer.files;
			}}
		>
			<Icon name="paperclip" size={15} />
			<span>{t.chooseFilesBtn}</span>
		</button>
		{#if picked?.length}
			<ul class="picked-list">
				{#each [...picked] as f, i (i)}
					<li><span class="demo-truncate">{f.name}</span><small>{formatSize(f.size)}</small></li>
				{/each}
			</ul>
		{/if}
		<div class="actions">
			<button type="button" class="secondary" onclick={() => refuse(t.noFilesChosen)}>{t.notNow}</button>
			<button type="button" onclick={sendFiles} disabled={!picked?.length}>{t.sendToAgent}</button>
		</div>
	{:else if request.action === 'open_url'}
		<p class="url">{request.url}</p>
		<div class="actions">
			<button type="button" class="secondary" onclick={() => refuse(t.didNotOpenLink)}>{t.dontOpen}</button>
			<button type="button" onclick={openLink}>{t.openInNewTab}</button>
		</div>
	{/if}
</div>

<style>
	.device {
		display: grid;
		gap: 10px;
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
	.flip-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 6px 10px;
	}
	.sr-file {
		position: absolute;
		width: 1px;
		height: 1px;
		opacity: 0;
		pointer-events: none;
	}
	.file-drop {
		all: unset;
		cursor: pointer;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		padding: 12px 14px;
		border: 1px dashed var(--line-strong);
		border-radius: 10px;
		background: var(--bg);
		font-size: 13.5px;
		color: var(--muted);
		transition: border-color 140ms ease, background 140ms ease, color 140ms ease;
	}
	.file-drop:hover,
	.file-drop.dragging {
		border-color: var(--accent);
		background: var(--accent-soft);
		color: var(--text);
	}
	.picked-list {
		margin: 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 4px;
		font-size: 12.5px;
	}
	.picked-list li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 4px 8px;
		border-radius: 6px;
		background: var(--bg);
		border: 1px solid var(--line);
	}
	.picked-list small {
		color: var(--muted);
		font-variant-numeric: tabular-nums;
		flex: none;
	}
</style>
