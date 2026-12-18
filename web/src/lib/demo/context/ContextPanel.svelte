<script lang="ts">
	// What the model was given in this conversation, by who wrote it
	// (`_webacp/context`, docs/PROTOCOL.md §3.16): the whole of it at a glance,
	// the items in the order the model reads them, and any item's text with
	// what the device's rules found in it.
	import { lang, ui } from '#lib/i18n.ts';
	import '../ui/controls.css';
	import Icon from '../ui/Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import {
		ANSWER,
		AUTHORS,
		type Author,
		type ContextItem,
		type ContextItemText,
		type ContextSummary,
		flagged,
		readContext,
		readContextItem,
		share,
		shortCount,
		spoken,
		stretches,
		timeline,
		worst
	} from '../../../../../clients/ts/context.ts';

	let { chat, onclose }: { chat: Chat; onclose: () => void } = $props();
	const t = $derived(ui($lang).context);

	let tab = $state<'overview' | 'timeline'>('overview');
	let summary = $state<ContextSummary | null>(null);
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

	// When its agent is gone (the computer restarted) the chat still shows the
	// conversation but holds no session: the one last inspected is that one.
	let known = $state('');
	$effect(() => {
		if (chat.conversation) known = chat.conversation;
		else if (!chat.items.length) known = '';
	});
	const session = $derived(chat.conversation || (chat.items.length ? known : ''));
	const supported = $derived(!!chat.info?.features?.includes('context'));
	const online = $derived(chat.status === 'online');
	const agentName = $derived(chat.agentName || summary?.agent || 'The agent');
	// With the answer to the request: where the conversation stands now.
	const total = $derived((summary?.tokens.input ?? 0) + (summary?.tokens.answer ?? 0));
	const mine = $derived((summary?.authors ?? []).filter((a) => spoken(a.author)).reduce((n, a) => n + a.tokens, 0));
	const toLook = $derived(summary ? flagged(summary.items) : []);
	const groups = $derived(summary ? timeline(summary.items, { only, unseen: unseen && !only }) : []);
	const byAuthor = $derived.by(() => {
		const map = new Map<Author, ContextItem[]>();
		for (const item of summary?.items ?? []) {
			const list = map.get(item.author);
			if (list) list.push(item);
			else map.set(item.author, [item]);
		}
		return map;
	});

	let asked = 0;
	async function load() {
		const conn = chat.conn;
		if (!conn || !session || !supported || !online) return;
		const mine = ++asked;
		loading = true;
		error = '';
		try {
			const read = await readContext((method, params) => conn.request(method, params), session, at);
			if (mine !== asked) return;
			summary = read;
		} catch (e) {
			if (mine !== asked) return;
			error = e instanceof Error ? e.message : String(e);
		} finally {
			if (mine === asked) loading = false;
		}
	}

	// Read when the conversation, the request looked at or the connection changes.
	$effect(() => {
		void session;
		void at;
		if (supported && online) void load();
	});
	// Another conversation: nothing of this one applies.
	$effect(() => {
		void session;
		summary = null;
		at = undefined;
		only = null;
		closeDetail();
	});
	// A turn ended: the latest request is a new one.
	let wasBusy = false;
	$effect(() => {
		const busy = chat.busy;
		if (wasBusy && !busy && at === undefined) void load();
		wasBusy = busy;
	});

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
			const read = await readContextItem((method, params) => conn.request(method, params), session, item.id, summary.request || undefined);
			if (mine === asking) detail = read;
		} catch (e) {
			if (mine === asking) detailError = e instanceof Error ? e.message : String(e);
		}
	}
	function closeDetail() {
		asking++;
		picked = null;
		detail = null;
	}
	async function copy() {
		if (!detail) return;
		await navigator.clipboard.writeText(detail.text);
		copied = true;
	}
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
			{#if level}<span class="pill {level}">{t.level[level]}</span>{:else if !item.readable}<Icon name="lock" size={12} />{/if}
		</span>
	</button>
{/snippet}

<aside class="panel context" aria-label={t.title}>
	<!-- Behind an open item, the lists are out of reach of the keyboard and of a screen reader. -->
	<div class="main" inert={!!picked}>
	<div class="head">
		<h2>{t.title}</h2>
		<span class="head-actions">
			<button type="button" class="demo-icon" onclick={() => load()} disabled={loading || !supported || !online} aria-label={t.refresh} title={t.refresh}><Icon name="reload" size={15} /></button>
			<button type="button" class="demo-icon" onclick={onclose} aria-label={t.close}><Icon name="x" size={16} /></button>
		</span>
	</div>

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

		<div class="tabs" role="tablist">
			<button type="button" role="tab" aria-selected={tab === 'overview'} class:on={tab === 'overview'} onclick={() => (tab = 'overview')}>
				{t.tabOverview}{#if toLook.length}<span class="pill {worst(toLook.flatMap((i) => i.findings))}">{toLook.length}</span>{/if}
			</button>
			<button type="button" role="tab" aria-selected={tab === 'timeline'} class:on={tab === 'timeline'} onclick={() => (tab = 'timeline')}>{t.tabTimeline}</button>
		</div>

		<div class="body">
			{#if tab === 'overview'}
				{#if toLook.length && !only}
					<section class="flagged">
						<h3>{t.flagged(toLook.length)}</h3>
						{#each toLook as item (item.id)}{@render row(item, true)}{/each}
					</section>
				{:else if !only}
					<p class="note small">{t.nothingFlagged}</p>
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
			{:else}
				<div class="filters">
					<button type="button" class="chip" aria-pressed={unseen && !only} disabled={!!only} onclick={() => (unseen = !unseen)}>{t.onlyUnseen}</button>
					{#if only}<button type="button" class="chip" aria-pressed="true" onclick={() => (only = null)}>{authorName(only)} ✕</button>{/if}
				</div>
				{#each groups as group (group.since)}
					<h3 class="request-head">{group.since === ANSWER ? t.answerHead : group.since ? t.requestHead(group.since) : t.orderHead}</h3>
					{#each group.items as item (item.id)}{@render row(item, true)}{/each}
				{:else}
					<p class="note small">{t.emptyFilter}</p>
				{/each}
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

				{#each detail?.findings ?? [] as finding, i (i)}
					{@const rule = t.rules[finding.rule]}
					<div class="finding {finding.level}">
						<h4>{rule?.name ?? finding.rule}</h4>
						<p>{rule?.why ?? ''}</p>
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
					<pre class:reveal bind:this={text}>{#each stretches(detail.text, detail.findings) as part, i (i)}{#if part.invisible}<span class="inv" data-finding={part.finding ? detail.findings.indexOf(part.finding) : undefined} title={t.spells}>{part.text}</span>{:else if part.finding}<mark class={part.finding.level} data-finding={detail.findings.indexOf(part.finding)}>{part.text}</mark>{:else}{part.text}{/if}{/each}</pre>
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
	.body { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 8px 24px; }
	.flagged { margin: 8px 2px; padding: 8px 4px 4px; border: 1px solid var(--line); border-radius: 10px; }
	.flagged h3 { padding: 0 8px 4px; }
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
	/* Hidden by default as on any screen; shown, they are set apart from the text they sit in. */
	pre .inv { display: none; }
	pre.reveal .inv { display: inline; padding: 0 3px; border-radius: 3px; font-weight: 600; background: #ff6b6b; color: #14161b; }
	.detail-foot { display: flex; gap: 8px; padding: 10px 18px; border-top: 1px solid var(--line); }
	.secondary { all: unset; cursor: pointer; font-size: 13px; padding: 6px 12px; border: 1px solid var(--line-strong); border-radius: 8px; }
	.secondary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	@media (hover: hover) {
		.secondary:hover { background: var(--hover); }
	}
	@media (prefers-reduced-motion: reduce) {
		.bar button { transition: none; }
	}
</style>
