// A Mermaid diagram's view, made at once: its <figure> with the loading dots, filled by
// ./mermaid.ts (a chunk of its own, loaded with the first diagram) into the same element,
// so the rich renderer and the `diagram` component keep the node they were given.
import type { DiagramView } from './mermaid.ts';

export type { DiagramView };

/** Longest Mermaid source drawn. */
export const MAX_DIAGRAM = 50_000;

let loading: Promise<typeof import('./mermaid.ts')> | null = null;
const load = () =>
	(loading ??= import('./mermaid.ts').catch((e) => {
		loading = null;
		throw e;
	}));

export function diagramBlock(source: string, caption?: string): DiagramView {
	const el = document.createElement('figure');
	el.className = 'g-rich-diagram';
	el.dataset.state = 'loading';
	const body = document.createElement('div');
	body.className = 'g-rich-diagram-body';
	const dots = document.createElement('span');
	dots.className = 'g-rich-dots';
	dots.setAttribute('aria-hidden', 'true');
	dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
	body.append(dots);
	el.append(body);
	let src = source;
	let cap = caption;
	let real: DiagramView | null = null;
	let disposed = false;
	const start = () =>
		load().then(
			(m) => {
				if (disposed) return;
				real = m.diagramBlock(src, cap, el);
			},
			() => {
				// The source stays readable; the next diagram asks again.
				if (disposed) return;
				el.dataset.state = 'error';
				const pre = document.createElement('pre');
				pre.className = 'g-rich-diagram-source';
				pre.tabIndex = 0;
				pre.textContent = src;
				body.replaceChildren(pre);
			},
		);
	void start();
	return {
		el,
		setSource(next) {
			src = next;
			real?.setSource(next);
		},
		setCaption(next) {
			cap = next;
			real?.setCaption(next);
		},
		dispose() {
			disposed = true;
			real?.dispose();
		},
	};
}
