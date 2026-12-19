// What the model was given in the conversation on screen, and who wrote each
// part (`_webacp/context`, WebACP PROTOCOL §3.16), in a dialog.
//
// An app's page gets a summary: every item's author, kind, name and size, and
// the text of what the page handled itself or was shown. It may not read what
// the agent and the person's own files added, and it may not say what the
// person has looked at: the app is itself one of the parties that put things
// into the context, so the full account is read on webacp.dev, which the
// computer trusts for that. This view says so, and leads there.
//
// Within that: words can be looked for (in the texts this page may read; the
// computer says how many items that left out), the account kept as a file
// (without the texts this page may not read, and saying so), and the
// conversation gone on with in a session where the agent starts without what
// is installed for it on the computer.
//
// A subagent the conversation started is an account of its own (what it read
// never came back to the conversation): they are listed with how much in each
// is to look at, and each can be looked at the same way. Of a subagent's
// account this page reads the task and nothing else: none of the rest passed
// through it.
import {
	AUTHORS,
	type Author,
	type ContextHit,
	type ContextItem,
	type ContextSeam,
	type ContextItemText,
	type ContextSummary,
	type KeptWords,
	SEARCH_MIN,
	SEARCH_RULE,
	type Subagent,
	asFindings,
	flagged,
	inSubagents,
	lookedOver,
	keptMarkdown,
	placesIn,
	readContext,
	readContextItem,
	readContextTexts,
	readSources,
	searchContext,
	share,
	shortCount,
	spoken,
	stretches,
	subagentsInOrder,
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

/** `focus`: a place the person picked in the conversation (./seams.ts): what came in there is listed first.
 * `started`: a subagent they picked there, at the call that started it: its own account is shown. */
export function openInspector(ctx: Ctx, focus?: ContextSeam, started?: Subagent): void {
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
	// The conversation's own account, or (`within`) that of a subagent it started.
	let asked = 0;
	const load = (within?: Subagent) => {
		const mine = ++asked;
		say(s.inspectLoading, 'status');
		readContext(ask, session, undefined, within && { subagent: within.id }).then(
			(summary) => {
				if (open !== m || mine !== asked) return;
				m.body.replaceChildren(...view(ctx, summary, ask, { focus: within ? undefined : focus, close: () => m.close(), enter: load, back: () => load() }));
				m.body.scrollTop = 0;
			},
			(error) => {
				if (open !== m || mine !== asked) return;
				say(t(s.inspectFailed, { why: error instanceof Error ? error.message : String(error) }), 'alert');
				// Back from a subagent that cannot be read.
				if (within) m.body.append(backButton(s.inspectSubagentBack, () => load()));
			},
		);
	};
	load(started);
}

function backButton(label: string, back: () => void): HTMLElement {
	const button = h('button', 'c-inspect-link', label);
	button.type = 'button';
	button.addEventListener('click', back);
	return button;
}

type Ask = (method: string, params: Record<string, unknown>) => Promise<any>;

function view(ctx: Ctx, summary: ContextSummary, ask: Ask, o: { focus?: ContextSeam; close: () => void; enter: (one: Subagent) => void; back: () => void }): HTMLElement[] {
	const { s, hub } = ctx;
	const { focus } = o;
	/** The account looked at, where it is a subagent's: every question about it names it. */
	const where = summary.subagent && { subagent: summary.subagent.id };
	const subagentName = (one: Subagent) => [one.type, one.description].filter(Boolean).join(' · ') || one.id;
	const conversation = hub.current.peek();
	const agent = ctx.agentName();
	/** The words looked for now ('' when none): an item opened from the results shows where they are. */
	let wanted = '';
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
	/** `hit`: found by a search; the row shows the first place with what is around it. Text nodes only. */
	function row(item: ContextItem, withAuthor: boolean, hit?: ContextHit): HTMLElement {
		const level = worst(item.findings);
		const details = h('details', 'c-inspect-item');
		details.dataset.author = item.author;
		const name = item.kind === 'skills' && item.detail ? t(s.inspectSkills, { n: item.detail }) : item.title || item.start || kindName(item.kind);
		const around = hit?.around;
		const summaryLine = h(
			'summary',
			'',
			h('span', 'c-inspect-kind', [kindName(item.kind), withAuthor ? authorName(item.author) : '', hit ? item.title : '', item.shown ? '' : s.inspectUnseen].filter(Boolean).join(' · ')),
			around
				? h('span', 'c-inspect-around', `${around.before ? '…' : ''}${around.text.slice(0, around.start)}`, h('mark', '', around.text.slice(around.start, around.end)), `${around.text.slice(around.end)}${around.after ? '…' : ''}`)
				: h('span', 'c-inspect-name', name),
			h('span', 'c-inspect-size', hit ? (hit.count > 1 ? `×${hit.count}` : '') : shortCount(item.tokens)),
		);
		if (level) {
			const flag = h('span', 'c-inspect-flag', item.findings.filter((f) => !f.looked).map((f) => ruleName(f.rule)).join(' · '));
			flag.dataset.level = level;
			summaryLine.append(flag);
		} else if (item.findings.length) {
			// All of it in sources the person looked at: told, quietly.
			const flag = h('span', 'c-inspect-flag', `${s.inspectLooked}: ${item.findings.map((f) => ruleName(f.rule)).join(' · ')}`);
			flag.dataset.level = 'looked';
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
			readContextItem(ask, summary.sessionId, item.id, summary.request || undefined, where).then(
				(read) => body.replaceChildren(text(read)),
				(error) => body.replaceChildren(h('p', 'c-inspect-note', t(s.inspectFailed, { why: error instanceof Error ? error.message : String(error) }))),
			);
		});
		return details;
	}
	/** An item's text: findings marked, the words looked for marked, characters that do not show made visible. Text nodes only. */
	function text(read: ContextItemText): HTMLElement {
		const pre = h('pre', '');
		const marks = wanted ? [...read.findings, ...asFindings(placesIn(read.text, wanted))] : read.findings;
		let first: HTMLElement | undefined;
		for (const part of stretches(read.text, marks)) {
			if (part.invisible) {
				const hidden = h('span', 'c-inspect-hidden', part.text);
				hidden.title = s.inspectHidden;
				pre.append(hidden);
			} else if (part.finding?.rule === SEARCH_RULE) {
				const mark = h('mark', 'c-inspect-found', part.text);
				first ??= mark;
				pre.append(mark);
			} else if (part.finding) {
				const mark = h('mark', '', part.text);
				mark.dataset.level = part.finding.looked ? 'looked' : part.finding.level;
				mark.title = part.finding.looked ? `${ruleName(part.finding.rule)} (${s.inspectLooked})` : ruleName(part.finding.rule);
				pre.append(mark);
			} else pre.append(part.text);
		}
		// The first place comes into view inside the text, once it is on the page.
		if (first) queueMicrotask(() => first!.isConnected && pre.scrollTo({ top: Math.max(0, first!.offsetTop - pre.offsetTop - 40) }));
		return pre;
	}

	const note = (words: string, role?: string) => {
		const p = h('p', 'c-inspect-note', words);
		if (role) p.setAttribute('role', role);
		return p;
	};

	// Words looked for in every text this page may read (the computer looks; a moment after the last key).
	const field = h('input', 'g-input c-inspect-search');
	field.type = 'search';
	field.placeholder = s.inspectSearch;
	field.setAttribute('aria-label', s.inspectSearch);
	field.autocomplete = 'off';
	field.spellcheck = false;
	const results = h('div', 'c-inspect-lists');
	results.hidden = true;
	const lists = h('div', 'c-inspect-lists');
	let timer: ReturnType<typeof setTimeout> | undefined;
	let asked = 0;
	field.addEventListener('input', () => {
		clearTimeout(timer);
		const mine = ++asked;
		const words = field.value.trim();
		wanted = Array.from(words).length >= SEARCH_MIN ? words : '';
		lists.hidden = !!wanted;
		results.hidden = !wanted;
		if (!wanted) return void results.replaceChildren();
		if (!results.childElementCount) results.replaceChildren(note(s.inspectSearching, 'status'));
		timer = setTimeout(() => {
			searchContext(ask, summary.sessionId, words, summary.request || undefined, where).then(
				(found) => {
					if (mine !== asked) return;
					const said = found.hits.length ? t(found.items === 1 ? s.inspectSearchCountOne : s.inspectSearchCount, { places: found.matches, items: found.items }) : t(s.inspectSearchNone, { words });
					const parts: HTMLElement[] = [note(said, 'status'), ...found.hits.map((hit) => row(hit, true, hit))];
					if (found.items > found.hits.length) parts.push(note(t(s.inspectSearchMore, { n: found.items - found.hits.length })));
					if (found.unread) parts.push(note(t(s.inspectSearchUnread, { n: found.unread })));
					results.replaceChildren(...parts);
				},
				(error) => mine === asked && results.replaceChildren(note(t(s.inspectFailed, { why: error instanceof Error ? error.message : String(error) }), 'alert')),
			);
		}, 250);
	});

	// Something installed on the computer is in this context: the conversation can go on without it.
	const installed = summary.authors.some((a) => a.author === 'installed');
	let bare: HTMLElement | null = null;
	if (summary.subagent) bare = null;
	else if (summary.bare) bare = h('div', 'c-inspect-bare', h('p', '', t(s.inspectBareIs, { agent })));
	else if (installed && conversation.canGoBare && conversation.conversationId.peek() === summary.sessionId) {
		const go = h('button', 'g-button c-chip-btn', s.inspectBareGo);
		go.type = 'button';
		go.addEventListener('click', () => {
			go.disabled = true;
			void conversation.continueBare().then((gone) => (gone ? o.close() : (go.disabled = false)));
		});
		bare = h('div', 'c-inspect-bare', h('p', '', t(s.inspectBareOffer, { agent })), go);
	}

	// The whole account as a file: a document to read, or the data. Without the texts this page may not read.
	const keepSay = h('span', '', s.inspectKeep);
	const keepButton = (label: string, title: string, format: 'md' | 'json') => {
		const button = h('button', 'c-inspect-link', label);
		button.type = 'button';
		button.title = title;
		button.addEventListener('click', () => void keep(format));
		return button;
	};
	const keepButtons = [keepButton(s.inspectKeepDocument, s.inspectKeepDocumentTitle, 'md'), keepButton(s.inspectKeepData, s.inspectKeepDataTitle, 'json')];
	const keeper = h('div', 'c-inspect-keep', icon('download', { size: 14 }), keepSay, ...keepButtons);
	keepSay.setAttribute('role', 'status');
	let keeping = false;
	async function keep(format: 'md' | 'json') {
		if (keeping) return;
		keeping = true;
		for (const button of keepButtons) button.hidden = true;
		const request = summary.request || undefined;
		try {
			const account = await readContextTexts(ask, summary.sessionId, request, where, (read, total) => (keepSay.textContent = t(s.inspectKeepReading, { read, total })));
			const standing = await readSources(ask, summary.sessionId, request, where).catch(() => null);
			const when = new Date();
			const words: KeptWords = {
				title: s.inspectTitle,
				conversation: s.inspectKeptConversation,
				agent: s.inspectKeptAgent,
				evidence: s.inspectKeptEvidence,
				evidenceOf: (evidence, name) => `${s[`inspectEvidence_${evidence}`]} ${t(s[`inspectEvidenceText_${evidence}`], { agent: name })}`,
				why: () => '',
				size: s.inspectKeptSize,
				tokens: (n) => `${n} ${s.inspectTokens}`,
				request: (n, of) => t(s.inspectKeptRequest, { n, of }),
				kept: s.inspectKeptWhen,
				partial: s.inspectKeptPartial,
				byAuthor: s.inspectKeptByAuthor,
				author: authorName,
				kind: (item) => kindName(item.kind),
				items: s.inspectKeptItems,
				findings: s.inspectKeptFindings,
				noFindings: s.inspectNothingFlagged,
				rule: ruleName,
				level: (level) => s[`inspectLevel_${level}`],
				looked: s.inspectKeptLooked,
				sources: s.inspectKeptSources,
				source: (source) => [kindName(source.kind), source.name].filter(Boolean).join(': '),
				state: (state) => s[`inspectState_${state}`],
				fingerprint: s.inspectKeptFingerprint,
				inOrder: s.inspectKeptInOrder,
				subagent: s.inspectSubagent,
				subagents: s.inspectKeptSubagents,
				subagentsApart: s.inspectKeptSubagentsApart,
				requests: s.inspectKeptRequests,
				notReadable: s.inspectLocked,
				sealed: s.inspectSealed,
				truncated: s.inspectKeptTruncated,
				answer: s.inspectKeptAnswer,
				hidden: (spelled) => t(s.inspectKeptHidden, { spelled }),
			};
			const title = hub.history.peek().find((entry) => entry.sessionId === summary.sessionId)?.title ?? '';
			const body = format === 'json' ? JSON.stringify({ kept: when.toISOString(), account, sources: standing }, null, '\t') : keptMarkdown(account, standing, { title, agentName: agent, when }, words);
			const url = URL.createObjectURL(new Blob([body], { type: format === 'json' ? 'application/json' : 'text/markdown;charset=utf-8' }));
			const link = h('a', '');
			link.href = url;
			link.download = `context-${summary.sessionId.slice(0, 8)}${summary.subagent ? `-${summary.subagent.id.slice(0, 8)}` : ''}-${when.toISOString().slice(0, 10)}.${format}`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
			keepSay.textContent = s.inspectKeep;
		} catch (error) {
			keepSay.textContent = t(s.inspectFailed, { why: error instanceof Error ? error.message : String(error) });
		} finally {
			keeping = false;
			for (const button of keepButtons) button.hidden = false;
		}
	}

	const out: HTMLElement[] = [evidence, sum, limits, field, results, lists];
	if (bare) out.splice(3, 0, bare);
	// A subagent's account: whose it is, that this page reads only its task, and the way back.
	if (summary.subagent) {
		const unfound = summary.subagent.builtin === false && summary.items.some((item) => item.kind === 'system_prompt' && item.author === 'unknown');
		out.unshift(
			h(
				'div',
				'c-inspect-within',
				h('p', '', h('strong', '', t(s.inspectSubagentWithin, { name: subagentName(summary.subagent) })), summary.full ? '' : ` ${s.inspectSubagentClosed}`, unfound ? ` ${t(s.inspectSubagentTypeUnfound, { type: summary.subagent.type, agent })}` : ''),
				backButton(s.inspectSubagentBack, o.back),
			),
		);
	}
	// The place picked in the conversation: what came in there and the chat does not show.
	if (focus) {
		const ids = new Set(focus.ids);
		const there = summary.items.filter((item) => ids.has(item.id));
		const head = focus.turn === 0 ? s.inspectHereStart : t(s.inspectHere, { said: `${focus.said}${focus.cut ? '…' : ''}` });
		if (there.length) lists.append(h('section', 'c-inspect-flagged c-inspect-here', h('h3', '', head), ...rows(there, true)));
	}
	const toLook = flagged(summary.items);
	if (toLook.length) lists.append(h('section', 'c-inspect-flagged', h('h3', '', t(s.inspectFlagged, { n: toLook.length })), ...rows(toLook, true)));
	// Items whose findings are all in sources the person looked at: told, folded.
	const settled = lookedOver(summary.items);
	const started = summary.subagents ?? [];
	const inStarted = inSubagents(started);
	if (!toLook.length) lists.append(note(inStarted.items ? t(s.inspectSubagentsOnly, { n: inStarted.items }) : settled.length ? s.inspectNothingLeft : s.inspectNothingFlagged));
	// The subagents the conversation started: what each was given is an account of its own.
	if (started.length) {
		const section = h('section', 'c-inspect-flagged c-inspect-subagents', h('h3', '', t(started.length === 1 ? s.inspectSubagentsOne : s.inspectSubagents, { n: started.length })), h('p', 'c-inspect-note', s.inspectSubagentsAbout));
		for (const one of subagentsInOrder(started)) {
			const button = h('button', 'c-inspect-subagent');
			button.type = 'button';
			button.disabled = !one.requests;
			const about = [one.type || s.inspectSubagent, one.depth > 1 ? s.inspectSubagentNested : '', one.finished === false ? s.inspectSubagentUnfinished : ''].filter(Boolean).join(' · ');
			button.append(
				h('span', 'c-inspect-kind', about),
				h('span', 'c-inspect-name', one.description || one.id),
				h('span', 'c-inspect-size', one.tokens === undefined ? '' : shortCount(one.tokens)),
				h('span', 'c-inspect-under', one.requests ? t(one.requests === 1 ? s.inspectSubagentRequestsOne : s.inspectSubagentRequests, { n: one.requests }) : t(s.inspectSubagentUnrecorded, { agent })),
			);
			const count = (one.review ?? 0) + (one.danger ?? 0);
			if (count) {
				const flag = h('span', 'c-inspect-flag', t(s.inspectFlagged, { n: count }));
				flag.dataset.level = one.danger ? 'danger' : 'review';
				button.append(flag);
			}
			button.addEventListener('click', () => o.enter(one));
			section.append(button);
		}
		lists.append(section);
	}
	if (settled.length) lists.append(h('details', 'c-inspect-settled', h('summary', '', icon('check', { size: 13 }), t(s.inspectLookedOver, { n: settled.length })), ...rows(settled, true)));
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
		lists.append(group);
	}
	out.push(keeper);
	return out;
}
