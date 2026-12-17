// Trusted dialogs of the page: the full-screen image viewer and the confirm.
//
// The viewer fits the image to the screen, then zooms 1×–8× (the wheel at the
// cursor, a pinch at its midpoint, a double click or tap to 2.5× and back, the
// toolbar's − / % / + / Fit, keys + − 0) and pans by dragging while zoomed. It
// steps between the conversation's images (arrows, a swipe, ← / → when not
// zoomed), downloads, shows the alt text as a caption, and locks the page's
// scrolling. × / Esc close it, and so does a click on the backdrop at 1×.
import type { Strings } from '../i18n/i18n.ts';
import { t } from '../i18n/i18n.ts';
import {
	attachmentPreviewKind,
	base64ToBytes,
	formatSize,
	lineCount,
	officeDocumentKind,
	safeBlobMime,
	type ExtractedDoc,
	type ExtractedSheet,
} from '../chat/attachments.ts';
import { copyButton, gButton, h, icon, iconButton, modal } from './dom.ts';
import '../i18n/i18n-more.ts';

const SAFE_SRC = /^(?:data:image\/(?:png|jpeg|gif|webp);base64,|blob:|https:\/\/|\/(?!\/)|\.\/)/;
const SAFE_ATTACHMENT_URL = /^blob:/;
const MIN = 1;
const MAX = 8;
const STEP = 1.4;
const DOUBLE = 2.5;

export interface ViewerImage {
	src: string;
	alt: string;
}

let openViewer: HTMLDialogElement | null = null;

