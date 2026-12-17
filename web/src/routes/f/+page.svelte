<script lang="ts">
	// webacp.dev/f/: one file on one of the person's computers (webacp DESIGN.md §17). Pictures, audio and video
	// (seekable), PDFs and text are shown here; web pages and SVG on preview.webacp.dev, script-free (PreviewFrame),
	// or as their source; anything else is offered as a download. The link names a computer
	// and a path; this browser reaches the computer with its own pairing or wallet sign-in, or, inside the demo,
	// through the demo's connection. Nothing in a file runs on this site (link.ts, service-worker.ts).
	import { onMount } from 'svelte';
	import { lang, ui } from '#lib/i18n.ts';
	import { formatSize, officeDocumentKind, type ExtractedDoc } from '#lib/demo/files/files.ts';
	import { fileLink, kindOf, parseLink, PART, PUBLIC_RELAY, Served, servedType, useWorker, type FileLink, type Kind, type Reader } from '#lib/files/link.ts';
	import { open, reach, signInHere } from '#lib/files/connect.ts';
	import PreviewFrame from '#lib/files/PreviewFrame.svelte';
	import { loadPairing } from '#lib/pairing.ts';

	type Meta = { name: string; size: number; mime: string; modified: number };
	let link = $state<(FileLink & { embed: boolean }) | null>(null);
	let phase = $state<'loading' | 'signin' | 'shown' | 'error'>('loading');
	let note = $state('');
	let error = $state('');
	let meta = $state<Meta | null>(null);
	let kind = $state<Kind>('other');
	let raw = $state('');
	let download = $state('');
	let text = $state('');
	let extracted = $state<ExtractedDoc | null>(null);
	let cut = $state(false);
	let copied = $state(false);
	let signedIn = $state(false);
	let source = $state(false);
	let reader: Reader | null = null;
	let closeOpened: (() => void) | null = null;
	let shownReader = $state<Reader | null>(null);
	const served = new Served(() => reader);
	const fallbackRelay = localStorage.getItem('webacp.relay') ?? (import.meta.env.DEV ? 'ws://127.0.0.1:8787' : PUBLIC_RELAY);
	const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
	const t = $derived(ui($lang).viewer);

	/** The demo's connection, when this viewer is inside the demo and the demo is on the same computer. */
	function parentReader(device: string): Reader | null {
		try {
			const r = window.parent !== window ? ((window.parent as any).webacpFiles as Reader | undefined) : undefined;
			return r && r.device === device ? r : null;
		} catch {
			return null;
		}
	}

	async function load() {
		link = parseLink(location.hash, fallbackRelay);
		if (!link) {
			phase = 'error';
			error = t.badLink;
			return;
		}
		// A link may name another relay than this browser's; only one this browser already uses (paired or signed
		// in there): a stranger's relay would be handed the sign-in.
		if (link.relay !== fallbackRelay && !(await loadPairing(link.relay))) {
			phase = 'error';
			error = t.otherRelay(link.relay);
			return;
		}
		phase = 'loading';
		error = '';
		note = t.connecting;
		const worker = useWorker(import.meta.env.DEV);
		try {
			reader = parentReader(link.device);
			if (!reader) {
				const found = await reach(link.relay, link.device);
				if (found.state === 'unknown') {
					signedIn = found.signedIn;
					phase = 'signin';
					return;
				}
				const opened = await open(link.relay, found, {
					onWaiting: (why) => (note = why),
					onClosed: (why) => {
						if (phase === 'shown' && kind !== 'text') error = why;
					}
				});
				closeOpened?.();
				closeOpened = opened.close;
				reader = opened.reader;
			}
			note = t.reading;
			const first = await reader.read(link.path, 0, 0);
			meta = { name: first.name, size: first.size, mime: first.mime, modified: first.modified };
			kind = kindOf(first.mime);
			document.title = `${first.name} · webacp`;
			extracted = null;
			const viaWorker = await worker;
			if (kind === 'text' || kind === 'page') {
				const part = await reader.read(link.path, 0, PART);
				text = new TextDecoder().decode(part.bytes);
				cut = first.size > part.bytes.length;
			} else if (kind === 'other' && officeDocumentKind(first.mime, first.name) !== null && reader.extract) {
				extracted = await reader.extract(link.path).catch(() => null);
			}
			if (viaWorker) {
				raw = served.url(link.path, first.name);
				download = served.url(link.path, first.name, true);
			} else if (kind !== 'text' && kind !== 'page' && first.size <= 64 * PART) {
				// No service worker here (some private windows): the whole file, then shown from memory.
				const parts: Uint8Array[] = [];
				for (let at = 0; at < first.size; ) {
					const part = await reader.read(link.path, at, PART);
					if (!part.bytes.length) break;
					parts.push(part.bytes);
					at += part.bytes.length;
					note = t.readingPct(Math.round((100 * at) / first.size));
				}
				raw = download = URL.createObjectURL(new Blob(parts as BlobPart[], { type: servedType(first.mime) }));
			} else if (kind !== 'text' && kind !== 'page') {
				kind = 'other';
				error = t.noSw;
			}
			shownReader = reader;
			phase = 'shown';
		} catch (e) {
			phase = 'error';
			error = message(e);
		}
	}

	async function signIn() {
		error = '';
		try {
			await signInHere(link!.relay);
			await load();
		} catch (e) {
			error = message(e);
		}
	}

	async function copyLink() {
		if (!link) return;
		await navigator.clipboard.writeText(location.origin + fileLink(link)).catch(() => {});
		copied = true;
		setTimeout(() => (copied = false), 1500);
	}

	const fileName = $derived(meta?.name ?? link?.path.split(/[\\/]/).pop() ?? 'File');

	onMount(() => {
		load();
		const again = () => location.reload();
		addEventListener('hashchange', again);
		return () => {
			removeEventListener('hashchange', again);
			if (raw.startsWith('blob:')) URL.revokeObjectURL(raw);
			closeOpened?.();
		};
	});
