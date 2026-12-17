<script lang="ts">
	// The wallet sign-in in Settings (webacp PROTOCOL.md §2.8): who is signed
	// in, the free week or membership, Sub3 billing links, and the browsers
	// this computer lets in through it, each revocable.
	import '../ui/controls.css';
	import './settings.css';
	import { lang, ui } from '#lib/i18n.ts';
	import { sub3Base } from '#lib/account.ts';
	import { short } from '../chat/util.ts';
	import Icon from '../ui/Icon.svelte';
	import { message, type Chat, type Grant } from '../chat/chat.svelte.ts';
	let { chat }: { chat: Chat } = $props();

	const PRODUCT = 'webacp/relay';
	const TIER = 'pro';

	let list = $state<{ owner: string | null; grants: Grant[] } | null>(null);
	let error = $state('');
	let busy = $state('');

	const t = $derived(ui($lang).settings.account);
	const day = (ms: number) =>
		new Date(ms).toLocaleDateString($lang === 'zh' ? 'zh-CN' : undefined, {
			year: 'numeric',
			month: 'short',
			day: 'numeric'
		});
	const computer = $derived(chat.info?.name ?? 'this computer');

	const checkoutUrl = $derived.by(() => {
		const user = chat.account ? `&user=${chat.account.address}` : '';
		return `${sub3Base()}/checkout?product=${PRODUCT}&item=${TIER}${user}`;
	});
	const manageUrl = $derived(`${sub3Base()}/account?product=${PRODUCT}`);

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
		if (!confirm(t.revokeConfirm(g.label || t.aBrowser, g.origin, computer))) return;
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
		if (!confirm(t.revokeAllConfirm)) return;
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
				{chat.signingIn ? t.signingIn : t.signIn}
			</button>
		</div>
		<span class="hint">{t.signInHint}</span>
	{:else}
		<div class="row">
			<Icon name="key" size={14} />
			<code title={chat.account.address}>{short(chat.account.address)}</code>
			<span class="grow"></span>
			<button type="button" class="link demo-link" onclick={() => chat.signOutWallet()}>{t.signOut}</button>
		</div>

		<div class="membership-box">
			{#if acct?.member}
				<div class="m-row">
					<span class="m-status ok">{acct.memberEnds ? t.memberUntil(day(acct.memberEnds)) : t.member}</span>
					<a class="m-btn" href={checkoutUrl} target="_blank" rel="noopener noreferrer">{t.renew}</a>
				</div>
			{:else if acct?.allowed === false}
				<div class="m-row">
					<span class="m-status warn">{t.trialOver}</span>
					<a class="m-btn primary" href={acct.upgrade || checkoutUrl} target="_blank" rel="noopener noreferrer">{t.becomeMember}</a>
				</div>
			{:else if acct?.trialEnds}
				<div class="m-row">
					<span class="m-status">{t.freeUntil(day(acct.trialEnds))}</span>
					<a class="m-btn" href={checkoutUrl} target="_blank" rel="noopener noreferrer">{t.becomeMember}</a>
				</div>
			{/if}
			{#if acct?.member || acct?.trialEnds}
				<a class="sub3-link" href={manageUrl} target="_blank" rel="noopener noreferrer">{t.manageSub3}</a>
			{/if}
		</div>

		{#if !list}
			<span class="hint">{t.browserValidUntil(day(chat.account.keyExpiresAt * 1000))}</span>
		{/if}

		{#if list?.owner === null}
			<span class="hint">{t.noOwner(computer)}</span>
		{:else if list}
			<div class="label">{t.browsersList(computer)}</div>
			<ul class="demo-settings-list">
				{#each list.grants as g (g.key)}
					<li>
						<div>
							<strong>{g.label || t.aBrowser}</strong>
							{#if g.this}<span class="tag">{t.thisOne}</span>{/if}
							<div class="hint">{g.origin} · {t.lastUsed} {day(g.lastUsed)} · {t.until} {day(g.expires)}</div>
						</div>
						{#if !g.this}
							<button type="button" class="link danger demo-link" onclick={() => revoke(g)} disabled={busy === g.key}>{t.revoke}</button>
						{/if}
					</li>
				{:else}
					<li class="hint">{t.noneYet}</li>
				{/each}
			</ul>
			<div><button type="button" class="link danger demo-link" onclick={revokeAll} disabled={busy === 'all'}>{t.revokeAll}</button></div>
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
		gap: 10px;
	}
	.row {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.grow {
		flex: 1;
	}
	.membership-box {
		display: grid;
		gap: 6px;
		padding: 10px 12px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--panel);
	}
	.m-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		flex-wrap: wrap;
	}
	.m-status {
		font-size: 13px;
		font-weight: 550;
	}
	.m-status.ok {
		color: var(--ok);
	}
	.m-status.warn {
		color: var(--warn);
	}
	.m-btn {
		display: inline-flex;
		align-items: center;
		padding: 4px 10px;
		border-radius: 6px;
		border: 1px solid var(--line);
		background: var(--card);
		color: var(--text);
		font-size: 12.5px;
		font-weight: 550;
		text-decoration: none;
	}
	.m-btn:hover {
		background: var(--hover);
	}
	.m-btn.primary {
		background: var(--accent);
		border-color: var(--accent);
		color: #fff;
	}
	.m-btn.primary:hover {
		background: var(--accent-hover);
	}
	.sub3-link {
		font-size: 12px;
		color: var(--muted);
		text-decoration: none;
	}
	.sub3-link:hover {
		color: var(--text);
		text-decoration: underline;
	}
	.label {
		font-size: 12px;
		color: var(--muted);
		margin-top: 4px;
	}
	li {
		font-size: 13.5px;
	}
	.tag {
		font-size: 11px;
		color: var(--muted);
		border: 1px solid var(--line);
		border-radius: 4px;
		padding: 0 5px;
		margin-left: 4px;
	}
	.hint {
		font-size: 12.5px;
		color: var(--muted);
		line-height: 1.5;
	}
	button.link {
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
		font-weight: 550;
		padding: 6px 12px;
		border-radius: 6px;
	}
	code {
		font-size: 13px;
	}
	li strong {
		font-weight: 550;
	}
	.warn {
		color: var(--warn);
	}
</style>
