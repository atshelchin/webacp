<script lang="ts">
	import { Chat } from '#lib/demo/chat.svelte.ts';
	import Icon from '#lib/demo/Icon.svelte';
	import Markdown from '#lib/demo/Markdown.svelte';
	import Thought from '#lib/demo/Thought.svelte';
	import ToolRow from '#lib/demo/ToolRow.svelte';
	import PermissionCard from '#lib/demo/PermissionCard.svelte';
	import PlanCard from '#lib/demo/PlanCard.svelte';
	import Composer from '#lib/demo/Composer.svelte';
	import Sidebar from '#lib/demo/Sidebar.svelte';
	import PairingView from '#lib/demo/PairingView.svelte';
	import ToolsPanel from '#lib/demo/ToolsPanel.svelte';

	const chat = new Chat();
	chat.init();

	let sidebarOpen = $state(typeof window !== 'undefined' && window.innerWidth > 860);
	let toolsOpen = $state(false);
	let scroller: HTMLElement | undefined = $state();
	let content: HTMLElement | undefined = $state();
	let atBottom = $state(true);
	let composer: ReturnType<typeof Composer> | undefined = $state();

	const paired = $derived(!!chat.device && !chat.adding);
	const empty = $derived(chat.items.length === 0 && chat.phase !== 'starting');
	const parked = $derived(chat.phase === 'idle' ? chat.info?.parked?.[0] : undefined);
	const suggestions = [
		'Read my page note and show me a one-line summary as a toast.',
		'What is in this folder? Give me a short tour.',
		'Write a small script that prints the 10 largest files here, then run it.'
	];
	const statusText = { connecting: 'Connecting…', online: 'Online', offline: 'Offline', closed: 'Not connected' };

	// Stay at the bottom while the agent writes, unless the reader scrolled up.
	$effect(() => {
		if (!content || !scroller) return;
		const observer = new MutationObserver(() => {
			if (atBottom) scroller!.scrollTop = scroller!.scrollHeight;
		});
		observer.observe(content, { childList: true, subtree: true, characterData: true });
		return () => observer.disconnect();
	});
	// Sending a message always brings the latest into view.
	let lastUserId = 0;
	$effect(() => {
		const last = chat.items.findLast((i) => i.kind === 'user');
		if (last && last.id !== lastUserId) {
			lastUserId = last.id;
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

	// 1–9 answer the waiting permission request (when not typing).
	function onKey(event: KeyboardEvent) {
		const waiting = chat.waitingPermissions[0];
		if (!waiting || event.metaKey || event.ctrlKey || event.altKey) return;
		const target = event.target as HTMLElement;
		const typing = (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) && target.value !== '';
		const n = Number(event.key);
		if (!typing && n >= 1 && n <= waiting.options.length) {
			event.preventDefault();
			chat.answer(waiting, waiting.options[n - 1].optionId);
		}
	}
</script>

<svelte:head><title>webacp demo</title></svelte:head>
<svelte:window onkeydown={onKey} />

<div class="app" class:with-sidebar={sidebarOpen} class:with-tools={toolsOpen && paired}>
	{#if sidebarOpen}<Sidebar {chat} />{/if}

	<main>
		<header>
			<button class="icon-button" onclick={() => (sidebarOpen = !sidebarOpen)} aria-label="Toggle the sidebar"><Icon name="menu" size={18} /></button>
			{#if paired}
				<label class="agent-pick">
					<select value={chat.agentId} onchange={(e) => chat.setAgent(e.currentTarget.value)} disabled={!chat.info || chat.phase === 'starting'} aria-label="Agent">
						{#each chat.info?.agents ?? [] as agent (agent.id)}
							<option value={agent.id} disabled={!agent.available}>{agent.name}{agent.available ? '' : ' (not installed)'}</option>
						{/each}
						{#if !chat.info}<option value="">Loading agents…</option>{/if}
					</select>
					<Icon name="chevron-down" size={15} />
				</label>
				<div class="spacer"></div>
				<span class="status {chat.status}" title="Your computer: {chat.device?.name ?? ''}"><i></i>{statusText[chat.status]}</span>
				<span class="badge" class:on={chat.encrypted} title={chat.encrypted ? 'Only this page and your computer can read the messages; the relay forwards ciphertext.' : 'Not end-to-end encrypted'}>
					<Icon name={chat.encrypted ? 'lock' : 'unlock'} size={13} />{chat.encrypted ? 'Encrypted' : 'Not encrypted'}
				</span>
				<button class="icon-button" class:active={toolsOpen} onclick={() => (toolsOpen = !toolsOpen)} aria-label="Page tools" title="Page tools"><Icon name="panel" size={18} /></button>
			{:else}
				<div class="spacer"></div>
			{/if}
		</header>

		{#if !paired}
			<div class="center"><PairingView {chat} /></div>
		{:else if empty}
			<div class="center">
				<div class="hero">
					{#if chat.checkNotice}<div class="banner"><Icon name="check" size={15} /> {chat.checkNotice} <button class="link" onclick={() => (chat.checkNotice = '')}>Dismiss</button></div>{/if}
					{#if parked}
						<div class="resume">
							<div>
								<strong>{chat.info?.agents.find((a) => a.id === parked.agent)?.name ?? parked.agent}</strong> is still running on
								{chat.info?.name}: you left it {parked.parkedSeconds} s ago.
							</div>
							<button onclick={() => chat.resume(parked)}>Pick it up</button>
						</div>
					{/if}
					<h1>{chat.status === 'offline' ? 'Your computer is offline' : `What should ${chat.agent?.name ?? 'your agent'} do?`}</h1>
					{#if chat.status === 'offline'}
						<p class="sub">On it, run <code>webacp up</code>, or <code>webacp service install</code> to keep it shared.</p>
					{:else}
						<p class="sub">It works in <code>{chat.cwd || '…'}</code> on {chat.info?.name ?? 'your computer'}, and asks before it acts.</p>
					{/if}
					<div class="hero-composer"><Composer bind:this={composer} {chat} autofocus /></div>
					<div class="suggestions">
						{#each suggestions as s (s)}
							<button onclick={() => composer?.fill(s)} disabled={chat.status !== 'online'}>{s}</button>
						{/each}
					</div>
				</div>
			</div>
		{:else}
			<div class="scroller" bind:this={scroller} onscroll={onScroll}>
				<div class="thread" bind:this={content}>
					{#if chat.checkNotice}<div class="banner"><Icon name="check" size={15} /> {chat.checkNotice} <button class="link" onclick={() => (chat.checkNotice = '')}>Dismiss</button></div>{/if}
					{#each chat.items as item (item.id)}
						{#if item.kind === 'user'}
							<div class="user"><div class="bubble">{item.text}</div></div>
						{:else if item.kind === 'agent'}
							<div class="agent"><Markdown text={item.text} /></div>
						{:else if item.kind === 'thought'}
							<Thought text={item.text} started={item.started} ended={item.ended} />
						{:else if item.kind === 'tool'}
							<ToolRow tool={item} />
						{:else if item.kind === 'permission'}
							<PermissionCard {item} agent={chat.agentName || 'The agent'} onanswer={(id) => chat.answer(item, id)} />
						{:else if item.kind === 'plan'}
							<PlanCard entries={item.entries} />
						{:else if item.kind === 'notice'}
							<div class="notice {item.tone}">{item.text}</div>
						{/if}
					{/each}
					{#if chat.phase === 'starting'}<div class="working"><span class="dots"><i></i><i></i><i></i></span> Starting {chat.agent?.name ?? 'the agent'}…</div>
					{:else if chat.busy && !chat.waitingPermissions.length}<div class="working"><span class="dots"><i></i><i></i><i></i></span></div>{/if}
				</div>
			</div>
			{#if !atBottom}<button class="to-bottom" onclick={toBottom} aria-label="Jump to the latest"><Icon name="arrow-down" size={16} /></button>{/if}
			<div class="dock">
				<Composer {chat} />
				<p class="fine">Runs on your computer. The agent asks before commands and file changes; you answer here.</p>
			</div>
		{/if}
	</main>

	{#if toolsOpen && paired}<ToolsPanel {chat} onclose={() => (toolsOpen = false)} />{/if}
</div>

<div class="toasts" aria-live="polite">
	{#each chat.toasts as toast (toast.id)}<div class="toast"><span class="from">From the agent</span>{toast.text}</div>{/each}
</div>

<style>
	.app {
		height: 100dvh;
		display: grid;
		grid-template-columns: 1fr;
	}
	.app.with-sidebar {
		grid-template-columns: 260px 1fr;
	}
	.app.with-tools {
		grid-template-columns: 1fr 320px;
	}
	.app.with-sidebar.with-tools {
		grid-template-columns: 260px 1fr 320px;
	}
	main {
		position: relative;
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	header {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 10px 14px;
		min-height: 56px;
		box-sizing: border-box;
	}
	.spacer {
		flex: 1;
	}
	.icon-button {
		all: unset;
		cursor: pointer;
		width: 34px;
		height: 34px;
		border-radius: 8px;
		display: grid;
		place-items: center;
		color: var(--muted);
	}
	.icon-button:hover,
	.icon-button.active {
		background: var(--hover);
		color: var(--text);
	}
	.agent-pick {
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		border-radius: 10px;
		padding: 0 8px;
		height: 36px;
		font-size: 17px;
		font-weight: 600;
		color: var(--text);
	}
	.agent-pick:hover {
		background: var(--hover);
	}
	.agent-pick select {
		all: unset;
		cursor: pointer;
		padding-right: 2px;
	}
	.status {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 13px;
		color: var(--muted);
	}
	.status i {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--faint);
	}
	.status.online i {
		background: var(--ok);
	}
	.status.offline i {
		background: var(--warn);
	}
	.status.connecting i {
		background: var(--accent);
	}
	.badge {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: 12px;
		padding: 4px 9px;
		border-radius: 999px;
		border: 1px solid var(--line);
		color: var(--muted);
	}
	.badge.on {
		color: var(--ok);
		border-color: color-mix(in srgb, var(--ok) 40%, transparent);
	}
	.center {
		flex: 1;
		overflow-y: auto;
		display: flex;
		padding: 0 20px;
	}
	.hero {
		width: 100%;
		max-width: 760px;
		margin: auto;
		padding-bottom: 8vh;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 12px;
	}
	.hero h1 {
		margin: 0;
		font-size: 30px;
		font-weight: 600;
		letter-spacing: -0.02em;
		text-align: center;
	}
	.sub {
		margin: 0 0 10px;
		color: var(--muted);
		font-size: 14.5px;
		text-align: center;
		overflow-wrap: anywhere;
	}
	.hero-composer {
		width: 100%;
	}
	.suggestions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 8px;
		margin-top: 6px;
	}
	.suggestions button {
		background: transparent;
		color: var(--muted);
		border: 1px solid var(--line);
		border-radius: 999px;
		padding: 7px 14px;
		font-size: 13px;
		font-weight: 450;
	}
	.suggestions button:hover:not(:disabled) {
		background: var(--hover);
		color: var(--text);
	}
	.resume {
		width: 100%;
		box-sizing: border-box;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		border: 1px solid var(--accent-line);
		background: var(--accent-soft);
		border-radius: 14px;
		padding: 12px 14px 12px 16px;
		font-size: 14px;
		margin-bottom: 18px;
	}
	.resume button {
		flex: none;
		border-radius: 999px;
	}
	.banner {
		width: 100%;
		box-sizing: border-box;
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13.5px;
		color: var(--ok);
		border: 1px solid color-mix(in srgb, var(--ok) 35%, transparent);
		border-radius: 12px;
		padding: 10px 14px;
		margin-bottom: 14px;
	}
	.banner .link {
		margin-left: auto;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		font-size: 13px;
	}
	.scroller {
		flex: 1;
		overflow-y: auto;
		padding: 0 20px;
	}
	.thread {
		max-width: 760px;
		margin: 0 auto;
		padding: 12px 0 32px;
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.user {
		display: flex;
		justify-content: flex-end;
		margin-top: 10px;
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
	.dots {
		display: inline-flex;
		gap: 4px;
	}
	.dots i {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--muted);
		animation: blink 1.2s infinite ease-in-out;
	}
	.dots i:nth-child(2) {
		animation-delay: 0.15s;
	}
	.dots i:nth-child(3) {
		animation-delay: 0.3s;
	}
	@keyframes blink {
		0%,
		80%,
		100% {
			opacity: 0.25;
		}
		40% {
			opacity: 1;
		}
	}
	.to-bottom {
		position: absolute;
		left: 50%;
		transform: translateX(-50%);
		bottom: 150px;
		width: 34px;
		height: 34px;
		border-radius: 50%;
		padding: 0;
		display: grid;
		place-items: center;
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--line);
		box-shadow: var(--shadow);
	}
	.dock {
		padding: 0 20px 10px;
	}
	.dock > :global(*) {
		max-width: 760px;
		margin-left: auto;
		margin-right: auto;
	}
	.fine {
		text-align: center;
		font-size: 12px;
		color: var(--muted);
		margin: 8px auto 0;
	}
	.toasts {
		position: fixed;
		top: 64px;
		left: 50%;
		transform: translateX(-50%);
		display: grid;
		gap: 8px;
		z-index: 20;
	}
	.toast {
		background: var(--text);
		color: var(--bg);
		padding: 10px 16px;
		border-radius: 14px;
		font-size: 14px;
		max-width: min(420px, 90vw);
		box-shadow: var(--shadow-lg);
		display: grid;
		gap: 2px;
		animation: drop 0.25s ease-out;
	}
	.toast .from {
		font-size: 11px;
		opacity: 0.6;
	}
	@keyframes drop {
		from {
			opacity: 0;
			transform: translateY(-6px);
		}
	}
	@media (max-width: 860px) {
		.app.with-sidebar,
		.app.with-tools,
		.app.with-sidebar.with-tools {
			grid-template-columns: 1fr;
		}
		.app.with-sidebar :global(.sidebar) {
			position: fixed;
			inset: 0 auto 0 0;
			width: 270px;
			z-index: 10;
			box-shadow: var(--shadow-lg);
		}
		.app.with-tools :global(.panel) {
			position: fixed;
			inset: 0 0 0 auto;
			width: min(340px, 90vw);
			z-index: 10;
		}
		.status {
			display: none;
		}
	}
</style>
