<script lang="ts">
	import './controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from './Icon.svelte';
	import LoadingDots from './LoadingDots.svelte';
	import Markdown from '../render/Markdown.svelte';
	import {
		attachmentBadgeLabel,
		attachmentPreviewKind,
		formatSize,
		lineCount,
		officeDocumentKind,
		type ExtractedDoc
	} from '../files/files.ts';

	let {
		name,
		mime = '',
		size = 0,
		text,
		pasted = false,
		url,
		loading = false,
		error = '',
		extract,
		onclose
	}: {
		name: string;
		mime?: string;
		size?: number;
		text?: string;
		pasted?: boolean;
		url?: string;
		loading?: boolean;
		error?: string;
		extract?: (opts?: { sheet?: string; pages?: string; rows?: string }) => Promise<ExtractedDoc>;
		onclose: () => void;
	} = $props();

	type ViewMode = 'modal' | 'fullscreen' | 'docked';
	const ZOOM_STEPS = [75, 90, 100, 115, 130, 150, 175] as const;
	const DEFAULT_PANE_W = 480;
	const MIN_PANE_W = 340;
	const MAX_PANE_W = 760;

	let mode = $state<ViewMode>('modal');
	let zoom = $state<'FitH' | number>('FitH');
	let nativeToolbar = $state(false);
	let copied = $state(false);
	let textDownloadUrl = $state('');
	let dialogEl: HTMLDialogElement | undefined = $state();
	let paneWidth = $state(readSavedPaneWidth());
	let resizing = $state(false);

	let extracted = $state<ExtractedDoc | null>(null);
	let extracting = $state(false);
	let extractError = $state('');
	let activeSheetIdx = $state(0);

	function readSavedPaneWidth(): number {
		try {
			const raw = Number(localStorage.getItem('webacp.docPaneWidth'));
			if (Number.isFinite(raw) && raw >= MIN_PANE_W && raw <= MAX_PANE_W) return Math.round(raw);
		} catch {
			// storage blocked
		}
		return DEFAULT_PANE_W;
	}

	function setPaneWidth(next: number) {
		const clamped = Math.max(MIN_PANE_W, Math.min(MAX_PANE_W, Math.round(next)));
		paneWidth = clamped;
		try {
			localStorage.setItem('webacp.docPaneWidth', String(clamped));
		} catch {
			// storage blocked
		}
	}

	const t = $derived(ui($lang).composer);
	const kind = $derived(attachmentPreviewKind(mime, name, text !== undefined));
	const officeKind = $derived(officeDocumentKind(mime, name));
	const badgeKind = $derived(officeKind ?? kind);
	const badgeLabel = $derived(attachmentBadgeLabel(mime, name, text !== undefined));
	const kindLabel = $derived(
		officeKind === 'word'
			? t.wordKind
			: officeKind === 'sheet'
				? t.sheetKind
				: officeKind === 'slides'
					? t.slidesKind
					: kind === 'pdf'
						? t.pdfKind
						: kind === 'audio'
							? t.audioKind
							: kind === 'video'
								? t.videoKind
								: kind === 'text'
									? t.textKind
									: t.fileKind
	);
	const subtitle = $derived(
		pasted
			? t.pastedLines(lineCount(text ?? ''))
			: size > 0
				? `${kindLabel} · ${formatSize(size)}`
				: kindLabel
	);
	const downloadUrl = $derived(url || textDownloadUrl);
	const isPdf = $derived(kind === 'pdf' && !!url && !loading && !error);
	const isOfficeRich = $derived(officeKind !== null && !!extracted);
	const hasContent = $derived(Boolean(url || text !== undefined || extracted));
	const copySource = $derived(text !== undefined ? text : extracted?.markdown);
	const activeSheet = $derived(extracted?.sheets?.[activeSheetIdx] ?? extracted?.sheets?.[0]);
	const pdfHash = $derived(
		nativeToolbar
			? zoom === 'FitH'
				? 'view=FitH'
				: `zoom=${zoom}`
			: zoom === 'FitH'
				? 'toolbar=0&navpanes=0&pagemode=none&view=FitH'
				: `toolbar=0&navpanes=0&pagemode=none&zoom=${zoom}`
	);
	const pdfSrc = $derived(url ? `${url.split('#')[0]}#${pdfHash}` : '');

	$effect(() => {
		const runExtract = extract;
		const office = officeKind;
		void name;
		extracted = null;
		extractError = '';
		activeSheetIdx = 0;
		if (!runExtract || !office || error) {
			extracting = false;
			return;
		}
		let stale = false;
		extracting = true;
		runExtract()
			.then((doc) => {
				if (stale) return;
				extracted = doc;
				extracting = false;
			})
			.catch((err) => {
				if (stale) return;
				extractError = err instanceof Error ? err.message : String(err);
				extracting = false;
			});
		return () => {
			stale = true;
		};
	});

	$effect(() => {
		if (url || text === undefined || typeof URL?.createObjectURL !== 'function') {
			textDownloadUrl = '';
			return;
		}
		const created = URL.createObjectURL(new Blob([text], { type: 'text/plain; charset=utf-8' }));
		textDownloadUrl = created;
		return () => {
			URL.revokeObjectURL(created);
		};
	});

	$effect(() => {
		if (mode === 'docked') {
			if (dialogEl?.open) dialogEl.close();
			document.documentElement.style.setProperty('--doc-split-w', `${paneWidth}px`);
			return () => {
				document.documentElement.style.removeProperty('--doc-split-w');
			};
		}
		document.documentElement.style.removeProperty('--doc-split-w');
		if (dialogEl && !dialogEl.open && typeof dialogEl.showModal === 'function') {
			dialogEl.showModal();
		}
	});

	function stepZoom(delta: -1 | 1) {
		if (zoom === 'FitH') {
			zoom = delta > 0 ? 115 : 90;
			return;
		}
		const idx = ZOOM_STEPS.findIndex((s) => s >= (zoom as number));
		const cur = idx >= 0 ? idx : 2;
		const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, cur + delta))];
		zoom = next ?? zoom;
	}

	async function copyText() {
		if (copySource === undefined) return;
		try {
			await navigator.clipboard.writeText(copySource);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// clipboard blocked
		}
	}

	function startPaneResize(event: PointerEvent) {
		if (event.button !== 0) return;
		event.preventDefault();
		const target = event.currentTarget as HTMLElement;
		const startX = event.clientX;
		const startW = paneWidth;
		resizing = true;
		target.setPointerCapture?.(event.pointerId);
		const onMove = (e: PointerEvent) => {
			setPaneWidth(startW + (startX - e.clientX));
		};
		const onUp = () => {
			resizing = false;
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			window.removeEventListener('pointercancel', onUp);
		};
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
		window.addEventListener('pointercancel', onUp);
	}
