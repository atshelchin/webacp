<script lang="ts">
	// The wallet sign-in in Settings (webacp PROTOCOL.md §2.8): who is signed
	// in, the free week or membership, and the browsers this computer lets in
	// through it, each revocable.
	import Icon from '../ui/Icon.svelte';
	import { message, type Chat, type Grant } from '../chat/chat.svelte.ts';
	let { chat }: { chat: Chat } = $props();

	let list = $state<{ owner: string | null; grants: Grant[] } | null>(null);
	let error = $state('');
	let busy = $state('');

	const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
	const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
	const computer = $derived(chat.info?.name ?? 'this computer');

	async function load() {
		error = '';
		try {
			list = await chat.accountList();
		} catch (e) {
			list = null;
			error = message(e);
		}
	}

	// Again whenever this page is (re)connected to a computer.
	$effect(() => {
		if (chat.status === 'online' && chat.device?.id) load();
	});

	async function revoke(g: Grant) {
		if (!confirm(`Revoke ${g.label || 'this browser'} (${g.origin})? It loses ${computer} at once.`)) return;
		busy = g.key;
		try {
			const answer = await chat.revokeBrowser(g.key);
			if (list) list = { ...list, grants: answer.grants };
		} catch (e) {
			error = message(e);
		} finally {
			busy = '';
		}
	}

	async function revokeAll() {
		if (!confirm('Shut out every browser signed in with your wallet until now, this one too? Use it if a phone or laptop is lost.')) return;
		busy = 'all';
		await chat.revokeEveryBrowser();
		busy = '';
		list = null;
	}

	const acct = $derived(chat.accountState);
</script>

<!-- Before any computer, the pairing screen offers the sign-in itself. -->
{#if chat.account || chat.device}
<section class="account" aria-label="Wallet sign-in">
	{#if !chat.account}
		<div class="row">
			<button type="button" class="secondary small" onclick={() => chat.signInWithWallet()} disabled={chat.signingIn}>
				<Icon name="key" size={14} />
				{chat.signingIn ? 'Waiting for your wallet…' : 'Sign in with your wallet'}
			</button>
		</div>
		<span class="hint">Reach every computer that ran <code>webacp login</code> with the same wallet, without pairing.</span>
	{:else}
		<div class="row">
			<Icon name="key" size={14} />
			<code title={chat.account.address}>{short(chat.account.address)}</code>
			<span class="grow"></span>
			<button type="button" class="link" onclick={() => chat.signOutWallet()}>Sign out</button>
		</div>
		{#if acct?.member}
			<span class="hint">Member{acct.memberEnds ? ` until ${day(acct.memberEnds)}` : ''}</span>
		{:else if acct?.allowed === false}
			<span class="hint warn">The free week is over · <a href={acct.upgrade} target="_blank" rel="noopener noreferrer">Become a member</a></span>
		{:else if acct?.trialEnds}
			<span class="hint">Free until {day(acct.trialEnds)}</span>
		{/if}
		<span class="hint">This browser may use your computers until {day(chat.account.keyExpiresAt * 1000)}.</span>

		{#if list?.owner === null}
			<span class="hint">{computer} has not signed in with a wallet (<code>webacp login</code> on it).</span>
		{:else if list}
			<div class="label">Browsers using {computer} through your wallet</div>
			<ul>
				{#each list.grants as g (g.key)}
					<li>
						<div>
							<strong>{g.label || 'A browser'}</strong>
							{#if g.this}<span class="tag">this one</span>{/if}
							<div class="hint">{g.origin} · last used {day(g.lastUsed)} · until {day(g.expires)}</div>
						</div>
						{#if !g.this}
							<button type="button" class="link danger" onclick={() => revoke(g)} disabled={busy === g.key}>Revoke</button>
						{/if}
					</li>
				{:else}
					<li class="hint">None yet.</li>
				{/each}
			</ul>
			<div><button type="button" class="link danger" onclick={revokeAll} disabled={busy === 'all'}>Shut out every browser…</button></div>
		{/if}
	{/if}
	{#if chat.accountNote}<span class="hint warn">{chat.accountNote}</span>{/if}
	{#if error}<span class="hint warn">{error}</span>{/if}
</section>
{/if}

<style>
	.account {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.grow {
		flex: 1;
	}
	.label {
		font-size: 12px;
		color: var(--muted);
		margin-top: 4px;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		border: 1px solid var(--line);
		border-radius: 10px;
		overflow: hidden;
	}
	li {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		font-size: 13.5px;
		padding: 10px 12px;
	}
	li + li {
		border-top: 1px solid var(--line);
	}
	.tag {
		font-size: 11px;
		color: var(--muted);
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 0 5px;
		margin-left: 4px;
	}
	.hint {
		font-size: 12.5px;
		color: var(--muted);
		line-height: 1.5;
	}
	button.link {
		all: unset;
		cursor: pointer;
		font-size: 13px;
		color: var(--accent);
		white-space: nowrap;
	}
	button.link.danger {
		color: var(--bad);
	}
	button.link:hover:not(:disabled) {
		text-decoration: underline;
	}
	button.link:disabled {
		opacity: 0.5;
		cursor: default;
	}
	button.secondary.small {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 13px;
		font-weight: 500;
		padding: 6px 12px;
		border-radius: 8px;
	}
	code {
		font-size: 13px;
	}
	li strong {
		font-weight: 550;
	}
	.warn {
		color: var(--warn, #b45309);
	}
</style>
