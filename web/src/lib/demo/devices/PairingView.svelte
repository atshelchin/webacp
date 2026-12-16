<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
	import { short } from '../chat/util.ts';
	import Icon from '../ui/Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';

	const PUBLIC_RELAY = 'wss://relay.webacp.dev';

	let { chat }: { chat: Chat } = $props();
	let scanning = $state(false);
	let checkingWallet = $state(false);
	let feedback = $state<{ command: string; copied: boolean } | null>(null);
	let os = $state<'unix' | 'windows'>(navigator.userAgent.includes('Windows') ? 'windows' : 'unix');
	const commands = $derived(chat.joining ? null : chat.commands);
	const t = $derived(ui($lang).pairing);
	const customRelay = $derived(chat.relay !== PUBLIC_RELAY);

	/** A relay's host, as the person would recognise it. */
	const hostOf = (relay: string) => {
		try {
			return new URL(relay).host || relay;
		} catch {
			return relay;
		}
	};

	const activeStep = $derived(
		chat.pairCheck && chat.pairState === 'waiting' ? 2 : 1
	);

	const checkGroups = $derived.by(() => {
		const digits = (chat.pairCheck ?? '').replace(/\s+/g, '');
		if (digits.length === 6) return [digits.slice(0, 3).split(''), digits.slice(3, 6).split('')];
		return [digits.split(''), []];
	});

	async function refreshWalletComputers() {
		checkingWallet = true;
		try {
			await chat.refreshAccount();
			if (chat.device && chat.status !== 'online') await chat.connect();
		} finally {
			checkingWallet = false;
		}
	}

	async function copy(command: string) {
		try {
			await navigator.clipboard.writeText(command);
			feedback = { command, copied: true };
		} catch {
			feedback = { command, copied: false };
		}
	}
	$effect(() => {
		if (!feedback?.copied) return;
		const timer = setTimeout(() => (feedback = null), 1500);
		return () => clearTimeout(timer);
	});
</script>

