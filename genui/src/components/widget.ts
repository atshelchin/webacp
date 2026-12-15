// `widget`: agent-written HTML/CSS/JS in an isolated sandbox (src/widget/*, the host page
// src/widget-host.*). `model`: a .glb viewer built on the same sandbox with trusted,
// built-in content. The agent's long reference is the guide topic "widget".
// The specs only: the DOM side (widget-impl.ts) loads on first use, the guide text when
// the agent asks for it.
import { registerGuide } from '../core/guides.ts';
import { LIMITS, P } from '../core/protocol.ts';
import type { ComponentDef } from '../core/registry.ts';
import { checkExternal } from '../widget/consent.ts';

registerGuide('widget', 'Sandboxed widgets (HTML/CSS/JS), the design kit, 3D, physics and models', async () => (await import('../widget/guide.ts')).widgetGuide());

const impl = () => import('./widget-impl.ts');
/** First heights by `height` (src/widget/card.ts), and the bar under the surface. */
const HEIGHTS: Record<string, number> = { sm: 160, md: 320, lg: 480, xl: 640 };
const BAR = 44;

const HEIGHT = ['sm', 'md', 'lg', 'xl'] as const;
/** The .glb a model fetches itself, at most. */
export const MODEL_MAX_BYTES = 8 * 1024 * 1024;

export const widgets: ComponentDef[] = [
	{
		type: 'widget',
		summary:
			'Agent-written HTML/CSS/JS in an isolated sandbox with the app\'s design kit (no network; built-in three/matter/d3/katex). Only for interaction no other component can do; read ui_guide("widget") first.',
		children: 'none',
		props: {
			html: P.string({ required: true, bindable: false, maxLength: LIMITS.longString, doc: 'the widget: HTML with inline <style> and <script>' }),
			title: P.string({ doc: 'what it is, shown with the block' }),
			data: P.data({ doc: 'JSON the widget reads as genui.data; bound to state it updates live' }),
			bind: P.path({ doc: 'state path genui.set(value) writes (the widget\'s one output)' }),
			external: P.data({
				bindable: false,
				maxItems: 5,
				shape: '["https://cdn.example.com"]',
				check: checkExternal,
				doc: 'other sites it loads code or files from; the person must approve each, so avoid it',
			}),
			height: P.enum(HEIGHT, { doc: 'first height before the content measures itself (160/320/480/640 px)' }),
		},
		load: async () => (await impl()).widget,
		skeleton: (p) => ({ height: (HEIGHTS[p.height as string] ?? 180) + BAR }),
	},
	{
		type: 'model',
		summary: 'A 3D .glb model in the app\'s style: studio light, palette colors, drag to turn, zoom, full screen (built in; runs in the widget sandbox).',
		children: 'none',
		props: {
			src: P.url('media', { bindable: false, doc: 'same-origin path of a .glb (≤ 8 MB)' }),
			data: P.string({ maxLength: LIMITS.longString, doc: 'or the .glb as base64 (e.g. bound to a file the computer read)' }),
			color: P.enum(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'parts', 'keep'], { doc: 'one palette color, one per part, or its own materials (default: own if any, else c1)' }),
			caption: P.string({ doc: 'one short line under the model' }),
			title: P.string({ doc: 'what the model is' }),
		},
		load: async () => (await impl()).model,
		skeleton: () => ({ height: HEIGHTS.md + BAR }),
	},
];
