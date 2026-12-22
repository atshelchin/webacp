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
	findings: RuleFound[];
	/** For the call that started a subagent, and the report that came back
	 * from it: the subagent's id. What it read is in an account of its own. */
	subagent?: string;
}

/** A subagent a conversation started: a conversation of its own with the
 * model. What it reads never goes back to the one that started it, only its
 * report does, as a tool's result. */
export interface Subagent {
	id: string;
	/** Its type: `Explore`, `general-purpose`, one that is installed. */
	type: string;
	/** The type is the agent's own; `null` where the agent does not say. */
	builtin: boolean | null;
	/** What the model called the task when it started it. */
	description: string;
	/** 1 for one the conversation started, 2 for one a subagent started. */
	depth: number;
	finished: boolean | null;
	/** The tool call that started it, by the id the agent gave the call: a
	 * page that keeps its tool calls by id finds the one that started it. */
	call?: string;
}

/** A subagent as a conversation's account lists it. With `requests` 0 the
 * agent recorded nothing of it, and nothing is counted. */
export interface SubagentBrief extends Subagent {
	requests: number;
	at?: string;
	model?: string;
	evidence?: Evidence;
	why?: string | null;
	items?: number;
	tokens?: number;
	/** Items in it whose worst finding the person has not looked at is of this level. */
	review?: number;
	danger?: number;
}

/** A rule that found something in an item or a source: once, at its worst.
 * `looked`: every place of it is in a source the person looked at by itself
 * and that reads the same since. It is still told, and no longer a reason to
 * look. */
export interface RuleFound {
	rule: Rule | string;
	level: Level;
	looked?: boolean;
}

