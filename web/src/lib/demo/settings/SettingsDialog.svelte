<script lang="ts">
	// Settings, in a window of their own: the computer, its voices, the wallet sign-in, the connection and
	// notifications, each a section with a title. Actions that cannot be undone are red text, and ask first.
	import { commandRelay } from '../../../../../clients/ts/install.ts';
	import { onMount, untrack } from 'svelte';
	import AccountPanel from './AccountPanel.svelte';
	import Icon from '../ui/Icon.svelte';
	import VoicePanel from '../voice/VoicePanel.svelte';
	import { permission as notifyPermission, supported as notifySupported } from '../chat/notifications.ts';
	import type { Chat } from '../chat/chat.svelte.ts';

	let { chat, onclose }: { chat: Chat; onclose: () => void } = $props();
	let dialog: HTMLDialogElement;
	let pressedBackdrop = false;
	let notifyState = $state(notifyPermission());
	// Edited here, applied with "Use": taken once, when the window opens.
	let relay = $state(untrack(() => chat.relay));
	let relayError = $state('');
	const computer = $derived(chat.info?.name ?? chat.device?.name ?? 'This computer');

	onMount(() => dialog.showModal());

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
	function forget() {
		if (!confirm(`Forget ${computer}? This browser stops using it until you pair again.`)) return;
		dialog.close();
		chat.forgetDevice();
	}
	function keydown(event: KeyboardEvent) {
		if (event.key === 'Escape') event.stopPropagation();
		if (event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
		// Native dialogs can still tab to the browser toolbar. The last control
		// changes with notification permission and whether the relay was edited.
		const controls = dialog.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled, a[href]');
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
	aria-labelledby="settings-title"
	{onclose}
	onkeydown={keydown}
	onpointerdown={(event) => (pressedBackdrop = event.target === dialog)}
	onclick={(event) => { if (pressedBackdrop && event.target === dialog) dialog.close(); }}
>
	<header>
		<h2 id="settings-title">Settings</h2>
		<button type="button" class="close" onclick={() => dialog.close()} aria-label="Close the settings"><Icon name="x" size={18} /></button>
	</header>
	<div class="body">
		{#if chat.device}
			<section>
				<h3>Computer</h3>
				<div class="computer">
					<span class="dot" class:on={chat.status === 'online'}></span>
					<div>
						<strong>{computer}</strong>
						<div class="sub">
							{chat.status === 'online' ? 'Online' : 'Offline'}{chat.info?.version ? ` · webacp ${chat.info.version}` : ''}
						</div>
					</div>
				</div>
				<div class="actions">
					<button type="button" class="ghost" onclick={() => (dialog.close(), chat.beginPairing(true))}>Add a computer</button>
					<button type="button" class="text danger" onclick={forget}>Forget this computer</button>
				</div>
			</section>

			<section>
				<h3>Voice</h3>
				<VoicePanel {chat} />
			</section>
		{/if}

		{#if chat.account || chat.device}
			<section>
				<h3>Account</h3>
				<AccountPanel {chat} />
			</section>
		{/if}

		<section>
			<h3>Connection</h3>
			<form class="relay" onsubmit={useRelay}>
				<label for="relay">Relay</label>
				<div class="field">
					<input id="relay" bind:value={relay} spellcheck="false" />
					<button type="submit" class="ghost" disabled={relay.trim() === chat.relay}>Use</button>
				</div>
				{#if relayError}<p role="alert">{relayError}</p>{/if}
			</form>
			<div class="line">
				<div>
					<div class="label">Notifications</div>
					<div class="sub">When a conversation needs you while this app is in another tab.</div>
				</div>
				{#if notifyState === 'granted'}
					<span class="state on">On</span>
				{:else if notifyState === 'denied'}
					<span class="state warn">Blocked in this browser</span>
				{:else if notifyState === 'unsupported' || !notifySupported()}
					<span class="state">Not available here</span>
				{:else}
					<button type="button" class="ghost" onclick={turnOn}>Turn on</button>
				{/if}
			</div>
		</section>
	</div>
</dialog>

<style>
	dialog::backdrop {
		background: rgb(0 0 0 / 0.32);
	}
	dialog[open] {
		display: flex;
		flex-direction: column;
		padding: 0;
		width: min(620px, calc(100vw - 24px));
		max-width: none;
		max-height: min(86vh, 900px);
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--line);
		border-radius: 14px;
		box-shadow: var(--shadow-lg);
		overflow: hidden;
	}
	dialog :global(button:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 16px 20px 12px;
		border-bottom: 1px solid var(--line);
	}
	h2 {
		margin: 0;
		font-size: 17px;
		font-weight: 650;
	}
	.close {
		all: unset;
		cursor: pointer;
		width: 32px;
		height: 32px;
		border-radius: 8px;
		display: grid;
		place-items: center;
		color: var(--muted);
	}
	.close:hover {
		background: var(--hover);
		color: var(--text);
	}
	.body {
		overflow-y: auto;
		padding: 6px 20px 20px;
	}
	section {
		padding: 16px 0;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	section + section {
		border-top: 1px solid var(--line);
	}
	h3 {
		margin: 0;
		font-size: 12px;
		font-weight: 600;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.computer {
		display: flex;
		align-items: center;
		gap: 10px;
		font-size: 14px;
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--faint);
		flex: none;
	}
	.dot.on {
		background: var(--ok);
	}
	.sub {
		font-size: 12.5px;
		color: var(--muted);
		margin-top: 2px;
	}
	.actions {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}
	button.ghost {
		font-size: 13px;
		font-weight: 500;
		padding: 6px 12px;
		border-radius: 8px;
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--line);
	}
	button.ghost:hover:not(:disabled) {
		background: var(--hover);
	}
	button.text {
		all: unset;
		cursor: pointer;
		font-size: 13px;
		color: var(--muted);
	}
	button.text.danger {
		color: var(--bad);
	}
	button.text:hover {
		text-decoration: underline;
	}
	.relay label,
	.label {
		font-size: 14px;
		font-weight: 500;
	}
	.relay {
		display: flex;
		flex-direction: column;
		gap: 6px;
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
		border-radius: 8px;
		background: var(--bg);
		color: var(--text);
	}
	.line {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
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
</style>
