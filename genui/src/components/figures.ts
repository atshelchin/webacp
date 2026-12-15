// Figures: `graph` (function plots: explicit and implicit curves, points, segments,
// parameter sliders; pan / zoom / trace) and `chart` (bar, line, area, pie, donut,
// scatter; several series, stacking, tooltips, keyboard, legend toggles).
// The specs only: the DOM side (figures-impl.ts) loads on first use, the guide text
// (figures-guide.ts) when the agent asks for it.
import { registerGuide } from '../core/guides.ts';
import { P } from '../core/protocol.ts';
import type { ComponentDef } from '../core/registry.ts';

const impl = () => import('./figures-impl.ts');
/** chart heights by the `height` prop (figures-impl.ts HEIGHTS), else ≈ width × 0.55. */
const CHART_HEIGHTS: Record<string, number> = { sm: 160, md: 240, lg: 320 };

export const figures: ComponentDef[] = [
	{
		type: 'graph',
		summary: 'Function plot (pan/zoom): y = f(x) and implicit curves in plain math ("a*x^2+b"), points, segments, parameter sliders. Guide topic "figures".',
		children: 'none',
		props: {
			functions: P.data({ required: true, maxItems: 12, shape: '[{fn?:"x^3-2x",implicit?:"x^2+y^2=4",label?,color?:"c1".."c6"}]' }),
			points: P.data({ maxItems: 200, shape: '[{x,y,label?,color?}]', doc: 'x/y may use params ("a")' }),
			lines: P.data({ maxItems: 100, shape: '[{from:[x,y],to:[x,y],label?,color?,dashed?}]' }),
			params: P.data({ maxItems: 8, shape: '[{name,min,max,step?,value?,label?}]', doc: 'sliders' }),
			x: P.data({ maxItems: 2, shape: '[min,max]', doc: 'default [-5,5]' }),
			y: P.data({ maxItems: 2, shape: '[min,max]' }),
			equal: P.boolean({ default: false, doc: 'one unit as long on y as on x (a circle looks round): the y range follows the plot\'s shape, centred on y' }),
			caption: P.string({ maxLength: 300 }),
		},
		load: async () => (await impl()).graph,
		// The plot (width × 0.62, 240–380 px) and the legend / caption line under it.
		skeleton: () => ({ ratio: 0.62, min: 240 + 36, max: 380 + 36 }),
	},
	{
		type: 'chart',
		summary: 'Data chart: bar, line, area, pie, donut, scatter; several series, optionally stacked; values on hover/tap/keys.',
		children: 'none',
		props: {
			kind: P.enum(['bar', 'line', 'area', 'pie', 'donut', 'scatter'], { default: 'bar' }),
			categories: P.data({ maxItems: 500, shape: '["Q1","Q2",…]', doc: 'x or slice labels' }),
			series: P.data({ maxItems: 12, shape: '[{name?,data:[number|null…] or [[x,y]…],color?:"c1".."c6"}]', doc: 'pie: first series; scatter: [x,y] pairs' }),
			data: P.data({ maxItems: 200, shape: '[{label,value:number}]', doc: 'or one series in this form' }),
			stacked: P.boolean({ default: false }),
			x: P.data({ shape: '{label?}' }),
			y: P.data({ shape: '{label?,unit?,min?,max?}', doc: 'unit: "%", "$", "kg"…' }),
			title: P.string({ doc: 'shown above' }),
			caption: P.string({ maxLength: 300 }),
			height: P.enum(['sm', 'md', 'lg'], { doc: 'default: follows the width' }),
		},
		load: async () => (await impl()).chart,
		skeleton: (p) => {
			const extra = (p.title ? 28 : 0) + (p.caption ? 24 : 0);
			const fixed = CHART_HEIGHTS[p.height as string];
			return fixed ? { height: fixed + extra } : { ratio: 0.55, min: 220 + extra, max: 340 + extra };
		},
	},
];

registerGuide('figures', 'Charts, function graphs and calculations', async () => (await import('./figures-guide.ts')).FIGURES_GUIDE);
