// Reading a whole record (`_webacp/conversations/read`, §3.11) or an agent's replay
// (`session/load`) into steps for the thread and its blocks, and a record's title. A
// chunk of its own: only opening a conversation this browser kept no copy of, catching
// up with a running agent, or fixing a title reads one. Untrusted input throughout:
// anything malformed is skipped, never thrown.
import { type StateDelta, applyDelta, applySetStates } from '../core/delta.ts';
import { type Json, type JsonObject, isPlainObject } from '../core/protocol.ts';
import { type AskSpec, readAsk } from './ask.ts';
import { ownToolName } from './format.ts';
import { cleanTitle } from './history.ts';
import { readPlan, readToolContent } from './info.ts';
import { IMAGE_MIME, STOPPED, type ToolFields, partTitle, readPrompt, voiceRow, toolCallFields, toolUpdateFields, unfinished } from './record.ts';
import type { ChatStrings } from './strings.ts';
import type { NewItem } from './thread.ts';
import { clip, isObject, str } from './util.ts';

interface Call {
	fields: ToolFields;
	/** The record index of the last update that carried input (where the page ran it). */
	inputAt: number;
	/** The record index of its last update. */
	lastAt: number;
	results: unknown[];
}

/** A completed call's answer as values (agents report it in several places; progress pings skipped). */
function results(call: Call): unknown[] {
	const out: unknown[] = [];
	for (const r of call.results) {
		if (typeof r === 'string') {
			const text = r.trim().replace(/^```[^\n]*\n/, '').replace(/\n?```$/, '');
			try {
				out.push(JSON.parse(text));
			} catch {
				out.push(text);
			}
		} else if (Array.isArray(r)) {
			for (const c of r) if (isObject(c) && typeof c.text === 'string') out.push(...results({ ...call, results: [c.text] }));
		} else if (isObject(r) && !('elapsedTimeSeconds' in r && Object.keys(r).length === 1)) {
			if (Array.isArray(r.content)) out.push(...results({ ...call, results: [r.content] }));
			if (isObject(r.structuredContent)) out.push(r.structuredContent);
			out.push(r);
		}
	}
	return out;
}

/** Whether a ui_render / ui_patch call changed the page (it completed and did not say otherwise). */
function applied(call: Call): boolean {
	if (call.fields.status !== 'completed') return false;
	for (const r of results(call)) {
		if (isObject(r) && (r.ok === false || r.isError === true || (isObject(r.structuredContent) && r.structuredContent.ok === false))) return false;
		if (typeof r === 'string' && /^Not applied/.test(r)) return false;
	}
	return true;
}

/** A ui_ask call's answer: values, or null when skipped / never answered. */
function askAnswer(call: Call, spec: AskSpec): Record<string, Json> | null {
	if (call.fields.status !== 'completed') return null;
	const names = spec.options?.length ? ['choice'] : spec.fields.map((f) => f.name);
	for (const r of results(call).reverse()) {
		if (!isObject(r) || 'ok' in r) continue;
		const values: Record<string, Json> = {};
		let any = false;
		for (const name of names) {
			const v = r[name];
			if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
				values[name] = typeof v === 'string' ? str(v, 10_000) : (v as Json);
				any = true;
			}
		}
		if (any) return values;
	}
	return null;
}

// ---- Steps -------------------------------------------------------------------------------------------

export type RecordStep =
	| { op: 'push'; item: NewItem }
	/** A ui_render that worked: applied like the agent's call (a new id makes its block here). */
	| { op: 'render'; document: unknown }
	| { op: 'patch'; patch: unknown }
	/** What the person had entered in a block when they used it (a UI event's `state`). */
	| { op: 'state'; document: string; state: JsonObject }
	/** A ui_ask question, answered (values) or not (null); `open`: still waiting for an answer (a live agent's record). */
	| { op: 'ask'; spec: AskSpec; values: Record<string, Json> | null; open?: boolean };

export interface RecordOptions {
	s: ChatStrings;
	/** The page tools' names (own rows). */
	names: ReadonlySet<string>;
	now: number;
	/** A tail whose last line is older than this (ms) is over: its unfinished rows are stopped. */
	staleAfter?: number;
	/** The agent still runs (joining it, §3.13): a question not answered yet is open, not skipped. */
	live?: boolean;
}

const parsedArg = (value: unknown) => {
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
};

