// The tools this page offers the agent on the person's computer
// (`_webacp/tools/register`, docs/PROTOCOL.md §3.2). Three kinds:
// - interface: show an interactive widget, ask in a form, show a toast;
// - the page's own app: notes;
// - the browser's device capabilities: location, clipboard, camera, files…
// Each is a JSON schema plus a function that runs here, in the page.

import type { Notes } from './notes.svelte.ts';
import * as notifications from '../chat/notifications.ts';

export type ToolResult = { content: any[]; isError?: boolean; structuredContent?: unknown };

export type FormField = {
	name: string;
	label?: string;
	type?: 'text' | 'textarea' | 'number' | 'select' | 'radio' | 'checkbox' | 'date' | 'time' | 'color' | 'range' | 'email' | 'url';
	options?: string[];
	required?: boolean;
	placeholder?: string;
	default?: unknown;
	min?: number;
	max?: number;
	step?: number;
};
export type FormSpec = { title?: string; message?: string; fields?: FormField[]; options?: string[]; submitLabel?: string };
export type DeviceAction =
	| { action: 'camera'; facing?: 'user' | 'environment' }
	| { action: 'files'; accept?: string; multiple?: boolean }
	| { action: 'open_url'; url: string };

/** What tools need from the page (implemented by `Chat`). */
export interface Host {
	notes: Notes;
	/** A form in the conversation; resolves with the values, or null if dismissed. */
	ask(spec: FormSpec): Promise<Record<string, unknown> | null>;
	/** An interactive widget in the conversation. */
	widget(title: string, html: string): string;
	/** A function graph the page draws (a semantic component). Both return
	 * the figure's id, for `{{fig-N}}` in the agent's message. */
	graph(spec: import('../render/GraphCard.svelte').GraphSpec): string;
	/** A data chart the page draws. */
	chart(spec: import('../render/ChartCard.svelte').ChartSpec): string;
	/** A card the person must act on (camera, file picker, opening a link). */
	deviceAction(action: DeviceAction): Promise<ToolResult>;
	toast(text: string): void;
	/** Name the conversation in the person's list; `locked` = they named it. */
	setConversationTitle(title: string): 'set' | 'unchanged' | 'locked' | 'none';
}

export type Group = 'interface' | 'app' | 'device';

export interface PageTool {
	name: string;
	group: Group;
	/** Short, for the panel. */
	label: string;
	description: string;
	inputSchema: Record<string, unknown>;
	run(args: any, host: Host): Promise<ToolResult>;
}

export const text = (value: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) });
/** A JSON result. MCP wants `structuredContent` to be an object, so it is
 * attached only for plain objects (an agent may reject anything else). */
export const json = (value: unknown): ToolResult => ({
	content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
	...(value && typeof value === 'object' && !Array.isArray(value) ? { structuredContent: value } : {})
});

const object = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });

/** A conversation title the agent gave: one line, no control characters, ≤ 80 chars. */
export const cleanTitle = (value: unknown) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