</script>

<div class="viewer" class:embed={link?.embed}>
	{#if link}<header>
		<strong title={link?.path}>{fileName}</strong>
		{#if meta}<span class="meta">{formatSize(meta.size)}{meta.modified ? ` · ${new Date(meta.modified).toLocaleString()}` : ''}</span>{/if}
		<span class="spacer"></span>
		{#if phase === 'shown' && kind === 'page'}<button class="link" onclick={() => (source = !source)}>{source ? t.showPage : t.showSource}</button>{/if}
		{#if phase === 'shown' && kind === 'pdf' && raw}<a class="link" href={raw} target="_blank" rel="noopener">{t.openFull}</a>{/if}
		{#if phase === 'shown' && download}<a class="button" href={download} download={fileName}>{t.download}</a>{/if}
		{#if link}<button class="link" onclick={copyLink}>{copied ? t.copied : t.copyLink}</button>{/if}
		{#if link?.embed}<a class="link" href={fileLink(link)} target="_blank" rel="noopener">{t.openTab}</a>{/if}
	</header>{/if}

	<main>
		{#if phase === 'loading'}
			<p class="hint">{note}</p>
		{:else if phase === 'signin'}
			<div class="panel">
				<p class="title">{t.signInTitle}</p>
				<p class="hint">{t.signInHintBefore}<a href="/app">{t.signInApp}</a>{t.signInHintAfter}</p>
				<button onclick={signIn}>{signedIn ? t.signInAgainBtn : t.signInBtn}</button>
			</div>
		{:else if phase === 'error'}
			<div class="panel problem" role="alert">
				<svg class="problem-icon" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M9.5 13.5l5 5M14.5 13.5l-5 5" /></svg>
				<p class="title">{link ? t.cantOpenTitle : t.noFileTitle}</p>
				<p class="hint">{error}</p>
				<div class="problem-actions">
					{#if link}<button class="secondary" onclick={() => void load()}>{t.retry}</button>{/if}
					{#if !link?.embed}<a class="button" href="/app">{t.openApp}</a>{/if}
				</div>
			</div>
		{:else if kind === 'image'}
			<img src={raw} alt={fileName} />
		{:else if kind === 'video'}
			<!-- svelte-ignore a11y_media_has_caption -->
			<video src={raw} controls playsinline preload="metadata"></video>
		{:else if kind === 'audio'}
			<audio src={raw} controls preload="metadata"></audio>
		{:else if kind === 'pdf'}
			<iframe src={raw} title={fileName}></iframe>
		{:else if kind === 'page' && !source && link && shownReader}
			<div class="page"><PreviewFrame reader={shownReader} path={link.path} name={fileName} /></div>
		{:else if kind === 'text' || kind === 'page'}
			{#if cut}<p class="hint">{t.truncated(formatSize(PART), formatSize(meta?.size ?? 0))}</p>{/if}
			<pre>{text}</pre>
		{:else if kind === 'other' && extracted}
			<pre>{extracted.markdown || extracted.hint || ''}</pre>
		{:else}
			<div class="panel">
				<p>{t.noPreview(meta?.mime ?? '')}</p>
				{#if download}<a class="button" href={download} download={fileName}>{t.download} {formatSize(meta?.size ?? 0)}</a>{/if}
			</div>
		{/if}
		{#if phase === 'shown' && error}<p class="bad">{error}</p>{/if}
		{#if phase === 'signin' && error}<p class="bad">{error}</p>{/if}
	</main>
</div>

<style>
	:global(body) {
		margin: 0;
		background: var(--bg);
		color: var(--text);
		font: 14px/1.5 system-ui, sans-serif;
	}
	.viewer {
		display: flex;
		flex-direction: column;
		height: 100dvh;
	}
	header {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 10px 16px;
		border-bottom: 1px solid var(--line);
		flex-wrap: wrap;
	}
	.embed header {
		padding: 8px 12px;
		font-size: 13px;
	}
	header strong {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		max-width: 50%;
	}
	.meta,
	.hint {
		color: var(--muted);
		font-size: 13px;
	}
	.spacer {
		flex: 1;
	}
	main {
		flex: 1;
		min-height: 0;
		overflow: auto;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 16px;
		box-sizing: border-box;
	}
	main:has(pre),
	main:has(iframe),
	main:has(.page) {
		align-items: stretch;
		justify-content: flex-start;
	}
	/* A web page: the whole room, edge to edge, as in a browser tab. */
	main:has(.page) {
		padding: 0;
	}
	.page {
		flex: 1;
		min-height: 0;
		display: flex;
	}
	img,
	video {
		max-width: 100%;
		max-height: 100%;
		object-fit: contain;
	}
	audio {
		width: min(100%, 560px);
	}
	iframe {
		flex: 1;
		width: 100%;
		border: 0;
	}
	pre {
		margin: 0;
		font-family: var(--mono);
		font-size: 13px;
		line-height: 1.6;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.panel {
		max-width: 440px;
		text-align: center;
	}
	.panel .title {
		font-weight: 600;
		font-size: 16px;
		margin: 0 0 8px;
	}
	.bad {
		color: var(--bad);
	}
	/* No file, or it could not be opened: say so plainly, with a way on. */
	.problem {
		display: grid;
		justify-items: center;
		gap: 4px;
		padding: 0 8px;
	}
	.problem-icon {
		color: var(--muted);
		margin-bottom: 8px;
	}
	.problem .hint {
		margin: 0;
		font-size: 14px;
		line-height: 1.5;
	}
	.problem-actions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 10px;
		margin-top: 18px;
	}
	.problem-actions > * {
		box-sizing: border-box;
		display: inline-grid;
		place-items: center;
		min-height: 44px;
		min-width: 132px;
		padding: 0 18px;
		border-radius: 10px;
		font-size: 15px;
		font-weight: 600;
	}
	.problem-actions .secondary {
		font: inherit;
		font-size: 15px;
		font-weight: 600;
		background: var(--card);
		color: var(--text);
		border: 1px solid var(--line);
		cursor: pointer;
	}
	button,
	.button {
		font: inherit;
		padding: 6px 14px;
		border-radius: 8px;
		border: 0;
		background: var(--accent);
		color: white;
		cursor: pointer;
		text-decoration: none;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		font-size: 13px;
	}
	.link:hover {
		color: var(--text);
	}
</style>