<div class="pair">
	<ol class="stepper" aria-label="Connection steps">
		<li class:active={activeStep === 1} class:done={activeStep > 1}><span>{t.step1}</span></li>
		<li class="sep" aria-hidden="true"></li>
		<li class:active={activeStep === 2}><span>{t.step2}</span></li>
		<li class="sep" aria-hidden="true"></li>
		<li><span>{t.step3}</span></li>
	</ol>

	<div class="head-block">
		<h1>{chat.adding ? t.titleAdd : t.titleNew}</h1>
		<p class="lead">{t.lead}</p>
		{#if customRelay}
			<div class="relay-bar">
				<span class="relay-pill">{t.currentRelay}: <code>{chat.relay}</code></span>
				<button type="button" class="link-btn" onclick={() => void chat.hub.useRelay(PUBLIC_RELAY)}>
					{t.usePublicRelay}
				</button>
			</div>
		{/if}
	</div>

	{#if chat.relayAsk}
		<!-- A join link or QR code may come from anyone: its relay is used for this one computer only, once agreed. -->
		<div class="panel-card relay-ask">
			<p class="ask-title">{t.relayAskTitle(hostOf(chat.relayAsk.relay))}</p>
			<p class="hint">{t.relayAskDesc(hostOf(chat.relayAsk.relay))}</p>
			<button type="button" onclick={() => chat.pairThroughRelay()}>{t.relayAskBtn(hostOf(chat.relayAsk.relay))}</button>
		</div>
	{:else if chat.pairCheck && chat.pairState === 'waiting'}
		<!-- The pairing check (PROTOCOL §2.2): the person compares the digits on the computer and approves there. -->
		<div class="panel-card check" role="status">
			<p>{t.checkLead}</p>
			<div class="digit-board" aria-label={chat.pairCheck}>
				<div class="digit-group">
					{#each checkGroups[0] as d, i (i)}
						<span class="digit">{d}</span>
					{/each}
				</div>
				{#if checkGroups[1].length}
					<span class="digit-dot" aria-hidden="true">·</span>
					<div class="digit-group">
						{#each checkGroups[1] as d, i (i)}
							<span class="digit">{d}</span>
						{/each}
					</div>
				{/if}
			</div>
			<p class="hint">{t.checkHint}</p>
			<div class="waiting"><span class="pulse"></span>{t.checkWaiting}</div>
		</div>
	{:else if chat.joining && (chat.pairState === 'waiting' || chat.pairState === 'starting')}
		<div class="panel-card joining">
			<div class="waiting"><span class="pulse"></span>{t.joining}</div>
			<p class="hint">{t.joiningHint}</p>
		</div>
	{:else if chat.pairState === 'starting'}
		<div class="panel-card waiting" role="status"><span class="pulse"></span>{t.gettingCode}</div>
	{:else if chat.pairState === 'waiting' && commands}
		{@const command = commands[os]}
		{@const copied = feedback?.command === command && feedback.copied}
		<div class="panel-card steps">
			<div class="cmd-box">
				<div class="cmd-head">
					<div class="tabs" role="group" aria-label="Operating system">
						<button type="button" aria-pressed={os === 'unix'} class:on={os === 'unix'} onclick={() => (os = 'unix')}>macOS / Linux</button>
						<button type="button" aria-pressed={os === 'windows'} class:on={os === 'windows'} onclick={() => (os = 'windows')}>Windows</button>
					</div>
					<button type="button" class="copy-btn" onclick={() => copy(command)} aria-live="polite">
						<Icon name={copied ? 'check' : 'copy'} size={14} /> {copied ? t.copied : t.copy}
					</button>
				</div>
				<div class="cmd">
					<code>{command}</code>
				</div>
			</div>
			<p class="step-note">{t.pasteInto(os)}</p>
			{#if feedback?.command === command && !feedback.copied}
				<p class="note" role="alert">{t.copyManual}</p>
			{/if}
			<p class="hint">{t.alreadyInstalled} <code>{commands.installed}</code></p>
			<div class="waiting"><span class="pulse"></span>{t.waitingCode} <strong>{chat.pairCode}</strong></div>
		</div>
	{:else}
		{#if chat.pairNote}<p class="note" role="alert">{chat.pairNote}</p>{/if}
		{#if chat.accountNote}<p class="note">{chat.accountNote}</p>{/if}

		{#if chat.account}
			<div class="primary-card">
				<div class="wallet-head">
					<div class="wallet-id">
						<Icon name="key" size={15} />
						<span>{t.signedInAs}</span>
						<code>{short(chat.account.address)}</code>
					</div>
					<button type="button" class="link-btn" onclick={() => chat.signOutWallet()}>{t.signOut}</button>
				</div>
				<p class="hint">{t.autoConnectHint}</p>
				{#if customRelay}
					<p class="relay-hint"><code>{t.devRelayCmdHint(chat.relay)}</code></p>
				{/if}
				<button type="button" class="start" onclick={refreshWalletComputers} disabled={checkingWallet}>
					<Icon name="reload" size={15} />
					{checkingWallet ? t.refreshingComputers : t.refreshComputers}
				</button>
			</div>

			<div class="or"><span>{t.orWays}</span></div>
			<div class="secondary-grid">
				<div class="alt-card">
					<div class="alt-title">{t.cmdTitle}</div>
					<p class="hint">{t.connectHint}</p>
					<button type="button" class="secondary scan" onclick={() => chat.beginPairing(chat.adding)} disabled={chat.signingIn}>
						<Icon name="terminal" size={15} />
						{chat.pairState === 'ended' ? t.connectAgain : t.connectPrimary}
					</button>
				</div>
				<div class="alt-card">
					<div class="alt-title">{t.scanTitle}</div>
					<p class="hint">{t.scanHint}</p>
					<button type="button" class="secondary scan" disabled={chat.signingIn} onclick={() => (scanning = true)}>
						<Icon name="scan" size={15} /> {t.scanBtn}
					</button>
				</div>
			</div>
		{:else}
			<div class="dual-grid">
				<div class="primary-card">
					<div class="card-title">{t.walletTitle}</div>
					<p class="hint">{t.walletHint}</p>
					<button type="button" class="start" onclick={() => chat.signInWithWallet()} disabled={chat.signingIn}>
						<Icon name="key" size={15} />
						{chat.signingIn ? t.walletWaiting : t.walletBtn}
					</button>
				</div>

				<div class="primary-card">
					<div class="card-title">{t.cmdTitle}</div>
					<p class="hint">{t.connectHint}</p>
					<button type="button" class="secondary strong-btn" onclick={() => chat.beginPairing(chat.adding)} disabled={chat.signingIn}>
						<Icon name="terminal" size={15} />
						{chat.pairState === 'ended' ? t.connectAgain : t.connectPrimary}
					</button>
				</div>
			</div>

			<div class="or"><span>{t.orWays}</span></div>
			<div class="alt-card compact">
				<div class="alt-inline">
					<div>
						<div class="alt-title">{t.scanTitle}</div>
						<p class="hint">{t.scanHint}</p>
					</div>
					<button type="button" class="secondary scan-inline" disabled={chat.signingIn} onclick={() => (scanning = true)}>
						<Icon name="scan" size={15} /> {t.scanBtn}
					</button>
				</div>
			</div>
		{/if}
	{/if}

	{#if chat.adding || chat.relayAsk || chat.pairState === 'waiting' || chat.pairState === 'starting'}
		<div class="controls">
			{#if chat.pairState === 'waiting' && chat.pairSeconds}
				<span role="timer">{t.expiresIn(String(Math.floor(chat.pairSeconds / 60)), String(chat.pairSeconds % 60).padStart(2, '0'))}</span>
			{/if}
			<button type="button" class="link" onclick={() => ((scanning = false), chat.cancelPairing())}>{t.cancel}</button>
		</div>
	{/if}

	{#if scanning}
		{#await import('./QrScanner.svelte')}
			<span role="status">{t.openingScanner}</span>
			<button type="button" class="link" onclick={() => (scanning = false)}>{t.cancelScan}</button>
		{:then { default: QrScanner }}
			<QrScanner onclose={() => (scanning = false)} onresult={(invite, relay) => ((scanning = false), chat.join(invite, relay))} />
		{:catch}
			<p class="note" role="alert">{t.scannerError}</p>
			<button type="button" class="link" onclick={() => (scanning = false)}>{t.dismiss}</button>
		{/await}
	{/if}
</div>

<style>
	.pair {
		min-width: 0;
		width: 100%;
		max-width: 600px;
		margin: auto;
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 16px;
		padding: 20px 4px;
		overflow-wrap: anywhere;
	}
	.stepper {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		font-family: var(--mono);
		font-size: 11px;
		letter-spacing: 0.04em;
		color: var(--muted);
	}
	.stepper li.active {
		color: var(--accent);
		font-weight: 700;
	}
	.stepper li.done {
		color: var(--ok);
	}
	.stepper .sep {
		flex: 1;
		height: 1px;
		background: var(--line);
		min-width: 12px;
	}
	.head-block {
		display: grid;
		gap: 6px;
	}
	h1 {
		margin: 0;
		font-size: clamp(24px, 4vw, 30px);
		font-weight: 650;
		letter-spacing: -0.03em;
		line-height: 1.15;
	}
	.lead {
		margin: 0;
		color: var(--muted);
		line-height: 1.55;
		font-size: 14.5px;
	}
	.relay-bar {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 8px 12px;
		margin-top: 2px;
		font-size: 12px;
		color: var(--muted);
	}
	.relay-pill {
		font-family: var(--mono);
		font-size: 11.5px;
	}
	.link-btn {
		all: unset;
		cursor: pointer;
		color: var(--accent);
		font-size: 12.5px;
		font-weight: 550;
	}
	.link-btn:hover {
		text-decoration: underline;
	}
	.dual-grid,
	.secondary-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 10px;
	}
	.primary-card {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 16px;
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--card);
		box-shadow: var(--shadow);
		min-width: 0;
	}
	.primary-card .hint {
		flex: 1;
	}
	.card-title {
		font-size: 14.5px;
		font-weight: 650;
		color: var(--text);
	}
	.wallet-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		flex-wrap: wrap;
	}
	.wallet-id {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 13.5px;
		font-weight: 600;
	}
	.relay-hint {
		margin: 0;
		padding: 8px 10px;
		border-radius: 6px;
		background: var(--panel);
		border: 1px solid var(--line);
		font-size: 12px;
		color: var(--muted);
	}
	.start,
	.strong-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		height: 40px;
		padding: 0 16px;
		border-radius: 6px;
		font-size: 13.5px;
		font-weight: 600;
	}
	.start {
		background: var(--accent);
		border-color: var(--accent);
		color: #fff;
	}
	.start:hover:not(:disabled) {
		background: var(--accent-hover);
		border-color: var(--accent-hover);
	}
	.or {
		display: flex;
		align-items: center;
		gap: 10px;
		color: var(--muted);
		font-family: var(--mono);
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.08em;
	}
	.or::before,
	.or::after {
		content: '';
		flex: 1;
		border-top: 1px solid var(--line);
	}
	.alt-card {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 14px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--panel);
		min-width: 0;
	}
	.alt-card.compact {
		padding: 12px 14px;
	}
	.alt-inline {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		flex-wrap: wrap;
	}
	.alt-title {
		font-size: 13.5px;
		font-weight: 600;
		color: var(--text);
	}
	.alt-card .hint {
		flex: 1;
	}
	.scan,
	.scan-inline {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 7px;
		border-radius: 6px;
		padding: 8px 12px;
		font-size: 13px;
	}
	.scan {
		width: 100%;
	}
	.panel-card {
		display: grid;
		gap: 12px;
		padding: 16px;
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--card);
		box-shadow: var(--shadow);
	}
	.cmd-box {
		border: 1px solid var(--line);
		border-radius: 8px;
		overflow: hidden;
		background: var(--code-bg);
	}
	.cmd-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 7px 10px;
		background: var(--code-head);
		border-bottom: 1px solid #2b2f3a;
	}
	.tabs {
		display: inline-flex;
		gap: 4px;
	}
	.tabs button {
		all: unset;
		cursor: pointer;
		padding: 4px 10px;
		border-radius: 4px;
		font-family: var(--mono);
		font-size: 11.5px;
		color: var(--code-muted);
	}
	.tabs button.on {
		background: #2b2f3a;
		color: #fff;
		font-weight: 600;
	}
	.copy-btn {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 4px 10px;
		font-size: 12px;
		border-radius: 4px;
		background: transparent;
		border: 1px solid #393e4c;
		color: var(--code-fg);
	}
	.copy-btn:hover {
		background: #2b2f3a;
		border-color: #4f5669;
	}
	.cmd {
		padding: 12px 14px;
		color: var(--code-fg);
	}
	.cmd code {
		display: block;
		font-size: 13px;
		line-height: 1.5;
		word-break: break-all;
		user-select: all;
	}
	.step-note {
		margin: 0;
		font-size: 13.5px;
	}
	.digit-board {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 10px;
		padding: 12px 8px;
		border-radius: 8px;
		background: var(--panel);
		border: 1px solid var(--line);
		flex-wrap: wrap;
	}
	.digit-group {
		display: flex;
		gap: 6px;
	}
	.digit {
		display: grid;
		place-items: center;
		width: 36px;
		height: 46px;
		border-radius: 6px;
		border: 1px solid var(--line-strong);
		background: var(--card);
		font-family: var(--mono);
		font-size: 24px;
		font-weight: 700;
		color: var(--text);
	}
	.digit-dot {
		font-family: var(--mono);
		font-size: 22px;
		color: var(--accent);
		font-weight: 700;
	}
	.check p,
	.joining p,
	.relay-ask p {
		margin: 0;
	}
	.ask-title {
		font-weight: 600;
	}
	.hint {
		margin: 0;
		color: var(--muted);
		font-size: 12.5px;
		line-height: 1.5;
	}
	.waiting,
	.controls {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		font-size: 13px;
		color: var(--muted);
	}
	.waiting strong {
		font-family: var(--mono);
		color: var(--text);
	}
	.controls {
		font-family: var(--mono);
		font-size: 12px;
		font-variant-numeric: tabular-nums;
		gap: 16px;
	}
	.controls .link {
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	.pulse {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--accent);
		animation: pulse 1.4s ease-in-out infinite;
	}
	@keyframes pulse {
		50% {
			opacity: 0.25;
		}
	}
	.tabs button:focus-visible,
	.link:focus-visible,
	.link-btn:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.note {
		color: var(--bad);
		margin: 0;
		font-size: 13.5px;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		font-size: 13px;
	}
	@media (max-width: 520px) {
		.pair {
			padding: 10px 0;
			gap: 12px;
		}
		.dual-grid,
		.secondary-grid {
			grid-template-columns: 1fr;
		}
		.scan-inline {
			width: 100%;
		}
		.digit {
			width: 30px;
			height: 40px;
			font-size: 20px;
		}
		.waiting {
			flex-wrap: wrap;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.pulse {
			animation: none;
		}
	}
</style>
