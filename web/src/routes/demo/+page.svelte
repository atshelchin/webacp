<script lang="ts">
	import { Hub } from '#lib/demo/chat/hub.svelte.ts';
	import Icon from '#lib/demo/ui/Icon.svelte';
	import Markdown from '#lib/demo/render/Markdown.svelte';
	import Thought from '#lib/demo/cards/Thought.svelte';
	import ToolRow from '#lib/demo/cards/ToolRow.svelte';
	import PermissionCard from '#lib/demo/cards/PermissionCard.svelte';
	import PlanCard from '#lib/demo/cards/PlanCard.svelte';
	import Composer from '#lib/demo/ui/Composer.svelte';
	import Sidebar from '#lib/demo/ui/Sidebar.svelte';
	import PairingView from '#lib/demo/devices/PairingView.svelte';
	import ToolsPanel from '#lib/demo/tools/ToolsPanel.svelte';
	import FormCard from '#lib/demo/cards/FormCard.svelte';
	import WidgetFrame from '#lib/demo/render/WidgetFrame.svelte';
	import DeviceCard from '#lib/demo/cards/DeviceCard.svelte';
	import VoiceBubble from '#lib/demo/voice/VoiceBubble.svelte';
	import VoiceBar from '#lib/demo/voice/VoiceBar.svelte';
	import UpdateCard from '#lib/demo/cards/UpdateCard.svelte';
	import GraphCard from '#lib/demo/render/GraphCard.svelte';
	import ChartCard from '#lib/demo/render/ChartCard.svelte';
	import RichText from '#lib/demo/render/RichText.svelte';
	import ImageViewer from '#lib/demo/files/ImageViewer.svelte';
	import { installGuide } from '#lib/demo/devices/agent-install.ts';
	import FileCard from '#lib/demo/files/FileCard.svelte';
	import FileViewer from '#lib/demo/files/FileViewer.svelte';

	// Several conversations run at once; the page shows one of them.
	const hub = new Hub();
	hub.init();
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

	const narrow = typeof window !== 'undefined' && window.matchMedia('(max-width: 860px)').matches;
	let sidebarOpen = $state(!narrow);
	// On a phone the composer sits at the bottom even before the first message.
	let phone = $state(typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches);
	$effect(() => {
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
			query.removeEventListener('change', update);
			viewport?.removeEventListener('resize', fit);
			viewport?.removeEventListener('scroll', fit);
		};
	});
	// The folder, short: its last two parts.
	const shortCwd = $derived(chat.inAppFolder ? "this app's own folder" : chat.cwd.split('/').filter(Boolean).slice(-2).join('/'));
	let toolsOpen = $state(false);
	let scroller: HTMLElement | undefined = $state();
	let content: HTMLElement | undefined = $state();
	let atBottom = $state(true);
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
	let copiedId = $state(0);
	async function copyMessage(id: number, text: string) {
		await navigator.clipboard.writeText(text);
		copiedId = id;
		setTimeout(() => (copiedId = 0), 1500);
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
						<p class="sub">It works in <code title={chat.cwd}>{shortCwd || '…'}</code> on {chat.info?.name ?? 'your computer'}, and asks before it acts.</p>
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
			<div class="scroller" bind:this={scroller} onscroll={onScroll}>
				<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
				<div class="thread" bind:this={content} onclick={openImage}>
					{#if chat.checkNotice}<div class="banner"><Icon name="check" size={15} /> {chat.checkNotice} <button class="link" onclick={() => (chat.checkNotice = '')}>Dismiss</button></div>{/if}
					{#each chat.items as item, i (item.id)}
						{#if item.kind === 'user'}
							<div class="user">
								{#if item.attachments?.length}
									<div class="attached">
										{#each item.attachments as a, i (i)}
											{#if a.src}<img src={a.src} alt={a.name} />
											{:else if a.pasted}
												<details class="pasted">
													<summary><Icon name="pasted" size={14} /><span>{a.name}</span><small>Pasted text · {a.pasted.split('\n').length} lines</small></summary>
													<pre>{a.pasted}</pre>
												</details>
											{:else}<span class="file"><Icon name="file" size={14} />{a.name}</span>{/if}
										{/each}
									</div>
								{/if}
								{#if item.audio}<VoiceBubble url={item.audio.url} seconds={item.audio.seconds} />{/if}
								{#if item.text}<div class="bubble">{item.text}</div>{/if}
								{#if item.segments && item.segments.some((s) => !s.main)}
									<div class="speaker-segments" aria-label="Other voices" title="Only the main speaker is kept; these stretches were other voices"><span class="ignored">Also heard other voices — left out</span></div>
								{/if}
							</div>
						{:else if item.kind === 'agent'}
							<div class="agent">
								<RichText text={item.text} {chat} />
								<!-- Once per reply: after its last piece (the next item is the person's). -->
								{#if chat.items[i + 1] ? chat.items[i + 1].kind === 'user' : !chat.busy}
								<div class="msg-actions">
									<button onclick={() => copyMessage(item.id, item.text)} aria-label="Copy the reply" title="Copy"><Icon name={copiedId === item.id ? 'check' : 'copy'} size={15} /></button>
									<button class:on={chat.speakingId === item.id} onclick={() => chat.readAloud(item)} aria-label={chat.speakingId === item.id ? 'Stop reading' : 'Read aloud'} title={chat.speakingId === item.id ? 'Stop reading' : 'Read aloud'}><Icon name={chat.speakingId === item.id ? 'stop' : 'speaker'} size={15} /></button>
								</div>
								{/if}
							</div>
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
						{:else if item.kind === 'form'}
							<FormCard spec={item.spec} answered={item.values} agent={chat.agentName || 'The agent'} onanswer={(v) => chat.answerForm(item, v)} />
						{:else if item.kind === 'widget' && item.figure && placed.has(item.figure)}
							<!-- placed in the agent's message -->
						{:else if item.kind === 'widget'}
							<WidgetFrame title={item.title} html={item.html} onreply={(text) => chat.sendFromWidget(item.title, text)} />
						{:else if item.kind === 'device'}
							<DeviceCard request={item.request} outcome={item.outcome} agent={chat.agentName || 'The agent'} onfinish={(o, r) => chat.finishDevice(item, o, r)} />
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
					{/each}
					{#if chat.updating}<div class="working"><span class="dots"><i></i><i></i><i></i></span> Updating webacp on {chat.info?.name ?? 'your computer'}…</div>{/if}
					{#if starting}<div class="working"><span class="dots"><i></i><i></i><i></i></span> Starting {chat.agent?.name ?? 'the agent'}…</div>
					{:else if chat.busy && !chat.waitingPermissions.length}<div class="working"><span class="dots"><i></i><i></i><i></i></span></div>{/if}
				</div>
			</div>
			{#if !atBottom}<button class="to-bottom" onclick={toBottom} aria-label="Jump to the latest"><Icon name="arrow-down" size={16} /></button>{/if}
			<div class="dock">
				{#if chat.voiceMode}<VoiceBar {chat} />{:else}<Composer {chat} />{/if}
				<p class="fine">Runs on your computer. The agent asks before commands and file changes; you answer here.</p>
			</div>
		{/if}
	</main>

	{#if toolsOpen && paired}<ToolsPanel {chat} onclose={() => (toolsOpen = false)} />{/if}
	{#if narrow && (sidebarOpen || (toolsOpen && paired))}
		<button class="backdrop" aria-label="Close" onclick={() => ((sidebarOpen = false), (toolsOpen = false))}></button>
	{/if}
</div>
{#if viewing}<ImageViewer src={viewing.src} alt={viewing.alt} onclose={() => (viewing = null)} />{/if}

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
		flex-direction: column;
		align-items: flex-end;
		gap: 6px;
		margin-top: 10px;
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
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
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
	.agent:hover .msg-actions,
	.agent:last-child .msg-actions,
	.msg-actions:has(.on) {
		opacity: 1;
	}
	@media (hover: none) {
		.msg-actions {
			opacity: 1;
		}
	}
	.msg-actions button.on {
		color: var(--accent);
	}
	.msg-actions button {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		padding: 5px;
		border-radius: 6px;
		display: flex;
	}
	.msg-actions button:hover {
		background: var(--hover);
		color: var(--text);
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
		.scroller {
			padding: 0 14px;
		}
		.dock {
			padding: 0 10px max(8px, env(safe-area-inset-bottom));
		}
		.fine {
			display: none;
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
		.resume {
			flex-direction: column;
			align-items: stretch;
			text-align: left;
		}
	}
</style>