</script>

{#snippet headerBar()}
	<div class="pv-head">
		<div class="pv-file">
			<span class="pv-badge" data-kind={badgeKind}>{badgeLabel}</span>
			<div class="pv-title">
				<strong class="demo-truncate" title={name}>{name}</strong>
				<span>{subtitle}</span>
			</div>
		</div>
		{#if isPdf}
			<div class="pv-zoom" role="group" aria-label={t.fitWidth}>
				<button
					type="button"
					class="pv-zoom-btn"
					onclick={() => stepZoom(-1)}
					disabled={zoom !== 'FitH' && zoom <= ZOOM_STEPS[0]}
					aria-label={t.zoomOut}
					title={t.zoomOut}
				>
					<Icon name="minus" size={14} />
				</button>
				<button
					type="button"
					class="pv-zoom-val"
					class:active={zoom === 'FitH'}
					onclick={() => (zoom = 'FitH')}
					title={t.fitWidth}
				>
					{zoom === 'FitH' ? t.fitWidth : `${zoom}%`}
				</button>
				<button
					type="button"
					class="pv-zoom-btn"
					onclick={() => stepZoom(1)}
					disabled={zoom !== 'FitH' && zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
					aria-label={t.zoomIn}
					title={t.zoomIn}
				>
					<Icon name="plus" size={14} />
				</button>
			</div>
		{/if}
		<div class="pv-actions">
			{#if copySource !== undefined}
				<button type="button" class="secondary small" onclick={copyText}>
					{copied ? t.copied : text !== undefined ? t.copy : t.copyMarkdown}
				</button>
			{/if}
			{#if isPdf}
				<button
					type="button"
					class="pv-icon"
					class:on={nativeToolbar}
					aria-pressed={nativeToolbar}
					onclick={() => (nativeToolbar = !nativeToolbar)}
					aria-label={t.togglePdfToolbar}
					title={t.togglePdfToolbar}
				>
					<Icon name="sliders" size={15} />
				</button>
			{/if}
			{#if hasContent}
				<button
					type="button"
					class="pv-icon dock-toggle"
					class:on={mode === 'docked'}
					aria-pressed={mode === 'docked'}
					onclick={() => (mode = mode === 'docked' ? 'modal' : 'docked')}
					aria-label={mode === 'docked' ? t.undockModal : t.dockSide}
					title={mode === 'docked' ? t.undockModal : t.dockSide}
				>
					<Icon name="panel" size={15} />
				</button>
			{/if}
			{#if mode !== 'docked' && (isPdf || isOfficeRich || text !== undefined)}
				<button
					type="button"
					class="pv-icon"
					class:on={mode === 'fullscreen'}
					aria-pressed={mode === 'fullscreen'}
					onclick={() => (mode = mode === 'fullscreen' ? 'modal' : 'fullscreen')}
					aria-label={mode === 'fullscreen' ? t.exitFullscreen : t.enterFullscreen}
					title={mode === 'fullscreen' ? t.exitFullscreen : t.enterFullscreen}
				>
					<Icon name={mode === 'fullscreen' ? 'minimize' : 'expand'} size={15} />
				</button>
			{/if}
			{#if kind === 'pdf' && url}
				<a class="pv-icon" href={url} target="_blank" rel="noopener" aria-label={t.openNewTab} title={t.openNewTab}>
					<Icon name="external" size={15} />
				</a>
			{/if}
			{#if downloadUrl}
				<a class="pv-icon" href={downloadUrl} download={name} aria-label={t.downloadFile} title={t.downloadFile}>
					<Icon name="download" size={15} />
				</a>
			{/if}
			<button type="button" class="pv-icon" onclick={onclose} aria-label={t.previewClose} title={t.previewClose}>
				<Icon name="x" size={16} />
			</button>
		</div>
	</div>
{/snippet}

{#snippet stageBody()}
	{#if loading}
		<div class="pv-state"><LoadingDots /> <span>{t.loadingPreview}</span></div>
	{:else if error}
		<div class="pv-state bad">{error}</div>
	{:else if text !== undefined}
		<pre class="pv-text">{text}</pre>
	{:else if kind === 'pdf' && pdfSrc}
		<div class="pv-pdf-stage">
			{#key pdfSrc}
				<iframe class="pv-pdf" src={pdfSrc} title={name}></iframe>
			{/key}
			{#if resizing}<div class="pv-resize-shield" aria-hidden="true"></div>{/if}
		</div>
	{:else if extracting}
		<div class="pv-state"><LoadingDots /> <span>{t.extractingDoc}</span></div>
	{:else if officeKind === 'sheet' && extracted?.sheets}
		<div class="pv-office-sheet">
			{#if extracted.sheets.length > 0}
				<div class="pv-sheets-bar" role="tablist" aria-label={t.sheetKind}>
					{#each extracted.sheets as s, idx (s.name)}
						<button
							type="button"
							role="tab"
							aria-selected={idx === activeSheetIdx}
							class="pv-sheet-tab"
							class:on={idx === activeSheetIdx}
							onclick={() => (activeSheetIdx = idx)}
						>
							<span class="demo-truncate">{s.name}</span>
							<small>{s.totalRows}×{s.totalCols}</small>
						</button>
					{/each}
				</div>
			{/if}
			{#if activeSheet && activeSheet.headers.length > 0}
				<div class="pv-table-wrap">
					<table class="pv-table">
						<thead>
							<tr>
								<th class="pv-rownum">#</th>
								{#each activeSheet.headers as h, ci (ci)}
									<th>{h}</th>
								{/each}
							</tr>
						</thead>
						<tbody>
							{#each activeSheet.rows as row, ri (ri)}
								<tr>
									<td class="pv-rownum">{(activeSheet.rowStart <= 1 ? 2 : activeSheet.rowStart) + ri}</td>
									{#each row as cell, ci (ci)}
										<td class:num={/^-?\d+(?:\.\d+)?%?$/.test(cell)}>{cell}</td>
									{/each}
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				<div class="pv-sheet-foot">
					<span>{t.sheetRowsInfo(activeSheet.rowEnd, activeSheet.totalRows)}</span>
					{#if extracted.hint}<span>{extracted.hint}</span>{/if}
				</div>
			{:else}
				<div class="pv-state"><span>{t.scannedPdfHint}</span></div>
			{/if}
		</div>
	{:else if officeKind === 'slides' && extracted?.slides}
		<div class="pv-office-scroll">
			<div class="pv-slides">
				{#each extracted.slides as slide (slide.number)}
					<section class="pv-slide">
						<header class="pv-slide-head">
							<span class="pv-slide-pill">{t.slideNumber(slide.number, extracted.pageCount ?? extracted.slides.length)}</span>
							{#if slide.title}<strong class="demo-truncate">{slide.title}</strong>{/if}
						</header>
						<div class="pv-slide-body">
							<Markdown text={slide.markdown || '_(empty slide)_'} />
						</div>
					</section>
				{/each}
			</div>
		</div>
	{:else if officeKind && extracted}
		<div class="pv-office-scroll">
			<article class="pv-doc-paper">
				{#if extracted.markdown}
					<Markdown text={extracted.markdown} />
				{:else}
					<div class="pv-state"><span>{extracted.hint || t.scannedPdfHint}</span></div>
				{/if}
			</article>
		</div>
	{:else if kind === 'video' && url}
		<div class="pv-media">
			<!-- svelte-ignore a11y_media_has_caption -->
			<video src={url} controls playsinline preload="metadata"></video>
		</div>
	{:else if kind === 'audio' && url}
		<div class="pv-media">
			<audio src={url} controls preload="metadata"></audio>
		</div>
	{:else if url}
		<div class="pv-state">
			<span class="pv-badge lg" data-kind={badgeKind}>{badgeLabel}</span>
			{#if extractError}<p class="bad">{extractError}</p>{:else}<p>{t.binaryNoPreview}</p>{/if}
			<a class="primary small link-btn" href={url} download={name}>{t.downloadFile}</a>
		</div>
	{:else}
		<div class="pv-state">
			<span class="pv-badge lg" data-kind={badgeKind}>{badgeLabel}</span>
			<p>{extractError || t.legacyNoPreview}</p>
		</div>
	{/if}
{/snippet}

{#if mode === 'docked'}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<aside
		class="doc-pane"
		style:width="{paneWidth}px"
		aria-label={name}
		onkeydown={(e) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				onclose();
			}
		}}
	>
		<div
			class="doc-resizer"
			class:dragging={resizing}
			role="separator"
			aria-orientation="vertical"
			aria-label={t.dockSide}
			onpointerdown={startPaneResize}
			ondblclick={() => setPaneWidth(DEFAULT_PANE_W)}
		></div>
		{@render headerBar()}
		{@render stageBody()}
	</aside>
{:else}
	<dialog
		bind:this={dialogEl}
		class="pv-dialog"
		class:wide={isPdf || officeKind !== null || (kind === 'video' && !!url)}
		class:fullscreen={mode === 'fullscreen'}
		aria-label={name}
		oncancel={(e) => {
			e.preventDefault();
			onclose();
		}}
		onclick={(e) => {
			if (e.target === dialogEl) onclose();
		}}
	>
		<div class="pv-shell">
			{@render headerBar()}
			{@render stageBody()}
		</div>
	</dialog>
{/if}

<style>
	.pv-dialog {
		border: 1px solid var(--line);
		border-radius: 16px;
		padding: 0;
		margin: auto;
		width: min(680px, 92vw);
		max-width: 96vw;
		max-height: min(86dvh, 780px);
		background: var(--card);
		color: var(--text);
		box-shadow: 0 24px 64px rgb(0 0 0 / 0.28), 0 0 0 1px rgb(255 255 255 / 0.04);
		overflow: hidden;
		animation: pv-in 0.16s cubic-bezier(0.16, 1, 0.3, 1);
	}
	.pv-dialog::backdrop {
		background: rgb(10 12 16 / 0.48);
		backdrop-filter: blur(6px);
		-webkit-backdrop-filter: blur(6px);
		animation: pv-fade 0.16s ease-out;
	}
	.pv-dialog.wide {
		width: min(940px, 92vw);
		height: min(88dvh, 880px);
		max-height: min(88dvh, 880px);
	}
	.pv-dialog.fullscreen {
		width: min(1440px, 96vw);
		height: 94dvh;
		max-height: 94dvh;
	}
	.pv-shell {
		display: flex;
		flex-direction: column;
		width: 100%;
		height: 100%;
		min-height: 0;
	}
	@keyframes pv-in {
		from {
			opacity: 0;
			transform: scale(0.975) translateY(6px);
		}
	}
	@keyframes pv-fade {
		from {
			opacity: 0;
		}
	}

	.doc-pane {
		position: fixed;
		top: 0;
		right: 0;
		bottom: 0;
		z-index: 26;
		max-width: 100vw;
		display: flex;
		flex-direction: column;
		background: var(--card);
		color: var(--text);
		border-left: 1px solid var(--line);
		box-shadow: -12px 0 36px rgb(0 0 0 / 0.12);
	}
	.doc-resizer {
		position: absolute;
		top: 0;
		bottom: 0;
		left: -3px;
		width: 7px;
		cursor: col-resize;
		z-index: 4;
		touch-action: none;
	}
	.doc-resizer::after {
		content: '';
		position: absolute;
		top: 0;
		bottom: 0;
		left: 3px;
		width: 2px;
		background: transparent;
		transition: background-color 0.15s;
	}
	.doc-resizer:hover::after,
	.doc-resizer.dragging::after {
		background: var(--accent);
	}
	@media (max-width: 860px) {
		.doc-pane {
			width: 100vw !important;
			border-left: 0;
		}
		.dock-toggle,
		.doc-resizer {
			display: none;
		}
	}

	.pv-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		min-height: 52px;
		padding: 8px 12px 8px 14px;
		border-bottom: 1px solid var(--line);
		background: var(--panel);
		flex: none;
	}
	.pv-file {
		display: flex;
		align-items: center;
		gap: 10px;
		min-width: 0;
		flex: 1;
	}
	.pv-badge {
		display: inline-grid;
		place-items: center;
		flex: none;
		min-width: 34px;
		height: 26px;
		padding: 0 6px;
		border-radius: 7px;
		font-size: 11px;
		font-weight: 700;
		letter-spacing: 0.03em;
		background: color-mix(in srgb, var(--text) 8%, var(--card));
		color: var(--muted);
		border: 1px solid var(--line);
	}
	.pv-badge[data-kind='pdf'] {
		background: color-mix(in srgb, #dc2626 12%, var(--card));
		color: #dc2626;
		border-color: color-mix(in srgb, #dc2626 26%, transparent);
	}
	.pv-badge[data-kind='word'] {
		background: color-mix(in srgb, #2563eb 12%, var(--card));
		color: #2563eb;
		border-color: color-mix(in srgb, #2563eb 26%, transparent);
	}
	.pv-badge[data-kind='sheet'] {
		background: color-mix(in srgb, #059669 12%, var(--card));
		color: #059669;
		border-color: color-mix(in srgb, #059669 26%, transparent);
	}
	.pv-badge[data-kind='slides'] {
		background: color-mix(in srgb, #d97706 12%, var(--card));
		color: #d97706;
		border-color: color-mix(in srgb, #d97706 26%, transparent);
	}
	.pv-badge[data-kind='text'] {
		background: color-mix(in srgb, var(--accent) 12%, var(--card));
		color: var(--accent);
		border-color: color-mix(in srgb, var(--accent) 26%, transparent);
	}
	.pv-badge[data-kind='audio'] {
		background: color-mix(in srgb, #7c3aed 12%, var(--card));
		color: #7c3aed;
		border-color: color-mix(in srgb, #7c3aed 26%, transparent);
	}
	.pv-badge[data-kind='video'] {
		background: color-mix(in srgb, #0d9488 12%, var(--card));
		color: #0d9488;
		border-color: color-mix(in srgb, #0d9488 26%, transparent);
	}
	.pv-badge.lg {
		min-width: 52px;
		height: 36px;
		font-size: 13px;
		border-radius: 10px;
	}
	.pv-title {
		display: grid;
		gap: 1px;
		min-width: 0;
	}
	.pv-title strong {
		font-size: 13.5px;
		font-weight: 600;
		line-height: 1.3;
	}
	.pv-title span {
		font-size: 11.5px;
		color: var(--muted);
		line-height: 1.25;
	}

	.pv-zoom {
		display: inline-flex;
		align-items: center;
		gap: 1px;
		padding: 2px;
		border-radius: 9px;
		border: 1px solid var(--line);
		background: var(--card);
		flex: none;
	}
	.pv-zoom-btn,
	.pv-zoom-val {
		all: unset;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		height: 26px;
		border-radius: 7px;
		font-size: 12px;
		font-weight: 550;
		color: var(--text);
		cursor: pointer;
		font-variant-numeric: tabular-nums;
	}
	.pv-zoom-btn {
		width: 26px;
		color: var(--muted);
	}
	.pv-zoom-val {
		padding: 0 9px;
		white-space: nowrap;
	}
	.pv-zoom-val.active {
		background: var(--hover);
	}
	.pv-zoom-btn:hover:not(:disabled),
	.pv-zoom-val:hover {
		background: var(--hover);
		color: var(--text);
	}
	.pv-zoom-btn:disabled {
		opacity: 0.35;
		cursor: default;
	}

	.pv-actions {
		display: flex;
		align-items: center;
		gap: 4px;
		flex: none;
	}
	.pv-actions .small,
	.pv-state .small {
		padding: 5px 10px;
		font-size: 12px;
	}
	.pv-icon {
		all: unset;
		box-sizing: border-box;
		display: inline-grid;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: 8px;
		color: var(--muted);
		cursor: pointer;
		text-decoration: none;
		transition: background-color 0.12s, color 0.12s;
	}
	.pv-icon:hover {
		background: var(--hover);
		color: var(--text);
	}
	.pv-icon.on {
		background: var(--accent-soft);
		color: var(--accent);
	}
	.pv-icon:focus-visible,
	.pv-zoom-btn:focus-visible,
	.pv-zoom-val:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}
	@media (max-width: 640px) {
		.pv-zoom {
			display: none;
		}
	}

	.link-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		border-radius: 8px;
		text-decoration: none;
		font-weight: 550;
		border: 1px solid var(--line);
		background: var(--card);
		color: var(--text);
		cursor: pointer;
	}
	.link-btn.primary {
		background: var(--accent);
		border-color: var(--accent);
		color: #fff;
	}
	.link-btn.primary:hover {
		filter: brightness(1.06);
	}

	.pv-text {
		flex: 1;
		min-height: 0;
		margin: 0;
		padding: 16px 20px;
		overflow: auto;
		font-family: var(--mono);
		font-size: 12.5px;
		line-height: 1.6;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		color: var(--text);
	}
	.pv-pdf-stage {
		position: relative;
		flex: 1;
		min-height: 0;
		background: color-mix(in srgb, var(--panel) 55%, var(--bg));
	}
	.pv-pdf {
		display: block;
		width: 100%;
		height: 100%;
		border: 0;
		background: #fff;
	}
	.pv-resize-shield {
		position: absolute;
		inset: 0;
		z-index: 2;
		cursor: col-resize;
	}

	.pv-office-sheet {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		background: var(--bg);
	}
	.pv-sheets-bar {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 8px 12px;
		border-bottom: 1px solid var(--line);
		background: var(--panel);
		overflow-x: auto;
		flex: none;
	}
	.pv-sheet-tab {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 5px 10px;
		border-radius: 8px;
		border: 1px solid var(--line);
		background: var(--card);
		color: var(--muted);
		font: inherit;
		font-size: 12.5px;
		font-weight: 550;
		cursor: pointer;
		max-width: 200px;
	}
	.pv-sheet-tab small {
		font-size: 11px;
		opacity: 0.7;
		font-variant-numeric: tabular-nums;
	}
	.pv-sheet-tab.on {
		background: color-mix(in srgb, #059669 12%, var(--card));
		border-color: color-mix(in srgb, #059669 42%, transparent);
		color: #059669;
	}
	.pv-table-wrap {
		flex: 1;
		min-height: 0;
		overflow: auto;
	}
	.pv-table {
		width: max-content;
		min-width: 100%;
		border-collapse: collapse;
		font-size: 12.5px;
		line-height: 1.4;
	}
	.pv-table th,
	.pv-table td {
		padding: 7px 11px;
		border-bottom: 1px solid var(--line);
		border-right: 1px solid var(--line);
		text-align: left;
		max-width: 320px;
		overflow-wrap: anywhere;
	}
	.pv-table thead th {
		position: sticky;
		top: 0;
		z-index: 1;
		background: var(--panel);
		font-weight: 600;
		color: var(--text);
	}
	.pv-table .pv-rownum {
		width: 44px;
		min-width: 44px;
		text-align: right;
		color: var(--muted);
		background: color-mix(in srgb, var(--panel) 65%, var(--bg));
		font-variant-numeric: tabular-nums;
		user-select: none;
	}
	.pv-table td.num {
		text-align: right;
		font-variant-numeric: tabular-nums;
	}
	.pv-sheet-foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 7px 14px;
		border-top: 1px solid var(--line);
		background: var(--panel);
		color: var(--muted);
		font-size: 11.5px;
		flex: none;
	}

	.pv-office-scroll {
		flex: 1;
		min-height: 0;
		overflow: auto;
		padding: 20px;
		background: color-mix(in srgb, var(--panel) 50%, var(--bg));
	}
	.pv-doc-paper {
		max-width: 720px;
		margin: 0 auto;
		padding: 28px 32px;
		border-radius: 12px;
		border: 1px solid var(--line);
		background: var(--card);
		box-shadow: var(--shadow);
	}
	.pv-slides {
		display: flex;
		flex-direction: column;
		gap: 16px;
		max-width: 740px;
		margin: 0 auto;
	}
	.pv-slide {
		border-radius: 12px;
		border: 1px solid var(--line);
		background: var(--card);
		box-shadow: var(--shadow);
		overflow: hidden;
	}
	.pv-slide-head {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 10px 16px;
		border-bottom: 1px solid var(--line);
		background: var(--panel);
		font-size: 13px;
	}
	.pv-slide-pill {
		flex: none;
		padding: 2px 8px;
		border-radius: 999px;
		font-size: 11px;
		font-weight: 650;
		background: color-mix(in srgb, #d97706 14%, var(--card));
		color: #d97706;
		font-variant-numeric: tabular-nums;
	}
	.pv-slide-body {
		padding: 16px 20px;
	}

	.pv-media {
		flex: 1;
		padding: 28px 20px;
		display: grid;
		place-items: center;
		background: var(--bg);
	}
	.pv-media video {
		max-width: 100%;
		max-height: 70dvh;
		border-radius: 10px;
	}
	.pv-media audio {
		width: min(520px, 100%);
	}
	.pv-state {
		flex: 1;
		padding: 40px 24px;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 12px;
		text-align: center;
		color: var(--muted);
		font-size: 13.5px;
	}
	.pv-state p {
		margin: 0;
		max-width: 420px;
		line-height: 1.5;
	}
	.pv-state .bad,
	.pv-state.bad {
		color: var(--bad);
	}
</style>
