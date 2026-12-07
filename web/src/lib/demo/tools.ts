// The tools this page offers the agent on the person's computer
// (`_webacp/tools/register`, docs/PROTOCOL.md §3.2). Three kinds:
// - interface: show an interactive widget, ask in a form, show a toast;
// - the page's own app: notes;
// - the browser's device capabilities: location, clipboard, camera, files…
// Each is a JSON schema plus a function that runs here, in the page.

import type { Notes } from './notes.svelte.ts';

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
	graph(spec: import('./GraphCard.svelte').GraphSpec): string;
	/** A data chart the page draws. */
	chart(spec: import('./ChartCard.svelte').ChartSpec): string;
	/** A card the person must act on (camera, file picker, opening a link). */
	deviceAction(action: DeviceAction): Promise<ToolResult>;
	toast(text: string): void;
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

export const INSTRUCTIONS = `You are reaching the person through the webacp demo web page, a chat like ChatGPT. Besides your usual abilities on their computer, you can use the page:
- show_graph / show_chart: a function graph or a data chart the page draws in its own style (see the rich blocks below; the tools do the same).
- show_widget: a small interactive piece (HTML/CSS/JS) shown right in the conversation, between your paragraphs.
- ask_user: a form or a set of choices in the conversation, when you need structured answers or a decision.
- notes_*: the page's own notes app (read, create, update, delete).
- device tools: the person's browser: device info, location, clipboard, notifications, camera, files, speech, opening links.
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
- Explain in the conversation itself: short sections with headings, plain sentences, formulas as LaTeX, small tables, code blocks. That is what reads best.
- Use show_widget only where interaction or a picture adds something words cannot (a graph to drag, a calculator, a step-through), and keep each one small and about one idea. For a longer explanation, alternate: a paragraph, a small widget, the next paragraph, another small widget. Do not build one big app with tabs, steps or the whole lesson inside it.
- Inside a widget: no headline, no paragraphs of explanation (they go in the chat), no emoji as icons, no panels, cards or backgrounds of its own; just the control or graphic, with short labels.
- Colors come from the page's palette only: in show_graph give \`color\` as c1 to c6 (or leave it out), in widgets use var(--c1) … var(--c6) for data and var(--accent) for the one thing to act on. Same meaning, same color across figures (e.g. P always c1, Q always c2).`;

export const TOOLS: PageTool[] = [
	// ---- interface ---------------------------------------------------------
	{
		name: 'show_widget',
		group: 'interface',
		label: 'Interactive widgets in the conversation',
		description:
			'Show an interactive mini app in the conversation: a complete HTML snippet or document with CSS and JavaScript (charts, calculators, games, visual explanations, editable tables, UI previews). It runs in a sandboxed frame with no access to the page, its cookies or storage; it may load libraries from CDNs (e.g. https://cdn.jsdelivr.net). Colors: only the page\'s CSS variables, so every figure matches the page: --text, --muted, --faint, --line, --bg, --panel, --accent (with --accent-soft), --ok, --warn, --bad, and --c1 to --c6 for data series, curves and points, used in that order. No other colors, no gradients, no shadows. Call webacp.reply(text) from the widget to send the person\'s choice or result back to you as their next message. The frame resizes to its content. The page shows it in a rounded card with 16 px padding: do not add an outer card, border, shadow or background of your own (no box inside the box), and no heading or explanation inside (that goes in your message around it). One idea per widget; several small ones beat one big one; for a plain plot of a function use show_graph. Write the explanation in your message, not in the widget. Controls are styled already; class="primary" marks the main button. Ready-made pieces (use them instead of inventing boxes or emoji): <div class="flow"><span class="node">private key k</span><span class="edge">× G</span><span class="node">public key K</span></div> for steps; <div class="stats"><div><b>2²⁵⁶</b><small>possible keys</small></div></div> for figures; <span class="tex">K = k \\cdot G</span> for a formula (typeset with KaTeX); <span class="chip">label</span>; class="mono" for long hex. Draw custom pictures with SVG in the theme colors. It must work from 320 px wide (phones) up.',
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
			if ('Notification' in window) {
				const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
				if (permission === 'granted') {
					new Notification(String(args.title), { body: args.body ? String(args.body) : undefined });
					return text('Notified.');
				}
			}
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