type Line = { t: number; from: 'page' | 'agent'; msg: Record<string, any> };

/** Record entries (`{t, from, agent, msg}`) → lines worth reading. */
function lines(entries: unknown): Line[] {
	const out: Line[] = [];
	for (const e of Array.isArray(entries) ? entries : []) {
		if (!isObject(e) || !isObject(e.msg) || (e.from !== 'page' && e.from !== 'agent')) continue;
		out.push({ t: typeof e.t === 'number' && Number.isFinite(e.t) ? e.t : 0, from: e.from, msg: e.msg });
	}
	return out;
}

const promptOf = (l: Line) => (l.from === 'page' && l.msg.method === 'session/prompt' ? (isObject(l.msg.params) ? l.msg.params.prompt : undefined) : undefined);
const updateOf = (l: Line) => (l.from === 'agent' && l.msg.method === 'session/update' && isObject(l.msg.params) && isObject(l.msg.params.update) ? (l.msg.params.update as Record<string, any>) : undefined);
const endOf = (l: Line) => (l.from === 'agent' && l.msg.method === undefined && isObject(l.msg.result) && typeof l.msg.result.stopReason === 'string' ? (l.msg.result.stopReason as string) : undefined);

/** The conversation a record holds, as steps for the thread and its blocks. */
export function recordSteps(entries: unknown, o: RecordOptions): RecordStep[] {
	const list = lines(entries);
	const s = o.s;
	// Pass 1: every call's final state (agents stream a call's input and report its end later).
	const calls = new Map<string, Call>();
	for (let i = 0; i < list.length; i++) {
		const l = list[i]!;
		const u = updateOf(l);
		if (!u || typeof u.toolCallId !== 'string') continue;
		const id = clip(u.toolCallId, 200);
		const hasInput = isObject(u.rawInput) ? Object.keys(u.rawInput).length > 0 : u.rawInput !== undefined && u.rawInput !== null;
		let call = calls.get(id);
		if (u.sessionUpdate === 'tool_call') {
			const fields = toolCallFields(u, o.names);
			if (call) call.fields = { ...call.fields, ...fields };
			else calls.set(id, (call = { fields, inputAt: i, lastAt: i, results: [] }));
		} else if (u.sessionUpdate === 'tool_call_update' && call) {
			call.fields = { ...call.fields, ...toolUpdateFields(u, call.fields, o.names) };
		} else continue;
		if (hasInput) call.inputAt = i;
		call.lastAt = i;
		const meta = isObject(u._meta) && isObject(u._meta.claudeCode) ? u._meta.claudeCode : undefined;
		if (meta && 'toolResponse' in meta) call.results.push(meta.toolResponse);
		if (u.rawOutput !== undefined) call.results.push(u.rawOutput);
		if (Array.isArray(u.content) && (u.status === 'completed' || u.status === 'failed')) call.results.push(readToolContent(u.content).flatMap((c) => (c.type === 'text' ? [c] : [])));
	}
	// A call that never reported its end: stopped once its turn is over (a later prompt or
	// the turn's answer follows), or when the record has been quiet for a while.
	const last = list.at(-1);
	const stale = !last || o.now - last.t > (o.staleAfter ?? 10 * 60_000);
	// Search backwards at most once, only if an unfinished call needs it.
	// A boundary at or before the last update cannot stop that call.
	let boundary = list.length - 1;
	for (const call of calls.values()) {
		if (!unfinished(call.fields.status)) continue;
		while (!stale && boundary > call.lastAt) {
			const line = list[boundary]!;
			if (promptOf(line) !== undefined || endOf(line) !== undefined) break;
			boundary--;
		}
		if (stale || boundary > call.lastAt) call.fields = { ...call.fields, status: STOPPED };
	}

	// Pass 2: the thread, in order.
	const steps: RecordStep[] = [];
	let lastItem: { kind: string } | null = null;
	let thought: Extract<NewItem, { kind: 'thought' }> | null = null;
	const closeThought = (t: number) => {
		if (thought && thought.ended === undefined) thought.ended = Math.max(t, thought.started);
		thought = null;
	};
	const push = (item: NewItem, t: number) => {
		if (item.kind !== 'thought') closeThought(t);
		steps.push({ op: 'push', item });
		lastItem = item;
		if (item.kind === 'thought') thought = item;
	};
	const blocks = new Set<string>();
	const seen = new Set<string>();
	// What the agent knew of each block's state, as the page tracked it when it sent the
	// events (src/core/surfaces.ts): an event's delta folds into it into a whole state.
	const known = new Map<string, JsonObject>();
	const stateStep = (document: string, state: JsonObject | undefined, delta: StateDelta | undefined) => {
		const whole = state ?? (delta ? applyDelta(known.get(document) ?? {}, delta) : undefined);
		if (!whole) return;
		known.set(document, whole);
		steps.push({ op: 'state', document, state: whole });
	};
	for (let i = 0; i < list.length; i++) {
		const l = list[i]!;
		const prompt = promptOf(l);
		if (prompt !== undefined) {
			closeThought(l.t);
			for (const part of readPrompt(prompt)) {
				if (part.kind === 'action') {
					push({ kind: 'action', label: part.event.label, name: part.event.name, documentId: part.event.document }, l.t);
					if (part.event.document) stateStep(part.event.document, part.event.state, part.event.delta);
				} else {
					push({ kind: 'user', text: part.text, ...(part.attachments.length ? { attachments: part.attachments } : {}), ...voiceRow(part) }, l.t);
					if (part.state) stateStep(part.state.document, part.state.state, part.state.delta);
				}
			}
			continue;
		}
		const stop = endOf(l);
		if (stop !== undefined) {
			closeThought(l.t);
			if (stop === 'cancelled') push({ kind: 'notice', text: s.stopped, tone: 'info' }, l.t);
			else if (stop !== 'end_turn') push({ kind: 'notice', text: s.stoppedBecause.replace('{reason}', clip(stop, 80)), tone: 'info' }, l.t);
			continue;
		}
		const u = updateOf(l);
		if (!u) continue;
		const content = isObject(u.content) ? u.content : undefined;
		const text = content?.type === 'text' && typeof content.text === 'string' ? str(content.text, 2_000_000) : '';
		switch (u.sessionUpdate) {
			case 'agent_message_chunk':
				if (content?.type === 'image') {
					if (typeof content.mimeType === 'string' && IMAGE_MIME.test(content.mimeType) && typeof content.data === 'string' && /^[A-Za-z0-9+/=\s]*$/.test(content.data))
						push({ kind: 'image', src: `data:${content.mimeType};base64,${content.data.replace(/\s+/g, '')}`, from: 'agent' }, l.t);
				} else if (text) {
					const prev = lastItem as Extract<NewItem, { kind: 'agent' }> | null;
					if (prev?.kind === 'agent') prev.text += text;
					else push({ kind: 'agent', text }, l.t);
				}
				break;
			case 'agent_thought_chunk':
				if (text) {
					const prev = lastItem as Extract<NewItem, { kind: 'thought' }> | null;
					if (prev?.kind === 'thought' && prev.ended === undefined) prev.text += text;
					else push({ kind: 'thought', text, started: l.t }, l.t);
				}
				break;
			case 'plan': {
				const entries = readPlan(u.entries);
				const prev = lastItem as Extract<NewItem, { kind: 'plan' }> | null;
				if (prev?.kind === 'plan') prev.entries = entries;
				else push({ kind: 'plan', entries }, l.t);
				break;
			}
			case 'tool_call':
			case 'tool_call_update': {
				if (typeof u.toolCallId !== 'string') break;
				const id = clip(u.toolCallId, 200);
				const call = calls.get(id);
				if (!call) break;
				if (!seen.has(id)) {
					seen.add(id);
					push({ kind: 'tool', callId: id, ...call.fields }, l.t);
				}
				if (i !== call.inputAt) break;
				const input = parsedArg(call.fields.rawInput);
				if (!isObject(input)) break;
				const own = call.fields.own;
				if (own === 'ui_render' && 'document' in input && applied(call)) {
					const doc = parsedArg(input.document);
					steps.push({ op: 'render', document: doc });
					const docId = isObject(doc) && typeof doc.id === 'string' ? doc.id : '';
					if (docId) known.set(docId, isPlainObject(doc.state) ? (doc.state as JsonObject) : {});
					if (docId && !blocks.has(docId)) {
						blocks.add(docId);
						closeThought(l.t);
						lastItem = { kind: 'ui' };
					}
				} else if (own === 'ui_patch' && applied(call)) {
					const patch = 'patch' in input ? parsedArg(input.patch) : input;
					steps.push({ op: 'patch', patch });
					const target = isObject(patch) && typeof patch.document === 'string' ? known.get(patch.document) : undefined;
					if (target && isObject(patch)) known.set(patch.document, applySetStates(target, patch as { operations: never[] }));
				} else if (own === 'ui_ask' && call.fields.status !== 'failed') {
					const spec = readAsk(input);
					if (typeof spec === 'string') break;
					closeThought(l.t);
					steps.push({ op: 'ask', spec, values: askAnswer(call, spec), ...(o.live && unfinished(call.fields.status) ? { open: true } : {}) });
					lastItem = { kind: 'form' };
				}
				break;
			}
			case 'user_message_chunk':
				// Not recorded by devices; an agent's replay arrives here as page prompts (see replayEntries).
				break;
		}
	}
	closeThought(last?.t ?? o.now);
	return steps;
}

