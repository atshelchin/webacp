<script lang="ts">
	// Left-rail Settings & Computer Console window:
	// - When !chat.device && !chat.account: compact single-pane Connection dialog
	//   preserving clean keyboard focus order (Close -> Relay -> Turn on).
	// - When chat.device || chat.account: fixed-height two-column window with left
	//   navigation rail (Computer, Agents, Voice, Account, General & Relay) so
	//   switching sections never jumps dialog height or buries settings in one scroll.
	import '../ui/controls.css';
	import './settings.css';
	import { commandRelay } from '../../../../../clients/ts/install.ts';
	import { onMount, untrack } from 'svelte';
	import { lang, setLang, ui } from '#lib/i18n.ts';
	import AccountPanel from './AccountPanel.svelte';
	import AgentsPanel from './AgentsPanel.svelte';
	import Icon from '../ui/Icon.svelte';
	import VoicePanel from '../voice/VoicePanel.svelte';
	import { permission as notifyPermission, supported as notifySupported } from '../chat/notifications.ts';
	import { atLeast, type Chat } from '../chat/chat.svelte.ts';

	type Tab = 'computer' | 'agents' | 'voice' | 'account' | 'connection';

	const PUBLIC_RELAY = 'wss://relay.webacp.dev';
	const LOCAL_RELAY = 'ws://127.0.0.1:8787';

	let {
		chat,
		initialTab = 'computer',
		onclose
	}: {
		chat: Chat;
		initialTab?: Tab;
		onclose: () => void;
	} = $props();

	let dialog: HTMLDialogElement;
	let pressedBackdrop = false;
	let notifyState = $state(notifyPermission());
	let relay = $state(untrack(() => chat.relay));
	let relayError = $state('');
	let confirmingForget = $state(false);
	let copiedOrigin = $state(false);
	let tab = $state<Tab>(
		untrack(() => {
			if (!chat.device) return chat.account ? (initialTab === 'connection' ? 'connection' : 'account') : 'connection';
			return initialTab;
		})
	);

	const t = $derived(ui($lang).settings);
	/** A phone: the settings are the whole screen, a list of sections first, then one section with a way back. */
	const phone = typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches;
	let view = $state<'list' | 'section'>(untrack(() => (phone && (initialTab === 'computer' || !chat.device) ? 'list' : 'section')));
	const listing = $derived(phone && view === 'list');
	const open = (next: Tab) => ((tab = next), (view = 'section'));
	const tabTitle = $derived(
		tab === 'computer' ? t.tabs.computer : tab === 'agents' ? t.tabs.agents : tab === 'voice' ? t.tabs.voice : tab === 'account' ? t.tabs.account : t.tabs.connection
	);
	/** The relay and other things only people running their own servers change. */
	const customRelay = $derived(chat.relay !== PUBLIC_RELAY);
	const hasDeviceOrAccount = $derived(!!chat.device || !!chat.account);
	const computer = $derived(chat.info?.name ?? chat.device?.name ?? 'This computer');
	const origin = typeof location !== 'undefined' ? location.origin : 'https://webacp.dev';
	const configSnippet = $derived(`manage_origins = ["${origin}"]`);
	const availableAgentCount = $derived(chat.info?.agents.filter((a) => a.available).length ?? 0);

	onMount(() => {
		dialog.showModal();
		// Nothing focused for show: Tab goes to the first control (keydown below).
		dialog.focus();
		if (chat.device && chat.status === 'online' && chat.info?.manage) {
			void chat.loadManage();
		}
	});

	async function turnOn() {
		await chat.enableNotifications();
		notifyState = notifyPermission();
	}

	function useRelay(event: SubmitEvent) {
		event.preventDefault();
		try {
			const next = commandRelay(relay.trim());
			dialog.close();
			void chat.hub.useRelay(next);
		} catch (error) {
			relayError = (error as Error).message;
		}
	}

	function pickPreset(preset: string) {
		relay = preset;
		relayError = '';
		if (preset !== chat.relay) {
			dialog.close();
			void chat.hub.useRelay(preset);
		}
	}

	function confirmForget() {
		confirmingForget = false;
		dialog.close();
		chat.forgetDevice();
	}

	async function copyOriginSnippet() {
		try {
			await navigator.clipboard.writeText(configSnippet);
			copiedOrigin = true;
			setTimeout(() => (copiedOrigin = false), 1500);
		} catch {
			// selectable manually
		}
	}

	function openTerminal() {
		chat.settingsTab = null;
		dialog.close();
		chat.terminalOpen = true;
	}

	function keydown(event: KeyboardEvent) {
		if (event.key === 'Escape') event.stopPropagation();
		if (event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
		const controls = dialog.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled, textarea:enabled, a[href]');
		if (!controls.length) return;
		const first = controls[0];
		const last = controls[controls.length - 1];
		if (event.target === dialog || event.target === (event.shiftKey ? first : last)) {
			event.preventDefault();
			(event.shiftKey ? last : first).focus();
		}
	}
</script>

<dialog
	bind:this={dialog}
	class:split={hasDeviceOrAccount}
	class:phone
	tabindex="-1"
	aria-labelledby="settings-title"
	{onclose}
	onkeydown={keydown}
	onpointerdown={(event) => (pressedBackdrop = event.target === dialog)}
	onclick={(event) => { if (pressedBackdrop && event.target === dialog) dialog.close(); }}
>
	<header>
		{#if phone && hasDeviceOrAccount && !listing}
			<button type="button" class="back demo-icon" onclick={() => (view = 'list')} aria-label={t.back}><Icon name="chevron-down" size={20} /></button>
		{/if}
		<h2 id="settings-title">{phone && hasDeviceOrAccount && !listing ? tabTitle : t.title}</h2>
		<button type="button" class="close demo-icon" onclick={() => dialog.close()} aria-label={t.closeLabel}><Icon name="x" size={18} /></button>
	</header>

	{#if !hasDeviceOrAccount}
		<div class="body compact-body">
			<section class="panel-sec">
				<h3>{t.connection.heading}</h3>
				<details class="advanced" open={customRelay || !!relayError}>
					<summary>{t.advanced}<span class="adv-sub">{t.advancedRelay}</span></summary>
					<form class="relay" onsubmit={useRelay}>
						<label for="relay">{t.connection.relay}</label>
						<div class="field">
							<input id="relay" bind:value={relay} spellcheck="false" />
							<button type="submit" class="ghost demo-secondary" disabled={relay.trim() === chat.relay}>{t.connection.use}</button>
						</div>
						{#if relayError}<p role="alert">{relayError}</p>{/if}
					</form>
				</details>
				<div class="line">
					<div>
						<div class="label">{t.connection.notifications}</div>
						<div class="sub">{t.connection.notificationsSub}</div>
					</div>
					{#if notifyState === 'granted'}
						<span class="state on">{t.connection.on}</span>
					{:else if notifyState === 'denied'}
						<span class="state warn">{t.connection.blocked}</span>
					{:else if notifyState === 'unsupported' || !notifySupported()}
						<span class="state">{t.connection.unavailable}</span>
					{:else}
						<button type="button" class="ghost demo-secondary" onclick={turnOn}>{t.connection.turnOn}</button>
					{/if}
				</div>
			</section>
		</div>
	{:else}
		<div class="workspace-shell" class:listing>
			<div class="nav-rail" role="tablist" aria-label={t.consoleTitle}>
				{#if chat.device}
					<button type="button" role="tab" aria-selected={tab === 'computer'} class:on={tab === 'computer'} onclick={() => open('computer')}>
						<Icon name="computer" size={15} />
						<span>{t.tabs.computer}</span>
						<span class="chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
					</button>
					<button type="button" role="tab" aria-selected={tab === 'agents'} class:on={tab === 'agents'} onclick={() => open('agents')}>
						<Icon name="tool" size={15} />
						<span>{t.tabs.agents}</span>
						{#if availableAgentCount > 0}<span class="rail-badge">{availableAgentCount}</span>{/if}
						<span class="chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
					</button>
					<button type="button" role="tab" aria-selected={tab === 'voice'} class:on={tab === 'voice'} onclick={() => open('voice')}>
						<Icon name="speaker" size={15} />
						<span>{t.tabs.voice}</span>
						<span class="chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
					</button>
				{/if}
				<button type="button" role="tab" aria-selected={tab === 'account'} class:on={tab === 'account'} onclick={() => open('account')}>
					<Icon name="key" size={15} />
					<span>{t.tabs.account}</span>
					<span class="chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
				</button>
				<button type="button" role="tab" aria-selected={tab === 'connection'} class:on={tab === 'connection'} onclick={() => open('connection')}>
					<Icon name="globe" size={15} />
					<span>{t.tabs.connection}</span>
					<span class="chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
				</button>
			</div>

			<div class="pane">
				{#if tab === 'computer' && chat.device}
					<section class="panel-sec">
						<h3>{t.computer.heading}</h3>
						<div class="computer-card">
							<div class="computer">
								<span class="dot demo-presence" class:on={chat.status === 'online'}></span>
								<div>
									<strong>{computer}</strong>
									<div class="sub">
										{chat.status === 'online' ? t.computer.online : t.computer.offline}{chat.info?.version ? ` · webacp ${chat.info.version}` : ''}{chat.manageOs ? ` · ${chat.manageOs}` : ''}
									</div>
								</div>
							</div>
							<div class="actions wrap">
								{#if chat.info?.manage && chat.status === 'online'}
									<button type="button" class="ghost demo-secondary" onclick={openTerminal}>
										<Icon name="terminal" size={13} /> {t.computer.openTerminal}
									</button>
									<button type="button" class="ghost demo-secondary" onclick={() => void chat.restartComputer()}>
										{t.computer.restart}
									</button>
								{/if}
								<button type="button" class="ghost demo-secondary" onclick={() => (dialog.close(), chat.beginPairing(true))}>
									<Icon name="plus" size={13} /> {t.computer.addComputer}
								</button>
							</div>
							{#if chat.manageNote}<p class="sub">{chat.manageNote}</p>{/if}
						</div>

						{#if chat.info && !chat.info.manage}
							<details class="advanced">
							<summary>{t.advanced}<span class="adv-sub">{t.advancedManage}</span></summary>
							<div class="origin-box">
								<p class="sub">{!atLeast(chat.info.version, '0.6.0') ? t.agents.unsupported(chat.info.version) : t.agents.originDenied(origin)}</p>
								{#if atLeast(chat.info.version, '0.6.0')}
									<div class="snippet-row">
										<code>{configSnippet}</code>
										<button type="button" class="ghost demo-secondary small" onclick={copyOriginSnippet}>
											<Icon name={copiedOrigin ? 'check' : 'copy'} size={13} />
											{copiedOrigin ? t.agents.copied : t.agents.copy}
										</button>
									</div>
								{/if}
							</div>
							</details>
						{/if}

						{#if chat.pairing && chat.pairing.devices.length > 1}
							<div class="sub-block">
								<h3>{t.computer.pairedComputers}</h3>
								<ul class="demo-settings-list">
									{#each chat.pairing.devices as d (d.id)}
										{@const isCur = d.id === chat.device.id}
										<li>
											<div class="computer-row-left">
												<span class="dot demo-presence" class:on={isCur ? chat.status === 'online' : chat.online[d.id] === true}></span>
												<strong>{chat.deviceLabel(d)}</strong>
												{#if isCur}<span class="tag">{t.computer.activeTag}</span>{/if}
											</div>
											{#if !isCur}
												<button type="button" class="ghost demo-secondary small" onclick={() => void chat.selectDevice(d.id)}>
													{t.computer.switchBtn}
												</button>
											{/if}
										</li>
									{/each}
								</ul>
							</div>
						{/if}

						<div class="danger-zone">
							{#if confirmingForget}
								<p class="danger-msg">{t.computer.forgetWarning(computer)}</p>
								<div class="danger-btns">
									<button type="button" class="danger-confirm" onclick={confirmForget}>{t.computer.confirmForget}</button>
									<button type="button" class="ghost demo-secondary small" onclick={() => (confirmingForget = false)}>{t.computer.cancel}</button>
								</div>
							{:else}
								<button type="button" class="text danger demo-link" onclick={() => (confirmingForget = true)}>
									{t.computer.forgetComputer}
								</button>
							{/if}
						</div>
					</section>
				{:else if tab === 'agents' && chat.device}
					<section class="panel-sec">
						<h3>{t.tabs.agents}</h3>
						<AgentsPanel {chat} onterminal={openTerminal} />
					</section>
				{:else if tab === 'voice' && chat.device}
					<section class="panel-sec">
						<h3>{t.computer.voiceHeading}</h3>
						<VoicePanel {chat} />
					</section>
				{:else if tab === 'account'}
					<section class="panel-sec">
						<h3>{t.account.heading}</h3>
						<AccountPanel {chat} />
					</section>
				{:else}
					<section class="panel-sec">
						<h3>{t.connection.heading}</h3>
						<div class="lang-row">
							<div>
								<div class="label">{t.connection.language}</div>
							</div>
							<div class="seg" role="group" aria-label={t.connection.language}>
								<button type="button" class:on={$lang === 'en'} onclick={() => setLang('en')}>English</button>
								<button type="button" class:on={$lang === 'zh'} onclick={() => setLang('zh')}>简体中文</button>
							</div>
						</div>

						<details class="advanced" open={customRelay || !!relayError}>
						<summary>{t.advanced}<span class="adv-sub">{t.advancedRelay}</span></summary>
						<form class="relay" onsubmit={useRelay}>
							<label for="relay">{t.connection.relay}</label>
							<div class="field">
								<input id="relay" bind:value={relay} spellcheck="false" />
								<button type="submit" class="ghost demo-secondary" disabled={relay.trim() === chat.relay}>{t.connection.use}</button>
							</div>
							{#if relayError}<p role="alert">{relayError}</p>{/if}
							<div class="presets">
								<span class="preset-label">{t.connection.relayPresets}:</span>
								<button type="button" class="preset-chip" class:on={chat.relay === PUBLIC_RELAY} onclick={() => pickPreset(PUBLIC_RELAY)}>
									{t.connection.publicRelay}
								</button>
								<button type="button" class="preset-chip" class:on={chat.relay === LOCAL_RELAY} onclick={() => pickPreset(LOCAL_RELAY)}>
									{t.connection.localRelay}
								</button>
							</div>
						</form>
						</details>

						<div class="line">
							<div>
								<div class="label">{t.connection.notifications}</div>
								<div class="sub">{t.connection.notificationsSub}</div>
							</div>
							{#if notifyState === 'granted'}
								<span class="state on">{t.connection.on}</span>
							{:else if notifyState === 'denied'}
								<span class="state warn">{t.connection.blocked}</span>
							{:else if notifyState === 'unsupported' || !notifySupported()}
								<span class="state">{t.connection.unavailable}</span>
							{:else}
								<button type="button" class="ghost demo-secondary" onclick={turnOn}>{t.connection.turnOn}</button>
							{/if}
						</div>
					</section>
				{/if}
			</div>
		</div>
	{/if}
</dialog>

<style>
	dialog::backdrop {
		background: rgb(0 0 0 / 0.36);
	}
	dialog[open] {
		display: flex;
		flex-direction: column;
		padding: 0;
		width: min(460px, calc(100vw - 24px));
		max-width: none;
		max-height: min(86dvh, 900px);
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--line);
		border-radius: 10px;
		box-shadow: var(--shadow-lg);
		overflow: hidden;
	}
	dialog.split[open] {
		width: min(780px, calc(100vw - 24px));
		height: min(580px, 84dvh);
	}
	dialog :global(button:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 13px 20px;
		border-bottom: 1px solid var(--line);
		flex: none;
	}
	h2 {
		margin: 0;
		font-size: 16px;
		font-weight: 650;
		letter-spacing: -0.01em;
	}
	.close,
	.back {
		width: 32px;
		height: 32px;
	}
	.back :global(svg) {
		transform: rotate(90deg);
	}
	dialog:focus {
		outline: none;
	}
	.chev {
		display: none;
	}
	.advanced {
		border-top: 1px solid var(--line);
		padding-top: 10px;
	}
	.advanced summary {
		cursor: pointer;
		font-size: 14px;
		font-weight: 500;
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 4px 8px;
		list-style: none;
	}
	.advanced summary::-webkit-details-marker {
		display: none;
	}
	.advanced summary::before {
		content: '';
		align-self: center;
		width: 6px;
		height: 6px;
		margin: 0 4px 0 2px;
		border-right: 1.5px solid var(--muted);
		border-bottom: 1.5px solid var(--muted);
		transform: rotate(-45deg);
		transition: transform 120ms ease;
	}
	.advanced[open] > summary::before {
		transform: rotate(45deg);
	}
	.advanced summary:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
		border-radius: 4px;
	}
	.adv-sub {
		font-size: 12.5px;
		font-weight: 400;
		color: var(--muted);
	}
	.advanced[open] > summary {
		margin-bottom: 12px;
	}
	.compact-body {
		overflow-y: auto;
		padding: 6px 20px 20px;
	}
	.workspace-shell {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: 196px 1fr;
	}
	.nav-rail {
		border-right: 1px solid var(--line);
		background: var(--sidebar);
		padding: 12px 10px;
		display: flex;
		flex-direction: column;
		gap: 4px;
		overflow-y: auto;
	}
	.nav-rail button {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 9px;
		padding: 8px 10px;
		border-radius: 6px;
		font-size: 13.5px;
		font-weight: 500;
		color: var(--muted);
	}
	.nav-rail button:hover {
		background: var(--hover);
		color: var(--text);
	}
	.nav-rail button.on {
		background: var(--card);
		color: var(--text);
		font-weight: 600;
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.05);
		border: 1px solid var(--line);
	}
	.rail-badge {
		margin-left: auto;
		font-family: var(--mono);
		font-size: 11px;
		padding: 1px 6px;
		border-radius: 4px;
		background: var(--panel);
		border: 1px solid var(--line);
		color: var(--muted);
	}
	.pane {
		min-width: 0;
		overflow-y: auto;
		padding: 18px 24px 24px;
	}
	.panel-sec {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	h3 {
		margin: 0;
		font-family: var(--mono);
		font-size: 12px;
		font-weight: 600;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.computer-card {
		display: grid;
		gap: 12px;
		padding: 14px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--card);
	}
	.computer {
		display: flex;
		align-items: center;
		gap: 10px;
		font-size: 14px;
	}
	.computer-row-left {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.tag {
		font-size: 11px;
		color: var(--accent);
		background: var(--accent-soft);
		border: 1px solid var(--accent-line);
		border-radius: 4px;
		padding: 1px 6px;
	}
	.sub-block {
		display: grid;
		gap: 8px;
	}
	.origin-box {
		display: grid;
		gap: 10px;
		padding: 12px 14px;
		border-radius: 8px;
		background: var(--panel);
		border: 1px solid var(--line);
	}
	.snippet-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 8px 10px;
		border-radius: 6px;
		background: var(--code-bg);
		color: var(--code-fg);
		flex-wrap: wrap;
	}
	.snippet-row code {
		font-size: 12.5px;
		user-select: all;
		word-break: break-all;
	}
	.sub {
		font-size: 12.5px;
		color: var(--muted);
		margin: 2px 0 0;
		line-height: 1.5;
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.actions button {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
	.small {
		padding: 5px 10px;
		font-size: 12.5px;
	}
	.danger-zone {
		padding-top: 8px;
		border-top: 1px solid var(--line);
		display: grid;
		gap: 8px;
	}
	.danger-msg {
		margin: 0;
		font-size: 13px;
		color: var(--bad);
	}
	.danger-btns {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.danger-confirm {
		background: var(--bad);
		border-color: var(--bad);
		color: #fff;
		padding: 5px 12px;
		font-size: 12.5px;
	}
	button.text.danger {
		color: var(--bad);
		justify-self: start;
	}
	button.text:hover {
		text-decoration: underline;
	}
	.lang-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding-bottom: 12px;
		border-bottom: 1px solid var(--line);
	}
	.seg {
		display: inline-flex;
		padding: 2px;
		border: 1px solid var(--line);
		border-radius: 6px;
		background: var(--panel);
	}
	.seg button {
		all: unset;
		cursor: pointer;
		padding: 4px 10px;
		font-size: 12.5px;
		font-weight: 500;
		color: var(--muted);
		border-radius: 4px;
	}
	.seg button.on {
		background: var(--card);
		color: var(--text);
		font-weight: 600;
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.06);
	}
	.relay label,
	.label {
		font-size: 14px;
		font-weight: 500;
	}
	.relay {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.field {
		display: flex;
		gap: 8px;
	}
	.field input {
		flex: 1;
		min-width: 0;
		font: inherit;
		font-family: var(--mono);
		font-size: 13px;
		padding: 6px 10px;
		border: 1px solid var(--line);
		border-radius: 6px;
		background: var(--card);
		color: var(--text);
	}
	.presets {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 6px;
	}
	.preset-label {
		font-size: 12px;
		color: var(--muted);
	}
	.preset-chip {
		all: unset;
		cursor: pointer;
		font-family: var(--mono);
		font-size: 11.5px;
		padding: 3px 8px;
		border-radius: 4px;
		border: 1px solid var(--line);
		background: var(--panel);
		color: var(--muted);
	}
	.preset-chip:hover {
		color: var(--text);
		border-color: var(--line-strong);
	}
	.preset-chip.on {
		border-color: var(--accent-line);
		background: var(--accent-soft);
		color: var(--accent);
	}
	.line {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding-top: 8px;
		border-top: 1px solid var(--line);
	}
	.state {
		font-size: 13px;
		color: var(--muted);
		white-space: nowrap;
	}
	.state.on {
		color: var(--ok);
	}
	.state.warn {
		color: var(--warn);
	}
	/* A phone: the whole screen; a list of sections, then one section with a way back. */
	@media (max-width: 640px) {
		dialog.phone[open],
		dialog.phone.split[open] {
			width: 100vw;
			height: var(--app-height, 100dvh);
			max-height: none;
			margin: 0;
			border: none;
			border-radius: 0;
			box-shadow: none;
			padding-top: env(safe-area-inset-top);
			padding-bottom: env(safe-area-inset-bottom);
			box-sizing: border-box;
		}
		header {
			padding: 6px 6px 6px 16px;
			min-height: 56px;
			box-sizing: border-box;
			gap: 4px;
		}
		header:has(.back) {
			padding-left: 4px;
		}
		h2 {
			flex: 1;
			font-size: 17px;
		}
		.close,
		.back {
			width: 44px;
			height: 44px;
			border-radius: 10px;
		}
		.workspace-shell {
			grid-template-columns: 1fr;
		}
		.workspace-shell:not(.listing) .nav-rail,
		.workspace-shell.listing .pane {
			display: none;
		}
		.nav-rail {
			border-right: none;
			background: var(--bg);
			padding: 16px;
			gap: 0;
		}
		.nav-rail button {
			min-height: 54px;
			padding: 0 12px 0 14px;
			gap: 14px;
			font-size: 16px;
			font-weight: 500;
			color: var(--text);
			background: var(--card);
			border: 1px solid var(--line);
			border-radius: 0;
			border-top-width: 0;
		}
		.nav-rail button:first-child {
			border-top-width: 1px;
			border-radius: 12px 12px 0 0;
		}
		.nav-rail button:last-child {
			border-radius: 0 0 12px 12px;
		}
		.nav-rail button.on {
			font-weight: 500;
			box-shadow: none;
			border: 1px solid var(--line);
			border-top-width: 0;
		}
		.nav-rail button.on:first-child {
			border-top-width: 1px;
		}
		.nav-rail button :global(svg) {
			color: var(--muted);
		}
		.rail-badge {
			font-size: 12px;
		}
		.chev {
			display: grid;
			margin-left: auto;
			color: var(--faint);
		}
		.rail-badge + .chev {
			margin-left: 6px;
		}
		.pane {
			padding: 16px 16px 28px;
		}
		.sub {
			font-size: 13.5px;
		}
		.seg button {
			padding: 10px 14px;
			font-size: 14px;
			white-space: nowrap;
		}
		.field input {
			font-size: 16px;
			padding: 10px 12px;
		}
		.preset-chip {
			font-size: 13px;
			padding: 8px 10px;
		}
		.advanced summary {
			min-height: 44px;
			align-items: center;
		}
		.line :global(button),
		.actions :global(button),
		.danger-btns :global(button) {
			min-height: 44px;
			white-space: nowrap;
		}
		.line > div {
			min-width: 0;
		}
		/* The section's name is the title at the top already. */
		.pane > .panel-sec > h3:first-child {
			display: none;
		}
		button.text.danger {
			min-height: 44px;
			font-size: 15px;
		}
	}
</style>
