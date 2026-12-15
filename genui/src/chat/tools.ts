// The tools this page offers the agent (`_webacp/tools/register`, §3.2): the
// GenUI tools (ui_render, ui_patch, ui_get, ui_guide, ui_ask, ui_toast), the
// conversation title, and the browser's device tools (./device-tools.ts).
// Each is an MCP Tool plus a function that runs in the page. Results are MCP
// CallToolResults; `structuredContent` only for plain objects (§3.6).
import { WIDGET_TOPICS, getGuide, guideTopics } from '../core/guides.ts';
import { type Json, checkPath, isPlainObject } from '../core/protocol.ts';
import { describeComponents } from '../core/registry.ts';
import { SANDBOXED } from '../core/runtime.ts';
import { deepEqual } from '../core/store.ts';
import type { ApplyResult, Snapshot } from '../core/transport.ts';
import { type AskSpec, readAsk } from './ask.ts';
import { DEVICE_TOOLS } from './device-tools.ts';
import { TASK_TOOLS } from './task-tools.ts';
import { cleanTitle } from './history.ts';
import { type ToolResult, json, object, text, toolError } from './results.ts';
import type { ChatStrings } from './strings.ts';
import type { ChatEnv, DeviceRequest, Tasks } from './types.ts';
import { clip, isObject, message } from './util.ts';

export { type ToolResult, json, object, text, toolError };

/** What the tools use, implemented by the conversation. */
export interface ToolHost {
	readonly s: ChatStrings;
	readonly env: ChatEnv;
	/** false: the app turned sandboxed widgets off (`chat.widgets`): ui_guide does not offer them. */
	readonly widgets?: boolean;
	applyDocument(doc: unknown): ApplyResult;
	applyPatch(patch: unknown): ApplyResult;
	snapshot(documentId?: string): Snapshot;
	/** A question in the conversation; resolves with the values, or null when skipped / cancelled. */
	ask(spec: AskSpec): Promise<Record<string, Json> | null>;
	toast(text: string): void;
	setConversationTitle(title: string): 'set' | 'unchanged' | 'locked' | 'none';
	/** A card the person must act on (camera, files, a link, a scan). */
	deviceAction(request: DeviceRequest): Promise<ToolResult>;
	/** Scheduled tasks on the person's computer (./tasks.ts), and what to call that computer. */
	tasks(): Promise<Tasks>;
	readonly computer: string;
}

export type ToolGroup = 'interface' | 'device' | 'schedule';

export interface PageTool {
	name: string;
	group: ToolGroup;
	/** For the agent, in English (the person sees `ChatStrings.tools[name]`). */
	description: string;
	inputSchema: Record<string, unknown>;
	run(args: Record<string, any>, host: ToolHost): Promise<ToolResult> | ToolResult;
}

function applied(result: ApplyResult, hint?: string): ToolResult {
	const { document, revision } = result;
	if (result.ok) {
		const warnings = (result.warnings ?? []).slice(0, 21).map((w) => clip(String(w), 300));
		const said = warnings.length ? `\nApplied without these (patch them only if they matter):\n${warnings.map((w) => `- ${w}`).join('\n')}` : '';
		return {
			content: [{ type: 'text', text: `Applied: document "${document}" is at revision ${revision}.${said}${hint ? `\n${hint}` : ''}` }],
			structuredContent: { ok: true, document, revision, ...(warnings.length ? { warnings } : {}), ...(hint ? { hint } : {}) },
		};
	}
	const errors = (result.errors ?? []).slice(0, 20).map((e) => clip(String(e), 500));
	const list = errors.length ? errors.map((e) => `- ${e}`).join('\n') : '- (no reason given)';
	return toolError(`Not applied; the interface is unchanged. Fix these and send again:\n${list}`, { document, revision, errors });
}

/** A state value by path (objects and arrays), or undefined. */
function readPath(state: unknown, path: string): unknown {
	let cur = state;
	for (const seg of path.split('.')) {
		if (!isObject(cur) && !Array.isArray(cur)) return undefined;
		cur = Object.hasOwn(cur, seg) ? (cur as Record<string, unknown>)[seg] : undefined;
	}
	return cur;
}