/** Opens `images[index]` full screen; the others are reachable with previous / next. */
export function openImageViewer(images: ViewerImage[], index: number, s: Strings): void {
	const list = images.filter((x) => SAFE_SRC.test(x.src));
	const start = list.findIndex((x) => x.src === images[index]?.src);
	if (start < 0) return;
	openViewer?.close();
	let at = start;
	let scale = 1;
	let x = 0;
	let y = 0;

	const d = h('dialog', 'c-viewer');
	d.setAttribute('aria-roledescription', s.imageLabel);
	const img = h('img', 'c-vw-img');
	img.draggable = false;
	const stage = h('div', 'c-vw-stage', img);
	const counter = h('span', 'c-vw-count');
	counter.setAttribute('aria-live', 'polite');
	const zoomOut = iconButton('minus', s.viewerZoomOut, () => zoomCenter(1 / STEP), 'c-vw-btn');
	const percent = h('span', 'c-vw-pct');
	percent.setAttribute('aria-live', 'polite');
	const zoomIn = iconButton('plus', s.viewerZoomIn, () => zoomCenter(STEP), 'c-vw-btn');
	const fit = h('button', 'c-vw-btn c-vw-fit', s.viewerFit);
	fit.type = 'button';
	fit.title = s.viewerFitHint;
	fit.addEventListener('click', () => reset());
	const download = h('a', 'c-vw-btn', icon('download', { size: 17 }));
	download.setAttribute('aria-label', s.viewerDownload);
	download.title = s.viewerDownload;
	download.rel = 'noopener noreferrer';
	const close = iconButton('x', s.close, () => d.close(), 'c-vw-btn c-vw-close', 20);
	const zoomGroup = h('div', 'c-vw-zoom', zoomOut, percent, zoomIn, fit);
	const bar = h('div', 'c-vw-bar', counter, h('span', 'c-spacer'), zoomGroup, download, close);
	bar.setAttribute('role', 'toolbar');
	bar.setAttribute('aria-label', s.viewerTools);
	const prev = iconButton('chevron-left', s.viewerPrev, () => step(-1), 'c-vw-nav c-vw-prev', 24);
	const next = iconButton('chevron-right', s.viewerNext, () => step(1), 'c-vw-nav c-vw-next', 24);
	const caption = h('div', 'c-vw-caption');
	d.append(stage, bar, prev, next, caption);
	const many = list.length > 1;
	prev.hidden = next.hidden = counter.hidden = !many;

	const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
	function apply() {
		// Keep the image over the stage: no panning past its edges.
		const box = stage.getBoundingClientRect();
		const w = img.offsetWidth * scale;
		const hgt = img.offsetHeight * scale;
		const mx = Math.max(0, (w - box.width) / 2);
		const my = Math.max(0, (hgt - box.height) / 2);
		x = clamp(x, -mx, mx);
		y = clamp(y, -my, my);
		img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
		percent.textContent = `${Math.round(scale * 100)}%`;
		zoomOut.disabled = scale <= MIN;
		zoomIn.disabled = scale >= MAX;
		fit.disabled = scale === 1;
		d.toggleAttribute('data-zoomed', scale > 1);
	}
	/** Zoom to `to`, keeping the point (cx, cy) of the screen where it is. */
	function zoomAt(to: number, cx: number, cy: number) {
		to = clamp(to, MIN, MAX);
		const box = stage.getBoundingClientRect();
		const px = cx - box.left - box.width / 2;
		const py = cy - box.top - box.height / 2;
		x = px - ((px - x) * to) / scale;
		y = py - ((py - y) * to) / scale;
		scale = to;
		if (scale === 1) x = y = 0;
		apply();
	}
	function zoomCenter(factor: number) {
		const box = stage.getBoundingClientRect();
		zoomAt(scale * factor, box.left + box.width / 2, box.top + box.height / 2);
	}
	function reset() {
		scale = 1;
		x = y = 0;
		apply();
	}
	function show(i: number) {
		at = (i + list.length) % list.length;
		const item = list[at]!;
		scale = 1;
		x = y = 0;
		img.src = item.src;
		img.alt = item.alt;
		d.setAttribute('aria-label', item.alt || s.imageLabel);
		caption.textContent = item.alt;
		caption.hidden = !item.alt;
		counter.textContent = t(s.viewerCount, { n: at + 1, total: list.length });
		download.href = item.src;
		download.download = downloadName(item, at);
		apply();
	}
	function step(dir: 1 | -1) {
		if (many) show(at + dir);
	}

	// ---- wheel, drag, pinch, double tap, swipe ----------------------------------------------
	stage.addEventListener(
		'wheel',
		(e) => {
			e.preventDefault();
			// Trackpad pinches arrive as ctrl+wheel with small deltas: a stronger factor for them.
			const k = e.ctrlKey ? 0.01 : 0.0015;
			zoomAt(scale * Math.exp(-e.deltaY * k), e.clientX, e.clientY);
		},
		{ passive: false },
	);
	const pointers = new Map<number, { x: number; y: number }>();
	let pinch: { dist: number; scale: number } | null = null;
	let moved = false;
	let downAt: { x: number; y: number } | null = null;
	// What was pressed (pointer capture makes the stage every later event's target).
	let downOn: EventTarget | null = null;
	let lastTap = { t: 0, x: 0, y: 0 };
	stage.addEventListener('pointerdown', (e) => {
		if (e.button !== 0 && e.pointerType === 'mouse') return;
		stage.setPointerCapture(e.pointerId);
		// A primary pointer starts a new gesture: a lost release of the last one does not count.
		if (e.isPrimary) {
			pointers.clear();
			pinch = null;
		}
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pointers.size === 1) {
			moved = false;
			downOn = e.target;
			downAt = { x: e.clientX, y: e.clientY };
		}
		if (pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			pinch = { dist: Math.max(1, Math.hypot(a!.x - b!.x, a!.y - b!.y)), scale };
			moved = true;
		}
		d.toggleAttribute('data-dragging', scale > 1);
	});
	stage.addEventListener('pointermove', (e) => {
		const before = pointers.get(e.pointerId);
		if (!before) return;
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pinch && pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			zoomAt((pinch.scale * Math.hypot(a!.x - b!.x, a!.y - b!.y)) / pinch.dist, (a!.x + b!.x) / 2, (a!.y + b!.y) / 2);
		} else if (scale > 1) {
			x += e.clientX - before.x;
			y += e.clientY - before.y;
			apply();
		}
		if (downAt && Math.abs(e.clientX - downAt.x) + Math.abs(e.clientY - downAt.y) > 6) moved = true;
	});
	const up = (e: PointerEvent) => {
		if (!pointers.has(e.pointerId)) return;
		pointers.delete(e.pointerId);
		if (pointers.size < 2) pinch = null;
		if (pointers.size) return;
		d.removeAttribute('data-dragging');
		const from = downAt;
		downAt = null;
		if (e.type === 'pointercancel' || !from) return;
		const dx = e.clientX - from.x;
		const dy = e.clientY - from.y;
		// A swipe at 1×: the next or previous image.
		if (moved && scale === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) return step(dx < 0 ? 1 : -1);
		if (moved) return;
		// A double click or tap: zoom in there, or back to fit.
		const now = performance.now();
		if (now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
			lastTap.t = 0;
			if (scale > 1) reset();
			else zoomAt(DOUBLE, e.clientX, e.clientY);
			return;
		}
		lastTap = { t: now, x: e.clientX, y: e.clientY };
		// A single click on the backdrop (not the image) at 1×: close, unless a second click follows.
		if (scale === 1 && downOn === stage) setTimeout(() => lastTap.t === now && d.open && scale === 1 && d.close(), 330);
	};
	stage.addEventListener('pointerup', up);
	stage.addEventListener('pointercancel', up);
	stage.addEventListener('dblclick', (e) => e.preventDefault());

	// ---- keys ------------------------------------------------------------------------------
	// On the document: a click on the image leaves the focus on the page's body.
	const onKey = (e: KeyboardEvent) => {
		if (!d.open || e.defaultPrevented) return;
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		const onButton = e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement;
		if (e.key === '+' || e.key === '=') zoomCenter(STEP);
		else if (e.key === '-' || e.key === '_') zoomCenter(1 / STEP);
		else if (e.key === '0') reset();
		else if (e.key === 'ArrowLeft' && scale === 1) step(-1);
		else if (e.key === 'ArrowRight' && scale === 1) step(1);
		else if (scale > 1 && !onButton && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
			x += e.key === 'ArrowLeft' ? 60 : e.key === 'ArrowRight' ? -60 : 0;
			y += e.key === 'ArrowUp' ? 60 : e.key === 'ArrowDown' ? -60 : 0;
			apply();
		} else return;
		e.preventDefault();
	};
	document.addEventListener('keydown', onKey);

	// ---- open / close -------------------------------------------------------------------------
	const html = document.documentElement;
	const overflow = html.style.overflow;
	html.style.overflow = 'hidden';
	const onResize = () => apply();
	window.addEventListener('resize', onResize);
	img.addEventListener('load', () => apply());
	d.addEventListener('close', () => {
		html.style.overflow = overflow;
		window.removeEventListener('resize', onResize);
		document.removeEventListener('keydown', onKey);
		if (openViewer === d) openViewer = null;
		d.remove();
	});
	document.body.append(d);
	openViewer = d;
	show(start);
	d.showModal();
	close.focus();
}

