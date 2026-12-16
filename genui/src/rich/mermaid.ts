// Diagrams written in Mermaid, drawn in the page's colors and type. mermaid is loaded
// with import() only when a diagram appears; `securityLevel: 'strict'`. Its SVG is
// parsed into an inert document (DOMParser), scrubbed (no scripts, handlers, external
// references or CSS url()s) and imported, never assigned through innerHTML. Rendered
// SVG is cached per (color scheme, source); diagrams redraw when the scheme changes.
// This module is a chunk itself: ./diagram.ts makes the view's element and loads it.
import { loadOnce } from '../load-once.ts';
import { icon } from '../icons/icons.ts';
import { MAX_DIAGRAM } from './diagram.ts';
import { labels } from './labels.ts';
import { whenNear } from './near.ts';

const loadMermaid = loadOnce(async () => (await import('mermaid')).default);

// ---- Theme from our tokens ------------------------------------------------------------

type RGB = [number, number, number];
const hexRgb = (s: string): RGB | null => {
	const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s.trim());
	if (!m) return null;
	const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
	return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
};
const rgbHex = (c: RGB) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
/** `a` moved toward `b` by `t` (0..1). */
const mix = (a: string, b: string, t: number) => {
	const x = hexRgb(a);
	const y = hexRgb(b);
	return x && y ? rgbHex(x.map((v, i) => v + (y[i] - v) * t) as RGB) : a;
};

const DEFAULTS: Record<string, string> = {
	background: '#ffffff',
	surface: '#ffffff',
	foreground: '#18181b',
	muted: '#63636e',
	border: '#e4e4e7',
	primary: '#2563eb',
	link: '#2563eb',
};

interface Theme {
	key: string;
	vars: Record<string, string>;
	font: string;
}

function readTheme(): Theme {
	const cs = getComputedStyle(document.documentElement);
	const tok = (name: string, fallback: string) => {
		const v = cs.getPropertyValue(`--color-${name}`).trim();
		return hexRgb(v) ? v.toLowerCase() : fallback;
	};
	const t: Record<string, string> = {};
	for (const [k, v] of Object.entries(DEFAULTS)) t[k] = tok(k, v);
	const chart = [1, 2, 3, 4, 5, 6].map((i) => tok(`chart-${i}`, t.primary));
	const dark = (hexRgb(t.surface) ?? [255, 255, 255]).reduce((a, b) => a + b, 0) < 384;
	const soft = mix(t.primary, t.surface, dark ? 0.78 : 0.88);
	const edge = mix(t.primary, t.surface, dark ? 0.35 : 0.45);
	const panel = mix(t.foreground, t.surface, dark ? 0.92 : 0.965);
	const scale: Record<string, string> = {};
	chart.forEach((c, i) => {
		scale[`cScale${i}`] = mix(c, t.surface, dark ? 0.72 : 0.84);
		scale[`cScaleLabel${i}`] = t.foreground;
		scale[`cScalePeer${i}`] = c;
		scale[`cScaleInv${i}`] = c;
		scale[`pie${i + 1}`] = c;
		scale[`git${i}`] = c;
	});
	const vars: Record<string, string> = {
		darkMode: dark ? 'true' : 'false',
		fontSize: '14px',
		background: t.surface,
		primaryColor: soft,
		primaryBorderColor: edge,
		primaryTextColor: t.foreground,
		secondaryColor: panel,
		secondaryBorderColor: t.border,
		secondaryTextColor: t.foreground,
		tertiaryColor: panel,
		tertiaryBorderColor: t.border,
		tertiaryTextColor: t.foreground,
		mainBkg: soft,
		nodeBorder: edge,
		nodeTextColor: t.foreground,
		clusterBkg: panel,
		clusterBorder: t.border,
		lineColor: t.muted,
		textColor: t.foreground,
		titleColor: t.foreground,
		edgeLabelBackground: t.surface,
		actorBkg: soft,
		actorBorder: edge,
		actorTextColor: t.foreground,
		actorLineColor: t.muted,
		signalColor: t.muted,
		signalTextColor: t.foreground,
		labelBoxBkgColor: panel,
		labelBoxBorderColor: t.border,
		labelTextColor: t.foreground,
		loopTextColor: t.foreground,
		noteBkgColor: panel,
		noteBorderColor: t.border,
		noteTextColor: t.foreground,
		activationBkgColor: panel,
		activationBorderColor: edge,
		sequenceNumberColor: t.surface,
		pieTitleTextColor: t.foreground,
		pieSectionTextColor: t.foreground,
		pieLegendTextColor: t.foreground,
		pieStrokeColor: t.surface,
		pieOuterStrokeColor: t.border,
		...scale,
	};
	const font = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
	return { key: `${JSON.stringify(vars)}|${font}`, vars, font };
}

