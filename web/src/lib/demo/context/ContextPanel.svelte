<script lang="ts">
	// What the model was given in this conversation, by who wrote it
	// (`_webacp/context`, docs/PROTOCOL.md §3.16): the whole of it at a glance,
	// the items in the order the model reads them, any item's text with what
	// the device's rules found in it, and the standing sources (each skill,
	// file, MCP server) with which of them the person has looked at. A page
	// that may manage the computer can also look at another app's conversation.
	// A subagent the conversation started is an account of its own: what it
	// read never came back to the conversation, so it is looked at by itself.
	// Words can be looked for in every text, the whole account kept as a file,
	// and the conversation gone on with in a session that starts without what
	// is installed for the agent.
	import { lang, ui } from '#lib/i18n.ts';
	import '../ui/controls.css';
	import Icon from '../ui/Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import {
		ANSWER,
		AUTHORS,
		asFindings,
		type AuditedApp,
		type Author,
		type ContextItem,
		type ContextItemText,
		type ContextSearch,
		type ContextSeam,
		type ContextSource,
		type ContextSourceText,
		type ContextSources,
		type ContextSummary,
		diffLines,
		flagged,
		inSubagents,
		lookedOver,
		type KeptWords,
		keptMarkdown,
		placesIn,
		readApps,
		readContext,
		readContextItem,
		readContextTexts,
		readSource,
		readSources,
		reviewSources,
		SEARCH_MIN,
		SEARCH_RULE,
		searchContext,
		sourcesInOrder,
		toLookAt,
		share,
		shortCount,
		spoken,
		stretches,
		type Subagent,
		subagentsInOrder,
		timeline,
		worst
	} from '../../../../../clients/ts/context.ts';

	let {
		chat,
		onclose,
		onsince,
		onmarked,
		focus = $bindable(null),
		subagent = $bindable(null)
	}: {
		chat: Chat;
		onclose: () => void;
		onsince?: (sources: number) => void;
		/** The person marked sources of this conversation (or took that back): what is flagged in it may differ now. */
		onmarked?: () => void;
		/** A place in the conversation the person picked there: only what came in at it is listed. */
		focus?: ContextSeam | null;
		/** A subagent the person picked in the conversation, at the call that started it: its
		 * own account is looked at. Taken once (set back to `null`). */
		subagent?: Subagent | null;
	} = $props();
	const t = $derived(ui($lang).context);

	let tab = $state<'overview' | 'timeline' | 'sources'>('overview');
	let summary = $state<ContextSummary | null>(null);
	let sources = $state<ContextSources | null>(null);
	let pickedSource = $state<ContextSource | null>(null);
	let sourceDetail = $state<ContextSourceText | null>(null);
	let whole = $state(false);
	let marking = $state(false);
	/** Another app's conversation, looked at from a page that may manage the computer. */
	let elsewhere = $state<{ app: string; label: string; sessionId: string; title: string } | null>(null);
	/** A subagent of the conversation, looked at instead of the conversation itself. */
	let within = $state<Subagent | null>(null);
	let browsing = $state(false);
	let apps = $state<AuditedApp[] | null>(null);
	let browsed = $state<AuditedApp | null>(null);
	let held = $state<{ sessionId: string; title: string; agent: string; updated: number }[] | null>(null);
	let browseError = $state('');
	let loading = $state(false);
	let error = $state('');
	/** The request looked at; none = the latest, followed as the conversation goes on. */
	let at = $state<number | undefined>(undefined);
	let only = $state<Author | null>(null);
	let unseen = $state(true);
	let open = $state<Partial<Record<Author, boolean>>>({});
	let picked = $state<ContextItem | null>(null);
	let detail = $state<ContextItemText | null>(null);
	let detailError = $state('');
	let reveal = $state(true);
	let copied = $state(false);
	let back: HTMLButtonElement | undefined = $state();
	let text: HTMLPreElement | undefined = $state();
	/** Words looked for in every text of the account. */
	let query = $state('');
	let found = $state<ContextSearch | null>(null);
	let searching = $state(false);
	let searchError = $state('');
	/** The account being read whole, to keep as a file: items read so far, of how many. */
	let keeping = $state<{ read: number; total: number } | null>(null);

	// When its agent is gone (the computer restarted) the chat still shows the
	// conversation but holds no session: the one last inspected is that one.
	let known = $state('');
	$effect(() => {
		if (chat.conversation) known = chat.conversation;
		else if (!chat.items.length) known = '';
	});
	const session = $derived(elsewhere?.sessionId ?? (chat.conversation || (chat.items.length ? known : '')));
	const where = $derived(elsewhere || within ? { app: elsewhere?.app, subagent: within?.id } : undefined);
	const supported = $derived(!!chat.info?.features?.includes('context'));
	const online = $derived(chat.status === 'online');
	const agentName = $derived(
		(elsewhere ? chat.info?.agents.find((a) => a.id === summary?.agent)?.name : chat.agentName) || summary?.agent || 'The agent'
	);
	const ordered = $derived(sources ? sourcesInOrder(sources.sources) : []);
	const since = $derived(toLookAt(sources?.counts));
	const ask = (method: string, params: Record<string, unknown>) => chat.conn!.request(method, params);
	// The mark on the way in follows what is read and marked here (for this conversation, not another app's).
	$effect(() => {
		if (sources && !elsewhere && !within) onsince?.(since);
	});
	// With the answer to the request: where the conversation stands now.
	const total = $derived((summary?.tokens.input ?? 0) + (summary?.tokens.answer ?? 0));
	const mine = $derived((summary?.authors ?? []).filter((a) => spoken(a.author)).reduce((n, a) => n + a.tokens, 0));
	const toLook = $derived(summary ? flagged(summary.items) : []);
	// The subagents the conversation started, those with something to look at first.
	const started = $derived(summary?.subagents ? subagentsInOrder(summary.subagents) : []);
	const inStarted = $derived(inSubagents(summary?.subagents));
	const toLookWorst = $derived(inStarted.worst === 'danger' ? 'danger' : (worst(toLook.flatMap((i) => i.findings)) ?? inStarted.worst));
	const subagentName = (one: Subagent) => [one.type, one.description].filter(Boolean).join(' · ') || one.id;
	// Items whose findings are all in sources the person looked at: told, further down, folded.
	const settled = $derived(summary ? lookedOver(summary.items) : []);
	let showSettled = $state(false);
	/** Sources the last "mark all" left for the person to mark one by one. */
	let markLeft = $state(0);
	/** Whether "mark all" would mark any: it leaves out those a rule found something in. */
	const markable = $derived(!!sources?.sources.some((source) => source.state !== 'reviewed' && !worst(source.findings)));
	// A place picked in the conversation: what came in there, and nothing else.
	const here = $derived(focus && summary && at === undefined && !within ? new Set(focus.ids) : null);
	const groups = $derived(!summary ? [] : here ? timeline(summary.items.filter((item) => here.has(item.id))) : timeline(summary.items, { only, unseen: unseen && !only }));
	const wanted = $derived(query.trim());
	const looking = $derived(Array.from(wanted).length >= SEARCH_MIN);
	/** Whether this conversation can be gone on with bare (it was not started so). */
	const canGoBare = $derived(!elsewhere && !within && !summary?.bare && chat.lifecycle.canGoBare);
	const byAuthor = $derived.by(() => {
		const map = new Map<Author, ContextItem[]>();
		for (const item of summary?.items ?? []) {
			const list = map.get(item.author);
			if (list) list.push(item);
			else map.set(item.author, [item]);
		}
		return map;
	});

	// An agent writes the end of a turn (the answer, what the model counted) a
	// moment after the turn: an account whose latest request has no answer yet
	// is read again shortly, a few times.
	const SETTLE_MS = 2500;
	const SETTLES = 3;
	let settles = 0;
	let again: ReturnType<typeof setTimeout> | undefined;
	let asked = 0;
	async function load() {
		const conn = chat.conn;
		if (!conn || !session || !supported || !online) return;
		const mine = ++asked;
		loading = true;
		error = '';
		try {
			const [read, standing] = await Promise.all([readContext(ask, session, at, where), readSources(ask, session, at, where)]);
			if (mine !== asked) return;
			summary = read;
			sources = standing;
			clearTimeout(again);
			if (at === undefined && read.requests > 0 && !read.tokens.counted && !chat.busy && settles < SETTLES) {
				settles++;
				again = setTimeout(() => !chat.busy && at === undefined && void load(), SETTLE_MS);
			}
		} catch (e) {
			if (mine !== asked) return;
			error = e instanceof Error ? e.message : String(e);
		} finally {
			if (mine === asked) loading = false;
		}
	}

	// Read when the conversation, the account of it, the request looked at or
	// the connection changes.
	$effect(() => {
		void session;
		void within;
		void at;
		if (supported && online) void load();
	});
	// Another conversation: its subagents are not this one's.
	$effect(() => {
		void session;
		within = null;
	});
	// Another conversation, or another account of it: nothing of this one applies.
	$effect(() => {
		void session;
		void within;
		summary = null;
		sources = null;
		at = undefined;
		only = null;
		query = '';
		settles = 0;
		markLeft = 0;
		closeDetail();
	});
	// A place picked in the conversation: its items, in order.
	$effect(() => {
		if (!focus) return;
		within = null;
		tab = 'timeline';
		query = '';
		at = undefined;
		closeDetail();
	});
	// A subagent picked in the conversation: what it was given, from the top.
	$effect(() => {
		if (!subagent) return;
		const one = subagent;
		subagent = null;
		focus = null;
		elsewhere = null;
		browsing = false;
		enter(one);
	});
	// Words typed: looked for on the computer, a moment after the last key.
	let searches = 0;
	$effect(() => {
		const words = wanted;
		const request = summary?.request;
		const place = where;
		const of = session;
		const mine = ++searches;
		searchError = '';
		if (!looking || !summary || !chat.conn) {
			found = null;
			searching = false;
			return;
		}
		searching = true;
		const timer = setTimeout(async () => {
			try {
				const answer = await searchContext(ask, of, words, request || undefined, place);
				if (mine === searches) found = answer;
			} catch (e) {
				if (mine === searches) searchError = e instanceof Error ? e.message : String(e);
			} finally {
				if (mine === searches) searching = false;
			}
		}, 250);
		return () => clearTimeout(timer);
	});
	// An item opened from a search: its first place comes into view.
	$effect(() => {
		if (!detail || !looking) return;
		queueMicrotask(() => text?.querySelector('mark.found')?.scrollIntoView({ block: 'center' }));
	});
	/** The marks of a text: what the rules found, and where the words looked for are. */
	const marksOf = (read: { text: string; findings: ContextItemText['findings'] }) => (looking ? [...read.findings, ...asFindings(placesIn(read.text, wanted))] : read.findings);
	// A turn ended: the latest request is a new one.
	let wasBusy = false;
	$effect(() => {
		const busy = chat.busy;
		if (wasBusy && !busy && at === undefined) {
			settles = 0;
			void load();
		}
		wasBusy = busy;
	});
	$effect(() => () => clearTimeout(again));

	let asking = 0;
	async function show(item: ContextItem) {
		picked = item;
		detail = null;
		detailError = '';
		copied = false;
		queueMicrotask(() => back?.focus());
		const conn = chat.conn;
		if (!conn || !summary || !item.readable || item.sealed) return;
		const mine = ++asking;
		try {
			const read = await readContextItem(ask, session, item.id, summary.request || undefined, where);
			if (mine === asking) detail = read;
		} catch (e) {
			if (mine === asking) detailError = e instanceof Error ? e.message : String(e);
		}
	}
	function closeDetail() {
		asking++;
		picked = null;
		detail = null;
		pickedSource = null;
		sourceDetail = null;
	}
	async function copy() {
		const shown = detail ?? sourceDetail;
		if (!shown) return;
		await navigator.clipboard.writeText(shown.text);
		copied = true;
	}
	async function showSource(source: ContextSource) {
		pickedSource = source;
		sourceDetail = null;
		detailError = '';
		copied = false;
		whole = false;
		queueMicrotask(() => back?.focus());
		if (!chat.conn || !sources || !source.readable) return;
		const mine = ++asking;
		try {
			const read = await readSource(ask, session, source.key, sources.request || undefined, where);
			if (mine === asking) sourceDetail = read;
		} catch (e) {
			if (mine === asking) detailError = e instanceof Error ? e.message : String(e);
		}
	}
	/** Say the person looked at these sources as they are now (or take it back). */
	async function mark(which: 'all' | ContextSource[], undo = false) {
		if (!chat.conn || !sources || marking) return;
		marking = true;
		try {
			const done = await reviewSources(ask, session, which, { undo, at: sources.request || undefined, where });
			markLeft = which === 'all' && !undo ? (done?.left ?? 0) : 0;
			// What the rules found in a source looked at is told quietly from now on: the items are read again too.
			const [read, standing] = await Promise.all([readContext(ask, session, at, where), readSources(ask, session, sources.request || undefined, where)]);
			summary = read;
			sources = standing;
			if (!elsewhere) onmarked?.();
			if (pickedSource) {
				pickedSource = standing.sources.find((s) => s.key === pickedSource!.key) ?? pickedSource;
				if (sourceDetail && pickedSource.readable) sourceDetail = await readSource(ask, session, pickedSource.key, standing.request || undefined, where).catch(() => sourceDetail);
			}
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			marking = false;
		}
	}
	async function browse() {
		browsing = true;
		browsed = null;
		held = null;
		browseError = '';
		try {
			apps = await readApps(ask);
		} catch (e) {
			browseError = e instanceof Error ? e.message : String(e);
		}
	}
	async function browseApp(app: AuditedApp) {
		browsed = app;
		held = null;
		try {
			const answer = await ask('_webacp/context/conversations', { app: app.app });
			held = Array.isArray(answer?.conversations) ? answer.conversations : [];
		} catch (e) {
			browseError = e instanceof Error ? e.message : String(e);
		}
	}
	function look(app: AuditedApp, conversation: { sessionId: string; title: string }) {
		elsewhere = { app: app.app, label: app.origin || app.label || app.app, sessionId: conversation.sessionId, title: conversation.title || t.untitled };
		browsing = false;
		tab = 'overview';
	}
	/** Look at what a subagent was given, instead of the conversation. */
	function enter(one: Subagent) {
		within = one;
		tab = 'overview';
	}
	/** The subagent an item is the call or the report of: as the account lists
	 * it, or (in a subagent's own account, which lists none) by its id alone. */
	function subagentOf(item: ContextItem): { one: Subagent; recorded: boolean } | null {
		if (!item.subagent) return null;
		const listed = summary?.subagents?.find((one) => one.id === item.subagent);
		if (listed) return { one: listed, recorded: listed.requests > 0 };
		return { one: { id: item.subagent, type: '', builtin: null, description: '', depth: 2, finished: null }, recorded: true };
	}
	/** Keep the whole account as a file: a document to read, or the data. */
	async function keep(format: 'md' | 'json') {
		if (!summary || keeping || !chat.conn) return;
		keeping = { read: 0, total: summary.total };
		error = '';
		try {
			const account = await readContextTexts(ask, session, summary.request || undefined, where, (read, total) => (keeping = { read, total }));
			const standing = sources ?? (await readSources(ask, session, summary.request || undefined, where).catch(() => null));
			const title = elsewhere?.title ?? chat.history.find((h) => h.sessionId === session)?.title ?? '';
			const when = new Date();
			const words: KeptWords = {
				...t.kept,
				evidenceOf: (evidence, agent) => `${t.evidence[evidence].head} ${t.evidence[evidence].body(agent)}`,
				why: (why) => t.why[why] ?? '',
				tokens: t.tokens,
				request: t.requestOf,
				author: authorName,
				kind: (item) => t.kinds[item.kind] ?? t.sourceKinds[item.kind] ?? item.kind,
				rule: (rule) => t.rules[rule]?.name ?? rule,
				level: (level) => t.level[level],
				source: (source) => (sourceName(source) === sourceKind(source) ? sourceKind(source) : `${sourceKind(source)}: ${sourceName(source)}`),
				state: (state) => t.sourceStates[state],
				fingerprint: t.fingerprint,
				notReadable: t.notReadable,
				sealed: t.sealed,
				truncated: t.truncated
			};
			const body = format === 'json' ? JSON.stringify({ kept: when.toISOString(), account, sources: standing }, null, '\t') : keptMarkdown(account, standing, { title, agentName, when }, words);
			const url = URL.createObjectURL(new Blob([body], { type: format === 'json' ? 'application/json' : 'text/markdown;charset=utf-8' }));
			const link = document.createElement('a');
			link.href = url;
			link.download = `context-${session.slice(0, 8)}${within ? `-${within.id.slice(0, 8)}` : ''}-${when.toISOString().slice(0, 10)}.${format}`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			keeping = null;
		}
	}
	/** Go on with this conversation without what is installed for the agent. */
	async function goBare() {
		if (await chat.lifecycle.continueBare()) onclose();
	}
	const sourceKind = (source: ContextSource) => t.sourceKinds[source.kind] ?? source.kind;
	function sourceName(source: ContextSource): string {
		if (source.key === 'app:instructions') return t.appInstructions;
		if (source.key === 'app:rules') return t.appRules;
		return source.name || sourceKind(source);
	}
	const when = (ms: number) => new Date(ms).toLocaleDateString($lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric' });
	/** Bring a finding's place in the text into view. */
	function jump(finding: number) {
		reveal = true;
		queueMicrotask(() => text?.querySelector(`[data-finding="${finding}"]`)?.scrollIntoView({ block: 'center' }));
	}
	function step(by: number) {
		if (!summary?.requests) return;
		const next = summary.request + by;
		if (next < 1 || next > summary.requests) return;
		// The last request is "the latest": followed as the conversation goes on.
		at = next === summary.requests ? undefined : next;
	}

	const authorName = (author: Author) => (author === 'agent' ? agentName : t.authors[author].name);
	const kindName = (item: ContextItem) => t.kinds[item.kind] ?? item.kind;
	/** A row's own words: its name if it has one, else what it is. */
	function titleOf(item: ContextItem): string {
		if (item.kind === 'skills' && item.detail) return t.skillCount(item.detail);
		if (item.title) return item.title;
		return item.start || kindName(item);
	}
	/** Under it: where it comes from, or how it starts. */
	function underOf(item: ContextItem): string {
		if (item.kind === 'skills') return item.start;
		if (item.title) return [item.detail, item.start].filter(Boolean).join(' · ');
		return item.detail;
	}
</script>

{#snippet row(item: ContextItem, withAuthor: boolean)}
	{@const level = worst(item.findings)}
	<button type="button" class="row" class:quiet={spoken(item.author) && !level} onclick={() => show(item)}>
		<span class="gutter k-{item.author}" aria-hidden="true"></span>
		<span class="row-text">
			<span class="row-kind">
				<span>{kindName(item)}</span>{#if withAuthor}<span class="then">{authorName(item.author)}</span>{/if}{#if !item.shown}<span class="then faint">{t.unseen}</span>{/if}
			</span>
			<span class="row-title">{titleOf(item)}</span>
			{#if underOf(item)}<span class="row-under">{underOf(item)}</span>{/if}
		</span>
		<span class="row-side">
			<span class="num">{shortCount(item.tokens)}</span>
			{#if level}<span class="pill {level}">{t.level[level]}</span>{:else if item.findings.length}<span class="pill looked">{t.looked}</span>{:else if !item.readable}<Icon name="lock" size={12} />{/if}
		</span>
	</button>
{/snippet}

{#snippet hit(item: ContextSearch['hits'][number])}
	{@const around = item.around}
	{@const level = worst(item.findings)}
	<button type="button" class="row" onclick={() => show(item)}>
		<span class="gutter k-{item.author}" aria-hidden="true"></span>
		<span class="row-text">
			<span class="row-kind"><span>{kindName(item)}</span><span class="then">{authorName(item.author)}</span>{#if item.title}<span class="then faint">{item.title}</span>{/if}</span>
			<!-- Text only, cut where the words are. -->
			<span class="row-around">{around.before ? '…' : ''}{around.text.slice(0, around.start)}<mark>{around.text.slice(around.start, around.end)}</mark>{around.text.slice(around.end)}{around.after ? '…' : ''}</span>
		</span>
		<span class="row-side">
			{#if item.count > 1}<span class="num">×{item.count}</span>{/if}
			{#if level}<span class="pill {level}">{t.level[level]}</span>{/if}
		</span>
	</button>
{/snippet}

<aside class="panel context" aria-label={t.title}>
	<!-- Behind an open item, the lists are out of reach of the keyboard and of a screen reader. -->
	<div class="main" inert={!!picked || !!pickedSource || browsing}>
	<div class="head">
		<h2>{t.title}</h2>
		<span class="head-actions">
			{#if chat.info?.manage && supported && online}
				<button type="button" class="demo-icon" onclick={browse} aria-label={t.elsewhere} title={t.elsewhereTitle}><Icon name="folder" size={15} /></button>
			{/if}
			<button type="button" class="demo-icon" onclick={() => load()} disabled={loading || !supported || !online} aria-label={t.refresh} title={t.refresh}><Icon name="reload" size={15} /></button>
			<button type="button" class="demo-icon" onclick={onclose} aria-label={t.close}><Icon name="x" size={16} /></button>
		</span>
	</div>

	{#if elsewhere}
		<p class="elsewhere">
			<span>{t.looking(elsewhere.label, elsewhere.title)}</span>
			<button type="button" class="demo-link" onclick={() => (elsewhere = null)}>{t.backToMine}</button>
		</p>
	{/if}
	{#if within}
		<p class="elsewhere within">
			<span>{t.subagents.within(subagentName(summary?.subagent ?? within))}</span>
			<button type="button" class="demo-link" onclick={() => (within = null)}>{t.subagents.back}</button>
		</p>
		{#if summary?.subagent?.builtin === false && summary.items.some((item) => item.kind === 'system_prompt' && item.author === 'unknown')}
			<p class="note small unfound">{t.subagents.typeUnfound(summary.subagent.type, agentName)}</p>
		{/if}
	{/if}
	{#if !supported}
		<p class="note">{chat.info ? t.unsupported : t.offline}</p>
	{:else if !session}
		<p class="note">{t.none}</p>
	{:else if !online && !summary}
		<p class="note">{t.offline}</p>
	{:else if error && !summary}
		<p class="note" role="alert">{t.failed(error)} <button type="button" class="demo-link" onclick={() => load()}>{t.retry}</button></p>
	{:else if !summary}
		<p class="note" role="status">{t.loading}</p>
	{:else}
		<div class="evidence {summary.evidence}">
			<span class="seal" aria-hidden="true">{#if summary.evidence === 'verified'}<Icon name="check" size={11} />{:else}!{/if}</span>
			<p>
				<strong>{t.evidence[summary.evidence].head}</strong>
				{t.evidence[summary.evidence].body(agentName)}
				{#if summary.why && t.why[summary.why]}{t.why[summary.why]}{/if}
				{#if !summary.full}{t.summaryOnly}{/if}
			</p>
		</div>

		<div class="sum" aria-busy={loading}>
			<div class="sum-line">
				<span class="big num">{shortCount(total)}</span>
				<span class="muted">{t.tokens('').trim()}</span>
				{#if summary.requests > 1}
					<span class="step">
						<button type="button" class="demo-icon small" onclick={() => step(-1)} disabled={summary.request <= 1} aria-label="‹">‹</button>
						<span class="muted num">{t.requestOf(summary.request, summary.requests)}</span>
						<button type="button" class="demo-icon small" onclick={() => step(1)} disabled={summary.request >= summary.requests} aria-label="›">›</button>
					</span>
				{/if}
			</div>
			<p class="muted">{t.spokenShare(share(mine, total), share(total - mine, total))} <span class="faint">({summary.tokens.counted ? t.counted : t.rough})</span></p>
			<div class="bar" class:filtering={!!only}>
				{#each summary.authors as a (a.author)}
					<button
						type="button"
						class="k-{a.author}"
						class:on={only === a.author}
						style:flex-grow={Math.max(a.tokens, total / 200)}
						onclick={() => ((only = only === a.author ? null : a.author), (open[a.author] = true))}
						aria-pressed={only === a.author}
						aria-label="{authorName(a.author)} · {shortCount(a.tokens)}"
						title="{authorName(a.author)} · {shortCount(a.tokens)} · {share(a.tokens, total)}%"
					></button>
				{/each}
			</div>
		</div>

		<label class="search">
			<Icon name="search" size={14} />
			<input type="search" bind:value={query} placeholder={t.search.placeholder} aria-label={t.search.placeholder} autocomplete="off" spellcheck="false" />
			{#if looking && found && !searching}<span class="muted num" role="status">{t.search.count(found.matches, found.items)}</span>{/if}
		</label>

		{#if looking}
			<div class="body" aria-busy={searching}>
				{#if searchError}
					<p class="note small" role="alert">{t.failed(searchError)}</p>
				{:else if !found}
					<p class="note small" role="status">{t.search.looking}</p>
				{:else}
					{#each found.hits as item (item.id)}{@render hit(item)}{:else}<p class="note small">{t.search.none(wanted)}</p>{/each}
					{#if found.items > found.hits.length}<p class="note small">{t.search.more(found.items - found.hits.length)}</p>{/if}
					{#if found.unread}<p class="note small"><Icon name="lock" size={13} /> {t.search.unread(found.unread)}</p>{/if}
				{/if}
			</div>
		{:else}
		<div class="tabs" role="tablist">
			<button type="button" role="tab" aria-selected={tab === 'overview'} class:on={tab === 'overview'} onclick={() => (tab = 'overview')}>
				{t.tabOverview}{#if toLook.length + inStarted.items}<span class="pill {toLookWorst}">{toLook.length + inStarted.items}</span>{/if}
			</button>
			<button type="button" role="tab" aria-selected={tab === 'timeline'} class:on={tab === 'timeline'} onclick={() => (tab = 'timeline')}>{t.tabTimeline}</button>
			<button type="button" role="tab" aria-selected={tab === 'sources'} class:on={tab === 'sources'} onclick={() => (tab = 'sources')}>
				{t.tabSources}{#if since}<span class="pill review">{since}</span>{/if}
			</button>
		</div>

		<div class="body">
			{#if tab === 'overview'}
				{#if toLook.length && !only}
					<section class="flagged">
						<h3>{t.flagged(toLook.length)}</h3>
						{#each toLook as item (item.id)}{@render row(item, true)}{/each}
					</section>
				{:else if !only && inStarted.items}
					<p class="note small">{t.subagents.flaggedOnly(inStarted.items)}</p>
				{:else if !only}
					<p class="note small">{settled.length ? t.nothingLeft : t.nothingFlagged}</p>
				{/if}
				{#if settled.length && !only}
					<section class="settled">
						<button type="button" class="settled-head" aria-expanded={showSettled} onclick={() => (showSettled = !showSettled)}>
							<Icon name="check" size={13} /><span>{t.lookedOver(settled.length)}</span>
						</button>
						{#if showSettled}{#each settled as item (item.id)}{@render row(item, true)}{/each}{/if}
					</section>
				{/if}
				{#if started.length && !only}
					<section class="subagents">
						<h3>{t.subagents.head(started.length)}{#if inStarted.items}<span class="pill {inStarted.worst}">{t.subagents.flagged(inStarted.items)}</span>{/if}</h3>
						<p class="subagents-about">{t.subagents.about}</p>
						{#each started as one (one.id)}
							<button type="button" class="row" disabled={!one.requests} onclick={() => enter(one)}>
								<span class="gutter k-subagent" aria-hidden="true"></span>
								<span class="row-text">
									<span class="row-kind">
										<span>{one.type || t.subagents.one}</span>{#if one.builtin === false}<span class="then">{t.subagents.installedType}</span>{/if}{#if one.depth > 1}<span class="then faint">{t.subagents.nested}</span>{/if}{#if one.finished === false}<span class="then faint">{t.subagents.unfinished}</span>{/if}
									</span>
									<span class="row-title">{one.description || one.id}</span>
									<span class="row-under">{one.requests ? t.subagents.requests(one.requests) : t.subagents.unrecorded(agentName)}</span>
								</span>
								<span class="row-side">
									{#if one.tokens !== undefined}<span class="num">{shortCount(one.tokens)}</span>{/if}
									{#if one.danger}<span class="pill danger">{one.danger}</span>{:else if one.review}<span class="pill review">{one.review}</span>{/if}
								</span>
							</button>
						{/each}
					</section>
				{/if}
				{#each AUTHORS as author (author)}
					{@const a = summary.authors.find((x) => x.author === author)}
					{#if a && (!only || only === author)}
						<section class="group">
							<button type="button" class="group-head" aria-expanded={!!open[author]} onclick={() => (open[author] = !open[author])}>
								<span class="dot k-{author}" aria-hidden="true"></span>
								<span class="group-name">{authorName(author)}</span>
								<span class="group-about">{t.authors[author].about}</span>
								{#if a.danger}<span class="pill danger">{a.danger}</span>{:else if a.review}<span class="pill review">{a.review}</span>{/if}
								<span class="group-tokens num">{shortCount(a.tokens)} · {share(a.tokens, total)}%</span>
							</button>
							{#if open[author]}
								<div class="group-items">{#each byAuthor.get(author) ?? [] as item (item.id)}{@render row(item, false)}{/each}</div>
							{/if}
						</section>
					{/if}
				{/each}
			{:else if tab === 'sources'}
				{#if sources}
					{@const counts = sources.counts}
					<div class="standing" class:since={since > 0}>
						<p>
							{#if !counts.total}{t.noSources}
							{:else if counts.unreviewed === counts.total}{t.sourcesFirst(counts.total)}
							{:else if since}{t.sourcesSince(counts.changed, counts.new)}
							{:else}{t.sourcesSame}{/if}
						</p>
						{#if markLeft}<p class="left" role="status">{t.markLeft(markLeft)}</p>{/if}
						{#if summary.full && markable}
							<button type="button" class="secondary" disabled={marking} onclick={() => mark('all')}>{marking ? t.marking : t.markAll}</button>
						{:else if !summary.full && counts.total}
							<p class="faint">{t.markOnlyThere}</p>
						{/if}
					</div>
					{#if summary.bare}
						<p class="bare">{t.bare.is(agentName)}</p>
					{:else if canGoBare && sources.sources.some((source) => source.author === 'installed')}
						<div class="bare">
							<p>{t.bare.offer(agentName)}</p>
							<button type="button" class="secondary" disabled={chat.busy} onclick={goBare}>{t.bare.go}</button>
						</div>
					{/if}
					{#each ordered as source (source.key)}
						{@const level = worst(source.findings)}
						<button type="button" class="row" onclick={() => showSource(source)}>
							<span class="gutter k-{source.author}" aria-hidden="true"></span>
							<span class="row-text">
								<span class="row-kind"><span>{sourceKind(source)}</span><span class="then">{authorName(source.author)}</span>{#if source.detail}<span class="then faint">{source.detail}</span>{/if}</span>
								<span class="row-title">{sourceName(source)}</span>
								{#if source.path || source.start}<span class="row-under">{source.path ?? source.start}</span>{/if}
							</span>
							<span class="row-side">
								<span class="state {source.state}">{t.sourceStates[source.state]}</span>
								{#if level}<span class="pill {level}">{t.level[level]}</span>{:else if source.findings.length}<span class="pill looked">{t.looked}</span>{:else if !source.readable}<Icon name="lock" size={12} />{/if}
							</span>
						</button>
					{/each}
				{:else}
					<p class="note small" role="status">{t.loading}</p>
				{/if}
			{:else}
				{#if here && focus}
					<div class="place">
						<p>{focus.turn === 0 ? t.seams.hereStart(focus.ids.length) : t.seams.here(focus.ids.length, focus.said, focus.cut)}</p>
						<button type="button" class="chip" aria-pressed="true" onclick={() => (focus = null)}>{t.seams.all} ✕</button>
					</div>
				{:else}
					<div class="filters">
						<button type="button" class="chip" aria-pressed={unseen && !only} disabled={!!only} onclick={() => (unseen = !unseen)}>{t.onlyUnseen}</button>
						{#if only}<button type="button" class="chip" aria-pressed="true" onclick={() => (only = null)}>{authorName(only)} ✕</button>{/if}
					</div>
				{/if}
				{#each groups as group (group.since)}
					<h3 class="request-head">{group.since === ANSWER ? t.answerHead : group.since ? t.requestHead(group.since) : t.orderHead}</h3>
					{#each group.items as item (item.id)}{@render row(item, true)}{/each}
				{:else}
					<p class="note small">{t.emptyFilter}</p>
				{/each}
			{/if}
		</div>
		{/if}
		<div class="keep">
			{#if keeping}
				<span role="status">{t.keep.reading(keeping.read, keeping.total)}</span>
			{:else}
				<Icon name="download" size={13} />
				<span>{t.keep.label}</span>
				<button type="button" class="demo-link" onclick={() => keep('md')} title={t.keep.documentTitle}>{t.keep.document}</button>
				<button type="button" class="demo-link" onclick={() => keep('json')} title={t.keep.dataTitle}>{t.keep.data}</button>
			{/if}
		</div>
	{/if}
	</div>

	{#if picked}
		{@const item = picked}
		<section class="detail" aria-label={titleOf(item)}>
			<div class="detail-head">
				<button type="button" class="demo-icon" bind:this={back} onclick={closeDetail} aria-label={t.back} onkeydown={(e) => e.key === 'Escape' && closeDetail()}>←</button>
				<h3>{item.title || kindName(item)}</h3>
			</div>
			<div class="detail-body">
				<dl>
					<dt>{t.who}</dt>
					<dd><span class="who"><span class="dot k-{item.author}" aria-hidden="true"></span>{authorName(item.author)}</span><span class="then muted">{t.authors[item.author].about}</span></dd>
					<dt>{t.what}</dt>
					<dd>{kindName(item)}{#if !item.shown}<span class="then muted">{t.unseen}</span>{/if}</dd>
					{#if item.kind === 'skills' && item.detail}
						<dt>{t.from}</dt>
						<dd>{t.skillCount(item.detail)}</dd>
					{:else if item.title || item.detail}
						<dt>{t.from}</dt>
						<dd><code>{[item.title, item.detail].filter(Boolean).join(' · ')}</code></dd>
					{/if}
					{#if item.label}
						<dt>{t.agentCalls}</dt>
						<dd><code>{item.label}</code></dd>
					{/if}
					{#if item.since}
						<dt>{t.where}</dt>
						<dd>{t.since(item.since)}</dd>
					{/if}
					<dt>{t.size}</dt>
					<dd class="num">{t.tokens(shortCount(item.tokens))} · {t.bytes(item.bytes.toLocaleString())}</dd>
				</dl>

				{#if subagentOf(item)}
					{@const of = subagentOf(item)!}
					<div class="apart">
						<p>{item.kind === 'tool_result' ? t.subagents.reportNote : t.subagents.callNote}</p>
						{#if of.recorded}
							<button type="button" class="secondary" onclick={() => enter(of.one)}>{t.subagents.open}</button>
						{:else}
							<p class="faint">{t.subagents.unrecorded(agentName)}</p>
						{/if}
					</div>
				{/if}

				{#each detail?.findings ?? [] as finding, i (i)}
					{@const rule = t.rules[finding.rule]}
					<div class="finding {finding.level}" class:looked={finding.looked}>
						<h4>{rule?.name ?? finding.rule}</h4>
						<p>{rule?.why ?? ''}</p>
						{#if finding.looked}<p class="looked-note"><Icon name="check" size={12} /> {t.lookedNote}</p>{/if}
						{#if finding.hidden}<p class="spells">{t.spells}: <code>{finding.hidden}</code></p>{/if}
						<button type="button" class="demo-link" onclick={() => jump(i)}>{t.findInText}</button>
					</div>
				{/each}

				{#if item.sealed}
					<p class="note small">{t.sealed}</p>
				{:else if !item.readable}
					<p class="note small"><Icon name="lock" size={13} /> {t.notReadable}</p>
				{:else if detailError}
					<p class="note small" role="alert">{t.failed(detailError)}</p>
				{:else if !detail}
					<p class="note small" role="status">{t.loading}</p>
				{:else}
					<div class="text-bar">
						<span>{t.text}</span>
						<label><input type="checkbox" bind:checked={reveal} /> {t.reveal}</label>
					</div>
					<!-- Text only: nothing of an item is ever markup here. -->
					<pre class:reveal bind:this={text}>{#each stretches(detail.text, marksOf(detail)) as part, i (i)}{#if part.invisible}<span class="inv" data-finding={part.finding ? detail.findings.indexOf(part.finding) : undefined} title={t.spells}>{part.text}</span>{:else if part.finding?.rule === SEARCH_RULE}<mark class="found">{part.text}</mark>{:else if part.finding}<mark class={part.finding.level} class:looked={part.finding.looked} data-finding={detail.findings.indexOf(part.finding)}>{part.text}</mark>{:else}{part.text}{/if}{/each}</pre>
					{#if detail.truncated}<p class="note small">{t.truncated}</p>{/if}
				{/if}
			</div>
			{#if detail}
				<div class="detail-foot">
					<button type="button" class="secondary" onclick={copy}>{copied ? t.copied : t.copy}</button>
				</div>
			{/if}
		</section>
	{/if}

	{#if pickedSource}
		{@const source = pickedSource}
		<section class="detail" aria-label={sourceName(source)}>
			<div class="detail-head">
				<button type="button" class="demo-icon" bind:this={back} onclick={closeDetail} aria-label={t.back} onkeydown={(e) => e.key === 'Escape' && closeDetail()}>←</button>
				<h3>{sourceName(source)}</h3>
			</div>
			<div class="detail-body">
				<dl>
					<dt>{t.who}</dt>
					<dd><span class="who"><span class="dot k-{source.author}" aria-hidden="true"></span>{authorName(source.author)}</span></dd>
					<dt>{t.what}</dt>
					<dd>{sourceKind(source)}{#if source.detail}<span class="then muted">{source.detail}</span>{/if}</dd>
					{#if source.path}
						<dt>{t.path}</dt>
						<dd><code>{source.path}</code></dd>
					{/if}
					<dt>{t.state}</dt>
					<dd>
						<span class="state {source.state}">{t.sourceStates[source.state]}</span>
						{#if source.lookedAt}<span class="then muted">{t.lookedAt(when(source.lookedAt), source.lookedBy ?? '')}</span>{/if}
					</dd>
					<dt>{t.fingerprint}</dt>
					<dd><code>{source.fingerprint}</code><span class="then muted num">{t.bytes(source.bytes.toLocaleString())}</span></dd>
				</dl>

				{#each sourceDetail?.findings ?? [] as finding, i (i)}
					{@const rule = t.rules[finding.rule]}
					<div class="finding {finding.level}" class:looked={finding.looked}>
						<h4>{rule?.name ?? finding.rule}</h4>
						<p>{rule?.why ?? ''}</p>
						{#if finding.looked}<p class="looked-note"><Icon name="check" size={12} /> {t.lookedNote}</p>{/if}
						{#if finding.hidden}<p class="spells">{t.spells}: <code>{finding.hidden}</code></p>{/if}
						<button type="button" class="demo-link" onclick={() => ((whole = true), jump(i))}>{t.findInText}</button>
					</div>
				{/each}

				{#if !source.readable}
					<p class="note small"><Icon name="lock" size={13} /> {t.notReadable}</p>
				{:else if detailError}
					<p class="note small" role="alert">{t.failed(detailError)}</p>
				{:else if !sourceDetail}
					<p class="note small" role="status">{t.loading}</p>
				{:else}
					{@const changed = source.state === 'changed'}
					<div class="text-bar">
						{#if changed}
							<span class="switch">
								<button type="button" class="chip" aria-pressed={!whole} onclick={() => (whole = false)}>{t.showChange}</button>
								<button type="button" class="chip" aria-pressed={whole} onclick={() => (whole = true)}>{t.showWhole}</button>
							</span>
						{:else}
							<span>{t.text}</span>
						{/if}
						{#if whole || !changed}<label><input type="checkbox" bind:checked={reveal} /> {t.reveal}</label>{/if}
					</div>
					{#if changed && !whole}
						{#if typeof sourceDetail.was === 'string'}
							<!-- Text only, as everywhere here. -->
							<pre class="diff">{#each diffLines(sourceDetail.was, sourceDetail.text) as line, i (i)}<span class={line.kind}>{line.kind === 'gone' ? '- ' : line.kind === 'new' ? '+ ' : '  '}{line.text}{'\n'}</span>{/each}</pre>
						{:else}
							<p class="note small">{t.wasNotKept}</p>
						{/if}
					{:else}
						<pre class:reveal bind:this={text}>{#each stretches(sourceDetail.text, sourceDetail.findings) as part, i (i)}{#if part.invisible}<span class="inv" data-finding={part.finding ? sourceDetail.findings.indexOf(part.finding) : undefined} title={t.spells}>{part.text}</span>{:else if part.finding}<mark class={part.finding.level} class:looked={part.finding.looked} data-finding={sourceDetail.findings.indexOf(part.finding)}>{part.text}</mark>{:else}{part.text}{/if}{/each}</pre>
					{/if}
				{/if}
			</div>
			<div class="detail-foot">
				{#if summary?.full}
					{#if source.state === 'reviewed'}
						<button type="button" class="secondary" disabled={marking} onclick={() => mark([source], true)}>{t.unmark}</button>
					{:else}
						{#if worst(source.findings)}<p class="settles">{t.markSettles}</p>{/if}
						<button type="button" class="secondary primary" disabled={marking} onclick={() => mark([source])}>{marking ? t.marking : t.mark}</button>
					{/if}
				{/if}
				{#if sourceDetail}<button type="button" class="secondary" onclick={copy}>{copied ? t.copied : t.copy}</button>{/if}
			</div>
		</section>
	{/if}

	{#if browsing}
		<section class="detail" aria-label={t.elsewhere}>
			<div class="detail-head">
				<button type="button" class="demo-icon" onclick={() => (browsed ? ((browsed = null), (held = null)) : (browsing = false))} aria-label={t.back}>←</button>
				<h3>{browsed ? t.pickConversation(browsed.origin || browsed.label || browsed.app) : t.pickApp}</h3>
			</div>
			<div class="detail-body list">
				{#if browseError}
					<p class="note small" role="alert">{t.failed(browseError)}</p>
				{:else if browsed}
					{#each held ?? [] as conversation (conversation.sessionId)}
						<button type="button" class="row plain" onclick={() => look(browsed!, conversation)}>
							<span class="row-text">
								<span class="row-title">{conversation.title || t.untitled}</span>
								<span class="row-under">{conversation.agent} · {when(conversation.updated)}</span>
							</span>
						</button>
					{:else}
						<p class="note small" role={held ? undefined : 'status'}>{held ? t.noConversations : t.loading}</p>
					{/each}
				{:else}
					{#each apps ?? [] as app (app.app)}
						<button type="button" class="row plain" onclick={() => browseApp(app)}>
							<span class="row-text">
								<span class="row-title">{app.origin || app.label || app.app}</span>
								<span class="row-under">{t.conversationsCount(app.conversations)}{#if app.updated} · {when(app.updated)}{/if}</span>
							</span>
						</button>
					{:else}
						<p class="note small" role={apps ? undefined : 'status'}>{apps ? t.noApps : t.loading}</p>
					{/each}
				{/if}
			</div>
		</section>
	{/if}
</aside>

<style>
	.panel {
		position: relative;
		border-left: 1px solid var(--line);
		background: var(--card);
		padding: 0;
		display: flex;
		flex-direction: column;
		min-height: 0;
		overflow: hidden;
		/* One color for each author, the same in the bar, the rows and the text. */
		--k-you: var(--text);
		--k-model: var(--faint);
		--k-agent: var(--c5);
		--k-webacp: var(--c1);
		--k-app: var(--c4);
		--k-installed: var(--c2);
		--k-world: var(--c6);
		--k-unknown: var(--warn);
	}
	.k-you { background: var(--k-you); }
	.k-model { background: var(--k-model); }
	.k-agent { background: var(--k-agent); }
	.k-webacp { background: var(--k-webacp); }
	.k-app { background: var(--k-app); }
	.k-installed { background: var(--k-installed); }
	.k-world { background: var(--k-world); }
	.k-unknown { background: var(--k-unknown); }
	.num { font-variant-numeric: tabular-nums; }
	.muted { color: var(--muted); }
	.faint { color: var(--faint); }
	.main { flex: 1; min-height: 0; display: flex; flex-direction: column; }
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 12px 12px 8px 18px;
	}
	.head-actions { display: flex; gap: 2px; }
	h2 { margin: 0; font-size: 15px; }
	h3 { margin: 0; font-size: 13px; }
	.note {
		margin: 12px 18px;
		color: var(--muted);
		font-size: 13px;
		line-height: 1.55;
	}
	.note.small { font-size: 12.5px; margin: 10px 12px; }
	.evidence {
		display: flex;
		gap: 9px;
		margin: 0 18px;
		padding: 9px 11px;
		border-radius: 10px;
		background: var(--panel);
		font-size: 12.5px;
		line-height: 1.5;
		color: var(--muted);
	}
	.evidence p { margin: 0; }
	.evidence strong { color: var(--text); }
	.seal {
		flex: none;
		width: 16px;
		height: 16px;
		margin-top: 1px;
		border-radius: 50%;
		display: grid;
		place-items: center;
		color: #fff;
		font-size: 11px;
		font-weight: 700;
		background: var(--warn);
	}
	.evidence.verified .seal { background: var(--ok); }
	.evidence.recorded .seal { background: var(--muted); }
	.sum { padding: 14px 18px 2px; }
	.sum[aria-busy='true'] { opacity: 0.6; }
	.sum-line { display: flex; align-items: baseline; gap: 8px; }
	.sum p { margin: 2px 0 10px; font-size: 13px; }
	.big { font-size: 22px; font-weight: 600; letter-spacing: -0.01em; }
	.step { margin-left: auto; display: flex; align-items: center; gap: 2px; font-size: 12.5px; white-space: nowrap; }
	.demo-icon.small { width: 24px; height: 24px; font-size: 15px; }
	.demo-icon:disabled { opacity: 0.35; cursor: default; }
	.bar { display: flex; gap: 1px; height: 12px; border-radius: 6px; overflow: hidden; }
	.bar button { appearance: none; border: 0; padding: 0; cursor: pointer; flex-basis: 0; min-width: 3px; transition: opacity 0.15s; }
	.bar button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	.bar.filtering button:not(.on) { opacity: 0.22; }
	.tabs { display: flex; gap: 2px; padding: 10px 14px 0; border-bottom: 1px solid var(--line); }
	.tabs button {
		all: unset;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 7px 10px 9px;
		margin-bottom: -1px;
		font-size: 13.5px;
		color: var(--muted);
		border-bottom: 2px solid transparent;
	}
	.tabs button.on { color: var(--text); font-weight: 600; border-color: var(--text); }
	.tabs button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
	.pill { font-size: 11px; line-height: 17px; padding: 0 6px; border-radius: 999px; font-weight: 600; white-space: nowrap; }
	.pill.danger { background: color-mix(in srgb, var(--bad) 14%, transparent); color: var(--bad); }
	.pill.review { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
	.pill.looked { background: color-mix(in srgb, var(--muted) 14%, transparent); color: var(--muted); font-weight: 500; }
	.body { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 8px 24px; }
	.flagged { margin: 8px 2px; padding: 8px 4px 4px; border: 1px solid var(--line); border-radius: 10px; }
	.flagged h3 { padding: 0 8px 4px; }
	.settled { margin: 8px 2px; }
	.settled-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 10px; border: 0; border-radius: 8px; background: none; color: var(--muted); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
	.settled-head:hover { background: color-mix(in srgb, var(--text) 5%, transparent); color: var(--text); }
	.group { margin-top: 4px; }
	.group-head, .row { all: unset; cursor: pointer; box-sizing: border-box; width: 100%; border-radius: 8px; }
	.group-head { display: flex; align-items: center; gap: 9px; padding: 9px 10px; }
	.group-head:focus-visible, .row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
	@media (hover: hover) {
		.group-head:hover, .row:hover { background: var(--hover); }
	}
	.dot { flex: none; width: 10px; height: 10px; border-radius: 3px; }
	.group-name { font-weight: 600; white-space: nowrap; }
	.group-about { flex: 1; min-width: 0; font-size: 12.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.group-tokens { font-size: 12.5px; color: var(--muted); white-space: nowrap; }
	.group-items { margin-left: 18px; }
	.row { display: grid; grid-template-columns: 3px minmax(0, 1fr) auto; gap: 10px; padding: 7px 10px 7px 0; align-items: stretch; }
	.row.quiet { opacity: 0.55; }
	.gutter { border-radius: 2px; }
	.row-text { display: flex; flex-direction: column; min-width: 0; }
	.row-kind { font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.then::before { content: ' · '; white-space: pre; }
	.row-title, .row-under { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.row-title { font-size: 13.5px; }
	.row-under { font-size: 12.5px; color: var(--muted); }
	.row-side { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; font-size: 12.5px; color: var(--muted); }
	.filters { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 10px 2px; }
	.chip { all: unset; cursor: pointer; font-size: 12.5px; color: var(--muted); padding: 3px 10px; border: 1px solid var(--line); border-radius: 999px; }
	.chip[aria-pressed='true'] { background: var(--text); color: var(--card); border-color: var(--text); }
	.chip:disabled { opacity: 0.4; cursor: default; }
	.chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	.request-head { padding: 12px 10px 3px; font-size: 11.5px; font-weight: 500; color: var(--faint); }
	.detail { position: absolute; inset: 0; z-index: 1; background: var(--card); display: flex; flex-direction: column; min-height: 0; }
	.detail-head { display: flex; align-items: center; gap: 6px; padding: 10px 14px; border-bottom: 1px solid var(--line); }
	.detail-head h3 { min-width: 0; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.detail-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 18px 18px; }
	dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 5px 14px; margin: 0 0 14px; font-size: 12.5px; }
	dt { color: var(--muted); }
	dd { margin: 0; overflow-wrap: anywhere; }
	code { font: 12px var(--mono); }
	.who { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
	.finding { border: 1px solid var(--line); border-left: 3px solid var(--warn); border-radius: 8px; padding: 9px 12px; margin-bottom: 10px; font-size: 13px; }
	.finding.danger { border-left-color: var(--bad); }
	.finding.looked { border-left-color: var(--line); }
	.finding.looked h4 { color: var(--muted); }
	.finding .looked-note { display: flex; align-items: center; gap: 5px; margin-top: 5px; }
	.finding h4 { margin: 0 0 3px; font-size: 13px; }
	.finding p { margin: 0; color: var(--muted); line-height: 1.5; }
	.finding .spells { margin-top: 5px; color: var(--text); }
	.finding .demo-link { display: inline-block; margin-top: 6px; font-size: 12.5px; color: var(--accent); }
	.text-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 14px 0 6px; font-size: 12px; color: var(--muted); }
	.text-bar label { display: flex; align-items: center; gap: 5px; }
	pre {
		margin: 0;
		padding: 12px 14px;
		border-radius: 10px;
		background: var(--code-bg);
		color: var(--code-fg);
		font: 12px/1.6 var(--mono);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	pre mark { color: inherit; border-radius: 2px; background: color-mix(in srgb, var(--warn) 34%, transparent); border-bottom: 1.5px solid var(--warn); }
	pre mark.danger { background: rgb(255 107 107 / 0.28); border-bottom-color: #ff6b6b; }
	pre mark.looked { background: color-mix(in srgb, var(--muted) 16%, transparent); border-bottom: 1.5px dotted var(--muted); }
	/* Hidden by default as on any screen; shown, they are set apart from the text they sit in. */
	pre .inv { display: none; }
	pre.reveal .inv { display: inline; padding: 0 3px; border-radius: 3px; font-weight: 600; background: #ff6b6b; color: #14161b; }
	.detail-foot { display: flex; flex-wrap: wrap; gap: 8px; padding: 10px 18px; border-top: 1px solid var(--line); }
	.detail-foot:empty { display: none; }
	.search { display: flex; align-items: center; gap: 8px; margin: 10px 14px 0; padding: 0 10px; height: 32px; border: 1px solid var(--line); border-radius: 9px; color: var(--muted); font-size: 12px; transition: border-color 0.15s ease; }
	.search:focus-within { border-color: var(--accent); }
	.search input { all: unset; flex: 1; min-width: 0; font-size: 13px; color: var(--text); }
	.search input::placeholder { color: var(--faint); }
	.search input::-webkit-search-cancel-button { cursor: pointer; }
	.row-around { font-size: 12.5px; line-height: 1.5; color: var(--muted); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
	.row-around mark, pre mark.found { color: inherit; border-radius: 2px; background: color-mix(in srgb, var(--accent) 30%, transparent); border-bottom: 1.5px solid var(--accent); }
	.keep { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 8px 16px; border-top: 1px solid var(--line); font-size: 12.5px; color: var(--muted); }
	.keep .demo-link { color: var(--accent); }
	.place { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 8px 4px 2px; padding: 9px 12px; border-radius: 10px; background: var(--accent-soft); font-size: 12.5px; line-height: 1.5; }
	.place p { margin: 0; flex: 1 1 200px; overflow-wrap: anywhere; }
	.bare { margin: 8px 4px; padding: 10px 12px; border: 1px dashed var(--line-strong); border-radius: 10px; font-size: 12.5px; line-height: 1.5; color: var(--muted); }
	.bare p { margin: 0 0 8px; }
	p.bare { margin: 8px 4px; }
	.secondary.primary { background: var(--text); color: var(--card); border-color: var(--text); }
	.secondary:disabled { opacity: 0.5; cursor: default; }
	.elsewhere { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; margin: 0 18px 8px; padding: 7px 11px; border-radius: 8px; background: var(--accent-soft); font-size: 12.5px; }
	.elsewhere .demo-link { color: var(--accent); }
	.unfound { margin: 0 18px 8px; }
	.subagents { margin: 8px 2px; padding: 8px 4px 4px; border: 1px solid var(--line); border-radius: 10px; }
	.subagents h3 { display: flex; align-items: center; gap: 8px; padding: 0 8px 2px; }
	.subagents-about { margin: 0; padding: 0 8px 6px; font-size: 12.5px; line-height: 1.5; color: var(--muted); }
	.subagents .row:disabled { opacity: 0.6; cursor: default; }
	.k-subagent { background: var(--line-strong); }
	.apart { margin: 12px 0; padding: 10px 12px; border: 1px dashed var(--line-strong); border-radius: 10px; font-size: 12.5px; line-height: 1.5; color: var(--muted); }
	.apart p { margin: 0 0 8px; }
	.apart p:last-child { margin-bottom: 0; }
	.standing { margin: 8px 4px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; font-size: 13px; line-height: 1.5; }
	.standing.since { border-color: var(--warn); }
	.standing p { margin: 0 0 8px; }
	.standing p:last-child { margin: 0; }
	.standing .left { color: var(--warn); }
	.settles { flex: 1 1 100%; margin: 0 0 8px; font-size: 12.5px; line-height: 1.45; color: var(--muted); }
	.state { font-size: 11px; white-space: nowrap; color: var(--faint); }
	.state.reviewed { color: var(--ok); }
	.state.changed, .state.new { color: var(--warn); font-weight: 600; }
	.switch { display: flex; gap: 6px; }
	pre.diff span { display: block; }
	pre.diff .gone { background: rgb(255 107 107 / 0.2); }
	pre.diff .new { background: rgb(76 195 138 / 0.22); }
	.detail-body.list { padding: 6px 8px 18px; }
	.row.plain { grid-template-columns: minmax(0, 1fr); padding: 9px 12px; }
	.secondary { all: unset; cursor: pointer; font-size: 13px; padding: 6px 12px; border: 1px solid var(--line-strong); border-radius: 8px; }
	.secondary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	@media (hover: hover) {
		.secondary:hover { background: var(--hover); }
	}
	/* A small screen: what stands above the lists (how far to trust it, the sizes) scrolls away
	   with them, so the lists get the screen; the title, the tabs and "keep a copy" stay. */
	@media (max-width: 640px), (max-height: 620px) {
		.main { overflow-y: auto; overscroll-behavior: contain; }
		.body { flex: none; overflow: visible; }
		.head { position: sticky; top: 0; z-index: 2; background: var(--card); }
		.tabs { position: sticky; top: 44px; z-index: 2; background: var(--card); }
		.keep { position: sticky; bottom: 0; margin-top: auto; background: var(--card); }
	}
	@media (prefers-reduced-motion: reduce) {
		.bar button, .search { transition: none; }
	}
</style>