function downloadName(item: ViewerImage, at: number): string {
	const ext = /^data:image\/(png|jpeg|gif|webp)/.exec(item.src)?.[1]?.replace('jpeg', 'jpg') ?? '';
	const base = (item.alt || `image-${at + 1}`).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'image';
	return ext && !base.toLowerCase().endsWith(`.${ext}`) ? `${base}.${ext}` : base;
}

export function confirmDialog(s: Strings, message: string, options: { ok?: string; danger?: boolean; title?: string } = {}): Promise<boolean> {
	return new Promise((resolve) => {
		let answer = false;
		const m = modal(options.title ?? s.confirm, { size: 'sm', closeLabel: s.close, onClose: () => resolve(answer), cls: 'c-confirm' });
		const ok = gButton(options.ok ?? s.ok, options.danger ? 'danger' : 'primary', () => ((answer = true), m.close()));
		const cancel = gButton(s.cancel, 'secondary', () => m.close());
		m.body.append(h('p', 'c-dialog-text', message), h('div', 'c-dialog-actions', cancel, ok));
		m.show();
		(options.danger ? cancel : ok).focus();
	});
}

export interface PreviewAttachment {
	name: string;
	mime?: string;
	size?: number;
	text?: string;
	pasted?: string;
	url?: string;
	base64?: string;
	data?: string;
	path?: string;
}

export interface AttachmentViewerOptions {
	extract?: (opts?: { pages?: string; sheet?: string; rows?: string; maxChars?: number }) => Promise<ExtractedDoc>;
}

let activeDock: { close(): void } | null = null;