/** When a render replaced a block that is mostly the same (≥ 80 % of its nodes unchanged, in
 * place): a sentence saying a patch would have done it. Linear in the size of both trees. */
export function patchHint(before: unknown, after: unknown): string | undefined {
	if (!isObject(before) || !isObject(after) || !isObject(before.root) || !isObject(after.root)) return undefined;
	const index = new Map<string, { node: Record<string, unknown>; parent: string; at: number }>();
	const walk = (n: unknown, parent: string, at: number, visit: (n: Record<string, unknown>, parent: string, at: number) => void) => {
		if (!isObject(n) || typeof n.id !== 'string') return;
		visit(n, parent, at);
		if (Array.isArray(n.children)) n.children.forEach((c, i) => walk(c, n.id as string, i, visit));
	};
	walk(before.root, '', 0, (node, parent, at) => index.set(node.id as string, { node, parent, at }));
	let total = 0;
	let changed = 0;
	const props = (n: Record<string, unknown>) => Object.fromEntries(Object.entries(n).filter(([k, v]) => k !== 'children' && v !== null));
	walk(after.root, '', 0, (node, parent, at) => {
		total++;
		const old = index.get(node.id as string);
		if (!old || old.parent !== parent || old.at !== at || !deepEqual(props(old.node), props(node))) changed++;
		index.delete(node.id as string);
	});
	const removed = index.size;
	const stateOps = isPlainObject(after.state) && isPlainObject(before.state) && !deepEqual(after.state, before.state) ? 1 : 0;
	const ops = changed + removed + stateOps;
	if (total < 5 || ops === 0 || (total - changed) / total < 0.8) return undefined;
	return `This replaced ${changed + removed} of ${total} nodes${stateOps ? ' and the state' : ''}: next time patch the block (ui_patch, about ${ops} operation${ops === 1 ? '' : 's'}) instead of rendering it again.`;
}

/** Arguments sent as a JSON string by some agents. */
export const parsed = (value: unknown) => {
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
};

