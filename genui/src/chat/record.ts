// A conversation rebuilt from what the device recorded of it (`_webacp/conversations/read`,
// §3.11) or from an agent's replay (`session/load`): the person's own words (the
// blocks the page and the device inject are stripped), UI events as actions, the
// agent's text, thoughts and plan, tool rows with their final state, and the
// operations that bring the GenUI blocks back to where they ended. Pure: the
// conversation applies the steps (./conversation.ts `#applySteps`). Everything here
// reads untrusted input: anything malformed is skipped, never thrown.
// The reader of whole records (recordSteps, replayEntries, recordTitle) is
// ./record-read.ts, a chunk loaded when one is read; here: what live turns use too.
import { type StateDelta, readDelta } from '../core/delta.ts';
import type { JsonObject } from '../core/protocol.ts';
import { isLongPaste, pastedText } from './attachments.ts';
import { EVENT_NOTE, INLINE_EVENT_NOTE, LEGACY_EVENT_NOTES, ownToolName } from './format.ts';
import { titleFrom } from './history.ts';
import { readToolContent } from './info.ts';
import type { ChatStrings } from './strings.ts';
import type { Item, SentAttachment, ToolItem } from './types.ts';
import { clip, isObject, str } from './util.ts';
import { VOICE_PREAMBLE } from './voice-base.ts';

// ---- The person's words -----------------------------------------------------------------------

/** Blocks the page or the device put into prompts; never the person's words. */
const INJECTED_TAGS = ['genui-guide', 'genui-current-document', 'genui-handover', 'genui-context', 'webacp-context', 'earlier-conversation'];
const OPEN_TAG = new RegExp(`<(${INJECTED_TAGS.join('|')})(?:\\s[^<>]{0,500})?>`, 'i');
const STRAY_CLOSE = new RegExp(`</(?:${INJECTED_TAGS.join('|')})>`, 'gi');
const VOICE_NOTE = /\[Voice message, transcribed on this computer: «([\s\S]*?)»\]\s*(?:\(The recording is at [^\n]*?\))?/;
/** As WebACP 0.10 writes it (speech is the device's again): the label, then the words to the end of the block. */
const VOICE_NOTE_10 = /^\s*\[Voice message, transcribed on this computer\][ \t]*([\s\S]*)$/;
const VOICE_UNHEARD = /\[The person sent a voice message(?:,|;| instead of typing)[^\]]*\]/;

/** `text` without the injected blocks (closed ones whole; an unclosed opening tag only
 * loses the tag, so a garbled block never swallows what follows it; stray closing tags
 * go too) and the page's notes. Linear in the text's length. */