// ---- Rendering (serialized: mermaid's configuration is global) ------------------------

let queue: Promise<unknown> = Promise.resolve();
let configured = '';
let seq = 0;
const cache = new Map<string, string>();
/** Mermaid sources longer than this are not drawn. */
export { MAX_DIAGRAM };

function render(source: string, theme: Theme): Promise<string> {
	const key = `${theme.key}\n${source}`;
	const hit = cache.get(key);
	if (hit !== undefined) return Promise.resolve(hit);
	const job = queue.then(async () => {
		const mermaid = await loadMermaid();
		if (configured !== theme.key) {
			mermaid.initialize({
				startOnLoad: false,
				securityLevel: 'strict',
				// Lock security-critical options against `%%{init: ...}%%` diagram directives.
				secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges', 'dompurifyConfig', 'themeCSS', 'flowchart', 'htmlLabels'],
				theme: 'base',
				fontFamily: theme.font,
				themeVariables: theme.vars,
				flowchart: { curve: 'basis', padding: 12, htmlLabels: true },
				sequence: { mirrorActors: false },
				maxTextSize: MAX_DIAGRAM,
				maxEdges: 800,
				suppressErrorRendering: true,
				// Labels: no images or links (they would load or navigate while mermaid measures).
				dompurifyConfig: { FORBID_TAGS: ['img', 'image', 'picture', 'source', 'a', 'style', 'video', 'audio', 'iframe', 'object', 'embed', 'form', 'input', 'button'], FORBID_ATTR: ['style', 'href', 'src', 'srcset'] },
			});
			configured = theme.key;
		}
		const id = `g-mmd-${++seq}`;
		const restore = stylesThroughCssom();
		try {
			await mermaid.parse(source);
			const { svg } = await mermaid.render(id, source);
			if (cache.size >= 40) cache.delete(cache.keys().next().value!);
			cache.set(key, svg);
			return svg;
		} finally {
			restore();
			// mermaid leaves its scratch element behind when it fails
			document.getElementById(`d${id}`)?.remove();
			document.getElementById(id)?.remove();
		}
	});
	queue = job.catch(() => {});
	return job;
}

/** While mermaid draws, it measures its labels in the live page and styles them with style
 * ATTRIBUTES (d3 .attr('style', …)), which the app's CSP refuses (style-src-attr 'none',
 * src/app/csp.ts): they would be reported and not applied while it measures. Until `restore()`,
 * a style attribute is set through CSSOM instead (the same declarations; CSP allows CSSOM). */
function stylesThroughCssom(): () => void {
	const proto = Element.prototype;
	const original = proto.setAttribute;
	const patched = function (this: Element, name: string, value: string): void {
		const style = (this as HTMLElement).style;
		if (name.toLowerCase() === 'style' && style instanceof CSSStyleDeclaration) style.cssText = String(value);
		else original.call(this, name, value);
	};
	proto.setAttribute = patched;
	return () => {
		if (proto.setAttribute === patched) proto.setAttribute = original;
	};
}

// ---- SVG containment -----------------------------------------------------------------

