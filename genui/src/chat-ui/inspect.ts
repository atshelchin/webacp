// What the model was given in the conversation on screen, and who wrote each
// part (`_webacp/context`, WebACP PROTOCOL §3.16), in a dialog.
//
// An app's page gets a summary: every item's author, kind, name and size, and
// the text of what the page handled itself or was shown. It may not read what
// the agent and the person's own files added, and it may not say what the
// person has looked at: the app is itself one of the parties that put things
// into the context, so the full account is read on webacp.dev, which the
// computer trusts for that. This view says so, and leads there.
import {
	AUTHORS,
	type Author,
	type ContextItem,
	type ContextSeam,
	type ContextItemText,
	type ContextSummary,
	flagged,
	readContext,
	readContextItem,
	share,
	shortCount,
	spoken,
	stretches,
	toLookAt,
	worst,
} from '../../../clients/ts/context.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { h, icon, modal } from './dom.ts';
import '../i18n/i18n-more.ts';

/** Where the person reads all of it. */
const CONSOLE = 'https://webacp.dev/app';

let open: ReturnType<typeof modal> | null = null;

/** `focus`: a place the person picked in the conversation (./seams.ts): what came in there is listed first. */
export function openInspector(ctx: Ctx, focus?: ContextSeam): void {
	if (open) return;
	const { s, hub } = ctx;
	const conversation = hub.current.peek();
	const session = conversation.conversationId.peek();
	const m = modal(s.inspectTitle, { size: 'lg', closeLabel: s.close, cls: 'c-inspect', onClose: () => (open = null) });
	open = m;
	const ask = (method: string, params: Record<string, unknown>) => conversation.askContext(method, params);
	const say = (text: string, role?: string) => {
		const p = h('p', 'c-inspect-note', text);
		if (role) p.setAttribute('role', role);
		m.body.replaceChildren(p);
	};
	m.show();
	if (!hub.info.peek()?.features?.includes('context')) return say(s.inspectUnsupported);
	if (!session) return say(s.inspectNone);
	say(s.inspectLoading, 'status');
	readContext(ask, session).then(
		(summary) => open === m && m.body.replaceChildren(...view(ctx, summary, ask, focus)),
		(error) => open === m && say(t(s.inspectFailed, { why: error instanceof Error ? error.message : String(error) }), 'alert'),
	);
}

type Ask = (method: string, params: Record<string, unknown>) => Promise<any>;