export function stripInjected(text: string): string {
	const lower = text.toLowerCase();
	const open = new RegExp(OPEN_TAG.source, 'gi');
	let out = '';
	let at = 0;
	// The next closing tag of each kind, remembered: many unclosed tags stay linear.
	const closes = new Map<string, number>();
	for (let m = open.exec(text); m; m = open.exec(text)) {
		if (m.index < at) continue;
		out += text.slice(at, m.index);
		const close = `</${m[1]!.toLowerCase()}>`;
		const from = m.index + m[0].length;
		let end = closes.get(close);
		if (end === undefined || (end !== -1 && end < from)) closes.set(close, (end = lower.indexOf(close, from)));
		at = end < 0 ? m.index + m[0].length : end + close.length;
		open.lastIndex = at;
	}
	out += text.slice(at);
	out = out.replace(STRAY_CLOSE, '');
	out = out.split(VOICE_PREAMBLE).join('');
	out = out.replace(/^\s*\(Voice conversation:[^\n]*\)/, '').replace(/^\s*\(This continues an earlier conversation[^\n]*\)/, '');
	// The page's request for a hand-over (a whole block of its own).
	if (/^\s*\(From the page:/.test(out)) out = '';
	for (const note of [EVENT_NOTE, INLINE_EVENT_NOTE, ...LEGACY_EVENT_NOTES]) out = out.split(note).join('');
	return out.trim();
}

/** A title that is not the person's words: one the device took from injected text
 * (pages before the person's text came first), a voice note, or none at all. */
export function isInjectedTitle(title: string): boolean {
	const t = title.trim();
	return (
		!t ||
		/^<\/?(?:genui-|webacp-|earlier-conversation)/i.test(t) ||
		t.startsWith('[Voice message') ||
		t.startsWith('[The person sent a voice message') ||
		t.startsWith('(Voice conversation:') ||
		t.startsWith('(From the page:') ||
		[EVENT_NOTE, INLINE_EVENT_NOTE, ...LEGACY_EVENT_NOTES].some((note) => t.startsWith(note.slice(0, 40)))
	);
}

export interface RecordedEvent {
	name: string;
	label: string | null;
	document: string | null;
	revision: number;
	/** The whole state (older pages sent it with every event; now only when the agent had not seen it). */
	state?: JsonObject;
	/** Only what changed since the agent last saw the block: folded by recordSteps. */
	delta?: StateDelta;
}

/** An empty label shows the event's name (a chip with no words says nothing). */
export const eventLabel = (label: unknown): string | null => (typeof label === 'string' && label.trim() ? clip(label.trim(), 200) : null);

/** The UI event (`<genui-event>`) or the `$message` context (`<genui-context>`) in a prompt text. */
export function parseEventBlock(text: string, tag: 'genui-event' | 'genui-context' = 'genui-event'): RecordedEvent | null {
	const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
	if (!m) return null;
	try {
		const v = JSON.parse(m[1]!);
		if (!isObject(v)) return null;
		if (tag === 'genui-event' && typeof v.name !== 'string') return null;
		return {
			name: tag === 'genui-event' ? clip(v.name, 64) : '$message',
			label: eventLabel(v.label),
			document: typeof v.document === 'string' ? clip(v.document, 64) : null,
			revision: typeof v.revision === 'number' && Number.isFinite(v.revision) ? v.revision : 0,
			...(isObject(v.state) ? { state: v.state as JsonObject } : {}),
			...(!isObject(v.state) && readDelta(v) ? { delta: readDelta(v)! } : {}),
		};
	} catch {
		return null;
	}
}

/** What one prompt shows: the person's messages (user bubbles) and UI events (actions). */
export type PromptPart =
	| { kind: 'user'; text: string; attachments: SentAttachment[]; voice: boolean; state?: { document: string; state?: JsonObject; delta?: StateDelta } }
	| { kind: 'action'; event: RecordedEvent };

export const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;

/** A prompt's content blocks → the parts the person sees, in order. */
export function readPrompt(blocks: unknown): PromptPart[] {
	const list = Array.isArray(blocks) ? blocks.slice(0, 200).filter(isObject) : [];
	// Blocks the app marked as its own context (`_meta.webacp.context`, §3.4) are never the person's words
	// (a UI event or a block's state in one is still read).
	const marked = (b: Record<string, any>) => isObject(b._meta) && isObject(b._meta.webacp) && b._meta.webacp.context === true;
	const parts: PromptPart[] = [];
	let user: Extract<PromptPart, { kind: 'user' }> | null = null;
	let typed = false; // the current message has its main text
	const flush = () => {
		if (user && (user.text || user.attachments.length || user.voice)) parts.push(user);
		user = null;
		typed = false;
	};
	const current = () => (user ??= { kind: 'user', text: '', attachments: [], voice: false });
	const events = list.map((b) => (b.type === 'text' && typeof b.text === 'string' ? parseEventBlock(b.text) : null));
	for (const [i, b] of list.entries()) {
		// The page's own context (its context mark, §3.4): the guide, a hand-over, its requests.
		if (isObject(b._meta) && isObject(b._meta.webacp) && b._meta.webacp.context === true) continue;
		const event = events[i];
		if (event) {
			flush();
			parts.push({ kind: 'action', event });
			continue;
		}
		if (b.type === 'text' && typeof b.text === 'string') {
			// The first prompt names a UI event in a line of its own (the device titles the conversation with it).
			const next = events[i + 1];
			if (next && b.text.trim() === (next.label ?? next.name)) continue;
			const raw = str(b.text, 1_000_000);
			const voice = VOICE_NOTE.exec(raw) ?? VOICE_NOTE_10.exec(raw);
			if (voice || VOICE_UNHEARD.test(raw)) {
				flush();
				const u = current();
				u.voice = true;
				u.text = voice ? voice[1]!.trim() : '';
				continue;
			}
			const context = parseEventBlock(raw, 'genui-context');
			const text = marked(b) ? '' : stripInjected(raw);
			if (!text && !context) continue;
			const saved = /^\[Attached file ([^\n(]{1,300}) \(([^,\n]{1,120}), (\d+) bytes\), saved (?:on this computer )?at ([^\n\]]{1,1000})\]$/.exec(text);
			if (saved) {
				current().attachments.push({ name: saved[1]!, kind: 'other', mime: saved[2]!, size: Number(saved[3]), path: saved[4]! });
				continue;
			}
			const file = /^Attached file ([^\n]{1,300}):\n\n([\s\S]*)$/.exec(text);
			if (file) {
				current().attachments.push({ name: file[1]!, kind: 'text', text: file[2]! });
				continue;
			}
			const image = /^\(The person attached the image ([^\n]{1,300}), but [^\n]* does not take images\.\)$/.exec(text);
			const other = /^\(Attached ([^\n:]{1,300}): [^\n]*, \d+ bytes, not readable as text or image\.\)$/.exec(text);
			if (image || other) {
				current().attachments.push({ name: (image ?? other)![1]!, kind: image ? 'image' : 'other' });
				continue;
			}
			if (typed && isLongPaste(text)) {
				current().attachments.push({ name: pastedText(text).name, kind: 'text', pasted: text });
				continue;
			}
			if (typed) flush();
			const u = current();
			// A voice message with words typed beside it: the typed words are the message (as live).
			u.text = text;
			typed = true;
			if (context?.document && context.state) u.state = { document: context.document, state: context.state };
			continue;
		}
		if (b.type === 'image' && typeof b.mimeType === 'string' && IMAGE_MIME.test(b.mimeType) && typeof b.data === 'string' && /^[A-Za-z0-9+/=\s]*$/.test(b.data)) {
			current().attachments.push({ name: 'image', kind: 'image', src: `data:${b.mimeType};base64,${b.data.replace(/\s+/g, '')}` });
		} else if (b.type === 'resource' && isObject(b.resource)) {
			const uri = typeof b.resource.uri === 'string' ? b.resource.uri : '';
			let name = uri.split('/').pop() ?? '';
			try {
				name = decodeURIComponent(name);
			} catch {
				// keep it encoded
			}
			const isBlob = typeof b.resource.blob === 'string';
			current().attachments.push({
				name: str(name, 300) || 'file',
				kind: isBlob ? 'other' : 'text',
				...(typeof b.resource.mimeType === 'string' ? { mime: b.resource.mimeType } : {}),
				...(typeof b.resource.text === 'string' ? { text: b.resource.text } : {}),
			});
		} else if (b.type === 'audio') {
			flush();
			current().voice = true;
		}
	}
	flush();
	return parts;
}

/** A voice message read back from a record or another browser's prompt with no words: the
 * audio went to the agent (an audio block, or a 0.8 device's "saved at …" note) and is not
 * here, so the row shows the voice row (not kept) and "the agent transcribes this". */
export function voiceRow(part: Extract<PromptPart, { kind: 'user' }>): { audio?: { url: string; seconds: number }; heard?: 'agent' } {
	return part.voice && !part.text ? { audio: { url: '', seconds: 0 }, heard: 'agent' } : {};
}

/** The list title a prompt's first part gives (as the page names a conversation it starts). */
export function partTitle(part: PromptPart, s: Pick<ChatStrings, 'voiceMessage'>): string {
	if (part.kind === 'action') return titleFrom(part.event.label ?? part.event.name);
	if (part.text) return titleFrom(part.text);
	if (part.voice) return s.voiceMessage;
	return titleFrom(part.attachments.map((a) => a.name).join(', '));
}

// ---- Tool calls -----------------------------------------------------------------------------------

export type ToolFields = Pick<ToolItem, 'title' | 'status' | 'toolKind' | 'content' | 'rawInput' | 'own'>;

/** A `tool_call` → the row's fields (also what the live thread shows). */
export function toolCallFields(u: Record<string, any>, names: ReadonlySet<string>): ToolFields {
	const own = ownToolName(u, names);
	return {
		title: typeof u.title === 'string' ? clip(u.title, 500) : 'Tool',
		status: typeof u.status === 'string' ? clip(u.status, 40) : 'pending',
		toolKind: typeof u.kind === 'string' ? clip(u.kind, 40) : undefined,
		content: readToolContent(u.content),
		rawInput: u.rawInput,
		...(own ? { own } : {}),
	};
}

/** A `tool_call_update` → what changes in the row (absent fields keep their value). */
export function toolUpdateFields(u: Record<string, any>, current: ToolFields, names: ReadonlySet<string>): Partial<ToolFields> {
	const own = current.own ? null : ownToolName({ ...u, title: typeof u.title === 'string' && u.title ? u.title : current.title, kind: u.kind ?? current.toolKind }, names);
	return {
		...(typeof u.title === 'string' && u.title ? { title: clip(u.title, 500) } : {}),
		...(typeof u.status === 'string' && u.status ? { status: clip(u.status, 40) } : {}),
		...(typeof u.kind === 'string' && u.kind ? { toolKind: clip(u.kind, 40) } : {}),
		...(Array.isArray(u.content) ? { content: readToolContent(u.content) } : {}),
		...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
		...(own ? { own } : {}),
	};
}

/** A row whose call never reported an end, once nothing runs any more (its turn ended,
 * the agent went away): shown stopped, not spinning forever. */
export const STOPPED = 'cancelled';
export const unfinished = (status: string) => status !== 'completed' && status !== 'failed' && status !== STOPPED;

/** Rows still running in `items`, stopped (nothing runs in a kept or recorded conversation). */
export function settleTools<T extends { kind: string; status?: string }>(items: T[]): T[] {
	return items.map((i) => (i.kind === 'tool' && typeof i.status === 'string' && unfinished(i.status) ? { ...i, status: STOPPED } : i));
}

/** A comparable outline of items (tests, and checking a record against a kept transcript). */
export function outline(items: readonly Item[]): unknown[] {
	return items.map((i) => {
		switch (i.kind) {
			case 'user':
				return { kind: 'user', text: i.text, attachments: (i.attachments ?? []).map((a) => a.kind) };
			case 'agent':
			case 'thought':
				return { kind: i.kind, text: i.text };
			case 'tool':
				return { kind: 'tool', title: i.title, status: i.status, toolKind: i.toolKind ?? null, own: i.own ?? null, content: i.content.length };
			case 'action':
				return { kind: 'action', label: i.label, name: i.name, documentId: i.documentId };
			case 'ui':
				return { kind: 'ui', documentId: i.documentId };
			case 'form':
				return { kind: 'form', title: i.title ?? null, values: i.values ?? null };
			case 'plan':
				return { kind: 'plan', entries: i.entries };
			case 'notice':
				return { kind: 'notice', text: i.text };
			default:
				return { kind: i.kind };
		}
	});
}
