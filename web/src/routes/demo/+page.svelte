<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { Hub } from '#lib/demo/chat/hub.svelte.ts';
	import Icon from '#lib/demo/ui/Icon.svelte';
	import Composer from '#lib/demo/ui/Composer.svelte';
	import Sidebar from '#lib/demo/ui/Sidebar.svelte';
	import PairingView from '#lib/demo/devices/PairingView.svelte';
	import VoiceBar from '#lib/demo/voice/VoiceBar.svelte';
	import { installGuide } from '#lib/demo/devices/agent-install.ts';

	// Several conversations run at once; the page shows one of them.
	const hub = new Hub((url) => void goto(url, { shallow: true, replace: true, state: untrack(() => page.state) }));
	hub.init();
	onDestroy(() => {
		hub.dispose();
		if (import.meta.env.DEV && (window as any).hub === hub) delete (window as any).hub;
	});
	const chat = $derived(hub.current);
	if (import.meta.env.DEV) (window as any).hub = hub; // for poking at it in the console
	/** The agent the person picked but this computer does not have. */
	let installFor = $state('');
	let copiedInstall = $state(false);
	async function copyInstall(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			copiedInstall = true;
			setTimeout(() => (copiedInstall = false), 1500);
		} catch {
			// clipboard blocked: the command stays visible to copy by hand
		}
	}

	let narrow = $state(typeof window !== 'undefined' && window.matchMedia('(max-width: 860px)').matches);
	// svelte-ignore state_referenced_locally
	let sidebarOpen = $state(!narrow);
	// On a phone the composer sits at the bottom even before the first message.
	let phone = $state(typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches);
	$effect(() => {
		const narrowQuery = window.matchMedia('(max-width: 860px)');
		const updateNarrow = () => (narrow = narrowQuery.matches);
		narrowQuery.addEventListener('change', updateNarrow);
		const query = window.matchMedia('(max-width: 640px)');
		const update = () => (phone = query.matches);
		query.addEventListener('change', update);
		// The on-screen keyboard: size the app to what is visible (iOS does not).
		const viewport = window.visualViewport;
		const fit = () => {
			if (!viewport) return;
			document.documentElement.style.setProperty('--app-height', `${viewport.height}px`);
			if (viewport.offsetTop) window.scrollTo(0, 0);
		};
		viewport?.addEventListener('resize', fit);
		viewport?.addEventListener('scroll', fit);
		fit();
		return () => {
			narrowQuery.removeEventListener('change', updateNarrow);
			query.removeEventListener('change', update);
			viewport?.removeEventListener('resize', fit);
			viewport?.removeEventListener('scroll', fit);
			document.documentElement.style.removeProperty('--app-height');
		};
	});
	// The folder, short: its last two parts.
	const shortCwd = $derived(chat.inAppFolder ? "this app's own folder" : chat.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join('/'));
	let threadAttempt = $state(0);
	let toolsOpen = $state(false);
	let composer: ReturnType<typeof Composer> | undefined = $state();

	const paired = $derived(!!chat.device && !chat.adding);
	// Made ready in the background before the person writes: still an empty conversation.
	const starting = $derived(chat.phase === 'starting' && !chat.warming);
	const empty = $derived(chat.items.length === 0 && !starting);
	const parked = $derived(chat.phase === 'idle' && chat.offerResume ? chat.info?.parked?.[0] : undefined);
	const suggestions = [
		'Make an interactive chart of the file types in this folder.',
		'Build me a loan calculator I can play with.',
		'Turn my launch plan note into a checklist for next week.',
		'Where am I, and what time is it there?'
	];
	const statusText = { connecting: 'Connecting…', online: 'Online', offline: 'Offline', closed: 'Not connected' };
</script>