/** An agent's replay (`session/update`s during `session/load`) as record entries: the
 * person's chunks of one turn joined into one prompt text, which is then read like a
 * recorded prompt (injected blocks stripped). */
export function replayEntries(updates: unknown[], now: number): unknown[] {
	const out: unknown[] = [];
	let user: string[] | null = null;
	const flush = () => {
		if (user) out.push({ t: now, from: 'page', msg: { method: 'session/prompt', params: { prompt: [{ type: 'text', text: user.join('') }] } } });
		user = null;
	};
	for (const u of updates) {
		if (!isObject(u)) continue;
		if (u.sessionUpdate === 'user_message_chunk') {
			const c = isObject(u.content) ? u.content : undefined;
			if (c?.type === 'text' && typeof c.text === 'string') (user ??= []).push(c.text);
			else if (c?.type === 'image') {
				flush();
				out.push({ t: now, from: 'page', msg: { method: 'session/prompt', params: { prompt: [c] } } });
			}
			continue;
		}
		flush();
		out.push({ t: now, from: 'agent', msg: { method: 'session/update', params: { update: u } } });
	}
	flush();
	return out;
}

// ---- Titles ----------------------------------------------------------------------------------------------

export interface RecordTitle {
	/** The first thing the person said or did (null: the record has no prompt). */
	title: string | null;
	/** When they said it. */
	at: number;
	/** The last title the agent gave it (`set_conversation_title`, completed). */
	agent?: { title: string; at: number };
}

