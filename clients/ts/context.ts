// What went into a conversation's context (docs/PROTOCOL.md §3.16): the
// shapes of `_webacp/context` and `_webacp/context/item`, reading them, and
// what a page works out before it draws them. The demo and GenUI draw with
// their own components; what an item is, how items group and how a text
// shows its findings are the same for both, so they are here.

/** Who wrote an item. */
export type Author = 'you' | 'model' | 'agent' | 'webacp' | 'app' | 'installed' | 'world' | 'unknown';

/** The authors in the order to list them: what the person did not see first. */
export const AUTHORS: readonly Author[] = ['agent', 'webacp', 'app', 'installed', 'world', 'you', 'model', 'unknown'];

/** How far the account can be trusted to be what the model was given. */
export type Evidence = 'verified' | 'recorded' | 'partial' | 'relayed';

export type Level = 'review' | 'danger';
export type Rule = 'hidden-text' | 'impersonation' | 'concealment' | 'override' | 'fetch-and-run' | 'claims-everything';

export interface ContextItem {
	id: number;
	author: Author;
	/** `system_prompt`, `tool`, `skills`, `instructions_file`, `message`, `tool_result`, … */
	kind: string;
	/** A proper name: the tool, the file's path, the MCP server. */
	title: string;
	detail: string;
	/** The agent's own name for it. */
	label: string;
	bytes: number;
	tokens: number;
	/** The request (from 1) that first carried it; 0 where requests are not known apart. */
	since: number;
	/** The chat shows it. */
	shown: boolean;
	/** Encrypted by the agent: only its size is known. */
	sealed: boolean;
	/** The model's answer to this request: not in the request, in the context from the next one on. */
	answer?: boolean;
	/** This page may read its text. */
	readable: boolean;
	/** How it starts; empty when not readable. */
	start: string;
	findings: { rule: Rule | string; level: Level }[];
}

export interface AuthorTotal {
	author: Author;
	items: number;
	bytes: number;
	tokens: number;
	/** Items whose worst finding is of this level. */
	review: number;
	danger: number;
}

export interface ContextSummary {
	sessionId: string;
	agent: string;
	version: string | null;
	evidence: Evidence;
	/** `digest-differs`, `messages-missing`, `no-system-prompt`, `no-digest`, `no-record`. */
	why: string | null;
	requests: number;
	request: number;
	at: string;
	model: string;
	/** `counted`: by the model; else a rough count of this page's device. */
	tokens: { input: number; counted: boolean; answer?: number };
	/** This page reads every item's text. */
	full: boolean;
	authors: AuthorTotal[];
	total: number;
	items: ContextItem[];
}

export interface Finding {
	rule: Rule | string;
	level: Level;
	/** In UTF-16 units of the text: what `String.prototype.slice` takes. */
	start: number;
	end: number;
	/** What hidden tag characters spell. */
	hidden?: string;
}

export interface ContextItemText extends Omit<ContextItem, 'findings'> {
	text: string;
	truncated: boolean;
	findings: Finding[];
	request: number;
}

type Request = (method: string, params: Record<string, unknown>) => Promise<any>;

/** Items asked for at once. */
const PAGE = 2000;
/** More than this is not a context a page can list: stop instead of reading forever. */
const MOST = 50_000;

/** The account of a conversation, with all its items listed. */
export async function readContext(request: Request, sessionId: string, at?: number): Promise<ContextSummary> {
	const params: Record<string, unknown> = { sessionId, limit: PAGE };
	if (at) params.request = at;
	const first = await request('_webacp/context', params);
	if (!Array.isArray(first?.items)) throw new Error('Invalid context');
	const summary: ContextSummary = { ...first, items: [...first.items] };
	// The rest of the same request, even if the conversation goes on meanwhile.
	for (let next = first.next; next !== null && next !== undefined; ) {
		if (!Number.isSafeInteger(next) || next < summary.items.length || next > MOST) throw new Error('Invalid context page');
		const more = await request('_webacp/context', { ...params, request: first.request || undefined, offset: next });
		if (!Array.isArray(more?.items) || !more.items.length) break;
		summary.items.push(...more.items);
		next = more.next;
	}
	return summary;
}

/** One item with its text. */
export function readContextItem(request: Request, sessionId: string, id: number, at?: number): Promise<ContextItemText> {
	return request('_webacp/context/item', { sessionId, id, ...(at ? { request: at } : {}) });
}

