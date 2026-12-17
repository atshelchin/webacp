// The DOM side of `widget` and `model`, loaded on first use; the specs are in widget.ts.
import type { Json } from '../core/protocol.ts';
import type { ComponentImpl, Ctx, Props } from '../core/registry.ts';
import { type CardSpec, type WidgetCard, createWidgetCard } from '../widget/card.ts';
import { isWidgetOrigin } from '../widget/consent.ts';
import { MODEL_MAX_BYTES } from './widget.ts';

const cards = new WeakMap<Element, WidgetCard>();

function widgetSpec(p: Props): CardSpec {
	const external = Array.isArray(p.external) ? p.external.filter(isWidgetOrigin).slice(0, 5) : [];
	return { html: typeof p.html === 'string' ? p.html : '', title: p.title ?? '', data: (p.data ?? null) as Json, external, height: p.height };
}

function mountCard(ctx: Ctx, spec: CardSpec, extra: Partial<Parameters<typeof createWidgetCard>[1]> = {}): WidgetCard {
	const card = createWidgetCard(spec, {
		enabled: ctx.widgets !== false,
		onSet: (v) => ctx.write('bind', v),
		onSend: (name, payload, label) => void ctx.run({ type: 'dispatch', name, ...(payload && { payload }), ...(label && { label }) }),
		onApi: ctx.api,
		...extra,
	});
	cards.set(card.el, card);
	ctx.onCleanup(() => card.destroy());
	return card;
}

// ---- model: trusted content; the page fetches the file, the sandbox draws it ----

const MODEL_HTML = `<div class="app"><div id="scene" role="img" aria-label="3D model"></div><div class="row between"><span class="small muted" id="cap"></span><button class="sm ghost" id="reset" disabled>Reset view</button></div><div class="status error" id="err"></div></div>
<script>
(function () {
	var $ = function (id) { return document.getElementById(id); };
	var view = null, current = null, shown = null;
	async function show(d) {
		d = d || {};
		$('cap').textContent = d.caption || 'Drag to turn · pinch or scroll to zoom';
		$('scene').setAttribute('aria-label', d.title || '3D model');
		$('err').textContent = d.error || '';
		if (!d.glb || d.glb === shown) return;
		shown = d.glb;
		try {
			if (!view) {
				view = await genui.three('#scene');
				$('reset').onclick = function () { view.reset(); };
				$('reset').disabled = false;
			}
			if (current) view.scene.remove(current);
			current = await view.model(d.glb, { color: d.color || undefined });
		} catch (e) {
			$('err').textContent = 'This model could not be shown: ' + ((e && e.message) || e);
		}
	}
	show(genui.data);
	genui.onData(show);
})();
</script>`;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function toBase64(bytes: Uint8Array): string {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

/** A same-origin .glb, size-capped, checked for the glTF binary header. */
export async function fetchModel(src: string, signal?: AbortSignal): Promise<string> {
	const url = new URL(src, location.href);
	if (url.origin !== location.origin) throw new Error('the model must be on this site (a same-origin path)');
	const res = await fetch(url, { credentials: 'same-origin', signal });
	if (!res.ok) throw new Error(`the model could not be loaded (${res.status})`);
	if (Number(res.headers.get('content-length') ?? 0) > MODEL_MAX_BYTES) throw new Error('the model is larger than 8 MB');
	const reader = res.body?.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	if (reader) {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > MODEL_MAX_BYTES) throw (await reader.cancel(), new Error('the model is larger than 8 MB'));
			parts.push(value);
		}
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const p of parts) bytes.set(p, at), (at += p.length);
	if (size < 12 || bytes[0] !== 0x67 || bytes[1] !== 0x6c || bytes[2] !== 0x54 || bytes[3] !== 0x46) throw new Error('the file is not a binary glTF (.glb)');
	return toBase64(bytes);
}

interface ModelState {
	card: WidgetCard;
	src?: string;
	glb: string | null;
	error: string;
	abort?: AbortController;
}
const models = new WeakMap<Element, ModelState>();

function modelSpec(p: Props, m: Pick<ModelState, 'glb' | 'error'>): CardSpec {
	const data = { glb: m.glb, color: p.color ?? null, caption: p.caption ?? '', title: p.title ?? '', error: m.error };
	return { html: MODEL_HTML, title: p.title ?? '', data, external: [], height: 'md' };
}

export const widget: ComponentImpl = {
	create(ctx) {
		return mountCard(ctx, widgetSpec(ctx.props)).el;
	},
	update(el, p) {
		cards.get(el)?.update(widgetSpec(p));
	},
};

export const model: ComponentImpl = {
	create(ctx) {
		const state: ModelState = { card: null as unknown as WidgetCard, glb: null, error: '' };
		state.card = mountCard(ctx, modelSpec(ctx.props, state), { builtin: true, kind: '3D model' });
		models.set(state.card.el, state);
		ctx.onCleanup(() => state.abort?.abort());
		return state.card.el;
	},
	update(el, p, changed) {
		const m = models.get(el);
		if (!m) return;
		if (changed.has('data') || changed.has('src')) {
			m.abort?.abort();
			m.error = '';
			const inline = typeof p.data === 'string' ? p.data.replace(/\s+/g, '') : '';
			if (inline) {
				m.glb = BASE64.test(inline) ? inline : null;
				if (!m.glb) m.error = 'The model data is not base64.';
			} else if (typeof p.src === 'string' && p.src !== m.src) {
				m.glb = null;
				const abort = (m.abort = new AbortController());
				fetchModel(p.src, abort.signal).then(
					(glb) => {
						if (abort.signal.aborted) return;
						m.glb = glb;
						m.card.update(modelSpec(p, m));
					},
					(e: unknown) => {
						if (abort.signal.aborted) return;
						m.error = `This model could not be loaded: ${e instanceof Error ? e.message : String(e)}`;
						m.card.update(modelSpec(p, m));
					},
				);
			} else if (!p.src) m.glb = null;
			m.src = typeof p.src === 'string' ? p.src : undefined;
		}
		m.card.update(modelSpec(p, m));
	},
};

/** For tests: the card behind a rendered widget/model element. */
export function cardOf(el: Element): WidgetCard | undefined {
	return cards.get(el);
}