/** The list title a record gives: the person's first words, and the agent's name for it. */
export function recordTitle(entries: unknown, o: Pick<RecordOptions, 's' | 'names'>): RecordTitle {
	const list = lines(entries);
	const out: RecordTitle = { title: null, at: 0 };
	const titles = new Map<string, { title: string; status: string; at: number; text: string }>();
	for (const l of list) {
		const prompt = promptOf(l);
		if (prompt !== undefined) {
			if (out.title === null) {
				const first = readPrompt(prompt)[0];
				if (first) {
					out.title = partTitle(first, o.s);
					out.at = l.t;
				}
			}
			continue;
		}
		const u = updateOf(l);
		if (!u || typeof u.toolCallId !== 'string') continue;
		let call = titles.get(u.toolCallId);
		if (u.sessionUpdate === 'tool_call') {
			if (ownToolName(u, o.names) !== 'set_conversation_title') continue;
			titles.set(u.toolCallId, (call = { title: '', status: 'pending', at: l.t, text: '' }));
		}
		if (!call) continue;
		const input = parsedArg(u.rawInput);
		if (isObject(input) && typeof input.title === 'string') call.title = cleanTitle(input.title);
		if (typeof u.status === 'string') call.status = u.status;
		for (const c of readToolContent(u.content)) if (c.type === 'text') call.text += c.text;
		const meta = isObject(u._meta) && isObject(u._meta.claudeCode) ? u._meta.claudeCode : undefined;
		if (typeof meta?.toolResponse === 'string') call.text += meta.toolResponse;
		if (typeof u.rawOutput === 'string') call.text += u.rawOutput;
		call.at = l.t;
	}
	for (const call of titles.values()) {
		// Not when the person's own title stayed (locked) or nothing was named.
		if (call.status !== 'completed' || !call.title || /named this conversation|no conversation to name/i.test(call.text)) continue;
		if (!out.agent || call.at >= out.agent.at) out.agent = { title: call.title, at: call.at };
	}
	return out;
}
