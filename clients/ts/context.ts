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
	/** The standing sources, by where each stands against what the person looked at. */
	sources?: SourceCounts;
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
export async function readContext(request: Request, sessionId: string, at?: number, where?: Elsewhere): Promise<ContextSummary> {
	const params: Record<string, unknown> = { ...scoped(sessionId, at, where), limit: PAGE };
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
export function readContextItem(request: Request, sessionId: string, id: number, at?: number, where?: Elsewhere): Promise<ContextItemText> {
	return request('_webacp/context/item', { ...scoped(sessionId, at, where), id });
}

/** Only how the conversation's sources stand: for a mark on the way in, read after a turn. */
export async function readSourceCounts(request: Request, sessionId: string): Promise<SourceCounts | null> {
	const answer = await request('_webacp/context', { sessionId, limit: 1 });
	return answer?.sources ?? null;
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

// ---- Standing sources, and what the person looked at -----------------------------

/** Where a source stands against what the person looked at. */
export type SourceState = 'reviewed' | 'changed' | 'new' | 'unreviewed';

/** One standing source of a context: a skill, an instruction file, an MCP
 * server's instructions or tool, a hook, the app's own instructions or tool. */
export interface ContextSource {
	/** What names it across conversations: `skill:<name>`, `file:<path>`, `mcp:<server>`, … */
	key: string;
	author: Author;
	/** `skill`, `skill_body`, `instructions_file`, `mcp_instructions`, `tool`, `hook`, `memory`, `subagents`, `app_context`. */
	kind: string;
	name: string;
	detail: string;
	/** Where it is on the computer; only for a page that reads everything. */
	path: string | null;
	bytes: number;
	fingerprint: string;
	state: SourceState;
	lookedAt: number | null;
	lookedBy: string | null;
	/** The items it is in. */
	items: number[];
	readable: boolean;
	start: string;
	findings: { rule: Rule | string; level: Level }[];
}

export interface SourceCounts {
	total: number;
	reviewed: number;
	changed: number;
	new: number;
	unreviewed: number;
}

export interface ContextSources {
	sessionId: string;
	request: number;
	counts: SourceCounts;
	sources: ContextSource[];
}

export interface ContextSourceText extends Omit<ContextSource, 'findings'> {
	text: string;
	findings: Finding[];
	request: number;
	/** When it changed: the text the person looked at before, if it was kept. */
	was?: string | null;
}

/** Another app's conversation, for a page that may manage the computer. */
export interface Elsewhere {
	app?: string;
}

const scoped = (sessionId: string, at?: number, where?: Elsewhere): Record<string, unknown> => ({
	sessionId,
	...(at ? { request: at } : {}),
	...(where?.app ? { app: where.app } : {}),
});

export function readSources(request: Request, sessionId: string, at?: number, where?: Elsewhere): Promise<ContextSources> {
	return request('_webacp/context/sources', scoped(sessionId, at, where));
}

export function readSource(request: Request, sessionId: string, key: string, at?: number, where?: Elsewhere): Promise<ContextSourceText> {
	return request('_webacp/context/source', { ...scoped(sessionId, at, where), key });
}

/** Say the person looked at these sources as they are (their fingerprints
 * say which version), or at all of them; `undo` takes it back. Only a page
 * that may manage the computer is heard. */
export function reviewSources(
	request: Request,
	sessionId: string,
	which: 'all' | Pick<ContextSource, 'key' | 'fingerprint'>[],
	options: { undo?: boolean; at?: number; where?: Elsewhere } = {},
): Promise<{ reviewed: number; forgotten: number; counts: SourceCounts }> {
	return request('_webacp/context/review', {
		...scoped(sessionId, options.at, options.where),
		...(which === 'all' ? { all: true } : { sources: which.map(({ key, fingerprint }) => ({ key, fingerprint })) }),
		...(options.undo ? { undo: true } : {}),
	});
}

/** The apps that hold conversations on the computer (a page that may manage it). */
export interface AuditedApp {
	app: string;
	origin: string | null;
	label: string | null;
	conversations: number;
	updated: number | null;
}

export async function readApps(request: Request): Promise<AuditedApp[]> {
	const answer = await request('_webacp/context/apps', {});
	return Array.isArray(answer?.apps) ? answer.apps : [];
}

/** How many sources ask for a look: changed or new since the person looked. */
export const toLookAt = (counts: SourceCounts | undefined | null): number => (counts ? counts.changed + counts.new : 0);

const STATE_ORDER: Record<SourceState, number> = { changed: 0, new: 1, unreviewed: 2, reviewed: 3 };

/** Sources in the order to read them: what changed, what is new, what was
 * never looked at, what was; within each, those with a finding first. */
export function sourcesInOrder(sources: readonly ContextSource[]): ContextSource[] {
	const rank = (s: ContextSource) => STATE_ORDER[s.state] ?? 2;
	const flag = (s: ContextSource) => (worst(s.findings) === 'danger' ? 0 : s.findings.length ? 1 : 2);
	return sources.map((s, at) => ({ s, at })).sort((a, b) => rank(a.s) - rank(b.s) || flag(a.s) - flag(b.s) || a.at - b.at).map(({ s }) => s);
}

/** A line of a text set against an earlier one. */
export interface DiffLine {
	kind: 'same' | 'gone' | 'new';
	text: string;
}

/** Lines compared at most (each side): beyond it the texts are shown one after the other. */
const DIFF_LINES = 2000;

/** `now` against `was`, line by line: what is gone, what is new, what stayed. */
export function diffLines(was: string, now: string): DiffLine[] {
	const a = was.split('\n');
	const b = now.split('\n');
	if (a.length > DIFF_LINES || b.length > DIFF_LINES) {
		return [...a.map((text): DiffLine => ({ kind: 'gone', text })), ...b.map((text): DiffLine => ({ kind: 'new', text }))];
	}
	// The longest common run of lines, from the end, so the walk goes forward.
	const width = b.length + 1;
	const common = new Uint32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push({ kind: 'same', text: a[i]! });
			i++;
			j++;
		} else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) out.push({ kind: 'gone', text: a[i++]! });
		else out.push({ kind: 'new', text: b[j++]! });
	}
	while (i < a.length) out.push({ kind: 'gone', text: a[i++]! });
	while (j < b.length) out.push({ kind: 'new', text: b[j++]! });
	return out;
}