export const UI_TOOLS: PageTool[] = [
	{
		name: 'ui_render',
		group: 'interface',
		description:
			'Show a GenUI document (declarative JSON, as the guide in your first prompt describes) as an interactive block in the conversation. A new document id adds a block. To change a block that is already shown, patch it with ui_patch; do not render it again. Returns ok with the document id and revision (and warnings about anything it left out), or errors to fix and send again.',
		inputSchema: object({ document: { type: 'object', description: 'The GenUI document.' } }, ['document']),
		run(args, host) {
			if (!('document' in args)) return toolError('Pass the document as {"document": {…}}.');
			const doc = parsed(args.document);
			const before = isObject(doc) && typeof doc.id === 'string' ? host.snapshot(doc.id).document : null;
			const result = host.applyDocument(doc);
			return applied(result, result.ok && before ? patchHint(before, doc) : undefined);
		},
	},
	{
		name: 'ui_patch',
		group: 'interface',
		description:
			'Change a block shown in the conversation with one GenUI patch (JSON, as the guide describes; "document" names the block, baseRevision must be its current revision). Put every change of one answer into a single patch. Returns ok with the new revision, or errors to fix (call ui_get to resync).',
		inputSchema: object({ patch: { type: 'object', description: 'The GenUI patch.' } }, ['patch']),
		run(args, host) {
			return applied(host.applyPatch('patch' in args ? parsed(args.patch) : args));
		},
	},
	{
		name: 'ui_get',
		group: 'interface',
		description:
			'Read a block shown in the conversation: its document (as you sent it, with your patches) and its state (the values the person entered). Pass {"document": id} for that block; without it you get the list of blocks and the most recently used one. With "path" (a state path) only that value comes back; with "stateOnly" the state without the document. Use it to resync after an error.',
		inputSchema: object({
			document: { type: 'string', description: 'The id of the document to read (optional).' },
			path: { type: 'string', description: 'Only this state path, e.g. "answers.q3" (optional).' },
			stateOnly: { type: 'boolean', description: 'Only the state, not the document (optional).' },
		}),
		run(args, host) {
			if (args.document !== undefined && typeof args.document !== 'string') return toolError('"document" must be a document id (a string).');
			if (args.path !== undefined && (typeof args.path !== 'string' || checkPath(args.path, false))) return toolError('"path" must be a state path like "answers.q3".');
			const snap = host.snapshot(args.document);
			const list = snap.documents?.map((d) => `"${d.id}"`).join(', ') || 'none';
			if (args.document !== undefined && snap.document === null) return toolError(`There is no document "${args.document}". Documents shown: ${list}.`);
			const id = isObject(snap.document) && typeof snap.document.id === 'string' ? snap.document.id : null;
			const which = id ? `document "${id}"` : 'no document';
			const said =
				args.document === undefined && snap.documents && snap.documents.length > 1
					? `The conversation shows ${snap.documents.length} documents (${list}); the most recently used is ${which} at revision ${snap.revision}.`
					: `The conversation shows ${which} at revision ${snap.revision}.`;
			const many = snap.documents && snap.documents.length > 1 ? { documents: snap.documents } : {};
			if (typeof args.path === 'string') {
				const value = id ? readPath(snap.state, args.path) : undefined;
				return { content: [{ type: 'text', text: said }], structuredContent: { document: id, revision: snap.revision, path: args.path, value: value ?? null, ...many } };
			}
			// The state once: not inside the document as well.
			const { state: _inside, ...document } = isObject(snap.document) ? snap.document : {};
			const out: Record<string, unknown> = { ...(args.stateOnly && id ? {} : { document: id ? document : null }), revision: snap.revision, state: snap.state, ...many };
			return { content: [{ type: 'text', text: said }], structuredContent: out };
		},
	},
	{
		name: 'ui_guide',
		group: 'interface',
		description:
			'Reference text about what this page can show. Without a topic: the list of topics. With one: its text, e.g. "component:table" for every prop of one component, "icons" for icon names. Read a topic before you first use what it describes.',
		inputSchema: object({ topic: { type: 'string', description: 'A topic from the list (optional).' } }),
		async run(args, host) {
			const off = host.widgets === false;
			const topics = guideTopics(off ? WIDGET_TOPICS : undefined);
			if (args.topic === undefined || args.topic === '') {
				if (!topics.length) return text('No reference topics are available in this page.');
				return { content: [{ type: 'text', text: `Topics:\n${topics.map((t) => `- ${t.topic}: ${t.title}`).join('\n')}` }], structuredContent: { topics } };
			}
			if (typeof args.topic !== 'string') return toolError('"topic" must be a string.');
			let found: string | undefined;
			try {
				// Widgets off: their topics and components are not offered.
				if (off && (WIDGET_TOPICS.has(args.topic) || SANDBOXED.has(args.topic.replace(/^component:/, '').trim()))) return toolError('Sandboxed widgets are turned off in this app; use the other components.');
				if (off && args.topic === 'components') found = describeComponents(SANDBOXED);
				// Most texts are downloaded on first use (src/core/guides.ts).
				else found = await getGuide(args.topic);
			} catch (e) {
				return toolError(`The topic "${clip(args.topic, 60)}" could not be loaded (${e instanceof Error ? e.message : String(e)}); try again.`);
			}
			if (found === undefined) return toolError(`No topic "${clip(args.topic, 60)}". Topics: ${topics.map((t) => t.topic).join(', ') || 'none'}.`);
			return text(found);
		},
	},
	{
		name: 'ui_ask',
		group: 'interface',
		description:
			'Ask the person one question in the conversation and wait for the answer: `options` for a single choice among buttons, or `fields` for a small form (types: text, textarea, number, select, radio, checkbox, date, time, color, range, email, url; checkbox with options = several choices). The person may skip it. Returns the values as JSON ({"choice": …} for options), or says it was skipped.',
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
						step: { type: 'number' },
					},
					['name'],
				),
			},
			submitLabel: { type: 'string' },
		}),
		async run(args, host) {
			const spec = readAsk(args);
			if (typeof spec === 'string') return toolError(spec);
			const values = await host.ask(spec);
			return values ? json(values) : text('The person skipped the question without answering.');
		},
	},
	{
		name: 'ui_toast',
		group: 'interface',
		description: 'Show a short notice to the person, as a toast at the top of the page (one sentence).',
		inputSchema: object({ message: { type: 'string', description: 'At most one sentence.' } }, ['message']),
		run(args, host) {
			const said = typeof args.message === 'string' ? args.message.replace(/\s+/g, ' ').trim() : '';
			if (!said) return toolError('Give a "message".');
			host.toast(clip(said, 300));
			return text('Shown.');
		},
	},
	{
		name: 'set_conversation_title',
		group: 'interface',
		description:
			'Name this conversation in the person\'s list. Call it once you know what the conversation is about (usually with your first real reply), and again only if the subject clearly changes. 2–6 words, specific, in the person\'s language: "Fixing the CORS error", not "Help". If the person named it themselves, the result says locked: do not call it again for this conversation. Never mention the title in your reply.',
		inputSchema: object({ title: { type: 'string', description: '2–6 words the person sees in their list.' } }, ['title']),
		run(args, host) {
			const title = cleanTitle(args.title);
			if (!title) return toolError('Give a short title: 2–6 words.');
			const outcome = host.setConversationTitle(title);
			if (outcome === 'locked') return text('The person named this conversation; their title stays. Do not call this again for this conversation.');
			if (outcome === 'none') return toolError('There is no conversation to name yet.');
			if (outcome === 'unchanged') return text('The title is already that.');
			return text(`Named it "${title}".`);
		},
	},
];