export const INSTRUCTIONS = `You are reaching the person through the webacp demo web page, a chat like ChatGPT. Besides your usual abilities on their computer, you can use the page:
- show_graph / show_chart: a function graph or a data chart the page draws in its own style (see the rich blocks below; the tools do the same).
- show_model: a 3D model in the page's 3D style; write it in forma's Forma-Pipe language and the page builds it in the browser (see its description).
- show_widget: a small interactive piece (HTML/CSS/JS) shown right in the conversation, between your paragraphs.
- ask_user: a form or a set of choices in the conversation, when you need structured answers or a decision.
- notes_*: the page's own notes app (read, create, update, delete).
- device tools: the person's browser: device info, location, clipboard, notifications, camera, files, speech, opening links.
- set_conversation_title: name this conversation in the person's list (2–6 words, in their language, specific). Once, when the subject is clear; again only if it clearly changes. Skip it when the person named the conversation themselves. Do not mention the title in your reply.
The person sees every call in the conversation.

How to answer well here (the page renders Markdown, code and LaTeX math with KaTeX: $inline$ and $$display$$). The reply should read like a well-made article with a few interactive figures, not like an app:
- Rich blocks you write right in your message, drawn by the page where they stand (the simplest way to illustrate; the JSON must be valid):
  \`\`\`chart
  {"type":"bar","categories":["2022","2023","2024"],"series":[{"name":"Revenue","data":[12,18,25]}],"y":{"unit":"M$"}}
  \`\`\`
  types: bar, line, area, pie, donut, scatter (data as [x,y] pairs); several series; "stacked": true; "caption".
  \`\`\`graph
  {"functions":[{"fn":"a*x^2+b","label":"y = ax² + b"}],"params":[{"name":"a","min":-3,"max":3,"value":1},{"name":"b","min":-5,"max":5,"value":0}],"x":[-5,5],"y":[-5,10]}
  \`\`\`
  functions of x ("fn") or implicit curves ("implicit": "y^2 - x^3 - 7"), "points", "lines", and "params" that become sliders the curves follow.
  \`\`\`mermaid
  flowchart LR
    k[Private key k] -->|× G| K[Public key K] -->|SHA-256, RIPEMD-160| A[Address]
  \`\`\`
  for flowcharts, sequenceDiagram, timeline, mindmap, stateDiagram-v2, gantt: processes, protocols, histories, structures.
  Prefer these to show_widget; use a widget only for interaction they cannot do (a calculator, a step-through, a game).
- Figures made with tools (show_graph, show_chart, show_widget) get ids like fig-1. The best way: first make the figures you need, then write your answer as one article and place each figure with {{fig-1}} on its own line exactly where it belongs, with the text that introduces it before and what to notice after. Text you only think is not shown to the person.
- Files on the person's computer: when you name one they may want to see (a page or report you made, a picture, a PDF, a script, a log), write it as a Markdown link to its path, relative to this conversation's folder or absolute, e.g. [door-survey.html](files/door-survey.html) (a path with spaces in angle brackets: [My report.pdf](</Users/me/My report.pdf>)). A path in backticks opens too, once the page has found the file. The person taps it and the page opens the file in place: pictures, text and code, PDFs, audio and video, web pages (shown without running their scripts). Only files in the folders this computer shares open, never ones holding passwords or keys. Not file:// and not a line number after the path.
- Explain in the conversation itself: short sections with headings, plain sentences, formulas as LaTeX, small tables, code blocks. That is what reads best.
- Use show_widget only where interaction or a picture adds something words cannot (a graph to drag, a calculator, a step-through), and keep each one small and about one idea. For a longer explanation, alternate: a paragraph, a small widget, the next paragraph, another small widget. Do not build one big app with tabs, steps or the whole lesson inside it.
- Inside a widget: build it from the page's design kit and follow the design rules in show_widget's description (one primary action, the key value first, plain labels, risky things hidden, feedback where the action happens); no paragraphs of explanation (they go in the chat), no emoji icons, no cards or backgrounds of its own.
- Colors come from the page's palette only: in show_graph give \`color\` as c1 to c6 (or leave it out), in widgets use var(--c1) … var(--c6) for data and var(--accent) for the one thing to act on. Same meaning, same color across figures (e.g. P always c1, Q always c2).`;

