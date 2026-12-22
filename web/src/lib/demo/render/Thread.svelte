<script lang="ts">
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import LoadingDots from '../ui/LoadingDots.svelte';
	import { rise } from '../ui/motion.ts';
	import type { Snippet } from 'svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import Icon from '../ui/Icon.svelte';
	import Thought from '../cards/Thought.svelte';
	import ToolRow from '../cards/ToolRow.svelte';
	import PermissionCard from '../cards/PermissionCard.svelte';
	import { orderedOptions } from '../chat/permissions.ts';
	import PlanCard from '../cards/PlanCard.svelte';
	import FormCard from '../cards/FormCard.svelte';
	import WidgetFrame from './WidgetFrame.svelte';
	import DeviceCard from '../cards/DeviceCard.svelte';
	import VoiceBubble from '../voice/VoiceBubble.svelte';
	import UpdateCard from '../cards/UpdateCard.svelte';
	import GraphCard from './GraphCard.svelte';
	import ChartCard from './ChartCard.svelte';
	import RichText from './RichText.svelte';
	import ImageViewer from '../files/ImageViewer.svelte';
	import AttachmentPreview from '../ui/AttachmentPreview.svelte';
	import { atLeast } from '../chat/util.ts';
	import { RELOADED } from '../chat/keeping.svelte.ts';
	import type { SentAttachment } from '../chat/types.ts';
	import {
		attachmentBadgeLabel,
		attachmentPreviewKind,
		base64ToBytes,
		bytesToBase64,
		formatSize,
		inferAttachmentMime,
		isExtractableDocument,
		lineCount,
		MAX_BINARY_BYTES,
		officeDocumentKind,
		safeBlobMime
	} from '../files/files.ts';
	import FileCard from '../files/FileCard.svelte';
	import FileViewer from '../files/FileViewer.svelte';
	import Seam from '../context/ContextSeam.svelte';
	import Started from '../context/ContextStarted.svelte';
	import type { ContextSeam, PlacedSeams, SubagentBrief } from '../../../../../clients/ts/context.ts';

	let {
		chat,
		starting,
		checkNotice,
		onreuse,
		seams = null,
		onseam,
		started = null,
		onsubagent
	}: {
		chat: Chat;
		starting: boolean;
		checkNotice: Snippet;
		onreuse?: (text: string) => void;
		/** Where the model was given something this chat does not show, by the person's messages. */
		seams?: PlacedSeams | null;
		onseam?: (seam: ContextSeam) => void;
		/** The subagents the conversation started, by the tool call that started each: what one
		 * was given is in no seam, so the call says it. */
		started?: Map<string, SubagentBrief> | null;
		onsubagent?: (one: SubagentBrief) => void;
	} = $props();
	// Each of the person's messages by its place among them: what seams are placed by.
	const userPlace = $derived(new Map(chat.items.filter((item) => item.kind === 'user').map((item, at) => [item.id, at])));
	let scroller: HTMLElement | undefined = $state();
	let content: HTMLElement | undefined = $state();
	let atBottom = $state(true);
	let copiedId = $state(0);
	let openGroups = $state<Record<number, boolean>>({});
	let outlineOpen = $state(false);
	let turnFilter = $state('');
	let highlightedUserId = $state(0);
	let activeTurnCursor = $state(-1);
	let flashTimer: ReturnType<typeof setTimeout> | undefined;
	const t = $derived(ui($lang).thread);
	/** Long messages of the person's, opened past their first lines. */
	let openUsers = $state<Record<number, boolean>>({});
	const isLong = (text: string) => text.length > 480 || text.split('\n').length > 8;
	/** A narrow screen: the turns pill would sit on the text, so it shows only while scrolling. */
	let narrow = $state(typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches);
	let scrolling = $state(false);
	let scrollTimer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		const query = window.matchMedia('(max-width: 640px)');
		const update = () => (narrow = query.matches);
		query.addEventListener('change', update);
		return () => query.removeEventListener('change', update);
	});
	const turnNavShown = $derived(!narrow || outlineOpen || (scrolling && !atBottom));

	const userTurns = $derived.by(() => {
		const out: { id: number; index: number; label: string }[] = [];
		for (const item of chat.items) {
			if (item.kind !== 'user') continue;
			const text = item.text?.trim() || (item.audio ? t.turnsVoice : item.attachments?.length ? t.turnsAttachment(item.attachments.length) : '');
			if (!text) continue;
			out.push({ id: item.id, index: out.length + 1, label: text.replace(/\s+/g, ' ') });
		}
		return out;
	});

	const filteredTurns = $derived.by(() => {
		const q = turnFilter.trim().toLowerCase();
		if (!q) return userTurns;
		return userTurns.filter((u) => u.label.toLowerCase().includes(q));
	});

	function jumpToTurn(id: number, idx?: number) {
		outlineOpen = false;
		const el = scroller?.querySelector<HTMLElement>(`[data-user-id="${id}"]`);
		if (!el) return;
		el.scrollIntoView({ behavior: 'smooth', block: 'center' });
		highlightedUserId = id;
		if (idx !== undefined) activeTurnCursor = idx;
		if (flashTimer) clearTimeout(flashTimer);
		flashTimer = setTimeout(() => {
			if (highlightedUserId === id) highlightedUserId = 0;
		}, 1400);
	}

	type ToolItem = Extract<(typeof chat.items)[number], { kind: 'tool' }>;
	type DisplayRow =
		| { kind: 'item'; item: (typeof chat.items)[number]; idx: number }
		| { kind: 'tool-group'; id: number; tools: ToolItem[] };

	const displayRows = $derived.by((): DisplayRow[] => {
		const list = chat.items;
		const out: DisplayRow[] = [];
		// A request left open by a reload, asked again live: only the live card shows.
		const live = new Set<string>();
		for (const it of list) if (it.kind === 'permission' && it.callId && !isReloaded(it.answer)) live.add(it.callId);
		for (let idx = 0; idx < list.length; idx++) {
			const it = list[idx];
			if (it.kind === 'permission' && it.callId && isReloaded(it.answer) && live.has(it.callId)) continue;
			if (it.kind === 'tool' && it.status === 'completed') {
				let end = idx + 1;
				while (end < list.length && list[end].kind === 'tool' && (list[end] as ToolItem).status === 'completed') {
					end++;
				}
				if (end - idx >= 4) {
					out.push({ kind: 'tool-group', id: it.id, tools: list.slice(idx, end) as ToolItem[] });
					idx = end - 1;
					continue;
				}
			}
			out.push({ kind: 'item', item: it, idx });
		}
		return out;
	});
	/** New messages rise into place; a conversation opened (many rows at once, or another conversation) just is
	 * there. Read when a row's entrance starts, after this has looked at the change. */
	const seen: { rows: number; in?: string; quiet: boolean } = { rows: 0, quiet: true };
	$effect.pre(() => {
		const n = displayRows.length;
		const conversation = chat.conversation;
		// A new chat getting its id with its first message is not another conversation.
		seen.quiet = (!!seen.in && conversation !== seen.in) || n - seen.rows > 3;
		seen.rows = n;
		seen.in = conversation;
	});
	function isReloaded(answer: string | undefined) {
		return answer === RELOADED || answer === 'No answer (the page was reloaded)';
	}
	async function copyMessage(id: number, text: string) {
		try {
			await navigator.clipboard.writeText(text);
			copiedId = id;
			setTimeout(() => { if (copiedId === id) copiedId = 0; }, 1500);
		} catch {
			chat.notice(t.clipboardUnavailable, 'info');
		}
	}
	const placed = $derived(chat.placedFigures);
	/** An image of the conversation, open full screen. */
	let viewing = $state<{ src: string; alt: string } | null>(null);
	/** A sent non-image attachment (PDF, text, audio, video, binary), open in preview modal. */
	let previewAtt = $state<{ att: SentAttachment; loading: boolean; error: string } | null>(null);
	function openImage(event: MouseEvent) {
		const img = (event.target as HTMLElement).closest?.('img');
		if (!img || img.closest('.graph, .diagram, .chart, .widget')) return;
		event.preventDefault();
		viewing = { src: img.currentSrc || img.src, alt: img.alt };
	}

	async function openSentAttachment(a: SentAttachment) {
		if (a.text !== undefined || a.url) {
			previewAtt = { att: a, loading: false, error: '' };
			return;
		}
		if (!a.path || !chat.conn || chat.status !== 'online') {
			previewAtt = { att: a, loading: false, error: '' };
			return;
		}
		previewAtt = { att: a, loading: true, error: '' };
		try {
			if (atLeast(chat.info?.version, '0.9.0')) {
				const head = await chat.conn.request<{ path: string; name: string; mime: string; size: number }>('_webacp/file/read', {
					path: a.path,
					offset: 0,
					length: 0
				});
				if (head.size > MAX_BINARY_BYTES) {
					if (previewAtt?.att === a) previewAtt = { att: a, loading: false, error: '' };
					return;
				}
				const PART = 1 << 20;
				const parts: Uint8Array<ArrayBuffer>[] = [];
				for (let offset = 0; offset < head.size; ) {
					const part = await chat.conn.request<{ base64?: string }>('_webacp/file/read', { path: a.path, offset, length: PART });
					const bytes = base64ToBytes(part.base64 ?? '');
					if (!bytes.length) break;
					parts.push(bytes);
					offset += bytes.length;
				}
				const mime = head.mime || a.mime || '';
				a.mime = mime;
				a.size = head.size ?? a.size;
				if (attachmentPreviewKind(mime, a.name) === 'text' || /^text\/|application\/json/i.test(mime)) {
					const merged = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
					let at = 0;
					for (const p of parts) { merged.set(p, at); at += p.length; }
					a.text = new TextDecoder().decode(merged);
				} else {
					a.url = URL.createObjectURL(new Blob(parts, { type: safeBlobMime(mime, a.name) }));
				}
			} else {
				const res = await chat.conn.request<{ mime?: string; size?: number; text?: string; base64?: string }>('_webacp/file/read', { path: a.path });
				const mime = res.mime || a.mime || '';
				a.mime = mime;
				a.size = res.size ?? a.size;
				if (typeof res.text === 'string') {
					a.text = res.text;
				} else if (typeof res.base64 === 'string') {
					a.url = URL.createObjectURL(new Blob([base64ToBytes(res.base64)], { type: safeBlobMime(mime, a.name) }));
				}
			}
			if (previewAtt?.att === a) previewAtt = { att: a, loading: false, error: '' };
		} catch (e) {
			if (previewAtt?.att === a) {
				previewAtt = { att: a, loading: false, error: e instanceof Error ? e.message : String(e) };
			}
		}
	}

	async function uploadDeviceFile(file: File) {
		if (!chat.conn || file.size > MAX_BINARY_BYTES) return null;
		try {
			const base64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
			return await chat.conn.request<{ path: string; mime: string; size: number }>('_webacp/file/upload', {
				name: file.name,
				mime: inferAttachmentMime(file.name, file.type),
				base64
			});
		} catch {
			return null;
		}
	}

	// Stay at the bottom while the agent writes, unless the reader scrolled up.
	$effect(() => {
		if (!content || !scroller) return;
		// Follow content size, including images and diagrams that finish loading later.
		const observer = new ResizeObserver(() => {
			if (atBottom && scroller) scroller.scrollTop = scroller.scrollHeight;
		});
		observer.observe(content);
		return () => observer.disconnect();
	});
	// A new message, or another conversation (a notification click), brings
	// its latest into view.
	let lastSeen = '';
	$effect(() => {
		const last = chat.items.findLast((i) => i.kind === 'user');
		const key = `${chat.conversation}:${last?.id ?? 0}`;
		if (key === lastSeen) return;
		lastSeen = key;
		if (last || chat.conversation) {
			atBottom = true;
			queueMicrotask(() => scroller && (scroller.scrollTop = scroller.scrollHeight));
		}
	});
	function onScroll() {
		if (!scroller) return;
		atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
		scrolling = true;
		if (scrollTimer) clearTimeout(scrollTimer);
		scrollTimer = setTimeout(() => (scrolling = false), 1800);
	}
	function toBottom() {
		scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
	}

	// 1–9 answer the waiting permission request (when not typing); Alt+1–9 also works while typing.
	// Alt+ArrowUp / Alt+ArrowDown jump between earlier user prompts in the thread.
	function onKey(event: KeyboardEvent) {
		if (outlineOpen && event.key === 'Escape') {
			event.preventDefault();
			outlineOpen = false;
			return;
		}
		if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
			if (userTurns.length < 2 || document.querySelector('[aria-modal="true"], dialog[open]')) return;
			event.preventDefault();
			const dir = event.key === 'ArrowUp' ? -1 : 1;
			const cur = activeTurnCursor >= 0 && activeTurnCursor < userTurns.length ? activeTurnCursor : userTurns.length - 1;
			const next = Math.max(0, Math.min(userTurns.length - 1, cur + dir));
			jumpToTurn(userTurns[next].id, next);
			return;
		}
		if (event.defaultPrevented || event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.shiftKey) return;
		if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
		const waiting = chat.waitingPermissions[0];
		if (!waiting || !(event.target instanceof HTMLElement)) return;
		if (event.altKey) {
			const m = /^Digit([1-9])$/.exec(event.code);
			if (!m) return;
			const n = Number(m[1]);
			const options = orderedOptions(waiting.options);
			if (n <= options.length) {
				event.preventDefault();
				chat.answer(waiting, options[n - 1].optionId);
			}
			return;
		}
		if (!/^[1-9]$/.test(event.key)) return;
		const target = event.target;
		const typing = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement ||
			target instanceof HTMLSelectElement || target.isContentEditable;
		const n = Number(event.key);
		const options = orderedOptions(waiting.options);
		if (!typing && n >= 1 && n <= options.length) {
			event.preventDefault();
			chat.answer(waiting, options[n - 1].optionId);
		}
	}
