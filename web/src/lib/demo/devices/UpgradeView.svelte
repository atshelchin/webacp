<script lang="ts">
	// The free week is over: the relay no longer lets this page reach computers signed in with the wallet.
	// A whole page, not a line over a page that looks as if it still worked: what happened, that nothing is
	// lost, what membership costs and gives, and the way back.
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';

	let { chat }: { chat: Chat } = $props();
	const t = $derived(ui($lang).workspace.upgrade);
	let checking = $state(false);

	async function again() {
		if (checking) return;
		checking = true;
		try {
			await chat.retryAfterUpgrade();
		} finally {
			checking = false;
		}
	}
</script>

<section class="upgrade" aria-labelledby="upgrade-title">
	<div class="art" aria-hidden="true"><Icon name="clock" size={26} /></div>
	<h1 id="upgrade-title">{t.title}</h1>
	{#if chat.upgradeSignIn}
		<p class="lead">{t.signIn.lead}</p>
		<ol class="steps">
			<li><span class="n" aria-hidden="true">1</span><span>{t.signIn.step1} <code>webacp login</code></span></li>
			<li><span class="n" aria-hidden="true">2</span><span>{t.signIn.step2}</span></li>
		</ol>
	{:else}
		<p class="lead">{t.lead}</p>
	{/if}

	<div class="plan">
		<div class="price"><strong>{t.price}</strong><span>{t.per}</span></div>
		<p class="renew">{t.renew}</p>
		<ul>
			{#each t.perks as perk (perk)}
				<li><Icon name="check" size={15} /><span>{perk}</span></li>
			{/each}
		</ul>
		<a class="cta" href={chat.upgrade} target="_blank" rel="noopener noreferrer">{t.cta}<Icon name="external" size={15} /></a>
	</div>

	<p class="back">
		{chat.upgradeSignIn ? t.signIn.after : t.after}
		<button type="button" class="link" onclick={again} disabled={checking} aria-live="polite">{checking ? t.checking : t.paid}</button>
	</p>
</section>

<style>
	.upgrade {
		width: min(440px, 100%);
		margin: auto;
		display: flex;
		flex-direction: column;
		align-items: center;
		text-align: center;
		gap: 12px;
		padding: 24px 0 8vh;
	}
	.art {
		display: grid;
		place-items: center;
		width: 56px;
		height: 56px;
		border-radius: 16px;
		background: var(--accent-soft);
		color: var(--accent);
	}
	h1 {
		margin: 6px 0 0;
		font-size: clamp(22px, 4vw, 27px);
		font-weight: 650;
		letter-spacing: -0.02em;
		line-height: 1.2;
	}
	.lead {
		margin: 0;
		color: var(--muted);
		font-size: 14.5px;
		line-height: 1.6;
	}
	.steps {
		width: 100%;
		box-sizing: border-box;
		margin: 2px 0 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 8px;
		text-align: left;
		font-size: 14px;
		line-height: 1.5;
	}
	.steps li {
		display: flex;
		gap: 10px;
		align-items: center;
	}
	.n {
		flex: none;
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 50%;
		background: var(--accent-soft);
		color: var(--accent);
		font-size: 12px;
		font-weight: 650;
	}
	code {
		padding: 2px 6px;
		border-radius: 6px;
		background: var(--code-inline);
		font-family: var(--mono);
		font-size: 13px;
		user-select: all;
		white-space: nowrap;
	}
	.plan {
		width: 100%;
		box-sizing: border-box;
		margin-top: 8px;
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 20px;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--card);
		box-shadow: var(--shadow);
		text-align: left;
	}
	.price {
		display: flex;
		align-items: baseline;
		gap: 6px;
	}
	.price strong {
		font-size: 28px;
		font-weight: 700;
		letter-spacing: -0.02em;
	}
	.price span {
		color: var(--muted);
		font-size: 14px;
	}
	.renew {
		margin: -6px 0 0;
		color: var(--muted);
		font-size: 13px;
	}
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 8px;
		font-size: 14px;
		line-height: 1.5;
	}
	li {
		display: flex;
		gap: 8px;
		align-items: flex-start;
	}
	li :global(svg) {
		flex: none;
		margin-top: 3px;
		color: var(--accent);
	}
	.cta {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		height: 44px;
		margin-top: 4px;
		border-radius: 8px;
		background: var(--accent);
		color: #fff;
		font-size: 15px;
		font-weight: 600;
		text-decoration: none;
	}
	.cta:hover {
		background: var(--accent-hover);
	}
	.cta:focus-visible,
	.link:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.back {
		margin: 4px 0 0;
		color: var(--muted);
		font-size: 13.5px;
		line-height: 1.6;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--accent);
		font-weight: 600;
	}
	.link:hover:not(:disabled) {
		text-decoration: underline;
	}
	.link:disabled {
		cursor: wait;
		opacity: 0.7;
	}
	@media (hover: none) and (pointer: coarse) {
		.cta {
			height: 48px;
			font-size: 16px;
		}
		.link {
			display: inline-flex;
			min-height: 44px;
			align-items: center;
		}
	}
</style>
