<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
	import { short } from '../chat/util.ts';
	import Icon from '../ui/Icon.svelte';
	import LogoMark from '#lib/LogoMark.svelte';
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
	// A phone pairs by scanning what `webacp link` shows on the computer; a terminal command is for the
	// computer itself.
	const touchQuery = typeof window !== 'undefined' ? window.matchMedia('(hover: none) and (pointer: coarse)') : null;
	let touch = $state(touchQuery?.matches ?? false);
	$effect(() => {
		if (!touchQuery) return;
		const update = () => (touch = touchQuery.matches);
		touchQuery.addEventListener('change', update);
		return () => touchQuery.removeEventListener('change', update);
	});
	const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
	async function share(command: string) {
		try {
			await navigator.share({ title: t.shareTitle, text: command });
		} catch {
			// dismissed
		}
	}

	/** A relay's host, as the person would recognise it. */
	const hostOf = (relay: string) => {
		try {
			return new URL(relay).host || relay;
		} catch {
			return relay;
		}
	};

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

<div class="pair" class:touch>
	<div class="head-block">
		<a class="wordmark" href="/" aria-label="webacp"><LogoMark size={18} /><span>webacp</span></a>
		<h1>{chat.adding ? t.titleAdd : t.titleNew}</h1>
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
			<div class="waiting"><span class="pulse"></span>{t.checkHint}</div>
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
			<div class="tabs" role="group" aria-label="Operating system">
				<button type="button" aria-pressed={os === 'unix'} class:on={os === 'unix'} onclick={() => (os = 'unix')}>macOS / Linux</button>
				<button type="button" aria-pressed={os === 'windows'} class:on={os === 'windows'} onclick={() => (os = 'windows')}>Windows</button>
			</div>
			<p class="step-note">{t.pasteInto(os)}</p>
			<div class="cmd-box">
				<div class="cmd">
					<code>{command}</code>
				</div>
				<div class="cmd-actions">
					{#if touch && canShare}
						<button type="button" class="copy-btn" onclick={() => share(command)}>
							<Icon name="external" size={15} /> {t.share}
						</button>
					{/if}
					<button type="button" class="copy-btn" onclick={() => copy(command)} aria-live="polite">
						<Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? t.copied : t.copy}
					</button>
				</div>
			</div>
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

			<div class="alt-actions" class:scan-first={touch}>
				<button type="button" class="secondary alt-btn" onclick={() => chat.beginPairing(chat.adding)} disabled={chat.signingIn}>
					<Icon name="terminal" size={14} />
					{chat.pairState === 'ended' ? t.connectAgain : t.connectPrimary}
				</button>
				<button type="button" class="secondary alt-btn" disabled={chat.signingIn} onclick={() => (scanning = true)}>
					<Icon name="scan" size={14} /> {t.scanBtn}
				</button>
			</div>
		{:else if touch}
			<div class="primary-card scan-card">
				<div class="scan-art" aria-hidden="true"><Icon name="scan" size={26} /></div>
				<div class="card-title">{t.scanTitle}</div>
				<p class="hint">{t.scanLeadBefore}<code>webacp link</code>{t.scanLeadAfter}</p>
				<button type="button" class="start" disabled={chat.signingIn} onclick={() => (scanning = true)}>
					<Icon name="scan" size={17} />
					{t.scanBtn}
				</button>
			</div>
			<div class="other-ways">
				<p class="other-title">{t.otherWays}</p>
				<button type="button" class="way" onclick={() => chat.signInWithWallet()} disabled={chat.signingIn}>
					<Icon name="key" size={18} />
					<span class="way-text"><strong>{chat.signingIn ? t.walletWaiting : t.walletBtn}</strong><small>{t.walletRowHint}</small></span>
					<Icon name="chevron-right" size={16} />
				</button>
				<button type="button" class="way" onclick={() => chat.beginPairing(chat.adding)} disabled={chat.signingIn}>
					<Icon name="terminal" size={18} />
					<span class="way-text"><strong>{chat.pairState === 'ended' ? t.connectAgain : t.cmdRowTitle}</strong><small>{t.cmdRowHint}</small></span>
					<Icon name="chevron-right" size={16} />
				</button>
			</div>
		{:else}
			<!-- A first visit is most often a computer without webacp: installing is the way in; a wallet only
			     helps someone whose computer already ran `webacp login`. -->
			<div class="primary-card">
				<div class="card-title">{t.cmdTitle}</div>
				<p class="hint">{t.connectHint}</p>
				<button type="button" class="start" onclick={() => chat.beginPairing(chat.adding)} disabled={chat.signingIn}>
					<Icon name="terminal" size={15} />
					{chat.pairState === 'ended' ? t.connectAgain : t.connectPrimary}
				</button>
			</div>
			<div class="other-ways">
				<p class="other-title">{t.otherWays}</p>
				<button type="button" class="way" onclick={() => chat.signInWithWallet()} disabled={chat.signingIn} aria-label={chat.signingIn ? t.walletWaiting : t.walletBtn} aria-describedby="way-wallet">
					<Icon name="key" size={18} />
					<span class="way-text"><strong>{chat.signingIn ? t.walletWaiting : t.walletBtn}</strong><small id="way-wallet">{t.walletRowHint}</small></span>
					<Icon name="chevron-right" size={16} />
				</button>
				<button type="button" class="way" disabled={chat.signingIn} onclick={() => (scanning = true)} aria-label={t.scanBtn} aria-describedby="way-scan">
					<Icon name="scan" size={18} />
					<span class="way-text"><strong>{t.scanBtn}</strong><small id="way-scan">{t.scanHint}</small></span>
					<Icon name="chevron-right" size={16} />
				</button>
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
		max-width: 580px;
		margin: auto;
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 20px;
		padding: 20px 4px;
		overflow-wrap: anywhere;
	}
	.head-block {
		display: grid;
		gap: 8px;
	}
	/* The header above is empty before a computer is paired: say whose page this is, on phones. */
	.wordmark {
		display: none;
		align-items: center;
		gap: 8px;
		margin-bottom: 6px;
		color: var(--text);
		text-decoration: none;
		font-weight: 700;
		font-size: 17px;
		letter-spacing: -0.02em;
	}
	@media (max-width: 640px) {
		.wordmark {
			display: inline-flex;
		}
	}
	h1 {
		margin: 0;
		font-size: clamp(24px, 4vw, 30px);
		font-weight: 650;
		letter-spacing: -0.03em;
		line-height: 1.15;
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
	.relay-bar {
		font-size: 13px;
	}
	.relay-pill {
		font-size: 13px;
		overflow-wrap: anywhere;
	}
	.relay-pill code,
	.hint code,
	.relay-hint code {
		font-size: inherit;
	}
	.link-btn {
		all: unset;
		cursor: pointer;
		color: var(--accent);
		font-size: 13px;
		font-weight: 550;
	}
	.touch .link-btn,
	.touch .link {
		min-height: 44px;
		display: inline-flex;
		align-items: center;
	}
	.link-btn:hover {
		text-decoration: underline;
	}
	.primary-card {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 20px;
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
	.start {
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
	.alt-actions {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
	}
	.alt-actions.scan-first {
		flex-direction: column-reverse;
		align-items: stretch;
	}
	.alt-btn {
		flex: 1;
		min-width: 160px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 7px;
		height: 38px;
		padding: 0 14px;
		border-radius: 6px;
		font-size: 13px;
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
	/* Which computer: a segmented control, as wide as the card. */
	.tabs {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 3px;
		padding: 3px;
		border-radius: 10px;
		background: var(--panel);
		border: 1px solid var(--line);
	}
	.tabs button {
		all: unset;
		cursor: pointer;
		display: grid;
		place-items: center;
		min-height: 36px;
		border-radius: 7px;
		font-size: 14px;
		white-space: nowrap;
		color: var(--muted);
	}
	.tabs button.on {
		background: var(--card);
		color: var(--text);
		font-weight: 600;
		box-shadow: var(--shadow);
	}
	.touch .tabs button {
		min-height: 40px;
	}
	.cmd-actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
		padding: 0 10px 10px;
	}
	.copy-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		min-height: 36px;
		padding: 0 14px;
		font-size: 14px;
		white-space: nowrap;
		border-radius: 8px;
		background: #2b2f3a;
		border: 1px solid #393e4c;
		color: var(--code-fg);
	}
	.copy-btn:hover {
		background: #343948;
		border-color: #4f5669;
	}
	/* With a mouse: the command and its button side by side. */
	.pair:not(.touch) .cmd-box {
		display: flex;
		align-items: center;
	}
	.pair:not(.touch) .cmd {
		flex: 1;
		min-width: 0;
	}
	.pair:not(.touch) .cmd-actions {
		padding: 10px;
		align-self: flex-start;
	}
	.touch .cmd-actions {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: 1fr;
	}
	.touch .copy-btn {
		min-height: 44px;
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
	.touch .alt-btn,
	.touch .start {
		height: 48px;
		font-size: 15px;
		border-radius: 10px;
	}
	/* Phones: scanning first, the other ways as rows. */
	.scan-card {
		align-items: center;
		text-align: center;
		padding: 24px 20px 20px;
	}
	.scan-card .hint {
		font-size: 14px;
	}
	.scan-card .start {
		align-self: stretch;
	}
	.scan-art {
		display: grid;
		place-items: center;
		width: 56px;
		height: 56px;
		border-radius: 16px;
		background: var(--accent-soft);
		color: var(--accent);
	}
	.other-ways {
		display: grid;
		gap: 8px;
	}
	.other-title {
		margin: 4px 0 0;
		font-size: 13px;
		font-weight: 600;
		color: var(--muted);
	}
	.way {
		all: unset;
		box-sizing: border-box;
		display: flex;
		align-items: center;
		gap: 14px;
		min-height: 64px;
		padding: 10px 14px 10px 16px;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--card);
		color: var(--muted);
		cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}
	.way:active:not(:disabled) {
		background: var(--hover);
	}
	@media (hover: hover) {
		.way:hover:not(:disabled) {
			background: var(--hover);
		}
	}
	.way:disabled {
		opacity: 0.55;
		cursor: default;
	}
	.way:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.way-text {
		flex: 1;
		min-width: 0;
		display: grid;
		gap: 2px;
	}
	.way-text strong {
		font-size: 15px;
		font-weight: 600;
		color: var(--text);
	}
	.way-text small {
		font-size: 13px;
		line-height: 1.4;
		color: var(--muted);
	}
	@media (max-width: 520px) {
		.pair {
			padding: 10px 0;
			gap: 12px;
		}
		.alt-btn {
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
		.hint {
			font-size: 13.5px;
		}
		.step-note {
			font-size: 14px;
		}
		.cmd code {
			font-size: 13.5px;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.pulse {
			animation: none;
		}
	}
</style>
