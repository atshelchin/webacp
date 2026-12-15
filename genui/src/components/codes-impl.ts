// The DOM side of qrcode and lumencode, loaded on first use; the specs are in codes.ts.
import { t } from '../i18n/i18n.ts';
import { icon } from '../icons/icons.ts';
import { type QrCode, type QrEcc, encodeQr } from '../scan/qr.ts';
import type { ComponentImpl, Ctx, Props } from '../core/registry.ts';
import { formatBytes, strings } from './codes.ts';
import { h, setText, tokens } from './layout.ts';
import { codeButton, lumenControls } from './lumen-controls.ts';
import '../i18n/i18n-more.ts';

function download(blob: Blob, name: string): void {
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = name;
	a.rel = 'noopener';
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---- qrcode -------------------------------------------------------------------------

const SVG = 'http://www.w3.org/2000/svg';
const QUIET_MODULES = 4;

/** Our QR, never version 23: jsQR 1.4.0 (and so every scanner built on it) has a wrong
 * alignment table there, and the next version always fits. */
export function qrFor(value: string, ecc: QrEcc): QrCode {
	const q = encodeQr(value, { ecc });
	return q.version === 23 ? encodeQr(value, { ecc, minVersion: 24 }) : q;
}

/** One path for all dark modules (row runs), black on a white quiet zone. */
export function qrSvg(q: QrCode, label: string): SVGSVGElement {
	const n = q.size + 2 * QUIET_MODULES;
	const svg = document.createElementNS(SVG, 'svg');
	svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
	svg.setAttribute('shape-rendering', 'crispEdges');
	svg.setAttribute('role', 'img');
	svg.setAttribute('aria-label', label);
	svg.setAttribute('class', 'g-qrcode-svg');
	const bg = document.createElementNS(SVG, 'rect');
	bg.setAttribute('width', String(n));
	bg.setAttribute('height', String(n));
	bg.setAttribute('fill', '#ffffff');
	let d = '';
	for (let y = 0; y < q.size; y++) {
		for (let x = 0; x < q.size; ) {
			if (!q.modules[y * q.size + x]) {
				x++;
				continue;
			}
			let run = 1;
			while (x + run < q.size && q.modules[y * q.size + x + run]) run++;
			d += `M${x + QUIET_MODULES} ${y + QUIET_MODULES}h${run}v1h-${run}z`;
			x += run;
		}
	}
	const path = document.createElementNS(SVG, 'path');
	path.setAttribute('d', d);
	path.setAttribute('fill', '#000000');
	svg.append(bg, path);
	return svg;
}

function qrPng(q: QrCode): Promise<Blob | null> {
	const scale = 8;
	const n = (q.size + 2 * QUIET_MODULES) * scale;
	const c = document.createElement('canvas');
	c.width = c.height = n;
	const g = c.getContext('2d')!;
	g.fillStyle = '#fff';
	g.fillRect(0, 0, n, n);
	g.fillStyle = '#000';
	for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (q.modules[y * q.size + x]) g.fillRect((x + QUIET_MODULES) * scale, (y + QUIET_MODULES) * scale, scale, scale);
	return new Promise((r) => c.toBlob(r, 'image/png'));
}

const qrState = new WeakMap<Element, { q: QrCode | null }>();

export const qrcode: ComponentImpl = {
	create() {
		const s = strings();
		const el = h('figure', 'g-qrcode');
		const frame = h('div', 'g-qrcode-frame');
		const error = h('p', 'g-qrcode-error');
		error.setAttribute('role', 'alert');
		error.hidden = true;
		const actions = h('div', 'g-qrcode-actions');
		const svgBtn = codeButton('g-qrcode-svg-btn', 'download', s.qrDownloadSvg);
		const pngBtn = codeButton('g-qrcode-png-btn', 'download', s.qrDownloadPng);
		actions.append(svgBtn, pngBtn);
		el.append(frame, error, h('figcaption', 'g-qrcode-caption'), actions);
		const state = { q: null as QrCode | null };
		qrState.set(el, state);
		svgBtn.addEventListener('click', () => {
			const svg = frame.querySelector('svg');
			if (svg) download(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }), 'qrcode.svg');
		});
		pngBtn.addEventListener('click', async () => {
			const blob = state.q && (await qrPng(state.q));
			if (blob) download(blob, 'qrcode.png');
		});
		return el;
	},
	update(el, p, changed) {
		const s = strings();
		const state = qrState.get(el)!;
		const [frame, error, caption, actions] = el.children as unknown as HTMLElement[];
		tokens(el, p, changed, ['size']);
		if (changed.has('caption')) setText(caption, p.caption);
		if (changed.has('value') || changed.has('ecc') || changed.has('caption')) {
			const value = typeof p.value === 'string' ? p.value : '';
			const ecc = (p.ecc ?? 'M') as QrEcc;
			try {
				state.q = qrFor(value, ecc);
				frame.replaceChildren(qrSvg(state.q, typeof p.caption === 'string' && p.caption ? p.caption : s.qrLabel));
				error.hidden = true;
				el.removeAttribute('data-error');
			} catch {
				state.q = null;
				const max = { L: 2953, M: 2331, Q: 1663, H: 1273 }[ecc];
				frame.replaceChildren();
				error.replaceChildren(icon('circle-alert', { size: 16 }), t(s.qrTooLong, { bytes: String(new TextEncoder().encode(value).length), max: String(max) }));
				error.hidden = false;
				el.setAttribute('data-error', '');
			}
		}
		actions.hidden = !p.download || !state.q;
	},
};