/** What the agent reads about widgets: the kit, the UX rules, an example. */
const WIDGET_GUIDE = `Show an interactive piece in the conversation: an HTML snippet with CSS and JavaScript (a calculator, a tool, a converter, a small game, a step-through, an editable table, a UI preview). It runs in a sandboxed frame without access to the page; it may load libraries from https://cdn.jsdelivr.net. It sits in a rounded card with 16 px padding that the page provides; webacp.reply(text) sends the person's choice back to you as their next message. For plain charts, function graphs and diagrams use \`\`\`chart / \`\`\`graph / \`\`\`mermaid blocks instead.

Build it from the page's design kit (already styled, light and dark; do not restyle it, add CSS only for what the kit lacks):
- layout: <div class="app"> around everything (a calm single column, max 560 px); .section (a group with a top rule) with <div class="section-title">; .stack (vertical gap), .row (horizontal; .between, .end; a child with .grow takes the rest), .grid2 (two columns that wrap).
- type: .hero > .label + .value + .sub for the one number or result that matters most; .muted, .small, .mono, .num.
- controls: .field > label + input/select/textarea (+ .hint); buttons are plain by default, class="primary" for the main action, "ghost" for minor ones, "danger" for destructive ones, "block" for full width, "sm" for small; .input-group joins an input and a button; .segmented > button.on for 2–4 modes; label.check for checkboxes.
- values: .copyable > <span id="x">long value</span> + <button data-copy="#x"></button> (copy icon and "copied" feedback come with it) for addresses, hashes, keys, codes; .list > .item (label left, .value right) for key–value facts; .badge (.ok .warn .bad).
- feedback: .status (.ok .warn .error) right under the action it reports on (hidden while empty); .empty for nothing-yet states; <details class="advanced"><summary>…</summary>…</details> for what most people do not need.
- colors only from the page's CSS variables (--text --muted --line --bg --panel --accent --ok --warn --bad, --c1 … --c6 for data). No other colors, gradients, shadows, emoji icons or custom fonts.

3D and physics, when the idea calls for them (never just to look fancy), through the kit's helpers so every scene shares the page's look (palette, studio light, soft shadows, the same controls, paused off screen, reduced motion respected); do not set up renderers, lights, colors or loops yourself:
- 3D (three.js), for spatial things (molecules, geometry, products, buildings, terrain, orbits, a model): <div id="scene"></div> then <script type="module">const v = await webacp.three('#scene', { camera: [3, 2.2, 4] }); const { THREE } = v; v.add(new THREE.Mesh(new THREE.SphereGeometry(0.8, 64, 32), v.mat(1))); v.fit(); v.frame((t) => { /* animate */ });</script>. v.mat(1…6 | 'accent' | 'neutral') gives the house material; v.add(obj) adds with shadows; v.fit(obj?) frames it; v.reset(); options: ground (true), autoRotate, fov. Import other three.js parts as 'three' or 'three/addons/…' (the import map is there; do not add your own). To just show a model, use show_model. Inside a widget, await v.forma(code) builds a Forma-Pipe model in the browser and shows it (call it again when a slider changes, for parametric shapes); await v.model(base64OrUrl) shows an existing .glb.
- 2D physics (matter.js), for real motion (forces, collisions, stacking, springs, draggable bodies, small games): <div id="world"></div> then <script type="module">const w = await webacp.physics('#world'); w.box(120, 40, 60, 60, { color: 2 }); w.ball(200, 20, 24); /* w.Matter, w.engine, w.width, w.height, w.add(body), w.clear() */</script>. Bodies take palette slots (color: 1…6 | 'accent'); dragging works with mouse and touch.
- d3 (https://cdn.jsdelivr.net/npm/d3@7/+esm) only for custom data drawings the chart blocks cannot do, in the palette.
- Anything animated: give a reset (and a play/pause when it runs on its own); keep it light enough for a phone.

Design it for a real person, the way a good product designer would:
1. The most important thing first and largest (the result, the balance, the answer), in a .hero.
2. One primary action per view; everything else plain or ghost. Rarely more than three buttons in sight; put the rest in sections or behind details.
3. Group related things into sections with short plain titles, in the order people use them; leave room between groups.
4. Plain words in labels and buttons ("Address", "Send", "Sign a message"), no spec names, standard numbers or jargon (not "EIP-55", "EIP-191 personal_sign"); a short hint only where it truly helps.
5. Dangerous or rare things are hidden until asked for (private keys, recovery phrases, raw data, settings) inside details.advanced, with a .status.warn when shown.
6. Every action answers where it happened: disable the button and say what is happening while it works, then a .status with the outcome or a clear error; empty states say what to do first.
7. Sensible defaults filled in; labels above fields (never placeholder-only); numbers aligned with .num; long values in .copyable, never overflowing.
8. Single column that works from 320 px; touch targets at least 40 px (the kit's sizes); no fixed widths.
Before calling show_widget, review your HTML against these eight points and fix what fails.

Example of the shape (a wallet), to adapt, not copy:
<div class="app">
  <div class="hero"><span class="label">Balance · Sepolia</span><span class="value" id="bal">0.00 ETH</span></div>
  <div class="copyable"><span id="addr">0x71C7…9A3f</span><button data-copy="#addr"></button></div>
  <div class="row"><button class="primary grow" id="send-open">Send</button><button class="grow" id="refresh">Refresh</button></div>
  <div class="section"><div class="section-title">Send</div>
    <div class="field"><label for="to">To</label><input id="to" placeholder="0x…"></div>
    <div class="field"><label for="amt">Amount</label><div class="input-group"><input id="amt" inputmode="decimal" value="0.01"><button class="sm">Max</button></div></div>
    <button class="primary block">Review</button><div class="status" id="send-status"></div>
  </div>
  <details class="advanced"><summary>Recovery phrase</summary><div class="status warn">Anyone with these words owns this wallet.</div></details>
</div>`;