/** Render simple Markdown (headings, lists, GFM tables, paragraphs, code fences) using safe DOM nodes. */
function renderMarkdownSafe(md: string): HTMLElement {
	const root = h('div', 'c-doc-md');
	const lines = md.replace(/\r\n?/g, '\n').split('\n');
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		if (!line.trim()) {
			i++;
			continue;
		}
		if (line.startsWith('```')) {
			const codeLines: string[] = [];
			i++;
			while (i < lines.length && !lines[i]!.startsWith('```')) {
				codeLines.push(lines[i]!);
				i++;
			}
			if (i < lines.length) i++;
			root.append(h('pre', 'c-pre c-doc-code', codeLines.join('\n')));
			continue;
		}
		const heading = line.match(/^(#{1,6})\s+(.+)$/);
		if (heading) {
			const level = Math.min(6, Math.max(2, heading[1]!.length + 1));
			const tag = `h${level}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
			root.append(h(tag, 'c-doc-h', heading[2]!.trim()));
			i++;
			continue;
		}
		if (line.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1]!)) {
			const splitRow = (row: string) =>
				row
					.trim()
					.replace(/^\|/, '')
					.replace(/\|$/, '')
					.split('|')
					.map((c) => c.trim());
			const headers = splitRow(line);
			i += 2;
			const table = h('table', 'c-doc-table');
			const thead = h('thead');
			const thr = h('tr');
			for (const cell of headers) thr.append(h('th', '', cell));
			thead.append(thr);
			const tbody = h('tbody');
			while (i < lines.length && lines[i]!.trim().startsWith('|')) {
				const row = splitRow(lines[i]!);
				const tr = h('tr');
				for (let c = 0; c < headers.length; c++) tr.append(h('td', '', row[c] ?? ''));
				tbody.append(tr);
				i++;
			}
			table.append(thead, tbody);
			root.append(h('div', 'c-doc-table-wrap c-scroll', table));
			continue;
		}
		if (/^\s*[-*•]\s+/.test(line)) {
			const ul = h('ul', 'c-doc-list');
			while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
				ul.append(h('li', '', lines[i]!.replace(/^\s*[-*•]\s+/, '')));
				i++;
			}
			root.append(ul);
			continue;
		}
		if (/^\s*\d+[.)]\s+/.test(line)) {
			const ol = h('ol', 'c-doc-list');
			while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
				ol.append(h('li', '', lines[i]!.replace(/^\s*\d+[.)]\s+/, '')));
				i++;
			}
			root.append(ol);
			continue;
		}
		const para: string[] = [line];
		i++;
		while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|\s*[-*•]\s|\s*\d+[.)]\s|\s*\|)/.test(lines[i]!)) {
			para.push(lines[i]!);
			i++;
		}
		root.append(h('p', 'c-doc-p', para.join(' ')));
	}
	return root;
}

function renderSheetView(sheet: ExtractedSheet, s: Strings): HTMLElement {
	const wrap = h('div', 'c-doc-sheet');
	wrap.append(
		h(
			'div',
			'c-doc-sheet-meta',
			t(s.sheetRowsInfo, { shown: sheet.rows.length, total: sheet.totalRows }),
		),
	);
	const table = h('table', 'c-doc-table');
	if (sheet.headers.length) {
		const thead = h('thead');
		const thr = h('tr');
		for (const col of sheet.headers) thr.append(h('th', '', col));
		thead.append(thr);
		table.append(thead);
	}
	const tbody = h('tbody');
	for (const row of sheet.rows) {
		const tr = h('tr');
		const cols = Math.max(sheet.headers.length, row.length);
		for (let c = 0; c < cols; c++) tr.append(h('td', '', row[c] ?? ''));
		tbody.append(tr);
	}
	table.append(tbody);
	wrap.append(h('div', 'c-doc-table-wrap c-scroll', table));
	return wrap;
}

/** Preview dialog (with optional side-by-side dock) for uploaded text, audio, video, PDF, or Office documents. */
export function openAttachmentViewer(att: PreviewAttachment, s: Strings, options?: AttachmentViewerOptions): void {
	activeDock?.close();
	const textBody = att.text ?? att.pasted;
	const kind = attachmentPreviewKind(att.mime ?? '', att.name, textBody !== undefined);
	const officeKind = officeDocumentKind(att.mime ?? '', att.name);
	const isDoc = kind === 'pdf' || officeKind !== null;
	const safeUrl = att.url && SAFE_ATTACHMENT_URL.test(att.url) ? att.url : undefined;
	let generatedUrl = '';
	const b64 = att.base64 ?? att.data;
	if (!safeUrl && textBody !== undefined && typeof URL?.createObjectURL === 'function') {
		generatedUrl = URL.createObjectURL(new Blob([textBody], { type: 'text/plain; charset=utf-8' }));
	} else if (!safeUrl && b64 && typeof URL?.createObjectURL === 'function') {
		try {
			generatedUrl = URL.createObjectURL(new Blob([base64ToBytes(b64)], { type: safeBlobMime(att.mime ?? '', att.name) }));
		} catch {
			// Ignore malformed base64 and fall back to metadata / extract.
		}
	}
	const downloadUrl = safeUrl || generatedUrl;
	let markdownCopy = textBody ?? '';
	let disposed = false;

	const cleanup = () => {
		if (disposed) return;
		disposed = true;
		if (generatedUrl) URL.revokeObjectURL(generatedUrl);
	};

	const rootContent = h('div', 'c-att-viewer-root');
	const metaParts: string[] = [];
	if (officeKind === 'word') metaParts.push(s.wordKind);
	else if (officeKind === 'sheet') metaParts.push(s.sheetKind);
	else if (officeKind === 'slides') metaParts.push(s.slidesKind);
	else if (kind === 'pdf') metaParts.push('PDF');
	if (typeof att.size === 'number' && att.size > 0) metaParts.push(formatSize(att.size));
	else if (textBody !== undefined) metaParts.push(`${lineCount(textBody)}`);
	if (att.mime) metaParts.push(att.mime);
	if (metaParts.length) rootContent.append(h('div', 'c-att-dlg-meta', metaParts.join(' · ')));

	const bodySlot = h('div', 'c-att-stage');
	rootContent.append(bodySlot);

	const actions = h('div', 'c-dialog-actions');
	const dockBtn = isDoc ? gButton(s.dockSide, 'secondary') : null;
	if (dockBtn) actions.append(dockBtn);

	let copyMdBtn: HTMLButtonElement | null = null;
	if (textBody !== undefined) {
		bodySlot.append(h('pre', 'c-pre c-scroll c-att-dlg-pre', textBody));
		actions.append(copyButton(() => textBody, { copy: s.copy, copied: s.copied }, true, 'g-button g-secondary'));
	} else if (kind === 'pdf' && downloadUrl) {
		const frame = h('iframe', 'c-att-pdf-frame');
		frame.title = att.name;
		frame.src = `${downloadUrl}#toolbar=0&navpanes=0&pagemode=none&view=FitH`;
		bodySlot.append(frame);
		if (options?.extract) {
			void options
				.extract({ maxChars: 24000 })
				.then((doc) => {
					if (disposed) return;
					if (doc.markdown) markdownCopy = doc.markdown;
					if (doc.emptyTextLayer) bodySlot.append(h('div', 'c-att-hint', s.scannedPdfHint));
				})
				.catch(() => {});
		}
	} else if (isDoc && options?.extract) {
		const status = h('div', 'c-doc-loading', s.extractingDoc);
		bodySlot.append(status);
		const renderDoc = (doc: ExtractedDoc) => {
			if (disposed) return;
			markdownCopy = doc.markdown || '';
			if (copyMdBtn && markdownCopy) copyMdBtn.hidden = false;
			bodySlot.replaceChildren();
			if (doc.emptyTextLayer) {
				bodySlot.append(h('p', 'c-dialog-text', doc.hint || s.scannedPdfHint));
				return;
			}
			if (doc.sheets?.length) {
				const sheets = doc.sheets;
				const bar = h('div', 'c-doc-tabs');
				const sheetHost = h('div', 'c-doc-sheet-host');
				const showSheet = (sheet: ExtractedSheet) => {
					for (const b of bar.querySelectorAll<HTMLButtonElement>('.c-doc-tab')) {
						b.dataset.active = b.dataset.sheet === sheet.name ? '1' : '0';
					}
					sheetHost.replaceChildren(renderSheetView(sheet, s));
				};
				for (const sh of sheets) {
					const tab = h('button', 'c-doc-tab', sh.name);
					tab.type = 'button';
					tab.dataset.sheet = sh.name;
					tab.addEventListener('click', () => {
						if (sh.rows.length || !options.extract) showSheet(sh);
						else {
							sheetHost.replaceChildren(h('div', 'c-doc-loading', s.extractingDoc));
							void options
								.extract({ sheet: sh.name })
								.then((next) => {
									const found = next.sheets?.find((x) => x.name === sh.name) ?? next.sheets?.[0];
									if (found) showSheet(found);
								})
								.catch((e) => sheetHost.replaceChildren(h('p', 'c-dialog-text', String(e))));
						}
					});
					bar.append(tab);
				}
				bodySlot.append(bar, sheetHost);
				showSheet(sheets[0]!);
				return;
			}
			if (doc.slides?.length) {
				const deck = h('div', 'c-doc-slides c-scroll');
				for (const sl of doc.slides) {
					const card = h('section', 'c-doc-slide');
					const head = h('div', 'c-doc-slide-head', h('span', 'c-doc-slide-num', t(s.slideNumber, { n: sl.number })));
					if (sl.title) head.append(h('strong', 'c-doc-slide-title', sl.title));
					card.append(head);
					if (sl.markdown) card.append(renderMarkdownSafe(sl.markdown));
					deck.append(card);
				}
				bodySlot.append(deck);
				return;
			}
			if (doc.markdown) {
				bodySlot.append(h('div', 'c-doc-scroll c-scroll', renderMarkdownSafe(doc.markdown)));
				return;
			}
			bodySlot.append(h('p', 'c-dialog-text', downloadUrl ? s.binaryNoPreview : s.legacyNoPreview));
		};
		void options
			.extract()
			.then(renderDoc)
			.catch((err) => {
				if (disposed) return;
				bodySlot.replaceChildren(h('p', 'c-dialog-text', err instanceof Error ? err.message : String(err)));
			});
	} else if (kind === 'video' && downloadUrl) {
		const video = h('video', 'c-att-dlg-media');
		video.src = downloadUrl;
		video.controls = true;
		video.playsInline = true;
		video.preload = 'metadata';
		bodySlot.append(video);
	} else if (kind === 'audio' && downloadUrl) {
		const audio = h('audio', 'c-att-dlg-audio');
		audio.src = downloadUrl;
		audio.controls = true;
		audio.preload = 'metadata';
		bodySlot.append(audio);
	} else if (downloadUrl) {
		bodySlot.append(h('p', 'c-dialog-text', s.binaryNoPreview));
	} else {
		bodySlot.append(h('p', 'c-dialog-text', s.legacyNoPreview));
	}

	if (isDoc) {
		copyMdBtn = copyButton(() => markdownCopy, { copy: s.copyMarkdown, copied: s.copied }, true, 'g-button g-secondary');
		copyMdBtn.hidden = !markdownCopy;
		actions.append(copyMdBtn);
	}
	if (kind === 'pdf' && downloadUrl) {
		const open = h('a', 'g-button g-primary', s.openNewTab);
		open.href = downloadUrl;
		open.target = '_blank';
		open.rel = 'noopener noreferrer';
		actions.append(open);
	}
	if (downloadUrl) {
		const dl = h('a', kind === 'pdf' ? 'g-button g-secondary' : 'g-button g-primary', s.viewerDownload);
		dl.href = downloadUrl;
		dl.download = att.name;
		actions.append(dl);
	}
	if (actions.children.length) rootContent.append(actions);

	let docked = false;
	const openInModal = () => {
		docked = false;
		if (dockBtn) dockBtn.textContent = s.dockSide;
		const m = modal(att.name, {
			size: isDoc || textBody !== undefined ? 'lg' : 'md',
			closeLabel: s.close,
			cls: isDoc ? 'c-att-dialog c-att-dialog-doc' : 'c-att-dialog',
			onClose: () => {
				if (!docked) cleanup();
			},
		});
		m.body.append(rootContent);
		if (dockBtn) {
			dockBtn.onclick = () => {
				const appRoot = document.querySelector<HTMLElement>('.c-app');
				if (!appRoot) return;
				docked = true;
				m.close();
				openInDock(appRoot);
			};
		}
		m.show();
	};

	const openInDock = (appRoot: HTMLElement) => {
		docked = true;
		if (dockBtn) dockBtn.textContent = s.undockModal;
		const aside = h('aside', 'c-att-dock');
		const head = h('header', 'c-att-dock-head');
		head.append(h('h2', 'c-att-dock-title', att.name));
		const closeDock = () => {
			aside.remove();
			delete appRoot.dataset.docDock;
			if (activeDock === dockHandle) activeDock = null;
		};
		const dockHandle = {
			close: () => {
				closeDock();
				cleanup();
			},
		};
		activeDock = dockHandle;
		const closeBtn = iconButton('x', s.close, () => dockHandle.close(), 'c-icon-btn');
		head.append(closeBtn);
		aside.append(head, h('div', 'c-att-dock-body', rootContent));
		if (dockBtn) {
			dockBtn.onclick = () => {
				closeDock();
				openInModal();
			};
		}
		appRoot.dataset.docDock = 'open';
		appRoot.append(aside);
	};

	openInModal();
}