// ---- lumencode ----------------------------------------------------------------------

function fromBase64(value: string): Uint8Array | null {
	let b = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b) || b.length % 4 === 1) return null;
	b = b.replace(/=+$/, '');
	b += '='.repeat((4 - (b.length % 4)) % 4);
	try {
		const bin = atob(b);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

interface LumenInstance {
	update(p: Props, changed: ReadonlySet<string>): void;
}
const lumenInstances = new WeakMap<Element, LumenInstance>();

function lumenInstance(el: HTMLElement, ctx: Ctx): LumenInstance {
	const s = strings();
	const caption = h('figcaption', 'g-lumen-caption');
	let props: Props = {};
	let payloadKey = '';
	const controls = lumenControls(el, s, formatBytes, {
		caption,
		settings: () => ({ mode: props.mode ?? 'c4', ecc: props.ecc ?? 'medium', fps: typeof props.fps === 'number' ? props.fps : 12 }),
	});
	ctx.onCleanup(controls.destroy);

	function load() {
		let bytes: Uint8Array | null = null;
		let name = typeof props.name === 'string' && props.name.trim() ? props.name.trim().slice(0, 120) : '';
		if (typeof props.data === 'string' && props.data) {
			bytes = fromBase64(props.data);
			if (!bytes) return controls.clear(s.lumenBadData);
			name ||= 'file.bin';
		} else if (typeof props.text === 'string' && props.text) {
			bytes = new TextEncoder().encode(props.text);
			name ||= 'message.txt';
		}
		if (!bytes) return controls.clear();
		void controls.load(bytes, name);
	}

	return {
		update(p, changed) {
			props = p;
			if (changed.has('caption')) setText(caption, p.caption);
			const key = JSON.stringify([p.data ?? null, p.data ? null : (p.text ?? null), p.name ?? null]);
			if (key !== payloadKey) {
				payloadKey = key;
				load();
				return;
			}
			if (changed.has('mode') || changed.has('ecc') || changed.has('fps')) controls.configure();
		},
	};
}

export const lumencode: ComponentImpl = {
	create(ctx) {
		const el = h('figure', 'g-lumen');
		lumenInstances.set(el, lumenInstance(el, ctx));
		return el;
	},
	update(el, p, changed) {
		lumenInstances.get(el)?.update(p, changed);
	},
};
