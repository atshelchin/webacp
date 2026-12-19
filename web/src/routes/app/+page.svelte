<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { lang, ui } from '#lib/i18n.ts';
	import { Hub } from '#lib/demo/chat/hub.svelte.ts';
	import { fade } from '#lib/demo/ui/motion.ts';
	import Icon from '#lib/demo/ui/Icon.svelte';
	import Composer from '#lib/demo/ui/Composer.svelte';
	import CommandPalette from '#lib/demo/ui/CommandPalette.svelte';
	import ShortcutsModal from '#lib/demo/ui/ShortcutsModal.svelte';
	import Sidebar from '#lib/demo/ui/Sidebar.svelte';
	import PairingView from '#lib/demo/devices/PairingView.svelte';
	import UpgradeView from '#lib/demo/devices/UpgradeView.svelte';
	import VoiceBar from '#lib/demo/voice/VoiceBar.svelte';
	import AttachmentPreview from '#lib/demo/ui/AttachmentPreview.svelte';
	import { isExtractableDocument } from '#lib/demo/files/files.ts';
	import JobWizard from '#lib/demo/settings/JobWizard.svelte';
	import { installGuide } from '#lib/demo/devices/agent-install.ts';

	// Several conversations run at once; the page shows one of them.
	const hub = new Hub((url) => void goto(url, { shallow: true, replace: true, state: untrack(() => page.state) }));
	let wantConsole = $state(false);
	onMount(() => {
		const u = new URL(location.href);
		if (u.searchParams.get('panel') === 'console') {
			wantConsole = true;
			u.searchParams.delete('panel');
			void goto(u.pathname + u.search + u.hash, { replaceState: true });
		}
		void hub.init();
	});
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
	const DEFAULT_SIDEBAR_W = 276;
	function initialSidebarWidth(): number {
		try {
			const n = Number(localStorage.getItem('webacp.sidebarWidth'));
			return Number.isFinite(n) && n > 0 ? Math.min(440, Math.max(220, Math.round(n))) : DEFAULT_SIDEBAR_W;
		} catch {
			return DEFAULT_SIDEBAR_W;
		}
	}
	let sidebarWidth = $state(initialSidebarWidth());
	function setSidebarWidth(w: number, persist = false) {
		const clamped = Math.min(440, Math.max(220, Math.round(w)));
		sidebarWidth = clamped;
		if (persist) {
			try {
				localStorage.setItem('webacp.sidebarWidth', String(clamped));
			} catch {
				// ignore storage errors
			}
		}
	}
	/** Room for the whole welcome above the composer (no keyboard up, not a short screen). */
	let roomy = $state(true);
	let agentSheet = $state(false);
	/** Choose an agent: one this computer does not have opens how to install it. */
	function pickAgent(id: string) {
		agentSheet = false;
		const agent = chat.info?.agents.find((a) => a.id === id);
		if (agent && !agent.available) installFor = id;
		else if (id !== chat.agentId) chat.setAgent(id);
	}
	// On a phone the composer sits at the bottom even before the first message.
	let phone = $state(typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches);
	$effect(() => {
		const narrowQuery = window.matchMedia('(max-width: 860px)');
		const updateNarrow = () => {
			const wasNarrow = narrow;
			narrow = narrowQuery.matches;
			if (!wasNarrow && narrow) {
				sidebarOpen = false;
				toolsOpen = false;
				contextOpen = false;
			}
		};
		narrowQuery.addEventListener('change', updateNarrow);
		const query = window.matchMedia('(max-width: 640px)');
		const update = () => (phone = query.matches);
		query.addEventListener('change', update);
		// The on-screen keyboard: size the app to what is visible (iOS does not).
		const viewport = window.visualViewport;
		let tallest = 0;
		const fit = () => {
			if (!viewport) return;
			document.documentElement.style.setProperty('--app-height', `${viewport.height}px`);
			if (viewport.offsetTop) window.scrollTo(0, 0);
			// A keyboard took a good part of the screen (or the screen is short): the welcome gets out of its way.
			tallest = Math.max(tallest, viewport.height);
			roomy = viewport.height >= 470 && viewport.height > tallest - 150;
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

	const t = $derived(ui($lang));
	// The folder, short: its last two parts.
	const shortCwd = $derived(chat.inAppFolder ? t.workspace.thisAppFolder : chat.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join('/'));
	let threadAttempt = $state(0);
	let toolsOpen = $state(false);
	// What the model was given in this conversation (`_webacp/context`); it takes the tools panel's place.
	let contextOpen = $state(false);
	// Sources of this conversation's context that are new or changed since the person last looked (shown on
	// the button), and where in the conversation the model was given something the chat does not show (the
	// seams, drawn in the thread): asked when a conversation is shown and after each of its turns.
	let contextSince = $state(0);
	let contextSeams = $state<{ session: string; told: import('../../../../clients/ts/context.ts').ContextSeams; placed: import('../../../../clients/ts/context.ts').PlacedSeams } | null>(null);
	/** What the inspector opens on: the items of the seam the person picked. */
	let contextFocus = $state<import('../../../../clients/ts/context.ts').ContextSeam | null>(null);
	/** Or the subagent whose call they picked: its own account. */
	let contextSubagent = $state<import('../../../../clients/ts/context.ts').Subagent | null>(null);
	let contextStarted = $state<Map<string, import('../../../../clients/ts/context.ts').SubagentBrief> | null>(null);
	let contextWasBusy = false;
	let contextRead = '';
	// The person marked sources in the inspector: what a seam flags may differ, so the seams are asked again
	// (of a conversation that holds a session: without one there are none to ask for).
	let contextMarks = $state(0);
	let contextMarked = 0;
	$effect(() => {
		const busy = chat.busy;
		const session = chat.conversation;
		const conn = chat.conn;
		const ready = !!session && !!conn && chat.status === 'online' && !!chat.info?.features?.includes('context') && chat.items.length > 0;
		if (!session) contextSince = 0;
		if (contextSeams && contextSeams.session !== session) {
			contextSeams = null;
			contextFocus = null;
			contextStarted = null;
			contextSubagent = null;
		}
		// Once for a conversation that is shown, then when a turn of it ends.
		const first = ready && !busy && contextRead !== session;
		const marked = contextMarks !== contextMarked && !busy;
		if (ready && (first || marked || (contextWasBusy && !busy))) {
			contextRead = session;
			contextMarked = contextMarks;
			void import('../../../../clients/ts/context.ts')
				.then(async ({ readSeams, placeSeams, startedBy, toLookAt }) => {
					const told = await readSeams((method, params) => conn!.request(method, params), session);
					if (chat.conversation !== session) return;
					contextSince = toLookAt(told.sources);
					const said = chat.items.filter((item) => item.kind === 'user').map((item) => item.text ?? '');
					contextSeams = { session, told, placed: placeSeams(told, said) };
					contextStarted = startedBy(told.subagents);
				})
				// A device that does not tell seams yet still says how its sources stand.
				.catch(() =>
					import('../../../../clients/ts/context.ts').then(async ({ readSourceCounts, toLookAt }) => {
						const counts = await readSourceCounts((method, params) => conn!.request(method, params), session);
						if (chat.conversation === session) contextSince = toLookAt(counts);
					})
				)
				.catch(() => {});
		}
		if (!session) contextRead = '';
		contextWasBusy = busy;
	});
	let paletteOpen = $state(false);
	let shortcutsOpen = $state(false);
	let mainDropDepth = $state(0);
	let composer: ReturnType<typeof Composer> | undefined = $state();

	function onGlobalKey(event: KeyboardEvent) {
		if (event.key === 'Escape' && agentSheet) {
			agentSheet = false;
			return;
		}
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !event.altKey) {
			if (!paired) return;
			event.preventDefault();
			paletteOpen = !paletteOpen;
			return;
		}
		if ((event.metaKey || event.ctrlKey) && event.key === '/' && !event.altKey) {
			event.preventDefault();
			shortcutsOpen = !shortcutsOpen;
			return;
		}
		if (event.ctrlKey && !event.metaKey && !event.altKey && (event.code === 'Backquote' || event.key === '`')) {
			if (paired && chat.info?.manage && chat.status === 'online') {
				event.preventDefault();
				chat.terminalOpen = !chat.terminalOpen;
			}
			return;
		}
		if ((event.metaKey || event.ctrlKey) && event.key === '.' && !event.altKey) {
			if (chat.busy) {
				event.preventDefault();
				chat.cancel();
			}
			return;
		}
		if (
			event.key === '?' &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.altKey &&
			!event.isComposing &&
			!document.querySelector('[aria-modal="true"], dialog[open]')
		) {
			const target = event.target;
			if (
				target instanceof HTMLElement &&
				(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable)
			) {
				return;
			}
			event.preventDefault();
			shortcutsOpen = true;
		}
	}

	const paired = $derived(!!chat.device && !chat.adding);
	const pageDragging = $derived(mainDropDepth > 0 && paired && !chat.voiceMode);
	$effect(() => {
		if (wantConsole && paired) {
			wantConsole = false;
			chat.settingsTab = 'agents';
		}
	});
	// Made ready in the background before the person writes: still an empty conversation.
	const starting = $derived(chat.phase === 'starting' && !chat.warming);
	const empty = $derived(chat.items.length === 0 && !starting);
	const parked = $derived(chat.phase === 'idle' && chat.offerResume ? chat.info?.parked?.[0] : undefined);
	const hasAnyAgent = $derived(!!chat.info?.agents.some((a) => a.available));
	const currentManaged = $derived(chat.managedAgents.find((a) => a.id === chat.agentId));
	const currentJob = $derived(chat.agentId ? chat.manageJobs[chat.agentId] : undefined);
	const installJob = $derived(installFor ? chat.manageJobs[installFor] : undefined);
	const installManaged = $derived(installFor ? chat.managedAgents.find((a) => a.id === installFor) : undefined);

	$effect(() => {
		if (installFor && chat.info?.agents.some((a) => a.id === installFor && a.available)) {
			const installedId = installFor;
			installFor = '';
			void chat.setAgent(installedId);
		}
	});

	const suggestionsEn = [
		'Make an interactive chart of the file types in this folder.',
		'Build me a loan calculator I can play with.',
		'Turn my launch plan note into a checklist for next week.',
		'Where am I, and what time is it there?'
	];
	const suggestionsZh = [
		'为当前目录里的文件类型生成一个交互式分布图表。',
		'帮我做一个可交互调整参数的房贷计算器。',
		'把我的发布计划整理成下周待办清单笔记。',
		'我现在在哪，当地时间是多少？'
	];
	const suggestions = $derived($lang === 'zh' ? suggestionsZh : suggestionsEn);

	const statusText = $derived({
		connecting: t.header.connecting,
		online: t.header.online,
		offline: t.header.offline,
		closed: t.header.closed
	});
</script>

<svelte:head><title>webacp</title></svelte:head>
<svelte:window onkeydown={onGlobalKey} ondrop={() => (mainDropDepth = 0)} ondragend={() => (mainDropDepth = 0)} />
{#snippet checkNotice()}
	{#if chat.checkNotice}<div class="banner"><Icon name="check" size={15} /> {chat.checkNotice} <button type="button" class="link" onclick={() => (chat.checkNotice = '')}>{t.workspace.dismiss}</button></div>{/if}
{/snippet}

{#key chat.s}
<div class="app" class:with-sidebar={sidebarOpen} class:with-tools={(toolsOpen || contextOpen) && paired} class:with-context={contextOpen && paired} style:--sidebar-w="{sidebarWidth}px" lang={$lang}>
	{#if sidebarOpen}<Sidebar {chat} width={sidebarWidth} defaultWidth={DEFAULT_SIDEBAR_W} onresize={setSidebarWidth} onpick={() => narrow && (sidebarOpen = false)} onopenpalette={() => (paletteOpen = true)} />{/if}

	<main
		ondragenter={(e) => {
			if (!paired || chat.voiceMode || !e.dataTransfer?.types.includes('Files')) return;
			e.preventDefault();
			mainDropDepth++;
		}}
		ondragover={(e) => {
			if (!paired || chat.voiceMode || !e.dataTransfer?.types.includes('Files')) return;
			e.preventDefault();
		}}
		ondragleave={() => {
			if (mainDropDepth > 0) mainDropDepth--;
		}}
		ondrop={(e) => {
			mainDropDepth = 0;
			if (!paired || chat.voiceMode || !e.dataTransfer?.files.length) return;
			e.preventDefault();
			composer?.attachFiles(e.dataTransfer.files);
		}}
	>
		{#if pageDragging}
			<div class="drop-overlay" role="presentation">
				<div class="drop-pill"><Icon name="paperclip" size={18} /> <span>{t.workspace.dropAnywhere}</span></div>
			</div>
		{/if}
		<header>
			<button type="button" class="icon-button" onclick={() => (sidebarOpen = !sidebarOpen)} aria-label={t.header.toggleSidebar}><Icon name="menu" size={18} /></button>
			{#if paired && phone}
				<button type="button" class="agent-pick agent-button" onclick={() => (agentSheet = true)} disabled={!chat.info || starting} aria-haspopup="dialog" aria-label="{t.header.chooseAgent}: {chat.agentName || ''}">
					<span class="agent-name">{chat.agentName || (chat.info ? '' : t.header.loadingAgents)}</span>
					<Icon name="chevron-down" size={15} />
				</button>
			{:else if paired}
				<label class="agent-pick">
					<select value={chat.agentId} onchange={(e) => {
						const id = e.currentTarget.value;
						if (chat.info?.agents.some((a) => a.id === id && !a.available)) e.currentTarget.value = chat.agentId; // it cannot be chosen: snap back
						pickAgent(id);
					}} disabled={!chat.info || starting} aria-label="Agent">
						{#each chat.info?.agents ?? [] as agent (agent.id)}
							<option value={agent.id} selected={agent.id === chat.agentId}>{agent.name}{agent.available ? '' : t.header.notInstalled}</option>
						{/each}
						{#if !chat.info}<option value="">{t.header.loadingAgents}</option>{/if}
					</select>
					<Icon name="chevron-down" size={15} />
				</label>
			{/if}
			{#if paired}
				<div class="spacer"></div>
				<span class="status {chat.status}" class:reconnecting={chat.reconnecting && chat.status !== 'online'} title="Your computer: {chat.device?.name ?? ''}">
					<i></i>{chat.reconnecting && chat.status !== 'online' ? t.header.reconnecting : statusText[chat.status]}
				</span>
				<span class="badge" class:on={chat.encrypted} title={chat.encrypted ? t.header.encryptedTitle : t.header.notEncryptedTitle}>
					<Icon name={chat.encrypted ? 'lock' : 'unlock'} size={12} />{chat.encrypted ? t.header.encrypted : t.header.notEncrypted}
				</span>
				{#if chat.info?.manage}
					<button
						type="button"
						class="icon-button"
						class:active={chat.settingsTab === 'agents'}
						onclick={() => (chat.settingsTab = 'agents')}
						aria-label={t.header.console}
						title={t.header.consoleTitle}
					><Icon name="tool" size={17} /></button>
					{#if chat.status === 'online'}
						<button
							type="button"
							class="icon-button"
							class:active={chat.terminalOpen}
							onclick={() => (chat.terminalOpen = !chat.terminalOpen)}
							aria-label={t.header.terminal}
							title={t.header.terminalTitle}
						><Icon name="terminal" size={17} /></button>
					{/if}
				{/if}
				<button type="button" class="icon-button" class:active={contextOpen} onclick={() => ((contextOpen = !contextOpen), (toolsOpen = false))} aria-label={t.context.open} title={contextSince ? t.context.sinceTitle(contextSince) : t.context.openTitle}><Icon name="scan" size={17} />{#if contextSince}<span class="count" aria-hidden="true">{contextSince}</span>{/if}</button>
				<button type="button" class="icon-button" class:active={toolsOpen} onclick={() => ((toolsOpen = !toolsOpen), (contextOpen = false))} aria-label={t.header.toolsTitle} title={t.header.toolsTitle}><Icon name="panel" size={18} /></button>
				<button type="button" class="icon-button sc-help" onclick={() => (shortcutsOpen = true)} aria-label={t.shortcuts.title} title={`${t.shortcuts.title} (?)`}>?</button>
			{:else}
				<div class="spacer"></div>
			{/if}
		</header>

		{#if installFor}
			{@const agent = chat.info?.agents.find((a) => a.id === installFor)}
			{@const g = installGuide(installFor, agent?.command)}
			<div class="install-card">
				<div class="install-text">
					<div><strong>{t.workspace.installMissing(agent?.name ?? installFor)}</strong></div>
					{#if installJob}
						<JobWizard job={installJob} {chat} />
					{:else}
						{#if g.command}<div class="install-cmd"><code>{g.command}</code><button type="button" class="link" onclick={() => copyInstall(g.command ?? '')} aria-live="polite">{copiedInstall ? t.workspace.copied : t.workspace.copy}</button></div>{/if}
						{#if g.note}<div class="install-note">{g.note}</div>{/if}
					{/if}
				</div>
				<div class="install-actions">
					{#if chat.info?.manage && installManaged?.install && !installJob}
						<button type="button" class="small" onclick={() => void chat.installAgent(installFor)}>{t.workspace.installRemote}</button>
					{/if}
					{#if g.site}<a class="link" href={g.site} target="_blank" rel="noopener noreferrer">{t.workspace.openSite}</a>{/if}
					<button type="button" class="link" onclick={async () => { await chat.refreshAgents(); await chat.loadManage(); installFor = ''; }}>{t.workspace.installedIt}</button>
					<button type="button" class="link muted" onclick={() => (installFor = '')}>{t.workspace.dismiss}</button>
				</div>
			</div>
		{/if}

		{#if chat.upgrade}
			<!-- The free week is over: a page of its own, not a line over a page that seems to still work. -->
			<div class="center"><UpgradeView {chat} /></div>
		{:else if !paired}
			<div class="center"><PairingView {chat} /></div>
		{:else if empty}
			<div class="center">
				<div class="hero" class:compact={phone && !roomy}>
					{@render checkNotice()}
					{#if parked}
						<div class="resume">
							<div>
								<strong>{chat.info?.agents.find((a) => a.id === parked.agent)?.name ?? parked.agent}</strong> {t.workspace.resumeFrom}
								{chat.info?.name}: {t.workspace.resumeAgo(parked.parkedSeconds)}
							</div>
							<button type="button" onclick={() => chat.resume(parked)}>{t.workspace.pickItUp}</button>
						</div>
					{/if}

					{#if chat.status === 'online' && chat.info && !hasAnyAgent && chat.info.manage}
						<div class="setup-box">
							<div class="setup-head">
								<strong>{t.workspace.noAgentsTitle}</strong>
								<p>{t.workspace.noAgentsSub}</p>
							</div>
							<div class="setup-list">
								{#each chat.managedAgents.filter((a) => a.install) as ma (ma.id)}
									{@const job = chat.manageJobs[ma.id]}
									<div class="setup-item">
										<div class="setup-row">
											<strong>{ma.name}</strong>
											{#if !job || job.state !== 'running'}
												<button type="button" class="small" onclick={() => void chat.installAgent(ma.id)}>{t.settings.agents.install}</button>
											{/if}
										</div>
										{#if job}<JobWizard {job} {chat} />{/if}
									</div>
								{/each}
							</div>
						</div>
					{:else if chat.status === 'online' && currentManaged && currentManaged.available && currentManaged.signedIn === false && !currentManaged.chosen && !currentManaged.keysSet.length}
						<div class="signin-nudge">
							<div class="nudge-row">
								<span>{t.workspace.needsSignInBanner(currentManaged.name)}</span>
								<div class="nudge-actions">
									{#if currentManaged.login}
										<button type="button" class="small" onclick={() => void chat.loginAgent(currentManaged.id)}>{t.workspace.signInNow}</button>
									{/if}
									<button type="button" class="secondary small" onclick={() => (chat.settingsTab = 'agents')}>{t.workspace.openConsole}</button>
								</div>
							</div>
							{#if currentJob}<JobWizard job={currentJob} {chat} />{/if}
						</div>
					{/if}

					<h1>{chat.status === 'offline' ? t.workspace.heroOffline : t.workspace.heroPrompt(chat.agentName || 'your agent')}</h1>
					{#if chat.status === 'offline'}
						<p class="sub">{t.workspace.heroOfflineSub1}<code>webacp up</code>{t.workspace.heroOfflineSub2}<code>webacp service install</code>{t.workspace.heroOfflineSub3}</p>
					{:else}
						<p class="sub"><span class="where" title={chat.cwd}><Icon name="folder" size={13} />{shortCwd || '…'}</span><span class="dot" aria-hidden="true">·</span><span class="where"><Icon name="computer" size={13} />{chat.info?.name ?? 'your computer'}</span></p>
					{/if}
					{#if !phone && !chat.voiceMode}<div class="hero-composer"><Composer bind:this={composer} {chat} autofocus /></div>{/if}
					<div class="suggestions">
						{#each suggestions as s (s)}
							<button type="button" onclick={() => composer?.fill(s)} disabled={chat.status !== 'online'}>{s}</button>
						{/each}
					</div>
				</div>
			</div>
			{#if phone && !chat.voiceMode}<div class="dock"><Composer bind:this={composer} {chat} /></div>{/if}
		{:else}
			{#key threadAttempt}
				{#await import('#lib/demo/render/Thread.svelte')}
					<div class="center" role="status">{t.workspace.loadingThread}</div>
				{:then view}
					<view.default {chat} {starting} {checkNotice} seams={contextSeams?.placed ?? null} onseam={(seam) => ((contextSubagent = null), (contextFocus = seam), (contextOpen = true), (toolsOpen = false))} started={contextStarted} onsubagent={(one) => ((contextFocus = null), (contextSubagent = one), (contextOpen = true), (toolsOpen = false))} onreuse={(text) => { if (chat.voiceMode) void chat.setVoiceMode(false); queueMicrotask(() => composer?.fill(text)); }} />
				{:catch}
					<div class="center" role="alert">
						<p>{t.workspace.loadError}</p>
						<button type="button" onclick={() => threadAttempt++}>{t.workspace.retry}</button>
					</div>
				{/await}
			{/key}
			{#if !chat.voiceMode}<div class="dock"><Composer bind:this={composer} {chat} /></div>{/if}
		{/if}
		<!-- One place for a call, whether the conversation is empty or not: its first turn must not start it again. -->
		{#if paired && chat.voiceMode}<div class="dock">{#key chat}<VoiceBar {chat} {phone} />{/key}</div>{/if}

		{#if chat.terminalOpen && paired && chat.status === 'online' && chat.info?.manage}
			{#await import('#lib/console/TerminalDrawer.svelte')}
				<div class="term-loading" role="status">{t.terminal.opening}</div>
			{:then term}
				<term.default {chat} onclose={() => (chat.terminalOpen = false)} />
			{/await}
		{/if}
	</main>

	{#if toolsOpen && paired}
		{#await import('#lib/demo/tools/ToolsPanel.svelte')}
			<aside class="panel" role="status">{t.workspace.loadingTools}</aside>
		{:then tools}
			<tools.default
				{chat}
				onclose={() => (toolsOpen = false)}
				oninsert={(md) => {
					if (chat.voiceMode) void chat.setVoiceMode(false);
					if (narrow) toolsOpen = false;
					queueMicrotask(() => composer?.fill(md));
				}}
			/>
		{:catch}
			<aside class="panel" role="alert">{t.workspace.toolsError} <button type="button" onclick={() => (toolsOpen = false)}>{t.workspace.close}</button></aside>
		{/await}
	{/if}
	{#if contextOpen && paired}
		{#await import('#lib/demo/context/ContextPanel.svelte')}
			<aside class="panel" role="status">{t.context.loading}</aside>
		{:then context}
			<context.default {chat} bind:focus={contextFocus} bind:subagent={contextSubagent} onclose={() => ((contextOpen = false), (contextFocus = null), (contextSubagent = null))} onsince={(n) => (contextSince = n)} onmarked={() => chat.conversation && contextMarks++} />
		{:catch}
			<aside class="panel" role="alert">{t.workspace.toolsError} <button type="button" onclick={() => (contextOpen = false)}>{t.workspace.close}</button></aside>
		{/await}
	{/if}
	{#if narrow && (sidebarOpen || ((toolsOpen || contextOpen) && paired))}
		<button type="button" class="backdrop" in:fade out:fade={{ out: true }} aria-label={t.workspace.close} onclick={() => ((sidebarOpen = false), (toolsOpen = false), (contextOpen = false))}></button>
	{/if}
</div>
{/key}

{#if chat.settingsTab}
	{#await import('#lib/demo/settings/SettingsDialog.svelte')}
		<span class="sr-only" role="status">Loading settings…</span>
	{:then dialog}
		<dialog.default {chat} initialTab={chat.settingsTab} onclose={() => (chat.settingsTab = null)} />
	{:catch}
		<div class="banner" role="alert">Could not load settings. <button type="button" class="link" onclick={() => (chat.settingsTab = null)}>{t.workspace.close}</button></div>
	{/await}
{/if}

{#if agentSheet && paired}
	<button type="button" class="sheet-scrim" aria-label={t.workspace.close} onclick={() => (agentSheet = false)}></button>
	<div class="agent-sheet" role="dialog" aria-modal="true" aria-label={t.header.chooseAgent}>
		<span class="grip" aria-hidden="true"></span>
		<h2>{t.header.chooseAgent}</h2>
		<ul>
			{#each chat.info?.agents ?? [] as agent (agent.id)}
				<li>
					<button type="button" class:current={agent.id === chat.agentId} onclick={() => pickAgent(agent.id)} aria-current={agent.id === chat.agentId ? 'true' : undefined}>
						<span class="agent-dot" class:on={agent.available} aria-hidden="true"></span>
						<span class="agent-text"><strong>{agent.name}</strong><small>{agent.available ? t.header.agentReady : t.header.agentMissing}</small></span>
						{#if agent.id === chat.agentId}<Icon name="check" size={18} />{/if}
					</button>
				</li>
			{/each}
		</ul>
	</div>
{/if}

<div class="toasts" aria-live="polite">
	{#each chat.toasts as toast (toast.id)}<div class="toast"><span class="from">{t.workspace.fromAgent}</span>{toast.text}</div>{/each}
</div>

{#if chat.previewDoc}
	{@const doc = chat.previewDoc}
	<AttachmentPreview
		name={doc.name}
		mime={doc.mime}
		size={doc.size}
		text={doc.text}
		url={doc.url}
		loading={doc.loading}
		error={doc.error}
		extract={chat.status === 'online' && isExtractableDocument(doc.mime, doc.name) && doc.workspacePath
			? (opts) => chat.extractDocument({ path: doc.workspacePath, ...(opts ?? {}) })
			: undefined}
		onclose={() => {
			if (doc.url?.startsWith('blob:')) URL.revokeObjectURL(doc.url);
			if (chat.previewDoc === doc) chat.previewDoc = null;
		}}
	/>
{/if}

<CommandPalette {chat} open={paletteOpen} onclose={() => (paletteOpen = false)} onopenshortcuts={() => (shortcutsOpen = true)} />
<ShortcutsModal open={shortcutsOpen} onclose={() => (shortcutsOpen = false)} />

<style>
	.app {
		height: var(--app-height, 100dvh);
		display: grid;
		grid-template-columns: 1fr;
		padding-right: var(--doc-split-w, 0px);
		box-sizing: border-box;
	}
	.app.with-sidebar {
		grid-template-columns: var(--sidebar-w, 276px) 1fr;
	}
	.app.with-tools {
		grid-template-columns: 1fr 320px;
	}
	.app.with-sidebar.with-tools {
		grid-template-columns: var(--sidebar-w, 276px) 1fr 320px;
	}
	.icon-button .count {
		position: absolute;
		top: 1px;
		right: 0;
		min-width: 14px;
		height: 14px;
		padding: 0 3px;
		box-sizing: border-box;
		border-radius: 7px;
		background: var(--warn);
		color: #fff;
		font: 600 10px/14px var(--sans);
		text-align: center;
	}
	/* The context is read, not glanced at: wider. */
	.app.with-context {
		grid-template-columns: 1fr minmax(360px, 30vw);
	}
	.app.with-sidebar.with-context {
		grid-template-columns: var(--sidebar-w, 276px) 1fr minmax(360px, 30vw);
	}
	main {
		position: relative;
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}
	.drop-overlay {
		position: absolute;
		inset: 54px 12px 12px;
		z-index: 30;
		border: 2px dashed var(--accent);
		border-radius: 16px;
		background: color-mix(in srgb, var(--accent-soft) 72%, var(--bg) 28%);
		backdrop-filter: blur(4px);
		-webkit-backdrop-filter: blur(4px);
		display: grid;
		place-items: center;
		pointer-events: none;
	}
	.drop-pill {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		padding: 10px 18px;
		border-radius: 999px;
		background: var(--card);
		border: 1px solid var(--accent-line);
		color: var(--text);
		font-size: 14px;
		font-weight: 550;
		box-shadow: var(--shadow-lg);
	}
	header {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 10px 14px;
		min-height: 54px;
		border-bottom: 1px solid var(--line);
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
		position: relative;
		cursor: pointer;
		flex-shrink: 0;
		width: 32px;
		height: 32px;
		border-radius: 6px;
		display: grid;
		place-items: center;
		color: var(--muted);
	}
	.icon-button:hover,
	.icon-button.active {
		background: var(--hover);
		color: var(--text);
	}
	.icon-button.active {
		color: var(--accent);
	}
	.agent-pick {
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		border-radius: 6px;
		padding: 0 8px;
		height: 34px;
		font-size: 15.5px;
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
		margin: 10px 14px 0;
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 12px;
		border: 1px solid var(--accent-line);
		background: var(--accent-soft);
		border-radius: 8px;
		padding: 12px 14px;
		font-size: 13.5px;
	}
	.install-text {
		display: grid;
		gap: 6px;
		min-width: 0;
		flex: 1;
	}
	.install-cmd {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.install-cmd code {
		font-family: var(--mono);
		background: var(--card);
		border: 1px solid var(--line);
		padding: 2px 6px;
		border-radius: 4px;
	}
	.install-note {
		color: var(--muted);
	}
	.install-actions {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-shrink: 0;
		flex-wrap: wrap;
	}
	.small {
		padding: 5px 10px;
		font-size: 12.5px;
	}
	.status {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-family: var(--mono);
		font-size: 11.5px;
		color: var(--muted);
		white-space: nowrap;
		flex-shrink: 0;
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
		font-family: var(--mono);
		font-size: 11px;
		padding: 3px 8px;
		border-radius: 4px;
		white-space: nowrap;
		flex-shrink: 0;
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
		padding: 20px 0 8vh;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 12px;
	}
	.hero h1 {
		margin: 0;
		font-size: clamp(24px, 3.6vw, 30px);
		font-weight: 650;
		letter-spacing: -0.025em;
		text-align: center;
	}
	.sub {
		margin: 0 0 8px;
		color: var(--muted);
		font-size: 14px;
		text-align: center;
		overflow-wrap: anywhere;
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		align-items: center;
		gap: 4px 8px;
	}
	.sub .where {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		min-width: 0;
	}
	.sub .where :global(svg) {
		flex: none;
		opacity: 0.7;
	}
	.sub .dot {
		color: var(--faint);
	}
	.agent-button {
		all: unset;
		box-sizing: border-box;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		min-height: 44px;
		padding: 0 10px;
		border-radius: 10px;
		font-size: 16px;
		font-weight: 600;
		cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}
	.agent-button:active {
		background: var(--hover);
	}
	.agent-button:disabled {
		opacity: 0.6;
	}
	.agent-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		max-width: 52vw;
	}
	.sheet-scrim {
		all: unset;
		position: fixed;
		inset: 0;
		z-index: 80;
		background: rgb(0 0 0 / 0.3);
		animation: fade 0.15s ease-out;
	}
	.agent-sheet {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		z-index: 81;
		max-height: 80vh;
		overflow-y: auto;
		box-sizing: border-box;
		background: var(--card);
		border-radius: 20px 20px 0 0;
		box-shadow: var(--shadow-lg);
		padding: 8px 12px max(16px, env(safe-area-inset-bottom));
		display: flex;
		flex-direction: column;
		animation: sheet-up 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes sheet-up {
		from {
			transform: translateY(100%);
		}
	}
	.agent-sheet .grip {
		align-self: center;
		width: 36px;
		height: 5px;
		border-radius: 3px;
		background: var(--line-strong);
		margin-bottom: 8px;
	}
	.agent-sheet h2 {
		margin: 0 8px 8px;
		font-size: 17px;
		font-weight: 600;
	}
	.agent-sheet ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.agent-sheet li button {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 56px;
		padding: 8px;
		border-radius: 12px;
		cursor: pointer;
		color: var(--text);
		-webkit-tap-highlight-color: transparent;
	}
	.agent-sheet li button:active,
	.agent-sheet li button.current {
		background: var(--panel);
	}
	.agent-sheet li button :global(svg) {
		color: var(--accent);
		flex: none;
	}
	.agent-dot {
		width: 9px;
		height: 9px;
		border-radius: 50%;
		background: var(--line-strong);
		flex: none;
		margin-left: 4px;
	}
	.agent-dot.on {
		background: var(--ok);
	}
	.agent-text {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.agent-text strong {
		font-size: 16px;
		font-weight: 550;
	}
	.agent-text small {
		font-size: 13px;
		color: var(--muted);
	}
	.hero-composer {
		width: 100%;
	}
	.setup-box,
	.signin-nudge {
		width: 100%;
		box-sizing: border-box;
		border: 1px solid var(--line);
		background: var(--card);
		border-radius: 10px;
		padding: 14px 16px;
		display: grid;
		gap: 10px;
		box-shadow: var(--shadow);
	}
	.setup-head strong {
		font-size: 14.5px;
	}
	.setup-head p {
		margin: 3px 0 0;
		font-size: 13px;
		color: var(--muted);
	}
	.setup-list {
		display: grid;
		gap: 8px;
	}
	.setup-item {
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 10px 12px;
		background: var(--panel);
	}
	.setup-row,
	.nudge-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		flex-wrap: wrap;
	}
	.nudge-actions {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.suggestions {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 8px;
		margin-top: 6px;
	}
	.suggestions button {
		background: var(--card);
		color: var(--muted);
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 7px 12px;
		font-size: 13px;
		font-weight: 450;
	}
	.suggestions button:hover:not(:disabled) {
		background: var(--hover);
		border-color: var(--line-strong);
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
		border-radius: 8px;
		padding: 12px 14px 12px 16px;
		font-size: 14px;
		margin-bottom: 12px;
	}
	.resume button {
		flex: none;
		border-radius: 6px;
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
		border-radius: 8px;
		padding: 10px 14px;
		margin-bottom: 10px;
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
	.link:hover {
		color: var(--text);
		text-decoration: underline;
	}
	.dock {
		padding: 0 20px max(14px, env(safe-area-inset-bottom));
	}
	.term-loading {
		padding: 10px 14px;
		border-top: 1px solid var(--line);
		background: var(--panel);
		font-family: var(--mono);
		font-size: 12px;
		color: var(--muted);
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
	}
	.backdrop {
		all: unset;
		position: fixed;
		inset: 0;
		z-index: 9;
		background: rgba(0, 0, 0, 0.34);
	}
	.dock > :global(.composer),
	.dock > :global(.voice-wrap) {
		max-width: 760px;
		margin-left: auto;
		margin-right: auto;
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
		border-radius: 8px;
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
	@media (max-width: 960px) {
		.app {
			padding-right: 0;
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
			width: min(300px, 86vw);
			z-index: 10;
			box-shadow: var(--shadow-lg);
		}
		.app.with-tools :global(.panel) {
			position: fixed;
			inset: 0 0 0 auto;
			width: min(340px, 90vw);
			z-index: 10;
		}
		.app.with-context :global(.panel) {
			width: min(440px, 94vw);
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
	/* Keyboard shortcuts mean nothing on a touch screen. */
	@media (hover: none) and (pointer: coarse) {
		.sc-help {
			display: none;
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
			min-height: 50px;
			gap: 4px;
		}
		.icon-button {
			width: 44px;
			height: 44px;
			border-radius: 10px;
		}
		.agent-pick {
			font-size: 15px;
			min-width: 0;
		}
		.agent-pick select {
			max-width: 44vw;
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
			font-size: 23px;
		}
		.sub {
			font-size: 13.5px;
		}
		/* Suggestions stacked, whole, one per row: nothing cut off at the edge. */
		.suggestions {
			flex-direction: column;
			flex-wrap: nowrap;
			align-self: stretch;
			gap: 8px;
			margin-top: 14px;
		}
		.suggestions button {
			width: 100%;
			min-height: 48px;
			white-space: normal;
			text-align: left;
			border-radius: 12px;
			padding: 11px 14px;
			font-size: 14.5px;
			line-height: 1.4;
			color: var(--text);
		}
		/* The keyboard is up (or the screen is short): just the question over the composer. */
		.hero.compact {
			padding: 12px 0;
			margin-bottom: 0;
		}
		.hero.compact .sub,
		.hero.compact .suggestions {
			display: none;
		}
		.hero.compact h1 {
			font-size: 20px;
		}
		/* The tools panel is the whole screen on a phone. */
		.app.with-tools :global(.panel) {
			left: 0;
			width: auto;
			box-sizing: border-box;
		}
		.dock {
			padding: 0 10px max(8px, env(safe-area-inset-bottom));
		}
		.resume {
			flex-direction: column;
			align-items: stretch;
			text-align: left;
		}
	}
</style>