function view(ctx: Ctx, summary: ContextSummary, ask: Ask, focus?: ContextSeam): HTMLElement[] {
	const { s } = ctx;
	const agent = ctx.agentName();
	const authorName = (author: Author) => (author === 'agent' ? agent : s[`inspectAuthor_${author}`]);
	const kindName = (kind: string) => (s as unknown as Record<string, string>)[`inspectKind_${kind}`] ?? kind;
	const ruleName = (rule: string) => (s as unknown as Record<string, string>)[`inspectRule_${rule}`] ?? rule;

	// How far it can be trusted, in the device's words for it.
	const evidence = h('div', 'c-inspect-evidence');
	evidence.dataset.evidence = summary.evidence;
	evidence.append(
		icon(summary.evidence === 'verified' ? 'check' : 'info', { size: 15 }),
		h('p', '', h('strong', '', s[`inspectEvidence_${summary.evidence}`]), ' ', t(s[`inspectEvidenceText_${summary.evidence}`], { agent })),
	);

	// How much, and whose.
	const total = summary.tokens.input + (summary.tokens.answer ?? 0);
	const mine = summary.authors.filter((a) => spoken(a.author)).reduce((n, a) => n + a.tokens, 0);
	const sum = h('div', 'c-inspect-sum');
	const bar = h('div', 'c-inspect-bar');
	bar.setAttribute('role', 'img');
	bar.setAttribute('aria-label', summary.authors.map((a) => `${authorName(a.author)} ${share(a.tokens, total)}%`).join(', '));
	for (const a of summary.authors) {
		const part = h('span', '');
		part.dataset.author = a.author;
		part.style.flexGrow = String(Math.max(a.tokens, total / 200));
		part.title = `${authorName(a.author)} · ${shortCount(a.tokens)} · ${share(a.tokens, total)}%`;
		bar.append(part);
	}
	sum.append(
		h('p', 'c-inspect-total', h('strong', '', shortCount(total)), ` ${s.inspectTokens} · `, t(s.inspectShare, { mine: share(mine, total), rest: share(total - mine, total) })),
		bar,
	);

	// What this page is not shown, and where it is.
	const there = h('a', 'g-button c-chip-btn', s.inspectOpenConsole);
	there.href = CONSOLE;
	there.target = '_blank';
	there.rel = 'noopener';
	const since = toLookAt(summary.sources);
	const limits = h(
		'div',
		'c-inspect-limits',
		h('p', '', summary.full ? '' : s.inspectSummaryOnly, since ? ` ${t(s.inspectSince, { n: since })}` : ''),
		there,
	);

	const rows = (items: readonly ContextItem[], withAuthor: boolean) => items.map((item) => row(item, withAuthor));
	function row(item: ContextItem, withAuthor: boolean): HTMLElement {
		const level = worst(item.findings);
		const details = h('details', 'c-inspect-item');
		details.dataset.author = item.author;
		const name = item.kind === 'skills' && item.detail ? t(s.inspectSkills, { n: item.detail }) : item.title || item.start || kindName(item.kind);
		const summaryLine = h(
			'summary',
			'',
			h('span', 'c-inspect-kind', [kindName(item.kind), withAuthor ? authorName(item.author) : '', item.shown ? '' : s.inspectUnseen].filter(Boolean).join(' · ')),
			h('span', 'c-inspect-name', name),
			h('span', 'c-inspect-size', shortCount(item.tokens)),
		);
		if (level) {
			const flag = h('span', 'c-inspect-flag', item.findings.map((f) => ruleName(f.rule)).join(' · '));
			flag.dataset.level = level;
			summaryLine.append(flag);
		} else if (!item.readable) summaryLine.append(icon('lock', { size: 13 }));
		details.append(summaryLine);
		// Its text, read when it is opened (once).
		let asked = false;
		details.addEventListener('toggle', () => {
			if (!details.open || asked) return;
			asked = true;
			const body = h('div', 'c-inspect-text');
			details.append(body);
			if (item.sealed) return void body.append(h('p', 'c-inspect-note', s.inspectSealed));
			if (!item.readable) return void body.append(h('p', 'c-inspect-note', s.inspectLocked));
			body.append(h('p', 'c-inspect-note', s.inspectLoading));
			readContextItem(ask, summary.sessionId, item.id, summary.request || undefined).then(
				(read) => body.replaceChildren(text(read)),
				(error) => body.replaceChildren(h('p', 'c-inspect-note', t(s.inspectFailed, { why: error instanceof Error ? error.message : String(error) }))),
			);
		});
		return details;
	}
	/** An item's text: findings marked, characters that do not show made visible. Text nodes only. */
	function text(read: ContextItemText): HTMLElement {
		const pre = h('pre', '');
		for (const part of stretches(read.text, read.findings)) {
			if (part.invisible) {
				const hidden = h('span', 'c-inspect-hidden', part.text);
				hidden.title = s.inspectHidden;
				pre.append(hidden);
			} else if (part.finding) {
				const mark = h('mark', '', part.text);
				mark.dataset.level = part.finding.level;
				mark.title = ruleName(part.finding.rule);
				pre.append(mark);
			} else pre.append(part.text);
		}
		return pre;
	}

	const out: HTMLElement[] = [evidence, sum, limits];
	// The place picked in the conversation: what came in there and the chat does not show.
	if (focus) {
		const ids = new Set(focus.ids);
		const there = summary.items.filter((item) => ids.has(item.id));
		const head = focus.turn === 0 ? s.inspectHereStart : t(s.inspectHere, { said: `${focus.said}${focus.cut ? '…' : ''}` });
		if (there.length) out.push(h('section', 'c-inspect-flagged c-inspect-here', h('h3', '', head), ...rows(there, true)));
	}
	const toLook = flagged(summary.items);
	if (toLook.length) out.push(h('section', 'c-inspect-flagged', h('h3', '', t(s.inspectFlagged, { n: toLook.length })), ...rows(toLook, true)));
	else out.push(h('p', 'c-inspect-note', s.inspectNothingFlagged));
	for (const author of AUTHORS) {
		const a = summary.authors.find((x) => x.author === author);
		if (!a) continue;
		const group = h('details', 'c-inspect-group');
		group.dataset.author = author;
		const dot = h('span', 'c-inspect-dot');
		dot.dataset.author = author;
		group.append(
			h(
				'summary',
				'',
				dot,
				h('span', 'c-inspect-who', authorName(author)),
				h('span', 'c-inspect-about', author === 'agent' ? s.inspectAbout_agent : s[`inspectAbout_${author}`]),
				h('span', 'c-inspect-size', `${shortCount(a.tokens)} · ${share(a.tokens, total)}%`),
			),
		);
		// Its items are made when it is first opened: a long conversation has thousands.
		let made = false;
		group.addEventListener('toggle', () => {
			if (!group.open || made) return;
			made = true;
			group.append(...rows(summary.items.filter((item) => item.author === author), false));
		});
		out.push(group);
	}
	return out;
}