<svelte:head><title>webacp demo</title></svelte:head>
{#snippet checkNotice()}
	{#if chat.checkNotice}<div class="banner"><Icon name="check" size={15} /> {chat.checkNotice} <button class="link" onclick={() => (chat.checkNotice = '')}>Dismiss</button></div>{/if}
{/snippet}

{#key chat.s}
<div class="app" class:with-sidebar={sidebarOpen} class:with-tools={toolsOpen && paired}>
	{#if sidebarOpen}<Sidebar {chat} onpick={() => narrow && (sidebarOpen = false)} />{/if}

	<main>
		<header>
			<button class="icon-button" onclick={() => (sidebarOpen = !sidebarOpen)} aria-label="Toggle the sidebar"><Icon name="menu" size={18} /></button>
			{#if paired}
				<label class="agent-pick">
					<select value={chat.agentId} onchange={(e) => {
						const id = e.currentTarget.value;
						const agent = chat.info?.agents.find((a) => a.id === id);
						if (agent && !agent.available) {
							e.currentTarget.value = chat.agentId; // it cannot be chosen: snap back
							installFor = id;
						} else {
							chat.setAgent(id);
						}
					}} disabled={!chat.info || starting} aria-label="Agent">
						{#each chat.info?.agents ?? [] as agent (agent.id)}
							<option value={agent.id}>{agent.name}{agent.available ? '' : ' — not installed'}</option>
						{/each}
						{#if !chat.info}<option value="">Loading agents…</option>{/if}
					</select>
					<Icon name="chevron-down" size={15} />
				</label>
				<div class="spacer"></div>
				<span class="status {chat.status}" class:reconnecting={chat.reconnecting && chat.status !== 'online'} title="Your computer: {chat.device?.name ?? ''}"><i></i>{chat.reconnecting && chat.status !== 'online' ? 'Reconnecting…' : statusText[chat.status]}</span>
				<span class="badge" class:on={chat.encrypted} title={chat.encrypted ? 'Only this page and your computer can read the messages; the relay forwards ciphertext.' : 'Not end-to-end encrypted'}>
					<Icon name={chat.encrypted ? 'lock' : 'unlock'} size={13} />{chat.encrypted ? 'Encrypted' : 'Not encrypted'}
				</span>
				<button class="icon-button" class:active={toolsOpen} onclick={() => (toolsOpen = !toolsOpen)} aria-label="This page: notes, agent access, activity" title="This page: notes, agent access, activity"><Icon name="panel" size={18} /></button>
			{:else}
				<div class="spacer"></div>
			{/if}
		</header>

		{#if installFor}
			{@const agent = chat.info?.agents.find((a) => a.id === installFor)}
			{@const g = installGuide(installFor, agent?.command)}
			<div class="install-card">
				<div class="install-text">
					<div><strong>{agent?.name ?? installFor}</strong> isn’t on this computer yet.</div>
					{#if g.command}<div class="install-cmd"><code>{g.command}</code><button class="link" onclick={() => copyInstall(g.command ?? '')} aria-live="polite">{copiedInstall ? 'Copied' : 'Copy'}</button></div>{/if}
					{#if g.note}<div class="install-note">{g.note}</div>{/if}
				</div>
				<div class="install-actions">
					{#if g.site}<a class="link" href={g.site} target="_blank" rel="noopener noreferrer">Open its site</a>{/if}
					<button class="link" onclick={async () => { await chat.refreshAgents(); installFor = ''; }}>I installed it</button>
					<button class="link muted" onclick={() => (installFor = '')}>Dismiss</button>
				</div>
			</div>
		{/if}

		{#if chat.upgrade}
			<div class="banner upgrade">
				The free week with your computers is over.
				<a href={chat.upgrade} target="_blank" rel="noopener noreferrer">Become a member</a> with your wallet, then
				<button class="link" onclick={() => chat.retryAfterUpgrade()}>try again</button>.
			</div>
		{/if}
		{#if !paired}
			<div class="center"><PairingView {chat} /></div>
		{:else if empty}
			<div class="center">
				<div class="hero">
					{@render checkNotice()}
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
						<p class="sub">It works in <code title={chat.cwd}>{shortCwd || '…'}</code> on {chat.info?.name ?? 'your computer'}. Some actions may run without asking.</p>
					{/if}
					{#if !phone}<div class="hero-composer">{#if chat.voiceMode}<VoiceBar {chat} />{:else}<Composer bind:this={composer} {chat} autofocus />{/if}</div>{/if}
					<div class="suggestions">
						{#each suggestions as s (s)}
							<button onclick={() => composer?.fill(s)} disabled={chat.status !== 'online'}>{s}</button>
						{/each}
					</div>
				</div>
			</div>
			{#if phone}<div class="dock">{#if chat.voiceMode}<VoiceBar {chat} />{:else}<Composer bind:this={composer} {chat} />{/if}</div>{/if}
		{:else}
			{#key threadAttempt}
				{#await import('#lib/demo/render/Thread.svelte')}
					<div class="center" role="status">Loading conversation…</div>
				{:then view}
					<view.default {chat} {starting} {checkNotice} />
				{:catch}
					<div class="center" role="alert">
						<p>Could not load the conversation.</p>
						<button onclick={() => threadAttempt++}>Retry</button>
					</div>
				{/await}
			{/key}
			<div class="dock">
				{#if chat.voiceMode}<VoiceBar {chat} />{:else}<Composer {chat} />{/if}
				<p class="fine">Runs on your computer. {#if chat.modes}Current mode <strong>{chat.modes.current}</strong>. {/if}Permissions depend on your agent settings.</p>
			</div>
		{/if}
	</main>

	{#if toolsOpen && paired}
		{#await import('#lib/demo/tools/ToolsPanel.svelte')}
			<aside class="panel" role="status">Loading tools…</aside>
		{:then tools}
			<tools.default {chat} onclose={() => (toolsOpen = false)} />
		{:catch}
			<aside class="panel" role="alert">Could not load tools. <button onclick={() => (toolsOpen = false)}>Close</button></aside>
		{/await}
	{/if}
	{#if narrow && (sidebarOpen || (toolsOpen && paired))}
		<button class="backdrop" aria-label="Close" onclick={() => ((sidebarOpen = false), (toolsOpen = false))}></button>
	{/if}
</div>
{/key}

<div class="toasts" aria-live="polite">
	{#each chat.toasts as toast (toast.id)}<div class="toast"><span class="from">From the agent</span>{toast.text}</div>{/each}
</div>

<style>
	.app {
		height: var(--app-height, 100dvh);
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
	.panel {
		padding: 20px;
		background: var(--panel);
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
	.install-card {
		margin: 8px 14px 0;
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 12px;
		border: 1px solid var(--accent-line);
		background: var(--accent-soft);
		border-radius: 12px;
		padding: 12px 14px;
		font-size: 13.5px;
	}
	.install-text {
		display: grid;
		gap: 6px;
		min-width: 0;
	}
	.install-cmd {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.install-cmd code {
		font-family: var(--mono);
		background: var(--bg);
		padding: 2px 6px;
		border-radius: 6px;
	}
	.install-note {
		color: var(--muted);
	}
	.install-actions {
		display: flex;
		gap: 10px;
		flex-shrink: 0;
		flex-wrap: wrap;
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
	.dock {
		padding: 0 20px max(10px, env(safe-area-inset-bottom));
	}
	.backdrop {
		all: unset;
		position: fixed;
		inset: 0;
		z-index: 9;
		background: rgba(0, 0, 0, 0.32);
		animation: fade 0.15s ease-out;
	}
	@keyframes fade {
		from {
			opacity: 0;
		}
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
		/* Only when something is wrong. */
		.status {
			display: none;
		}
		.status.offline,
		.status.reconnecting {
			display: inline-flex;
		}
	}
	.status.reconnecting i {
		background: var(--warn);
		animation: blink 1.2s infinite ease-in-out;
	}
	@keyframes blink {
		0%,
		100% {
			opacity: 1;
		}
		50% {
			opacity: 0.25;
		}
	}
	@media (max-width: 640px) {
		header {
			padding: max(6px, env(safe-area-inset-top)) 8px 6px;
			min-height: 52px;
			gap: 4px;
		}
		.icon-button {
			width: 40px;
			height: 40px;
		}
		.agent-pick {
			font-size: 16px;
			min-width: 0;
		}
		.agent-pick select {
			max-width: 46vw;
			overflow: hidden;
			text-overflow: ellipsis;
		}
		/* Just the lock: the words take too much room. */
		.badge {
			border: none;
			padding: 4px;
			font-size: 0;
			gap: 0;
		}
		.center {
			padding: 0 16px;
			overflow-x: hidden;
		}
		.hero {
			padding-bottom: 2vh;
		}
		.hero h1 {
			font-size: 24px;
		}
		.sub {
			font-size: 13.5px;
		}
		/* Suggestions in a row that scrolls sideways, as cards. */
		.suggestions {
			flex-wrap: nowrap;
			justify-content: flex-start;
			overflow-x: auto;
			align-self: stretch;
			margin: 10px -16px 0;
			padding: 0 16px 4px;
			scrollbar-width: none;
			scroll-snap-type: x mandatory;
			scroll-padding-inline: 16px;
		}
		.suggestions::-webkit-scrollbar {
			display: none;
		}
		.suggestions button {
			flex: none;
			width: 200px;
			white-space: normal;
			text-align: left;
			border-radius: 16px;
			padding: 12px 14px;
			font-size: 14px;
			line-height: 1.4;
			scroll-snap-align: start;
		}
		.dock {
			padding: 0 10px max(8px, env(safe-area-inset-bottom));
		}
		.fine {
			display: none;
		}
		.resume {
			flex-direction: column;
			align-items: stretch;
			text-align: left;
		}
	}
</style>