export const ALL_TOOLS: PageTool[] = [...UI_TOOLS, ...DEVICE_TOOLS, ...TASK_TOOLS];

/** Tools a computer must be able to serve: registered only when its `_webacp/info.features` has the feature. */
export const TOOL_NEEDS: Readonly<Record<string, string>> = { schedule_task: 'tasks', list_tasks: 'tasks', remove_task: 'tasks' };

/** Harmless tools that only draw in the page the person is looking at: their
 * permission requests are allowed once, here (§3.5: never "always"). The task tools are among
 * them because they ask the person themselves, with the task's own words (task-tools.ts): a
 * permission card in front of that question would ask the same thing twice. */
export const AUTO_ALLOWED = new Set(['ui_render', 'ui_patch', 'ui_get', 'ui_guide', 'ui_ask', 'ui_toast', 'set_conversation_title', 'schedule_task', 'list_tasks', 'remove_task']);

/** Tools that wait for the person: with several browsers on one agent, each gets the call and the
 * first answer counts (`"x-webacp-person": true`, §3.13). Device tools stay with the browser that drives the turn. */
export const PERSON_TOOLS: ReadonlySet<string> = new Set(['ui_ask']);

/** Mirrored by the other browsers on the agent (`_webacp/tools/called`): what changes what they show. */
export const MIRRORED_TOOLS: ReadonlySet<string> = new Set(['ui_render', 'ui_patch', 'ui_ask']);

const MAX_ARGUMENTS = 1024 * 1024;
const MAX_CALLS_PER_SECOND = 30;

/** Runs page tool calls with the transport's limits: a JSON object of at most 1 MiB,
 * at most 30 calls a second; validation problems come back as tool results. */
export class ToolRunner {
	#calls: number[] = [];
	constructor(private now: () => number) {}

	async run(tool: PageTool, rawArgs: unknown, host: ToolHost): Promise<ToolResult> {
		const now = this.now();
		this.#calls = this.#calls.filter((t) => now - t < 1000);
		if (this.#calls.length >= MAX_CALLS_PER_SECOND) return toolError(`Too many page tool calls (more than ${MAX_CALLS_PER_SECOND} a second): put all changes of one answer into a single ui_patch.`);
		this.#calls.push(now);
		const args = parsed(rawArgs ?? {});
		if (!isObject(args)) return toolError('The arguments must be a JSON object.');
		let size = Infinity;
		try {
			size = new TextEncoder().encode(JSON.stringify(args)).length;
		} catch {
			// not serializable: refused below
		}
		if (size > MAX_ARGUMENTS) return toolError('The arguments are larger than 1 MiB: send a smaller document, or change it with patches.');
		try {
			return await tool.run(args, host);
		} catch (error) {
			return toolError(`The page could not do it: ${message(error)}`);
		}
	}
}
