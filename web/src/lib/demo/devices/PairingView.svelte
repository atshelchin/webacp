<script lang="ts">
	import Icon from '../ui/Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	let { chat }: { chat: Chat } = $props();
	let scanning = $state(false);
	let feedback = $state<{ command: string; copied: boolean } | null>(null);
	let os = $state<'unix' | 'windows'>(navigator.userAgent.includes('Windows') ? 'windows' : 'unix');
	const commands = $derived(chat.joining ? null : chat.commands);

	/** A relay's host, as the person would recognise it. */
	const hostOf = (relay: string) => {
		try {
			return new URL(relay).host || relay;
		} catch {
			return relay;
		}
	};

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
	<div class="mark"><Icon name="computer" size={22} /></div>
	<h1>{chat.adding ? 'Add another computer' : 'Use the agent on your computer'}</h1>
	<p class="lead">
		Claude Code, Codex or goose on your own machine, right in this page. Pair only pages you trust.
		A paired page can change the agent’s permission mode. Some actions can run without asking.
	</p>

	{#if chat.relayAsk}
		<!-- A join link or QR code may come from anyone: its relay is used for this one computer only, once agreed. -->
		<div class="relay-ask">
			<p class="note">This invitation pairs through another relay: <strong>{hostOf(chat.relayAsk.relay)}</strong></p>
			<p class="hint">
				That relay would carry your messages with this one computer (encrypted end to end) and see when you use it. Everything
				else stays on {hostOf(chat.relay)}. Continue only if you or the computer's owner run that relay.
			</p>
			<button class="secondary" onclick={() => chat.pairThroughRelay()}>Pair through {hostOf(chat.relayAsk.relay)}</button>
		</div>
	{:else if chat.pairCheck && chat.pairState === 'waiting'}
		<!-- The pairing check (PROTOCOL §2.2): the person compares the digits on the computer and approves there. -->
		<div class="check" role="status">
			<p>Your computer now shows a check code. It must be the same as this one:</p>
			<strong class="digits">{chat.pairCheck}</strong>
			<p class="hint">
				The same? Answer <code>y</code> in the terminal. Different? Answer no: something between this page and your computer is
				pretending to be one of them.
			</p>
			<div class="waiting"><span class="pulse"></span>Waiting for you to confirm on the computer</div>
		</div>
	{:else if chat.joining && (chat.pairState === 'waiting' || chat.pairState === 'starting')}
		<div class="joining">
			<div class="waiting"><span class="pulse"></span>Connecting to your computer…</div>
			<p>As soon as it answers, this page shows a six-digit check code; your terminal shows it too.</p>
		</div>
	{:else if chat.pairState === 'starting'}
		<div class="waiting" role="status"><span class="pulse"></span>Getting a pairing code…</div>
	{:else if chat.pairState === 'waiting' && commands}
		{@const command = commands[os]}
		{@const copied = feedback?.command === command && feedback.copied}
		<div class="steps">
			<div class="tabs" role="group" aria-label="Operating system">
				<button aria-pressed={os === 'unix'} class:on={os === 'unix'} onclick={() => (os = 'unix')}>macOS / Linux</button>
				<button aria-pressed={os === 'windows'} class:on={os === 'windows'} onclick={() => (os = 'windows')}>Windows</button>
			</div>
			<p>Paste this into {os === 'windows' ? 'PowerShell' : 'a terminal'} on the computer with your agents.</p>
			<div class="cmd">
				<code>{command}</code>
				<button class="secondary" onclick={() => copy(command)} aria-live="polite"><Icon name={copied ? 'check' : 'copy'} size={14} /> {copied ? 'Copied' : 'Copy'}</button>
			</div>
			{#if feedback?.command === command && !feedback.copied}
				<p class="note" role="alert">Couldn’t copy automatically. Select the command above and copy it manually.</p>
			{/if}
			<p class="hint">On first setup, the terminal opens wallet sign-in to register this computer. Then compare the check codes before approving. Already installed? <code>{commands.installed}</code></p>
			<div class="waiting"><span class="pulse"></span>Waiting for your computer · code <strong>{chat.pairCode}</strong></div>
		</div>
	{:else}
		{#if chat.pairNote}<p class="note" role="alert">{chat.pairNote}</p>{/if}
		{#if !chat.account}
			<button class="start" onclick={() => chat.signInWithWallet()} disabled={chat.signingIn}>
				<Icon name="key" size={16} />
				{chat.signingIn ? 'Waiting for your wallet…' : 'Sign in with your wallet'}
			</button>
			<p class="hint">
				Your computer signed in with <code>webacp login</code>? Sign in with the same wallet and it shows up here, no code to
				type. You sign one message that lets this browser use your computers for 30 days; each computer checks it, and you can
				revoke it any time.
			</p>
		{/if}
		{#if chat.accountNote}<p class="note">{chat.accountNote}</p>{/if}
		{#if !chat.account}<div class="or"><span>or pair with a code</span></div>{/if}
		<button class={chat.account ? 'start' : 'secondary'} onclick={() => chat.beginPairing(chat.adding)} disabled={chat.signingIn}>
			{chat.pairState === 'ended' ? 'Get a new code' : 'Connect your computer'}
		</button>
	{/if}
	{#if chat.adding || chat.relayAsk || chat.pairState === 'waiting' || chat.pairState === 'starting'}
		<div class="controls">
			{#if chat.pairState === 'waiting' && chat.pairSeconds}
				<span role="timer">Expires in {Math.floor(chat.pairSeconds / 60)}:{String(chat.pairSeconds % 60).padStart(2, '0')}</span>
			{/if}
			<button class="link" onclick={() => ((scanning = false), chat.cancelPairing())}>Cancel</button>
		</div>
	{/if}
	{#if scanning}
		{#await import('./QrScanner.svelte')}
			<span role="status">Opening scanner…</span>
			<button class="link" onclick={() => (scanning = false)}>Cancel scan</button>
		{:then { default: QrScanner }}
			<QrScanner onclose={() => (scanning = false)} onresult={(invite, relay) => ((scanning = false), chat.join(invite, relay))} />
		{:catch}
			<p class="note" role="alert">Couldn’t load the scanner. Check your connection and try again.</p>
			<button class="link" onclick={() => (scanning = false)}>Dismiss</button>
		{/await}
	{:else if !chat.joining && !chat.pairCheck && !chat.relayAsk && chat.pairState !== 'starting'}
		<button class="scan" disabled={chat.signingIn} onclick={() => (scanning = true)}><Icon name="scan" size={16} /> Scan a QR code</button>
		<p class="hint qr-hint">Already have webacp on a computer? Run <code>webacp link</code> there and scan the code it shows.</p>
	{/if}
</div>

<style>
	.or {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		max-width: 360px;
		color: var(--muted);
		font-size: 12px;
	}
	.or::before,
	.or::after {
		content: '';
		flex: 1;
		border-top: 1px solid var(--line);
	}
	.pair {
		min-width: 0;
		overflow-wrap: anywhere;
		max-width: 600px;
		margin: auto;
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: 14px;
		padding: 24px;
	}
	.mark {
		width: 48px;
		height: 48px;
		border-radius: 14px;
		display: grid;
		place-items: center;
		background: var(--panel);
		border: 1px solid var(--line);
	}
	h1 {
		margin: 0;
		font-size: 28px;
		letter-spacing: -0.02em;
	}
	.lead {
		margin: 0;
		color: var(--muted);
		line-height: 1.6;
		font-size: 15.5px;
	}
	.steps {
		width: 100%;
		text-align: left;
		display: grid;
		gap: 12px;
		margin-top: 8px;
	}
	.steps p {
		margin: 0;
		font-size: 14.5px;
	}
	.tabs {
		display: inline-flex;
		justify-self: center;
		background: var(--panel);
		border-radius: 999px;
		padding: 3px;
		border: 1px solid var(--line);
	}
	.tabs button {
		all: unset;
		cursor: pointer;
		padding: 5px 14px;
		border-radius: 999px;
		font-size: 13px;
		color: var(--muted);
	}
	.tabs button.on {
		background: var(--bg);
		color: var(--text);
		box-shadow: var(--shadow);
	}
	.tabs button:focus-visible,
	.link:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.cmd {
		display: flex;
		align-items: center;
		gap: 10px;
		background: var(--code-bg);
		color: var(--code-fg);
		border-radius: 12px;
		padding: 12px 12px 12px 16px;
	}
	.cmd code {
		flex: 1;
		min-width: 0;
		font-size: 13px;
		word-break: break-all;
		user-select: all;
	}
	.cmd button {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		flex: none;
	}
	.hint {
		color: var(--muted);
		font-size: 13px !important;
		line-height: 1.6;
	}
	.waiting,
	.controls {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 10px;
		font-size: 13.5px;
		color: var(--muted);
		margin-top: 4px;
	}
	.controls {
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
	.relay-ask {
		display: grid;
		justify-items: center;
		gap: 10px;
		margin-top: 8px;
	}
	.relay-ask p {
		margin: 0;
	}
	.joining,
	.check {
		display: grid;
		gap: 8px;
		margin-top: 8px;
	}
	.check p {
		margin: 0;
	}
	.digits {
		font-size: 34px;
		letter-spacing: 0.08em;
		font-variant-numeric: tabular-nums;
	}
	.joining p {
		margin: 0;
		color: var(--muted);
		font-size: 14px;
	}
	.qr-hint {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		flex-wrap: wrap;
		margin: 6px 0 0;
	}
	.scan {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		align-self: center;
		background: transparent;
		border: 1px solid var(--line);
		color: var(--text);
		border-radius: 999px;
		padding: 9px 16px;
		font-size: 14px;
		margin-top: 10px;
		flex-wrap: wrap;
	}
	.scan:hover {
		background: var(--hover);
	}
	.note {
		color: var(--bad);
		margin: 0;
		font-size: 14px;
	}
	.start {
		padding: 11px 22px;
		border-radius: 999px;
		font-size: 15px;
		background: var(--text);
		border-color: var(--text);
		color: var(--bg);
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		font-size: 13.5px;
	}
	@media (max-width: 480px) {
		.pair {
			padding: 16px 4px;
			gap: 12px;
		}
		.waiting {
			flex-wrap: wrap;
			gap: 6px;
		}
		.cmd {
			flex-direction: column;
			align-items: stretch;
		}
		.cmd button {
			justify-content: center;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.pulse {
			animation: none;
		}
	}
</style>
