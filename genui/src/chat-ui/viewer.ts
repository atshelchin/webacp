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
import { gButton, h, icon, iconButton, modal } from './dom.ts';
import '../i18n/i18n-more.ts';

const SAFE_SRC = /^(?:data:image\/(?:png|jpeg|gif|webp);base64,|blob:|https:\/\/|\/(?!\/)|\.\/)/;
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