export interface AuthorTotal {
	author: Author;
	items: number;
	bytes: number;
	tokens: number;
	/** Items whose worst finding, among those the person has not looked at, is of this level. */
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
	/** The conversation was started without what is installed for the agent on the computer. */
	bare?: boolean;
	/** The subagents the conversation started, where the agent records them. */
	subagents?: SubagentBrief[];
	/** The subagent this account is of, where it is not the conversation's own. */
	subagent?: Subagent;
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
	/** In a source the person looked at, the same since. */
	looked?: boolean;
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

/** The worst level among the findings the person has not looked at, if any:
 * what makes an item one to look at. */
export function worst(findings: readonly { level: Level; looked?: boolean }[]): Level | null {
	const open = findings.filter((f) => !f.looked);
	if (open.some((f) => f.level === 'danger')) return 'danger';
	return open.length ? 'review' : null;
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

/** The items with a finding the person has not looked at, the worst first, then in order. */
export function flagged<T extends Pick<ContextItem, 'id' | 'findings'>>(items: readonly T[]): T[] {
	return items.filter((item) => worst(item.findings)).sort((a, b) => Number(worst(b.findings) === 'danger') - Number(worst(a.findings) === 'danger') || a.id - b.id);
}

/** The items whose findings the person has all looked at, in order. */
export function lookedOver<T extends Pick<ContextItem, 'findings'>>(items: readonly T[]): T[] {
	return items.filter((item) => item.findings.length && !worst(item.findings));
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
	findings: RuleFound[];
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

/** Which account of a conversation: another app's conversation (for a page
 * that may manage the computer), a subagent's instead of the conversation's
 * own. */
export interface Elsewhere {
	app?: string;
	subagent?: string;
}

const scoped = (sessionId: string, at?: number, where?: Elsewhere): Record<string, unknown> => ({
	sessionId,
	...(at ? { request: at } : {}),
	...(where?.app ? { app: where.app } : {}),
	...(where?.subagent ? { subagent: where.subagent } : {}),
});

/** How many items in a conversation's subagents are ones to look at, and
 * the worst of them. */
export function inSubagents(subagents: readonly SubagentBrief[] | undefined): { items: number; worst: Level | null } {
	const of = (level: Level) => (subagents ?? []).reduce((sum, one) => sum + (one[level] ?? 0), 0);
	const [review, danger] = [of('review'), of('danger')];
	return { items: review + danger, worst: danger ? 'danger' : review ? 'review' : null };
}

/** The subagents by the tool call that started each: for a chat to say, at
 * that call, that a conversation the chat does not show began there. */
export function startedBy(subagents: readonly SubagentBrief[] | undefined): Map<string, SubagentBrief> {
	return new Map((subagents ?? []).flatMap((one) => (one.call ? [[one.call, one] as const] : [])));
}

/** The subagents with something to look at first, the worst first; the
 * rest in the order they were started. */
export function subagentsInOrder(subagents: readonly SubagentBrief[]): SubagentBrief[] {
	const rank = (one: SubagentBrief) => (one.danger ? 0 : one.review ? 1 : 2);
	return subagents.map((one, at) => ({ one, at })).sort((a, b) => rank(a.one) - rank(b.one) || a.at - b.at).map(({ one }) => one);
}

export function readSources(request: Request, sessionId: string, at?: number, where?: Elsewhere): Promise<ContextSources> {
	return request('_webacp/context/sources', scoped(sessionId, at, where));
}

export function readSource(request: Request, sessionId: string, key: string, at?: number, where?: Elsewhere): Promise<ContextSourceText> {
	return request('_webacp/context/source', { ...scoped(sessionId, at, where), key });
}

/** Say the person looked at these sources as they are (their fingerprints
 * say which version), or at all of them; `undo` takes it back. Only a page
 * that may manage the computer is heard. `all` leaves out the sources a rule
 * found something in (`left`): marking one quiets its findings, so those are
 * marked one by one, where the finding is shown. */
export function reviewSources(
	request: Request,
	sessionId: string,
	which: 'all' | Pick<ContextSource, 'key' | 'fingerprint'>[],
	options: { undo?: boolean; at?: number; where?: Elsewhere } = {},
): Promise<{ reviewed: number; forgotten: number; left: number; counts: SourceCounts }> {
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
	const flag = (s: ContextSource) => ({ danger: 0, review: 1, none: 2 })[worst(s.findings) ?? 'none'];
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

// ---- Seams: where the chat shows nothing and the model was given something ---------

/** What came in at one place of a conversation and the chat does not show. */
export interface ContextSeam {
	/** The person's message it came with or after (from 1, among those still
	 * in the context); 0: before the first. */
	turn: number;
	/** How that message starts (all of it unless `cut`); empty for seam 0. */
	said: string;
	cut: boolean;
	/** The items, as `_webacp/context` numbers them. */
	ids: number[];
	tokens: number;
	bytes: number;
	/** By author and kind, in the order they first come. */
	parts: { author: Author; kind: string; items: number; tokens: number }[];
	/** Items with a finding, the worst level among them, and the first such item. */
	flagged: number;
	worst: Level | null;
	firstFlagged: number | null;
}

export interface ContextSeams {
	sessionId: string;
	request: number;
	evidence: Evidence;
	/** Token counts are scaled to what the model counted. */
	counted: boolean;
	/** The person's messages still in the context, and how the first starts. */
	messages: number;
	first: { said: string; cut: boolean } | null;
	seams: ContextSeam[];
	sources: SourceCounts;
	/** The subagents the conversation started. None of what they were given
	 * is in a seam: it never was in this conversation's context. */
	subagents?: SubagentBrief[];
}

export function readSeams(request: Request, sessionId: string, where?: Elsewhere): Promise<ContextSeams> {
	// Seams are places in the chat: they are the conversation's own.
	return request('_webacp/context/seams', scoped(sessionId, undefined, { app: where?.app }));
}

/** Where a conversation's seams go in a page's own list of the person's messages. */
export interface PlacedSeams {
	/** What the conversation started with, and the message it goes above
	 * (an index into the page's messages; a conversation carried over from
	 * an earlier one starts further down). */
	start: ContextSeam | null;
	startAt: number;
	/** By the index of the message they go under. A seam whose message the
	 * page does not show rides with the next one that has a place. */
	under: Map<number, ContextSeam[]>;
	/** Seams after the last message that has a place: for the end of the list. */
	loose: ContextSeam[];
}

const says = (text: string, said: string, cut: boolean): boolean => (cut ? text.trim().startsWith(said.trim()) : text.trim() === said.trim());

/** Seams against the texts of the person's messages as the page lists them.
 * The context's messages are the page's last ones (an agent that sums up a
 * long conversation drops the early ones), so places are counted from the
 * end and checked by text; a message that does not check is looked for. */
export function placeSeams(told: Pick<ContextSeams, 'messages' | 'first' | 'seams'>, messages: readonly string[]): PlacedSeams {
	const placed: PlacedSeams = { start: null, startAt: 0, under: new Map(), loose: [] };
	// Message `turn` of the context (from 1) is the page's message `turn - 1 + shift`.
	const shift = messages.length - told.messages;
	const where = (turn: number, said: string, cut: boolean, below: number): number => {
		const counted = turn - 1 + shift;
		if (counted >= 0 && counted <= below && says(messages[counted] ?? '', said, cut)) return counted;
		for (let i = Math.min(below, messages.length - 1); i >= 0; i--) if (says(messages[i]!, said, cut)) return i;
		return -1;
	};
	let below = messages.length - 1;
	let waiting: ContextSeam[] = [];
	for (const seam of [...told.seams].filter((s) => s.turn > 0).sort((a, b) => b.turn - a.turn)) {
		const at = where(seam.turn, seam.said, seam.cut, below);
		if (at < 0) {
			waiting.unshift(seam);
			continue;
		}
		// Seams after this one that found no message: nothing later took them.
		if (waiting.length) {
			const next = [...placed.under.keys()].filter((k) => k > at).sort((a, b) => a - b)[0];
			if (next === undefined) placed.loose.unshift(...waiting);
			else placed.under.set(next, [...waiting, ...placed.under.get(next)!]);
			waiting = [];
		}
		placed.under.set(at, [seam]);
		below = at - 1;
	}
	if (waiting.length) {
		const next = [...placed.under.keys()].sort((a, b) => a - b)[0];
		if (next === undefined) placed.loose.unshift(...waiting);
		else placed.under.set(next, [...waiting, ...placed.under.get(next)!]);
	}
	placed.start = told.seams.find((s) => s.turn === 0) ?? null;
	if (placed.start && told.first) {
		const at = where(1, told.first.said, told.first.cut, messages.length - 1);
		placed.startAt = Math.max(at, 0);
	}
	return placed;
}

/** A seam's parts summed by author, in the order authors are listed. */
export function seamAuthors(seam: Pick<ContextSeam, 'parts'>): { author: Author; items: number; tokens: number }[] {
	return AUTHORS.map((author) => {
		const mine = seam.parts.filter((part) => part.author === author);
		return { author, items: mine.reduce((n, p) => n + p.items, 0), tokens: mine.reduce((n, p) => n + p.tokens, 0) };
	}).filter((total) => total.items > 0);
}

// ---- Search ------------------------------------------------------------------------

export interface ContextHit extends ContextItem {
	/** How often the words are in the item's text. */
	count: number;
	/** The first places, in UTF-16 units of the text. */
	places: [number, number][];
	/** The first place with what is around it, on one line. */
	around: { text: string; start: number; end: number; before: boolean; after: boolean };
}

export interface ContextSearch {
	request: number;
	hits: ContextHit[];
	/** Items and places found in all (`hits` lists the first items). */
	items: number;
	matches: number;
	/** Items this page may not read, so they were not looked in. */
	unread: number;
}

/** The fewest characters a search takes. */
export const SEARCH_MIN = 2;

export function searchContext(request: Request, sessionId: string, query: string, at?: number, where?: Elsewhere): Promise<ContextSearch> {
	return request('_webacp/context/search', { ...scoped(sessionId, at, where), query });
}

/** Places of a search as findings, to draw them in a text with [`stretches`]. */
export const SEARCH_RULE = 'search';
export const asFindings = (places: readonly [number, number][]): Finding[] => places.map(([start, end]) => ({ rule: SEARCH_RULE, level: 'review', start, end }));

/** Every place `query` is in `text`, whatever the case, in UTF-16 units:
 * for a text the page already holds. */
export function placesIn(text: string, query: string): [number, number][] {
	const fold = (c: string) => Array.from(c.toLowerCase())[0] ?? c;
	const wanted = Array.from(query.trim(), fold).join('');
	if (!wanted) return [];
	// Folding keeps the number of characters; their lengths in units may differ.
	const chars = Array.from(text);
	const plainChars = chars.map(fold);
	const plain = plainChars.join('');
	const places: [number, number][] = [];
	// Characters passed, their units in the folded text, and in the text.
	let walked = 0;
	let seen = 0;
	let units = 0;
	const unitsTo = (plainUnits: number): number => {
		while (walked < chars.length && seen < plainUnits) {
			seen += plainChars[walked]!.length;
			units += chars[walked]!.length;
			walked++;
		}
		return units;
	};
	for (let at = plain.indexOf(wanted); at >= 0; at = plain.indexOf(wanted, at + wanted.length)) places.push([unitsTo(at), unitsTo(at + wanted.length)]);
	return places;
}

// ---- The whole account, to keep ----------------------------------------------------

export interface ContextItemKept extends ContextItem {
	/** Absent when this page may not read it. */
	text?: string;
	truncated?: boolean;
	places?: Finding[];
}

/** Every item of an account with its text, as far as this page reads them.
 * `progress(read, total)` after each page. */
export async function readContextTexts(
	request: Request,
	sessionId: string,
	at?: number,
	where?: Elsewhere,
	progress?: (read: number, total: number) => void,
): Promise<Omit<ContextSummary, 'items'> & { items: ContextItemKept[] }> {
	const params: Record<string, unknown> = { ...scoped(sessionId, at, where), limit: PAGE, texts: true };
	const first = await request('_webacp/context', params);
	if (!Array.isArray(first?.items)) throw new Error('Invalid context');
	const summary = { ...first, items: [...first.items] };
	progress?.(summary.items.length, first.total);
	for (let next = first.next; next !== null && next !== undefined; ) {
		if (!Number.isSafeInteger(next) || next < summary.items.length || next > MOST) throw new Error('Invalid context page');
		const more = await request('_webacp/context', { ...params, request: first.request || undefined, offset: next });
		if (!Array.isArray(more?.items) || !more.items.length) break;
		summary.items.push(...more.items);
		progress?.(summary.items.length, first.total);
		next = more.next;
	}
	return summary;
}

/** The words a kept account is written with (the page's language). */
export interface KeptWords {
	title: string;
	/** `Conversation`, `Agent`, `Read`, `Evidence`, `Size`, `Request`, `Kept`. */
	conversation: string;
	agent: string;
	evidence: string;
	evidenceOf: (evidence: Evidence, agent: string) => string;
	why: (why: string) => string;
	size: string;
	tokens: (n: string) => string;
	request: (n: number, of: number) => string;
	kept: string;
	/** Said where the page did not read every text. */
	partial: string;
	byAuthor: string;
	author: (author: Author) => string;
	kind: (item: Pick<ContextItem, 'kind' | 'author' | 'label'>) => string;
	items: string;
	findings: string;
	noFindings: string;
	rule: (rule: string) => string;
	level: (level: Level) => string;
	/** Said of a finding in a source the person looked at. */
	looked: string;
	sources: string;
	/** A source's name with what it is: `Skill deploy`. */
	source: (source: ContextSource) => string;
	state: (state: SourceState) => string;
	fingerprint: string;
	inOrder: string;
	/** `Subagent`, `Subagents`, and that what they were given is not in this copy. */
	subagent: string;
	subagents: string;
	subagentsApart: string;
	requests: string;
	notReadable: string;
	sealed: string;
	truncated: string;
	answer: string;
	hidden: (spelled: string) => string;
}

/** A fence no run of backticks in `text` closes. */
function fenced(text: string): string {
	const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
	const fence = '`'.repeat(longest + 1);
	return `${fence}text\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`;
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const cell = (text: string): string => oneLine(text).replace(/\|/g, '\\|');

/** An account as a Markdown document a person can keep, send or compare:
 * what it is and how far to trust it, who put how much in, what the rules
 * found, the standing sources with their fingerprints, then every item in
 * the order the model reads them, with its text. Characters that take no
 * room on a screen are written out where a finding names them. */
export function keptMarkdown(account: ContextSummary & { items: ContextItemKept[] }, sources: ContextSources | null, about: { title: string; agentName: string; when: Date }, words: KeptWords): string {
	const out: string[] = [];
	const name = (item: ContextItem) => oneLine([words.kind(item), item.title, item.detail && item.detail !== item.title ? `(${item.detail})` : ''].filter(Boolean).join(' '));
	out.push(`# ${words.title}`, '');
	out.push(`- ${words.conversation}: ${oneLine(about.title) || account.sessionId} (\`${account.sessionId}\`)`);
	const called = (one: Subagent) => oneLine([one.type, one.description].filter(Boolean).join(': ')) || one.id;
	if (account.subagent) out.push(`- ${words.subagent}: ${called(account.subagent)} (\`${account.subagent.id}\`)`);
	out.push(`- ${words.agent}: ${about.agentName}${account.version ? ` ${account.version}` : ''}${account.model ? `, ${account.model}` : ''}`);
	out.push(`- ${words.evidence}: ${oneLine(words.evidenceOf(account.evidence, about.agentName))}${account.why && words.why(account.why) ? ` ${words.why(account.why)}` : ''}`);
	out.push(`- ${words.size}: ${words.tokens(shortCount(account.tokens.input))}${account.requests ? `, ${words.request(account.request, account.requests)}` : ''}`);
	out.push(`- ${words.kept}: ${about.when.toISOString()}`);
	if (!account.full) out.push('', `> ${words.partial}`);
	out.push('', `## ${words.byAuthor}`, '', `| | ${words.items} | ${words.size} |`, '|---|---:|---:|');
	for (const total of account.authors) out.push(`| ${cell(words.author(total.author))} | ${total.items} | ${words.tokens(shortCount(total.tokens))} |`);
	// Those to look at first, then those the person has looked at: both are kept.
	const found = [...flagged(account.items), ...lookedOver(account.items)];
	const level = (f: { level: Level; looked?: boolean }) => (f.looked ? `${words.level(f.level)}, ${words.looked}` : words.level(f.level));
	out.push('', `## ${words.findings}`, '');
	if (!found.length) out.push(words.noFindings);
	for (const item of found) out.push(`- #${item.id} ${cell(words.author(item.author))}, ${name(item)}: ${item.findings.map((f) => `${words.rule(f.rule)} (${level(f)})`).join('; ')}`);
	if (sources?.sources.length) {
		out.push('', `## ${words.sources}`, '', `| | | ${words.fingerprint} | |`, '|---|---|---|---|');
		for (const source of sourcesInOrder(sources.sources)) {
			out.push(`| ${cell(words.author(source.author))} | ${cell([words.source(source), source.path ?? ''].filter(Boolean).join(' '))} | \`${source.fingerprint}\` | ${words.state(source.state)} |`);
		}
	}
	if (account.subagents?.length) {
		out.push('', `## ${words.subagents}`, '', words.subagentsApart, '', `| | ${words.requests} | ${words.size} | ${words.findings} |`, '|---|---:|---:|---:|');
		for (const one of account.subagents) {
			out.push(`| ${cell(called(one))} (\`${one.id}\`) | ${one.requests} | ${one.tokens === undefined ? '' : words.tokens(shortCount(one.tokens))} | ${one.requests ? (one.review ?? 0) + (one.danger ?? 0) : ''} |`);
		}
	}
	out.push('', `## ${words.inOrder}`);
	for (const item of account.items) {
		out.push('', `### #${item.id} ${words.author(item.author)}: ${name(item)}`, '');
		const notes = [words.tokens(shortCount(item.tokens)), item.answer ? words.answer : '', item.sealed ? words.sealed : '', item.truncated ? words.truncated : ''].filter(Boolean);
		out.push(`_${notes.join(' · ')}_`);
		for (const place of item.places ?? []) {
			const quoted = item.text ? oneLine(stretches(item.text.slice(place.start, place.end), []).map((s) => (s.invisible ? `[${s.text}]` : s.text)).join('')).slice(0, 200) : '';
			out.push('', `> **${words.rule(place.rule)}** (${level(place)})${place.hidden ? ` ${words.hidden(place.hidden)}` : ''}${quoted ? `: ${quoted}` : ''}`);
		}
		out.push('', item.text === undefined ? `_${words.notReadable}_` : fenced(item.text));
	}
	return `${out.join('\n')}\n`;
}
