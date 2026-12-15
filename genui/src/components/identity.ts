import { registerGuide } from '../core/guides.ts';
import { P } from '../core/protocol.ts';
import type { ComponentDef } from '../core/registry.ts';
import { h, tokens } from './layout.ts';

// The artwork and hashing live in an on-demand chunk (the upstream package carries its
// ~85 KB sprite). The SVG is shown through <img src="data:image/svg+xml;base64,…">:
// an image document runs no scripts and its ids cannot clash with the page.

type Lib = typeof import('../algo/identicon.ts');
let lib: Promise<Lib> | undefined;
const load = () => (lib ??= import('../algo/identicon.ts'));

// The sandbox libraries' reference (src/algo/guide.ts), loaded when the agent asks for it.
registerGuide('libs', 'Sandbox libraries: Ethereum/ABI, crypto, post-quantum, WebAuthn, zip, identicons', async () => (await import('../algo/guide.ts')).libsGuide());

const MAX_VALUE = 1024;
const CACHE_SIZE = 256;
const cache = new Map<string, string>();
/** The value each element shows (or is loading), so a late result for an old value is dropped. */
const showing = new WeakMap<Element, string>();

async function dataUrl(value: string): Promise<string> {
	const hit = cache.get(value);
	if (hit) return hit;
	const url = await (await load()).identicon.dataUrl(value);
	if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
	cache.set(value, url);
	return url;
}

function show(el: HTMLElement, value: string): void {
	const img = el.firstElementChild as HTMLImageElement;
	showing.set(el, value);
	el.removeAttribute('data-loaded');
	img.removeAttribute('src');
	if (!value || value.length > MAX_VALUE) return;
	dataUrl(value).then(
		(url) => {
			if (showing.get(el) !== value) return;
			img.src = url;
			el.setAttribute('data-loaded', '');
		},
		() => {}, // stays the placeholder
	);
}

export const identity: ComponentDef[] = [
	{
		type: 'identicon',
		summary: 'Nimiq identicon: a deterministic avatar for an address or any string.',
		children: 'none',
		props: {
			value: P.string({ required: true, doc: 'address or any string, hashed exactly as given (normalise case first); up to 1024 characters' }),
			size: P.enum(['sm', 'md', 'lg', 'xl'], { default: 'md', doc: '24 / 40 / 64 / 96 px' }),
			shape: P.enum(['hexagon', 'circle'], { default: 'hexagon', doc: 'Nimiq hexagon, or cropped to a circle' }),
			label: P.string({ doc: 'accessible name; default "Identicon for <value>"' }),
		},
		create() {
			const el = h('span', 'g-identicon');
			el.setAttribute('role', 'img');
			const img = h('img', 'g-identicon-img');
			img.alt = '';
			img.decoding = 'async';
			img.draggable = false;
			el.append(img);
			return el;
		},
		update(el, p, changed) {
			tokens(el, p, changed, ['size', 'shape']);
			const value = typeof p.value === 'string' ? p.value : '';
			if (changed.has('value') || changed.has('label')) el.setAttribute('aria-label', p.label || (value ? `Identicon for ${value}` : 'Identicon'));
			if (changed.has('value')) show(el, value);
		},
	},
];