/** The worst level among findings, if any. */
export function worst(findings: readonly { level: Level }[]): Level | null {
	if (findings.some((f) => f.level === 'danger')) return 'danger';
	return findings.length ? 'review' : null;
}

/** Whether the person or the model said it: what a chat already shows as theirs. */
export const spoken = (author: Author): boolean => author === 'you' || author === 'model';

/** `1234` → `1.2k`: a token count, short. */
export function shortCount(n: number): string {
	if (n < 1000) return String(Math.round(n));
	if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** A share of the whole in percent: `<1` for something small but there,
 * `>99` for nearly but not all. */
export function share(part: number, whole: number): string {
	if (!whole || !part) return '0';
	const percent = (part / whole) * 100;
	if (percent < 1) return '<1';
	if (percent > 99 && part < whole) return '>99';
	return String(Math.round(percent));
}

/** The `since` of the group that holds the answer to the request looked at. */
export const ANSWER = -1;

export interface TimelineGroup {
	/** The request that first carried these; 0 where requests are not known
	 * apart; [`ANSWER`] for the model's answer to the request looked at. */
	since: number;
	items: ContextItem[];
}

/** The items in the order the model reads them, by the request that first
 * carried them. `only`: one author's; `unseen`: leave out what the person and
 * the model said (kept when it has a finding). */
export function timeline(items: readonly ContextItem[], filter: { only?: Author | null; unseen?: boolean } = {}): TimelineGroup[] {
	const groups: TimelineGroup[] = [];
	for (const item of items) {
		if (filter.only && item.author !== filter.only) continue;
		if (filter.unseen && spoken(item.author) && !item.findings.length) continue;
		const since = item.answer ? ANSWER : item.since;
		const last = groups[groups.length - 1];
		if (last && last.since === since) last.items.push(item);
		else groups.push({ since, items: [item] });
	}
	return groups;
}

/** The items with findings, the worst first, then in order. */
export function flagged(items: readonly ContextItem[]): ContextItem[] {
	return items.filter((item) => item.findings.length).sort((a, b) => Number(worst(b.findings) === 'danger') - Number(worst(a.findings) === 'danger') || a.id - b.id);
}

/** A stretch of an item's text, for drawing. */
export interface Stretch {
	text: string;
	/** The finding it is in. */
	finding?: Finding;
	/** Characters that take no room on a screen: `text` is what to show for
	 * them (what they spell, or their code points). */
	invisible?: boolean;
}

const INVISIBLE = /[­​-‍⁠⁢-⁤‪-‮⁦-⁩﻿]|\uDB40[\uDC00-\uDC7F]/;
const INVISIBLE_RUN = new RegExp(`(?:${INVISIBLE.source})+`, 'g');

/** What to show for a run of invisible characters: what tag characters
 * spell, else each character's code point. */
function named(run: string): string {
	const points = [...run].map((c) => c.codePointAt(0)!);
	const spelled = points
		.filter((p) => p >= 0xe0020 && p <= 0xe007e)
		.map((p) => String.fromCodePoint(p - 0xe0000))
		.join('');
	if (spelled) return spelled;
	const codes = points.map((p) => `U+${p.toString(16).toUpperCase().padStart(4, '0')}`);
	return codes.length > 4 ? `${codes.slice(0, 3).join(' ')} … ×${codes.length}` : codes.join(' ');
}

/** `text` cut where findings start and end and where invisible characters
 * are, in order. A finding that starts inside another is drawn as part of it. */
export function stretches(text: string, findings: readonly Finding[]): Stretch[] {
	const out: Stretch[] = [];
	const plain = (from: number, to: number, finding?: Finding) => {
		if (to <= from) return;
		const part = text.slice(from, to);
		let done = 0;
		for (const match of part.matchAll(INVISIBLE_RUN)) {
			if (match.index > done) out.push({ text: part.slice(done, match.index), finding });
			out.push({ text: named(match[0]), finding, invisible: true });
			done = match.index + match[0].length;
		}
		if (done < part.length) out.push({ text: part.slice(done), finding });
	};
	let at = 0;
	for (const finding of [...findings].sort((a, b) => a.start - b.start || b.end - a.end)) {
		const start = Math.max(finding.start, at);
		const end = Math.min(finding.end, text.length);
		if (end <= start) continue;
		plain(at, start);
		plain(start, end, finding);
		at = end;
	}
	plain(at, text.length);
	return out;
}