export const TOOLS: PageTool[] = [
	// ---- interface ---------------------------------------------------------
	{
		name: 'set_conversation_title',
		group: 'interface',
		label: 'Name this conversation',
		description:
			'Name this conversation in the person\'s list on the page. Call it once you know what the conversation is about (usually with your first real reply), and again only if the subject clearly changes. 2–6 words, specific, in the person\'s language: "Fixing the CORS error", not "Help". If the person named it themselves, the result says locked: do not call it again for this conversation. Never mention the title in your reply.',
		inputSchema: object({ title: { type: 'string', description: '2–6 words the person sees in their list.' } }, ['title']),
		async run(args, host) {
			const title = cleanTitle(args.title);
			if (!title) return text('Give a short title: 2–6 words.', true);
			const outcome = host.setConversationTitle(title);
			if (outcome === 'locked') return text('The person named this conversation; their title stays. Do not call this again for this conversation.');
			if (outcome === 'none') return text('There is no conversation to name yet.', true);
			if (outcome === 'unchanged') return text('The title is already that.');
			return text(`Named it "${title}".`);
		}
	},
	{
		name: 'show_widget',
		group: 'interface',
		label: 'Interactive widgets in the conversation',
		description:
			WIDGET_GUIDE,
		inputSchema: object(
			{
				title: { type: 'string', description: 'A short title shown above the widget.' },
				html: { type: 'string', description: 'The widget: HTML with inline <style> and <script>.' }
			},
			['title', 'html']
		),
		async run(args, host) {
			const id = host.widget(String(args.title ?? 'Widget'), String(args.html ?? ''));
			return text(`Shown as figure ${id}. Put {{${id}}} on its own line in your message where it belongs in the explanation (it moves there); otherwise it stays where it is now. If it calls webacp.reply, the reply arrives as the person's next message.`);
		}
	},
	{
		name: 'show_graph',
		group: 'interface',
		label: 'Graphs in the conversation',
		description:
			'Plot functions and curves in the conversation, drawn by the page in its own consistent style (grid, axes, colors); the person can drag to pan and scroll or pinch to zoom. `functions`: `fn` is y as a function of x in plain math ("x^3 - 2*x", "sqrt(x^3+7)", "sin(x)"), `implicit` is an expression in x and y that is zero on the curve ("y^2 - x^3 - 7" for y^2 = x^3 + 7). `points` mark labeled points, `lines` draw segments (e.g. a secant through P and Q). Set `x` and `y` ranges to frame the interesting part. Prefer this to drawing a graph in show_widget; use show_widget only when the person must manipulate something the graph cannot.',
		inputSchema: object(
			{
				functions: {
					type: 'array',
					items: object({ fn: { type: 'string' }, implicit: { type: 'string' }, label: { type: 'string', description: 'Shown in the legend, e.g. "y² = x³ + 7".' }, color: { type: 'string', description: 'A slot of the page palette: c1 … c6 (default: in order).' } })
				},
				points: { type: 'array', items: object({ x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' }, color: { type: 'string', description: 'c1 … c6' } }, ['x', 'y']) },
				lines: {
					type: 'array',
					items: object(
						{ from: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }, to: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }, label: { type: 'string' }, color: { type: 'string' }, dashed: { type: 'boolean' } },
						['from', 'to']
					)
				},
				params: {
					type: 'array',
					description: 'Sliders under the graph, e.g. {"name":"a","min":-3,"max":3,"value":1}; functions use them by name ("a*x^2").',
					items: object({ name: { type: 'string' }, min: { type: 'number' }, max: { type: 'number' }, step: { type: 'number' }, value: { type: 'number' }, label: { type: 'string' } }, ['name', 'min', 'max'])
				},
				x: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'The x range shown, e.g. [-4, 6].' },
				y: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
				caption: { type: 'string', description: 'One short line under the graph.' }
			},
			['functions']
		),
		async run(args, host) {
			const id = host.graph(args as any);
			return text(`Shown as figure ${id}. Put {{${id}}} on its own line in your message where it belongs in the explanation (it moves there); otherwise it stays where it is now.`);
		}
	},
	{
		name: 'show_model',
		group: 'interface',
		label: '3D models in the conversation',
		description: `Show a 3D model in the conversation, in the page's 3D style (studio light, soft shadow, palette colors; drag to turn, pinch or wheel to zoom, full screen). Best: give \`forma\`, a model written in the Forma-Pipe language of the forma engine; the page builds it right in the browser (nothing to run on the computer) and answers with forma's report: the parts and their checks, or the error to fix (then fix the code and call again). Learn the language with the forma_spec tool when you need it (no need to run anything on the computer). Example, a mug: \`body = revolve([(0,0),(0.38,0),(0.42,0.04),(0.42,0.9),(0.385,0.9),(0.385,0.06),(0,0.06)], segs=64)\` newline \`mug = body | add(arc_tube(center=(0.42,0,0.47), rx=0.2, rz=0.25, start=-90, end=90, r=0.045)) | smooth()\`. Z is up; the last part is shown (set scene: true to show all named parts together). For a model that already exists as a .glb on this computer, give \`file\` (its path) instead. \`color\`: a palette slot c1…c6 for the whole model (default c1), "parts" for one color per part, "keep" for the model's own materials.`,
		inputSchema: object(
			{
				forma: { type: 'string', description: 'The model in Forma-Pipe (built in the browser).' },
				scene: { type: 'boolean', description: 'With forma: show all named parts together, not only the last.' },
				file: { type: 'string', description: 'Or: path of an existing .glb on this computer, e.g. "model.glb".', 'x-webacp-file': true },
				glb: { type: 'string', description: 'Only if no file can be given: the .glb as base64 (small models).' },
				title: { type: 'string', description: 'What the model is, e.g. "Mug".' },
				color: { type: 'string', description: 'c1 … c6, "parts" or "keep".' },
				caption: { type: 'string', description: 'One short line under the model.' }
			},
			[]
		),
		async run(args, host) {
			// Forma code: built here, in the browser; its report goes back to the agent.
			let report = '';
			let built = '';
			if (typeof args.forma === 'string' && args.forma.trim()) {
				const { buildModel, toBase64 } = await import('../render/forma.ts');
				try {
					const { observation, glb } = await buildModel(args.forma, { scene: !!args.scene });
					report = observation.text ?? JSON.stringify(observation).slice(0, 4000);
					if (!observation.ok || !glb) return { content: [{ type: 'text', text: `forma could not build it:\n${report}\nFix the code and call show_model again.` }], isError: true };
					built = toBase64(glb);
				} catch (error) {
					return { content: [{ type: 'text', text: `forma failed: ${error instanceof Error ? error.message : error}` }], isError: true };
				}
			}
			// `file` arrives as {path, bytes, base64}: the computer read it (webacp 0.1.7+).
			if (typeof args.file === 'string') return { content: [{ type: 'text', text: 'This computer\'s webacp is too old to hand files to the page (it updates itself; or run the install command again). Pass the model as base64 in `glb` instead, if it is small.' }], isError: true };
			const glb = (built || String((args.file as any)?.base64 ?? args.glb ?? '')).replace(/\s+/g, '');
			if (!/^[A-Za-z0-9+/=]+$/.test(glb) || glb.length < 20) return { content: [{ type: 'text', text: 'The glb must be the .glb file as base64.' }], isError: true };
			if (glb.length > 2_200_000) return { content: [{ type: 'text', text: 'The model is too large (keep the .glb under about 1.5 MB: fewer segments, or simplify).' }], isError: true };
			const slot = /^c?([1-6])$/.exec(String(args.color ?? ''))?.[1];
			const color = args.color === 'parts' || args.color === 'keep' ? `'${args.color}'` : slot ?? 'undefined';
			const caption = String(args.caption ?? '').replace(/[<>&]/g, '');
			const html = `<div class="app"><div id="scene"></div><div class="row between"><span class="small muted">${caption || 'Drag to turn · pinch or scroll to zoom'}</span><button class="sm ghost" id="reset">Reset view</button></div></div>
<script type="module">const v = await webacp.three('#scene'); await v.model('${glb}', { color: ${color} }); document.getElementById('reset').onclick = () => v.reset();</script>`;
			const id = host.widget(String(args.title ?? '3D model'), html);
			return text(`Shown as figure ${id}. Put {{${id}}} on its own line in your message where it belongs (it moves there).${report ? `\nforma's report:\n${report}` : ''}`);
		}
	},
	{
		name: 'forma_spec',
		group: 'interface',
		label: 'The 3D modeling language (forma)',
		description: 'The reference of the Forma-Pipe 3D modeling language (for show_model), from the forma engine in the browser. Without a topic: the whole language (primitives, operations, materials). Topics with more detail: curves, deform, uv, remesh, scene.',
		inputSchema: object({ topic: { type: 'string', enum: ['curves', 'deform', 'uv', 'remesh', 'scene'] } }),
		async run(args) {
			const { formaSpec } = await import('../render/forma.ts');
			try {
				return text(await formaSpec(typeof args.topic === 'string' ? args.topic : undefined));
			} catch (error) {
				return { content: [{ type: 'text', text: `Could not load forma: ${error instanceof Error ? error.message : error}` }], isError: true };
			}
		}
	},
	{
		name: 'show_chart',
		group: 'interface',
		label: 'Charts in the conversation',
		description:
			'Show a data chart drawn by the page in its own style and palette (values on hover or tap): bar, line, area, pie, donut or scatter. `categories` label the x axis (or the slices); each series has `data` (numbers per category, or [x, y] pairs for scatter). The same can be written as a ```chart block in your message.',
		inputSchema: object(
			{
				type: { type: 'string', enum: ['bar', 'line', 'area', 'pie', 'donut', 'scatter'] },
				categories: { type: 'array', items: { type: ['string', 'number'] } },
				series: {
					type: 'array',
					items: object({ name: { type: 'string' }, data: { type: 'array', items: {} }, color: { type: 'string', description: 'c1 … c6' } }, ['data'])
				},
				stacked: { type: 'boolean' },
				x: object({ label: { type: 'string' } }),
				y: object({ label: { type: 'string' }, unit: { type: 'string' }, min: { type: 'number' }, max: { type: 'number' } }),
				caption: { type: 'string' }
			},
			['series']
		),
		async run(args, host) {
			const id = host.chart(args as any);
			return text(`Shown as figure ${id}. Put {{${id}}} on its own line in your message where it belongs in the explanation (it moves there); otherwise it stays where it is now.`);
		}
	},
	{
		name: 'ask_user',
		group: 'interface',
		label: 'Forms and choices in the conversation',
		description:
			'Ask the person in a form shown in the conversation and wait for their answer. Give `options` for a single choice among buttons, or `fields` for a form (types: text, textarea, number, select, radio, checkbox, date, time, color, range, email, url). Returns the values, or says the person dismissed it.',
		inputSchema: object({
			title: { type: 'string' },
			message: { type: 'string', description: 'Markdown shown above the fields.' },
			options: { type: 'array', items: { type: 'string' }, description: 'Choices as buttons (instead of fields).' },
			fields: {
				type: 'array',
				items: object(
					{
						name: { type: 'string' },
						label: { type: 'string' },
						type: { type: 'string' },
						options: { type: 'array', items: { type: 'string' } },
						required: { type: 'boolean' },
						placeholder: { type: 'string' },
						default: {},
						min: { type: 'number' },
						max: { type: 'number' },
						step: { type: 'number' }
					},
					['name']
				)
			},
			submitLabel: { type: 'string' }
		}),
		async run(args, host) {
			const values = await host.ask(args as FormSpec);
			return values ? json(values) : text('The person dismissed the form without answering.');
		}
	},
	{
		name: 'show_toast',
		group: 'interface',
		label: 'Toast messages',
		description: 'Show a short message to the person, as a toast at the top of the page.',
		inputSchema: object({ message: { type: 'string', description: 'At most one sentence.' } }, ['message']),
		async run(args, host) {
			host.toast(String(args.message ?? ''));
			return text('Shown.');
		}
	},

	// ---- the page's own app: notes -------------------------------------------
	{
		name: 'notes_list',
		group: 'app',
		label: 'List notes',
		description: "List the notes in the page's notes app: id, title, last change.",
		inputSchema: object(),
		async run(_args, host) {
			return json({ notes: host.notes.items.map((n) => ({ id: n.id, title: n.title, updated: new Date(n.updated).toISOString() })) });
		}
	},
	{
		name: 'notes_read',
		group: 'app',
		label: 'Read a note',
		description: 'Read one note (Markdown body) by id.',
		inputSchema: object({ id: { type: 'string' } }, ['id']),
		async run(args, host) {
			const note = host.notes.get(String(args.id));
			return note ? json(note) : text(`No note ${args.id}`, true);
		}
	},
	{
		name: 'notes_save',
		group: 'app',
		label: 'Create or update a note',
		description: 'Create a note (no id) or replace an existing one (with its id). The body is Markdown. The person sees it change in the page.',
		inputSchema: object({ id: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } }, ['title', 'body']),
		async run(args, host) {
			const note = host.notes.save({ id: args.id ? String(args.id) : undefined, title: String(args.title), body: String(args.body) });
			host.notes.selected = note.id;
			return json({ saved: note.id, title: note.title });
		}
	},
	{
		name: 'notes_delete',
		group: 'app',
		label: 'Delete a note',
		description: 'Delete a note by id.',
		inputSchema: object({ id: { type: 'string' } }, ['id']),
		async run(args, host) {
			return host.notes.remove(String(args.id)) ? text('Deleted.') : text(`No note ${args.id}`, true);
		}
	},

	// ---- the browser's device capabilities --------------------------------------
	{
		name: 'device_info',
		group: 'device',
		label: 'Device and browser info',
		description: "The person's browser and device: language, time zone and local time, screen and window size, color scheme, platform, online state, battery if known.",
		inputSchema: object(),
		async run() {
			const nav = navigator as any;
			const battery = nav.getBattery ? await nav.getBattery().catch(() => null) : null;
			return json({
				userAgent: navigator.userAgent,
				platform: nav.userAgentData?.platform ?? navigator.platform,
				mobile: nav.userAgentData?.mobile,
				languages: navigator.languages,
				timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
				localTime: new Date().toString(),
				screen: { width: screen.width, height: screen.height, pixelRatio: devicePixelRatio },
				window: { width: innerWidth, height: innerHeight },
				colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
				online: navigator.onLine,
				connection: nav.connection ? { type: nav.connection.effectiveType, downlinkMbps: nav.connection.downlink } : undefined,
				battery: battery ? { level: battery.level, charging: battery.charging } : undefined,
				hardwareConcurrency: navigator.hardwareConcurrency
			});
		}
	},
	{
		name: 'get_location',
		group: 'device',
		label: 'Location',
		description: "The person's current location from the browser (the browser asks them first).",
		inputSchema: object({ precise: { type: 'boolean', description: 'Ask for high accuracy (GPS).' } }),
		async run(args) {
			if (!navigator.geolocation) return text('This browser has no location access.', true);
			try {
				const position = await new Promise<GeolocationPosition>((resolve, reject) =>
					navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: !!args.precise, timeout: 30_000 })
				);
				const c = position.coords;
				return json({ latitude: c.latitude, longitude: c.longitude, accuracyMeters: c.accuracy, altitude: c.altitude, at: new Date(position.timestamp).toISOString() });
			} catch (error: any) {
				return text(`Location unavailable: ${error?.message ?? error}`, true);
			}
		}
	},
	{
		name: 'clipboard_read',
		group: 'device',
		label: 'Read the clipboard',
		description: "Read the text on the person's clipboard (the browser may ask them).",
		inputSchema: object(),
		async run() {
			try {
				return text(await navigator.clipboard.readText());
			} catch (error: any) {
				return text(`Could not read the clipboard: ${error?.message ?? error}`, true);
			}
		}
	},
	{
		name: 'clipboard_write',
		group: 'device',
		label: 'Write the clipboard',
		description: "Put text on the person's clipboard, ready to paste.",
		inputSchema: object({ text: { type: 'string' } }, ['text']),
		async run(args, host) {
			try {
				await navigator.clipboard.writeText(String(args.text));
				host.toast('Copied to your clipboard by the agent.');
				return text('Copied.');
			} catch (error: any) {
				return text(`Could not write the clipboard (the page may not be focused): ${error?.message ?? error}`, true);
			}
		}
	},
	{
		name: 'notify',
		group: 'device',
		label: 'System notifications',
		description: 'Show a system notification (useful when a long task finishes); falls back to a toast if notifications are off.',
		inputSchema: object({ title: { type: 'string' }, body: { type: 'string' } }, ['title']),
		async run(args, host) {
			const note = notifications.show({ title: String(args.title), body: args.body ? String(args.body) : undefined });
			if (note) return text('Notified.');
			host.toast([args.title, args.body].filter(Boolean).join(': '));
			return text('Notifications are off in this browser; showed a toast instead.');
		}
	},
	{
		name: 'take_photo',
		group: 'device',
		label: 'Camera',
		description: "Take a photo with the person's camera: they see a preview in the conversation and press the shutter. Returns the image.",
		inputSchema: object({ facing: { type: 'string', enum: ['user', 'environment'], description: 'Front (user) or back camera.' } }),
		async run(args, host) {
			return host.deviceAction({ action: 'camera', facing: args.facing });
		}
	},
	{
		name: 'pick_files',
		group: 'device',
		label: 'Files from the browser',
		description: 'Ask the person to choose files in the browser (from any device they use, e.g. a phone). Returns text files as text and images as images; other files by name and size.',
		inputSchema: object({ accept: { type: 'string', description: 'e.g. "image/*" or ".csv,.txt"' }, multiple: { type: 'boolean' } }),
		async run(args, host) {
			return host.deviceAction({ action: 'files', accept: args.accept, multiple: args.multiple });
		}
	},
	{
		name: 'speak',
		group: 'device',
		label: 'Speak aloud',
		description: 'Read text aloud with the browser\'s speech synthesis.',
		inputSchema: object({ text: { type: 'string' }, lang: { type: 'string', description: 'BCP 47, e.g. "en-US", "zh-CN".' } }, ['text']),
		async run(args) {
			if (!('speechSynthesis' in window)) return text('This browser cannot speak.', true);
			const utterance = new SpeechSynthesisUtterance(String(args.text));
			if (args.lang) utterance.lang = String(args.lang);
			speechSynthesis.speak(utterance);
			return text('Speaking.');
		}
	},
	{
		name: 'open_url',
		group: 'device',
		label: 'Open links',
		description: 'Offer to open a link in a new browser tab; the person clicks to open it.',
		inputSchema: object({ url: { type: 'string' } }, ['url']),
		async run(args, host) {
			const url = String(args.url);
			if (!/^https?:\/\//i.test(url)) return text('Only http(s) links can be opened.', true);
			return host.deviceAction({ action: 'open_url', url });
		}
	}
];

export const GROUPS: { id: Group; title: string; about: string }[] = [
	{ id: 'interface', title: 'Interface', about: 'What the agent can show in the conversation.' },
	{ id: 'app', title: "This site's notes app", about: "The page's own feature, as tools." },
	{ id: 'device', title: 'Your browser and device', about: 'Each asks you, or the browser asks, before it does anything.' }
];
