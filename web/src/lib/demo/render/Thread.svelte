<script lang="ts">
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import LoadingDots from '../ui/LoadingDots.svelte';
	import type { Snippet } from 'svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import Icon from '../ui/Icon.svelte';
	import Thought from '../cards/Thought.svelte';
	import ToolRow from '../cards/ToolRow.svelte';
	import PermissionCard from '../cards/PermissionCard.svelte';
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
	import { lineCount } from '../files/files.ts';
	import FileCard from '../files/FileCard.svelte';
	import FileViewer from '../files/FileViewer.svelte';

	let { chat, starting, checkNotice, onreuse }: { chat: Chat; starting: boolean; checkNotice: Snippet; onreuse?: (text: string) => void } = $props();
	let scroller: HTMLElement | undefined = $state();
	let content: HTMLElement | undefined = $state();
	let atBottom = $state(true);
	let copiedId = $state(0);
	let openGroups = $state<Record<number, boolean>>({});
	const t = $derived(ui($lang).thread);

	type ToolItem = Extract<(typeof chat.items)[number], { kind: 'tool' }>;
	type DisplayRow =
		| { kind: 'item'; item: (typeof chat.items)[number]; idx: number }
		| { kind: 'tool-group'; id: number; tools: ToolItem[] };

	const displayRows = $derived.by((): DisplayRow[] => {
		const list = chat.items;
		const out: DisplayRow[] = [];
		for (let idx = 0; idx < list.length; idx++) {
			const it = list[idx];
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
	function openImage(event: MouseEvent) {
		const img = (event.target as HTMLElement).closest?.('img');
		if (!img || img.closest('.graph, .diagram, .chart, .widget')) return;
		event.preventDefault();
		viewing = { src: img.currentSrc || img.src, alt: img.alt };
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
	}
	function toBottom() {
		scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
	}

	// 1–9 answer the waiting permission request (when not typing); Alt+1–9 also works while typing.
	function onKey(event: KeyboardEvent) {
		if (event.defaultPrevented || event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.shiftKey) return;
		if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
		const waiting = chat.waitingPermissions[0];
		if (!waiting || !(event.target instanceof HTMLElement)) return;
		if (event.altKey) {
			const m = /^Digit([1-9])$/.exec(event.code);
			if (!m) return;
			const n = Number(m[1]);
			if (n <= waiting.options.length) {
				event.preventDefault();
				chat.answer(waiting, waiting.options[n - 1].optionId);
			}
			return;
		}
		if (!/^[1-9]$/.test(event.key)) return;
		const target = event.target;
		const typing = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement ||
			target instanceof HTMLSelectElement || target.isContentEditable;
		const n = Number(event.key);
		if (!typing && n >= 1 && n <= waiting.options.length) {
			event.preventDefault();
			chat.answer(waiting, waiting.options[n - 1].optionId);
		}
	}
</script>

<svelte:window onkeydown={onKey} />
<div class="scroller" bind:this={scroller} onscroll={onScroll}>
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
			{:else}
			{@const item = row.item}
			{@const i = row.idx}
			{#if item.kind === 'user'}
				<div class="user">
					{#if item.attachments?.length}
						<div class="attached">
							{#each item.attachments as a, i (i)}
								{#if a.src}<img src={a.src} alt={a.name} />
								{:else if a.pasted}
									<details class="pasted">
										<summary><Icon name="pasted" size={14} /><span class="demo-truncate">{a.name}</span><small>{ui($lang).composer.pastedLines(lineCount(a.pasted))}</small></summary>
										<pre>{a.pasted}</pre>
									</details>
								{:else}<span class="file"><Icon name="file" size={14} />{a.name}</span>{/if}
							{/each}
						</div>
					{/if}
					{#if item.audio}<VoiceBubble url={item.audio.url} seconds={item.audio.seconds} />{/if}
					{#if item.text}<div class="bubble">{item.text}</div>{/if}
					{#if item.segments && item.segments.some((s) => !s.main)}
						<div class="speaker-segments" aria-label={t.otherVoicesLabel} title={t.otherVoicesTitle}><span class="ignored">{t.otherVoicesText}</span></div>
					{/if}
					{#if item.text}
						<div class="user-actions">
							<button class="demo-action" onclick={() => copyMessage(item.id, item.text)} aria-label={t.copyUser} title={t.copyUser}><Icon name={copiedId === item.id ? 'check' : 'copy'} size={14} /></button>
							{#if onreuse}
								<button class="demo-action" onclick={() => onreuse(item.text)} aria-label={t.reuseUser} title={t.reuseUser}><Icon name="pencil" size={14} /></button>
							{/if}
						</div>
					{/if}
				</div>
			{:else if item.kind === 'agent'}
				<div class="agent">
					<RichText text={item.text} {chat} />
					<!-- Once per reply: after its last piece (the next item is the person's). -->
					{#if chat.items[i + 1] ? chat.items[i + 1].kind === 'user' : !chat.busy}
					<div class="msg-actions">
						<button class="demo-action" onclick={() => copyMessage(item.id, item.text)} aria-label={t.copyReply} title={t.copyTitle}><Icon name={copiedId === item.id ? 'check' : 'copy'} size={15} /></button>
						<button class="demo-action" class:on={chat.speakingId === item.id} onclick={() => chat.readAloud(item)} aria-label={chat.speakingId === item.id ? t.stopReading : t.readAloud} title={chat.speakingId === item.id ? t.stopReading : t.readAloud}><Icon name={chat.speakingId === item.id ? 'stop' : 'speaker'} size={15} /></button>
					</div>
					{/if}
				</div>
			{:else if item.kind === 'thought'}
				<Thought text={item.text} started={item.started} ended={item.ended} />
			{:else if item.kind === 'tool'}
				<ToolRow tool={item} />
			{:else if item.kind === 'permission'}
				<PermissionCard {item} agent={chat.agentName || 'Agent'} onanswer={(id) => chat.answer(item, id)} />
			{:else if item.kind === 'plan'}
				<PlanCard entries={item.entries} />
			{:else if item.kind === 'notice'}
				<div class="notice {item.tone}">{item.text}</div>
			{:else if item.kind === 'form'}
				<FormCard spec={item.spec} answered={item.values} agent={chat.agentName || 'Agent'} onanswer={(v) => chat.answerForm(item, v)} />
			{:else if item.kind === 'widget' && item.figure && placed.has(item.figure)}
				<!-- placed in the agent's message -->
			{:else if item.kind === 'widget'}
				<WidgetFrame title={item.title} html={item.html} onreply={(text) => chat.sendFromWidget(item.title, text)} />
			{:else if item.kind === 'device'}
				<DeviceCard request={item.request} outcome={item.outcome} agent={chat.agentName || 'Agent'} onfinish={(o, r) => chat.finishDevice(item, o, r)} />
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
		{#if chat.updating}<div class="working"><LoadingDots /> {t.updatingWebacp(chat.info?.name ?? '')}</div>{/if}
		{#if starting}<div class="working"><LoadingDots /> {t.startingAgent(chat.agent?.name ?? 'Agent')}</div>
		{:else if chat.busy && !chat.waitingPermissions.length}<div class="working"><LoadingDots /></div>{/if}
	</div>
</div>
{#if !atBottom}
	<button class="to-bottom" class:streaming={chat.busy} onclick={toBottom} aria-label={t.jumpLatest}>
		{#if chat.busy}<span class="sb-dot" aria-hidden="true"></span><span class="sb-label">{t.streamingBelow}</span>{/if}
		<Icon name="arrow-down" size={16} />
	</button>
{/if}
{#if viewing}<ImageViewer src={viewing.src} alt={viewing.alt} onclose={() => (viewing = null)} />{/if}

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
	.attached .file {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 13px;
		padding: 8px 12px;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--bg);
	}
	.speaker-segments {
		display: grid;
		gap: 4px;
		max-width: 85%;
		margin-top: 6px;
		font-size: 12.5px;
	}
	.speaker-segments .ignored {
		color: var(--faint);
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
	.to-bottom {
		position: absolute;
		left: 50%;
		transform: translateX(-50%);
		bottom: 150px;
		min-width: 34px;
		height: 34px;
		border-radius: 999px;
		padding: 0;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--line);
		box-shadow: var(--shadow);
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
			bottom: 110px;
		}
	}
</style>