const DROP = new Set(['img', 'image', 'picture', 'source', 'script', 'iframe', 'frame', 'object', 'embed', 'link', 'meta', 'base', 'form', 'input', 'textarea', 'button', 'select', 'audio', 'video', 'animate', 'set', 'animatemotion', 'animatetransform', 'discard', 'template', 'noscript']);
const URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'srcset', 'background', 'ping']);
/** CSS: only url(#fragment) references survive; imports, image-set, comments and escapes go. */
export const cleanCss = (css: string) =>
	css
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => {
			const cp = parseInt(hex, 16);
			return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
		})
		.replace(/\\([\s\S])/g, '$1')
		.replace(/@\s*import[^;]*;?/gi, '')
		.replace(/url\s*\(\s*(?!['"]?#)[^)]*\)/gi, 'none')
		.replace(/image-set\s*\([^)]*\)/gi, 'none')
		.replace(/expression\s*\(/gi, '(');

/** Removes anything active or external from a parsed SVG (in its inert document). */
export function scrubSvg(root: Element): void {
	const walk = (el: Element) => {
		for (const child of [...el.children]) {
			const tag = child.localName.toLowerCase();
			// Only direct-child <style> of the root <svg> (Mermaid's own scoped stylesheet) is kept;
			// any nested <style> (e.g. inside <foreignObject>) could inject unscoped global CSS.
			if (DROP.has(tag) || (tag === 'style' && el !== root)) child.remove();
			else walk(child);
		}
		for (const a of [...el.attributes]) {
			const name = a.name.toLowerCase();
			if (name.startsWith('on')) el.removeAttribute(a.name);
			else if (URL_ATTRS.has(name) && !/^#[\w:.-]*$/.test(a.value.trim())) el.removeAttribute(a.name);
			else if (name === 'style') {
				// Re-applied through CSSOM after import (works under style-src-attr without 'unsafe-inline').
				el.setAttribute('data-g-style', cleanCss(a.value));
				el.removeAttribute(a.name);
			}
		}
		if (el.localName === 'style') el.textContent = cleanCss(el.textContent ?? '');
	};
	walk(root);
}

function toSvg(markup: string): SVGSVGElement | null {
	const doc = new DOMParser().parseFromString(markup, 'text/html');
	const svg = doc.body.querySelector('svg');
	if (!svg) return null;
	scrubSvg(svg);
	const node = document.importNode(svg, true);
	for (const el of [node, ...node.querySelectorAll<SVGElement | HTMLElement>('[data-g-style]')]) {
		const css = el.getAttribute('data-g-style');
		if (css === null) continue;
		el.removeAttribute('data-g-style');
		(el as SVGElement).style.cssText = css;
	}
	return node;
}

// ---- Scheme changes ---------------------------------------------------------------------

const live = new Set<() => void>();
let watching = false;
let lastKey = '';

function watchScheme(): void {
	if (watching) return;
	watching = true;
	const notify = () => {
		const key = readTheme().key;
		if (key === lastKey) return;
		lastKey = key;
		for (const fn of [...live]) fn();
	};
	new MutationObserver(notify).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
	matchMedia('(prefers-color-scheme: dark)').addEventListener('change', notify);
}

// ---- The view -------------------------------------------------------------------------------

export interface DiagramView {
	el: HTMLElement;
	setSource(source: string): void;
	setCaption(caption: string | undefined): void;
	dispose(): void;
}

function dots(): HTMLElement {
	const d = document.createElement('span');
	d.className = 'g-rich-dots';
	d.setAttribute('aria-hidden', 'true');
	d.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
	return d;
}

function enlarge(svg: SVGSVGElement): () => void {
	const d = document.createElement('dialog');
	d.className = 'g-dialog g-rich-lightbox';
	d.dataset.size = 'lg';
	d.setAttribute('aria-label', svg.getAttribute('aria-label') || labels.diagram);
	const head = document.createElement('header');
	head.className = 'g-dialog-head';
	const title = document.createElement('h2');
	title.className = 'g-dialog-title';
	title.textContent = labels.diagram;
	const x = document.createElement('button');
	x.type = 'button';
	x.className = 'g-close';
	x.textContent = '×';
	x.setAttribute('aria-label', labels.close);
	head.append(title, x);
	const body = document.createElement('div');
	body.className = 'g-rich-lightbox-body';
	body.tabIndex = 0;
	body.append(svg.cloneNode(true));
	d.append(head, body);
	x.addEventListener('click', () => d.close());
	d.addEventListener('click', (e) => e.target === d && d.close());
	d.addEventListener('close', () => d.remove());
	document.body.append(d);
	d.showModal();
	return () => d.open && d.close();
}

/** A diagram figure that draws `source` (loading state, then SVG or the source with
 * the reason it could not be drawn). */
/** `into`: the <figure> to build in (./diagram.ts made it); else a new one. */
export function diagramBlock(source: string, caption?: string, into?: HTMLElement): DiagramView {
	const el = into ?? document.createElement('figure');
	el.className = 'g-rich-diagram';
	el.replaceChildren();
	const body = document.createElement('div');
	body.className = 'g-rich-diagram-body';
	const tools = document.createElement('div');
	tools.className = 'g-rich-diagram-tools';
	const big = document.createElement('button');
	big.type = 'button';
	big.className = 'g-rich-icon-button';
	big.title = labels.enlarge;
	big.setAttribute('aria-label', labels.enlarge);
	big.append(icon('maximize', { size: 16 }));
	tools.append(big);
	const problem = document.createElement('p');
	problem.className = 'g-rich-diagram-problem';
	problem.hidden = true;
	const cap = document.createElement('figcaption');
	cap.className = 'g-rich-diagram-caption';
	cap.hidden = true;
	el.append(tools, body, problem, cap);

	let src = '';
	let svg: SVGSVGElement | null = null;
	let generation = 0;
	let disposed = false;
	/** Drawn once it came near the viewport (near.ts); until then a source change only waits. */
	let near = false;
	let stopWaiting = () => {};
	let closeLarge: (() => void) | null = null;
	big.addEventListener('click', () => svg && (closeLarge = enlarge(svg)));

	const fail = (reason: string) => {
		svg = null;
		el.dataset.state = 'error';
		const pre = document.createElement('pre');
		pre.className = 'g-rich-diagram-source';
		pre.tabIndex = 0;
		pre.textContent = src;
		body.replaceChildren(pre);
		problem.textContent = `${labels.unreadable.mermaid} ${reason}`.trim();
		problem.hidden = false;
	};

	const draw = () => {
		if (!near) return;
		const gen = ++generation;
		const text = src.trim();
		if (!text) return fail('');
		if (text.length > MAX_DIAGRAM) return fail(`(over ${MAX_DIAGRAM} characters)`);
		if (!svg) {
			el.dataset.state = 'loading';
			el.setAttribute('aria-busy', 'true');
			body.replaceChildren(dots());
		}
		const theme = readTheme();
		lastKey ||= theme.key;
		render(text, theme).then(
			(markup) => {
				if (disposed || gen !== generation) return;
				const node = toSvg(markup);
				if (!node) return fail('');
				if (!node.getAttribute('aria-label')) node.setAttribute('aria-label', labels.diagram);
				const natural = Number(node.getAttribute('viewBox')?.split(/[\s,]+/)[2]);
				if (natural > 0) node.style.minWidth = `${Math.round(Math.min(natural, Math.max(280, natural * 0.75)))}px`;
				svg = node;
				body.replaceChildren(node);
				el.dataset.state = 'ready';
				problem.hidden = true;
			},
			(e: unknown) => {
				if (disposed || gen !== generation) return;
				const msg = (e instanceof Error ? e.message : String(e ?? '')).split('\n')[0].slice(0, 200);
				fail(msg);
			},
		).finally(() => gen === generation && el.removeAttribute('aria-busy'));
	};

	live.add(draw);
	watchScheme();
	el.dataset.state = 'loading';
	body.replaceChildren(dots());
	stopWaiting = whenNear(el, () => {
		near = true;
		draw();
	});
	const view: DiagramView = {
		el,
		setSource(next) {
			if (next === src) return;
			src = next;
			draw();
		},
		setCaption(text) {
			cap.textContent = text ?? '';
			cap.hidden = !text;
		},
		dispose() {
			disposed = true;
			stopWaiting();
			live.delete(draw);
			closeLarge?.();
		},
	};
	view.setCaption(caption);
	view.setSource(source);
	return view;
}