</script>

<svelte:window onkeydown={onKey} />
<div class="scroller" bind:this={scroller} onscroll={onScroll}>
	{#if userTurns.length >= 2}
		<div class="turn-nav-host" class:hidden={!turnNavShown}>
			<div class="turn-nav-wrap">
				<button
					type="button"
					class="turn-pill"
					aria-expanded={outlineOpen}
					aria-label={t.turnsTitle}
					title={t.turnsTitle}
					onclick={() => {
						outlineOpen = !outlineOpen;
						if (outlineOpen) turnFilter = '';
					}}
				>
					<Icon name="list" size={13} />
					<span>{t.turnsCount(userTurns.length)}</span>
					<Icon name={outlineOpen ? 'chevron-down' : 'chevron-right'} size={12} />
				</button>
				{#if outlineOpen}
					<div class="turn-pop" role="region" aria-label={t.turnsTitle}>
						{#if userTurns.length >= 5}
							<input type="search" class="turn-search" bind:value={turnFilter} placeholder={t.turnsFilter} aria-label={t.turnsFilter} />
						{/if}
						<div class="turn-list">
							{#each filteredTurns as u (u.id)}
								<button
									type="button"
									class="turn-item"
									class:active={highlightedUserId === u.id}
									onclick={() => jumpToTurn(u.id, u.index - 1)}
								>
									<span class="turn-idx">#{u.index}</span>
									<span class="turn-txt demo-truncate">{u.label}</span>
								</button>
							{:else}
								<div class="turn-empty">{t.turnsEmpty}</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		</div>
	{/if}
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	<div class="thread" bind:this={content} onclick={openImage}>
		{@render checkNotice()}
		{#each displayRows as row (row.kind === 'tool-group' ? `tg-${row.id}` : row.item.id)}
			{#if row.kind === 'tool-group'}
				{@const expanded = !!openGroups[row.id]}
				<div class="tool-group">
					<button
						type="button"
						class="tg-head"
						aria-expanded={expanded}
						onclick={() => (openGroups[row.id] = !expanded)}
					>
						<Icon name="list" size={14} />
						<span class="tg-title demo-truncate">{t.toolGroupSummary(row.tools.length, row.tools.at(-1)!.title)}</span>
						<span class="tg-act">{expanded ? t.collapseTools : t.expandTools}</span>
						<Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
					</button>
					{#if expanded}
						<div class="tg-body">
							{#each row.tools as toolItem (toolItem.id)}
								<ToolRow tool={toolItem} />
							{/each}
						</div>
					{/if}
				</div>
				<!-- Under the group whether it is open or not: a folded call still started what it started. -->
				{#if started && onsubagent}
					{#each row.tools as toolItem (toolItem.id)}
						{@const one = started.get(toolItem.callId)}
						{#if one?.requests}<Started {one} still={seen.quiet} onopen={onsubagent} />{/if}
					{/each}
				{/if}
			{:else}
			{@const item = row.item}
			{@const i = row.idx}
			{#if item.kind === 'user'}
				{@const place = userPlace.get(item.id) ?? -1}
				{#if seams?.start && onseam && place === seams.startAt}
					<Seam seam={seams.start} agentName={chat.agentName} later={place > 0} still={seen.quiet} onopen={onseam} />
				{/if}
				<div class="user" data-user-id={item.id} class:flash={highlightedUserId === item.id} in:rise|global={{ on: !seen.quiet }}>
					{#if item.attachments?.length}
						<div class="attached">
							{#each item.attachments as a, i (i)}
								{#if a.src}<img src={a.src} alt={a.name} />
								{:else if a.pasted}
									<details class="pasted">
										<summary><Icon name="pasted" size={14} /><span class="demo-truncate">{a.name}</span><small>{ui($lang).composer.pastedLines(lineCount(a.pasted))}</small></summary>
										<pre>{a.pasted}</pre>
									</details>
								{:else}
									{@const ct = ui($lang).composer}
									{@const pKind = attachmentPreviewKind(a.mime ?? '', a.name, a.kind === 'text' || a.text !== undefined)}
									{@const oKind = officeDocumentKind(a.mime ?? '', a.name)}
									{@const bKind = oKind ?? pKind}
									{@const bLabel = attachmentBadgeLabel(a.mime ?? '', a.name, a.kind === 'text' || a.text !== undefined)}
									{@const pLabel = oKind === 'word' ? ct.wordKind : oKind === 'sheet' ? ct.sheetKind : oKind === 'slides' ? ct.slidesKind : pKind === 'pdf' ? ct.pdfKind : pKind === 'audio' ? ct.audioKind : pKind === 'video' ? ct.videoKind : pKind === 'text' ? ct.textKind : ct.fileKind}
									<button
										type="button"
										class="file clickable doc-card"
										onclick={() => void openSentAttachment(a)}
										title="{ct.viewItem(a.name)} · {ct.clickToPreview}"
									>
										<span class="doc-badge" data-kind={bKind}>
											{#if bLabel === 'PDF' || bLabel === 'DOC' || bLabel === 'XLS' || bLabel === 'PPT'}
												<span class="doc-ext">{bLabel}</span>
											{:else}
												<Icon name={pKind === 'text' ? 'text' : pKind === 'audio' ? 'voice' : 'file'} size={15} />
											{/if}
										</span>
										<span class="doc-meta">
											<span class="doc-name demo-truncate">{a.name}</span>
											<span class="doc-sub">{a.size ? `${pLabel} · ${formatSize(a.size)}` : pLabel}</span>
										</span>
										<span class="doc-eye" aria-hidden="true"><Icon name="eye" size={14} /></span>
									</button>
								{/if}
							{/each}
						</div>
					{/if}
					{#if item.audio}<VoiceBubble url={item.audio.url} seconds={item.audio.seconds} />{/if}
					{#if item.text}
						{@const long = isLong(item.text)}
						<div class="bubble" class:clamped={long && !openUsers[item.id]}>{item.text}</div>
						{#if long}
							<button type="button" class="more" aria-expanded={!!openUsers[item.id]} onclick={() => (openUsers[item.id] = !openUsers[item.id])}>{openUsers[item.id] ? t.showLess : t.showMore}</button>
						{/if}
					{/if}
					{#if item.segments && item.segments.some((s) => !s.main)}
						<div class="speaker-segments" aria-label={t.otherVoicesLabel} title={t.otherVoicesTitle}><span class="ignored">{t.otherVoicesText}</span></div>
					{/if}
					{#if item.text}
						<div class="user-actions">
							{#if copiedId === item.id}<span class="copied-note" role="status">{t.copiedNote}</span>{/if}
							<button class="demo-action" onclick={() => copyMessage(item.id, item.text)} aria-label={t.copyUser} title={t.copyUser}><Icon name={copiedId === item.id ? 'check' : 'copy'} size={14} /></button>
							{#if onreuse}
								<button class="demo-action" onclick={() => onreuse(item.text)} aria-label={t.reuseUser} title={t.reuseUser}><Icon name="pencil" size={14} /></button>
							{/if}
						</div>
					{/if}
				</div>
				{#if onseam}
					{#each seams?.under.get(place) ?? [] as seam (seam.turn)}
						<Seam {seam} agentName={chat.agentName} still={seen.quiet} onopen={onseam} />
					{/each}
				{/if}
			{:else if item.kind === 'agent'}
				<div class="agent" in:rise|global={{ on: !seen.quiet }}>
					<RichText text={item.text} {chat} />
					<!-- Once per reply: after its last piece (the next item is the person's). -->
					{#if chat.items[i + 1] ? chat.items[i + 1].kind === 'user' : !chat.busy && !chat.cut}
					<div class="msg-actions">
						<button class="demo-action" onclick={() => copyMessage(item.id, item.text)} aria-label={t.copyReply} title={t.copyTitle}><Icon name={copiedId === item.id ? 'check' : 'copy'} size={15} /></button>
						<button class="demo-action" class:on={chat.speakingId === item.id} onclick={() => chat.readAloud(item)} aria-label={chat.speakingId === item.id ? t.stopReading : t.readAloud} title={chat.speakingId === item.id ? t.stopReading : t.readAloud}><Icon name={chat.speakingId === item.id ? 'stop' : 'speaker'} size={15} /></button>
						{#if copiedId === item.id}<span class="copied-note" role="status">{t.copiedNote}</span>{/if}
					</div>
					{/if}
				</div>
			{:else if item.kind === 'thought'}
				<Thought text={item.text} started={item.started} ended={item.ended} />
			{:else if item.kind === 'tool'}
				{@const one = onsubagent ? started?.get(item.callId) : undefined}
				<ToolRow tool={item} />
				{#if one?.requests && onsubagent}<Started {one} still={seen.quiet} onopen={onsubagent} />{/if}
			{:else if item.kind === 'permission'}
				<div in:rise|global={{ on: !seen.quiet }}><PermissionCard {item} agent={chat.agentName || 'Agent'} away={!!chat.lost || chat.reconnecting} onanswer={(id) => chat.answer(item, id)} /></div>
			{:else if item.kind === 'plan'}
				<PlanCard entries={item.entries} />
			{:else if item.kind === 'notice'}
				<div class="notice {item.tone}">{item.text}</div>
			{:else if item.kind === 'form'}
				<FormCard spec={item.spec} answered={item.values} agent={chat.agentName || 'Agent'} onanswer={(v) => chat.answerForm(item, v)} />
			{:else if item.kind === 'widget' && item.figure && placed.has(item.figure)}
				<!-- placed in the agent's message -->
			{:else if item.kind === 'widget'}
				<WidgetFrame title={item.title} html={item.html} onreply={(text) => chat.sendFromWidget(item.title, text)} onapi={(req) => chat.callAppApi(req.path, req)} />
			{:else if item.kind === 'device'}
				<DeviceCard request={item.request} outcome={item.outcome} agent={chat.agentName || 'Agent'} uploadFile={uploadDeviceFile} onfinish={(o, r) => chat.finishDevice(item, o, r)} />
			{:else if item.kind === 'graph' && !(item.figure && placed.has(item.figure))}
				<GraphCard spec={item.spec} />
			{:else if item.kind === 'chart' && !(item.figure && placed.has(item.figure))}
				<ChartCard spec={item.spec} />
			{:else if item.kind === 'update'}
				<UpdateCard {chat} device={item.device} version={item.version} why={item.why} />
			{:else if item.kind === 'image'}
				<div class={item.from}><img class="shot" src={item.src} alt="" /></div>
			{:else if item.kind === 'file'}
				<FileCard name={item.name} mime={item.mime} size={item.size} text={item.text} link={item.link} />
			{:else if item.kind === 'viewer'}
				<FileViewer link={item.link} mime={item.mime} />
			{/if}
			{/if}
		{/each}
		{#if onseam && !chat.busy}
			{#each seams?.loose ?? [] as seam (seam.turn)}
				<Seam {seam} agentName={chat.agentName} still={seen.quiet} onopen={onseam} />
			{/each}
		{/if}
		{#if chat.updating}<div class="working"><LoadingDots /> {t.updatingWebacp(chat.info?.name ?? '')}</div>{/if}
		{#if chat.cut || chat.lost}{#if chat.cut && !chat.waitingPermissions.length}<div class="working"><LoadingDots /> {ui($lang).header.reconnecting}</div>{/if}
		{:else if starting}<div class="working"><LoadingDots /> {t.startingAgent(chat.agent?.name ?? 'Agent')}</div>
		{:else if chat.busy && !chat.waitingPermissions.length}<div class="working"><LoadingDots /></div>{/if}
	</div>
	<!-- Held at the scroller's foot, just above the message box whatever its height. -->
	{#if !atBottom}
		<div class="bottom-host">
			<button class="to-bottom" class:streaming={chat.busy} onclick={toBottom} aria-label={t.jumpLatest}>
				{#if chat.busy}<span class="sb-dot" aria-hidden="true"></span><span class="sb-label">{t.streamingBelow}</span>{/if}
				<Icon name="arrow-down" size={16} />
			</button>
		</div>
	{/if}
</div>
{#if viewing}<ImageViewer src={viewing.src} alt={viewing.alt} onclose={() => (viewing = null)} />{/if}
{#if previewAtt}
	<AttachmentPreview
		name={previewAtt.att.name}
		mime={previewAtt.att.mime}
		size={previewAtt.att.size}
		text={previewAtt.att.text}
		url={previewAtt.att.url}
		loading={previewAtt.loading}
		error={previewAtt.error}
		extract={chat.status === 'online' && isExtractableDocument(previewAtt.att.mime ?? '', previewAtt.att.name) && previewAtt.att.path
			? (opts) => chat.extractDocument({ path: previewAtt!.att.path, ...(opts ?? {}) })
			: undefined}
		onclose={() => (previewAtt = null)}
	/>
{/if}

<style>
	.scroller {
		flex: 1;
		overflow-y: auto;
		padding: 0 20px;
	}
	.thread {
		max-width: 760px;
		margin: 0 auto;
		padding: 20px 0 36px;
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.user {
		display: flex;
		flex-direction: column;
		align-items: flex-end;
		gap: 6px;
		margin-top: 10px;
	}
	.user:first-child {
		margin-top: 0;
	}
	.user.flash .bubble {
		box-shadow: 0 0 0 2px var(--accent);
		transition: box-shadow 0.25s ease;
	}
	.turn-nav-host {
		position: sticky;
		top: 10px;
		z-index: 4;
		display: flex;
		justify-content: flex-end;
		height: 0;
		overflow: visible;
		pointer-events: none;
	}
	.turn-nav-wrap {
		position: relative;
		pointer-events: auto;
		transition: opacity 180ms ease;
	}
	.turn-nav-host.hidden .turn-nav-wrap {
		opacity: 0;
		pointer-events: none;
	}
	.turn-pill {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 4px 9px;
		border-radius: 999px;
		border: 1px solid var(--line);
		background: color-mix(in srgb, var(--bg) 90%, transparent);
		backdrop-filter: blur(8px);
		-webkit-backdrop-filter: blur(8px);
		color: var(--muted);
		font-size: 12px;
		font-weight: 500;
		box-shadow: var(--shadow);
	}
	.turn-pill:hover {
		color: var(--text);
		border-color: var(--line-strong);
	}
	.turn-pop {
		position: absolute;
		top: calc(100% + 6px);
		right: 0;
		width: min(300px, calc(100vw - 44px));
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--card);
		box-shadow: var(--shadow-lg);
		padding: 6px;
		display: grid;
		gap: 6px;
	}
	.turn-search {
		width: 100%;
		box-sizing: border-box;
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 5px 8px;
		font-size: 12.5px;
		background: var(--bg);
		color: var(--text);
	}
	.turn-list {
		max-height: 260px;
		overflow-y: auto;
		display: grid;
		gap: 2px;
	}
	.turn-item {
		all: unset;
		box-sizing: border-box;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 8px;
		border-radius: 6px;
		cursor: pointer;
		font-size: 12.5px;
		color: var(--text);
	}
	.turn-item:hover,
	.turn-item.active {
		background: var(--hover);
	}
	.turn-idx {
		font-family: var(--mono);
		font-size: 11px;
		color: var(--accent);
		flex: none;
	}
	.turn-txt {
		flex: 1;
		min-width: 0;
	}
	.turn-empty {
		padding: 10px 8px;
		font-size: 12.5px;
		color: var(--muted);
		text-align: center;
	}
	.attached {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 6px;
		max-width: 75%;
	}
	.attached img {
		max-height: 180px;
		max-width: 260px;
		border-radius: 14px;
		border: 1px solid var(--line);
		object-fit: cover;
	}
	.pasted {
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--bg);
		max-width: 100%;
	}
	.pasted summary {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		cursor: pointer;
		font-size: 13px;
		list-style: none;
	}
	.pasted summary span {
		font-weight: 550;
		max-width: 280px;
	}
	.pasted summary small {
		color: var(--muted);
		white-space: nowrap;
	}
	.pasted pre {
		margin: 0;
		padding: 10px 12px;
		border-top: 1px solid var(--line);
		max-height: 320px;
		max-width: 560px;
		overflow: auto;
		font-family: var(--mono);
		font-size: 12px;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.attached .file.doc-card {
		display: inline-flex;
		align-items: center;
		gap: 10px;
		max-width: min(320px, 100%);
		padding: 7px 11px 7px 8px;
		border: 1px solid var(--line);
		border-radius: 13px;
		background: var(--card);
		color: var(--text);
		font-family: inherit;
		text-align: left;
		box-shadow: var(--shadow);
		transition: border-color 140ms ease, background-color 140ms ease, transform 140ms ease;
	}
	.attached .file.doc-card:hover {
		border-color: color-mix(in srgb, var(--accent) 55%, var(--line));
		background: var(--panel);
	}
	.attached .file.doc-card:active {
		transform: translateY(0.5px);
	}
	.doc-badge {
		display: grid;
		place-items: center;
		flex: none;
		width: 34px;
		height: 34px;
		border-radius: 9px;
		background: var(--hover);
		color: var(--muted);
	}
	.doc-badge[data-kind='pdf'] {
		background: color-mix(in srgb, #dc2626 13%, var(--card));
		color: #dc2626;
		border: 1px solid color-mix(in srgb, #dc2626 26%, transparent);
	}
	.doc-badge[data-kind='word'] {
		background: color-mix(in srgb, #2563eb 13%, var(--card));
		color: #2563eb;
		border: 1px solid color-mix(in srgb, #2563eb 26%, transparent);
	}
	.doc-badge[data-kind='sheet'] {
		background: color-mix(in srgb, #059669 13%, var(--card));
		color: #059669;
		border: 1px solid color-mix(in srgb, #059669 26%, transparent);
	}
	.doc-badge[data-kind='slides'] {
		background: color-mix(in srgb, #d97706 13%, var(--card));
		color: #d97706;
		border: 1px solid color-mix(in srgb, #d97706 26%, transparent);
	}
	.doc-badge[data-kind='text'] {
		background: color-mix(in srgb, var(--accent) 12%, var(--card));
		color: var(--accent);
	}
	.doc-badge[data-kind='audio'] {
		background: color-mix(in srgb, #7c3aed 12%, var(--card));
		color: #7c3aed;
	}
	.doc-badge[data-kind='video'] {
		background: color-mix(in srgb, #0d9488 12%, var(--card));
		color: #0d9488;
	}
	.doc-ext {
		font-size: 10px;
		font-weight: 750;
		letter-spacing: 0.03em;
	}
	.doc-meta {
		display: grid;
		gap: 1px;
		min-width: 0;
		flex: 1;
	}
	.doc-name {
		font-size: 13px;
		font-weight: 560;
		line-height: 1.3;
	}
	.doc-sub {
		font-size: 11px;
		color: var(--muted);
		line-height: 1.2;
	}
	.doc-eye {
		display: grid;
		place-items: center;
		flex: none;
		color: var(--muted);
		opacity: 0.65;
		transition: opacity 140ms ease, color 140ms ease;
	}
	.attached .file.doc-card:hover .doc-eye {
		opacity: 1;
		color: var(--accent);
	}
	.speaker-segments {
		display: grid;
		gap: 4px;
		max-width: 85%;
		margin-top: 6px;
		font-size: 12.5px;
	}
	.speaker-segments .ignored {
		color: var(--muted);
	}
	.bubble {
		max-width: 75%;
		background: var(--bubble);
		padding: 10px 16px;
		border-radius: 20px;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		line-height: 1.6;
		font-size: 15.5px;
	}
	/* Eight lines and a fade (a line clamp let part of a ninth show in the bubble's padding). */
	.bubble.clamped {
		max-height: calc(1.6em * 8 + 20px);
		overflow: hidden;
		mask-image: linear-gradient(to bottom, #000 calc(100% - 3.2em), transparent calc(100% - 4px));
		-webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 3.2em), transparent calc(100% - 4px));
	}
	.more {
		all: unset;
		cursor: pointer;
		font-size: 13px;
		font-weight: 500;
		color: var(--accent);
		padding: 2px 6px;
		border-radius: 6px;
	}
	.more:focus-visible {
		outline: 2px solid var(--accent);
	}
	.copied-note {
		align-self: center;
		font-size: 12.5px;
		color: var(--muted);
		padding: 0 4px;
		animation: note-in 140ms ease-out;
	}
	@keyframes note-in {
		from {
			opacity: 0;
			transform: translateY(2px);
		}
	}
	.agent {
		font-size: 15.5px;
	}
	.msg-actions {
		display: flex;
		gap: 2px;
		margin-top: 6px;
		opacity: 0;
		transition: opacity 0.15s;
	}
	.user-actions {
		display: flex;
		gap: 2px;
		opacity: 0;
		transition: opacity 0.15s;
	}
	.user:hover .user-actions,
	.user:focus-within .user-actions,
	.agent:hover .msg-actions,
	.agent:last-child .msg-actions,
	.msg-actions:has(.on) {
		opacity: 1;
	}
	@media (hover: none) {
		.msg-actions,
		.user-actions {
			opacity: 1;
		}
	}
	/* Fingers: each action a whole 44px square; the icons stay where they were. */
	@media (hover: none) and (pointer: coarse) {
		.msg-actions,
		.user-actions {
			gap: 0;
			margin-top: 0;
		}
		.msg-actions {
			margin-left: -12px;
		}
		.user-actions {
			margin: -6px -12px -6px 0;
		}
		.msg-actions .demo-action,
		.user-actions .demo-action {
			min-width: 44px;
			min-height: 44px;
			padding: 0;
			display: grid;
			place-items: center;
			box-sizing: border-box;
		}
		.more {
			padding: 12px 8px;
			margin: -8px 0;
		}
	}
	.msg-actions button.on:not(:hover) {
		color: var(--accent);
	}
	.placed {
		margin: 18px 0;
	}
	.thread :global(img:not(.graph img):not(.diagram img)) {
		cursor: zoom-in;
	}
	.shot {
		max-width: min(100%, 420px);
		border-radius: 12px;
		border: 1px solid var(--line);
	}
	.user:has(.shot) {
		display: flex;
		justify-content: flex-end;
	}
	.notice {
		font-size: 13.5px;
		color: var(--muted);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.notice.error {
		color: var(--bad);
		background: color-mix(in srgb, var(--bad) 7%, transparent);
		border-radius: 10px;
		padding: 10px 14px;
	}
	.working {
		display: flex;
		align-items: center;
		gap: 10px;
		color: var(--muted);
		font-size: 13.5px;
		min-height: 24px;
	}
	.bottom-host {
		position: sticky;
		bottom: 14px;
		height: 0;
		display: flex;
		justify-content: center;
		pointer-events: none;
		z-index: 4;
	}
	.to-bottom {
		pointer-events: auto;
		transform: translateY(-100%);
		min-width: 36px;
		height: 36px;
		border-radius: 999px;
		padding: 0;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		background: color-mix(in srgb, var(--bg) 88%, transparent);
		backdrop-filter: blur(8px);
		-webkit-backdrop-filter: blur(8px);
		color: var(--text);
		border: 1px solid var(--line);
		box-shadow: var(--shadow);
		cursor: pointer;
	}
	.to-bottom.streaming {
		padding: 0 12px;
		font-size: 12.5px;
		font-weight: 500;
		border-color: var(--accent-line);
	}
	.sb-dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--accent);
		animation: pulse 1.1s ease-in-out infinite;
	}
	@keyframes pulse {
		50% {
			opacity: 0.35;
		}
	}
	.tool-group {
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--panel);
		overflow: hidden;
	}
	.tg-head {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		font-size: 13px;
		color: var(--muted);
		cursor: pointer;
	}
	.tg-head:hover {
		background: var(--hover);
		color: var(--text);
	}
	.tg-title {
		flex: 1;
		min-width: 0;
	}
	.tg-act {
		font-size: 12px;
		color: var(--accent);
		white-space: nowrap;
	}
	.tg-body {
		border-top: 1px solid var(--line);
		padding: 8px;
		display: grid;
		gap: 8px;
		background: var(--bg);
	}
	@media (max-width: 640px) {
		.scroller {
			padding: 0 14px;
		}
		.bubble,
		.attached {
			max-width: 85%;
		}
		.attached img {
			max-width: 200px;
		}
		.to-bottom {
			min-width: 40px;
			height: 40px;
		}
	}
</style>
