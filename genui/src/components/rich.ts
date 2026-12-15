// Rich-content components: Mermaid diagrams and icons.
import { ICON_NAMES, type IconName, icon } from '../icons/icons.ts';
import { LIMITS, P } from '../core/protocol.ts';
import { registerGuide } from '../core/guides.ts';
import type { ComponentDef } from '../core/registry.ts';
import { diagramBlock, MAX_DIAGRAM } from '../rich/diagram.ts';
import { h, hooks, tokens } from './layout.ts';

/** The `icon` prop other components share: a Lucide icon name (listed once, under "icon"). */
export const iconProp = (doc = 'leading icon') => P.enum(ICON_NAMES, { shape: 'icon name', doc });

/** An icon element for a component prop value; null when the name is not an icon. */
export function iconFor(name: unknown, size = 16): SVGSVGElement | null {
	return typeof name === 'string' && (ICON_NAMES as string[]).includes(name) ? icon(name as IconName, { size }) : null;
}

registerGuide('icons', 'Icon names (Lucide) for icon props', () => `Icon names usable in "icon" nodes and icon props (${ICON_NAMES.length}):\n${ICON_NAMES.join(', ')}`);

const SIZES: Record<string, number> = { sm: 16, md: 20, lg: 28 };

export const rich: ComponentDef[] = [
	{
		type: 'diagram',
		summary: 'Mermaid diagram (flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, gantt, timeline, mindmap, pie…) in the app\'s colors; can be viewed larger.',
		children: 'none',
		props: {
			source: P.string({ required: true, maxLength: Math.min(MAX_DIAGRAM, LIMITS.longString), doc: 'Mermaid text' }),
			caption: P.string({ doc: 'text under the diagram' }),
		},
		create(ctx) {
			const view = diagramBlock('', undefined);
			ctx.onCleanup(view.dispose);
			const el = h('div', 'g-diagram');
			el.append(view.el);
			hooks.set(el, () => {
				view.setCaption(ctx.props.caption);
				view.setSource(String(ctx.props.source ?? ''));
			});
			return el;
		},
		update(el) {
			hooks.get(el)!();
		},
	},
	{
		type: 'icon',
		summary: 'Icon in the text color or a tone; decorative unless it has a label.',
		children: 'none',
		props: {
			name: P.enum(ICON_NAMES, { required: true, shape: 'Lucide name', doc: 'e.g. "house", "settings", "check", "trash", "rocket"; ui_guide topic "icons" lists all' }),
			size: P.enum(['sm', 'md', 'lg'], { default: 'md', doc: '16, 20 or 28 px' }),
			tone: P.enum(['default', 'muted', 'primary', 'success', 'warning', 'error'], { default: 'default' }),
			label: P.string({ maxLength: 200, doc: 'accessible name; omit when the icon only decorates' }),
		},
		create: () => h('span', 'g-icon-box'),
		update(el, p, changed) {
			tokens(el, p, changed, ['size', 'tone']);
			if (!changed.has('name') && !changed.has('label') && !changed.has('size')) return;
			const svg = iconFor(p.name, SIZES[p.size] ?? 20);
			el.replaceChildren(...(svg ? [svg] : []));
			if (p.label) {
				el.setAttribute('role', 'img');
				el.setAttribute('aria-label', p.label);
				el.title = p.label;
			} else {
				el.removeAttribute('role');
				el.removeAttribute('aria-label');
				el.removeAttribute('title');
			}
		},
	},
];
