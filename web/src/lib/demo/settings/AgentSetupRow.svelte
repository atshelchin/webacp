<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
	import { message, type Chat, type ManagedAgent } from '../chat/chat.svelte.ts';
	import JobWizard from './JobWizard.svelte';

	let {
		a,
		chat,
		onterminal
	}: {
		a: ManagedAgent;
		chat: Chat;
		onterminal: () => void;
	} = $props();

	let expanded = $state(false);
	let keyName = $state('');
	let keyValue = $state('');
	let keyOpen = $state(false);
	let busy = $state('');
	let error = $state('');

	const t = $derived(ui($lang).settings.agents);
	const job = $derived(chat.manageJobs[a.id]);
	const running = $derived(job?.state === 'running');
	const checked = $derived(a.checked);
	const uses = (id: string | null) => chat.managedAgents.find((x) => x.id === id);

	async function act(what: string, run: () => Promise<unknown>) {
		busy = what;
		error = '';
		try {
			await run();
		} catch (e) {
			error = message(e);
		} finally {
			busy = '';
		}
	}

	async function saveKey() {
		await act('key', () => chat.setAgentKey(a.id, keyName, keyValue.trim()));
		if (!error) {
			keyOpen = false;
			keyValue = '';
		}
	}

	const ago = (ms: number) => {
		const s = Math.round((Date.now() - ms) / 1000);
		if ($lang === 'zh') {
			return s < 60 ? '刚刚' : s < 3600 ? `${Math.round(s / 60)} 分钟前` : `${Math.round(s / 3600)} 小时前`;
		}
		return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
	};

	const statusTone = $derived(
		!a.available
			? 'none'
			: a.signedIn === true || !!a.chosen || a.keysSet.length > 0
				? 'ok'
				: a.signedIn === false
					? 'warn'
					: 'neutral'
	);

	const statusLabel = $derived(
		!a.available
			? t.notInstalled
			: a.signedIn === true
				? t.signedIn
				: a.chosen
					? t.usingProvider(uses(a.choices.find((c) => c.id === a.chosen)?.uses ?? null)?.name ?? a.chosen)
					: a.signedIn === false
						? t.needsSignIn
						: t.installed
	);
</script>

<li class="row-item">
	<div class="agent-row">
		<div class="identity">
			<span class="dot {statusTone}" aria-hidden="true"></span>
			<div class="meta">
				<div class="name-line">
					<strong>{a.name}</strong>
					<span class="pill {statusTone}">{statusLabel}</span>
					{#if a.keysSet.length}<span class="pill mono">{t.apiKeySet}</span>{/if}
				</div>
				{#if a.detail}<div class="detail">{a.detail}</div>{/if}
			</div>
		</div>

		{#if !running}
			<div class="actions">
				{#if !a.available && a.install}
					<button type="button" class="small" disabled={!!busy} onclick={() => act('install', () => chat.installAgent(a.id))}>
						{t.install}
					</button>
				{:else if a.available && a.login && (a.signedIn !== true || a.loginLabel)}
					<button
						type="button"
						class="small"
						class:secondary={a.signedIn === true}
						disabled={!!busy}
						onclick={() => act('login', () => chat.loginAgent(a.id))}
					>
						{a.loginLabel ?? t.signIn}
					</button>
				{/if}

				{#if a.available}
					<button type="button" class="secondary small" disabled={!!busy} onclick={() => act('check', () => chat.checkAgent(a.id, false))}>
						{busy === 'check' ? t.checking : t.check}
					</button>
				{/if}

				{#if a.keys.length}
					<button
						type="button"
						class="secondary small"
						onclick={() => ((keyOpen = !keyOpen), (keyName = a.keys[0]), (keyValue = ''))}
					>
						{t.apiKey}
					</button>
				{/if}

				{#if a.available}
					<button
						type="button"
						class="secondary small"
						aria-expanded={expanded}
						onclick={() => (expanded = !expanded)}
					>
						{expanded ? t.hide : t.configure}
					</button>
				{/if}
			</div>
		{/if}
	</div>

	{#if expanded && !running && a.available}
		<div class="drawer">
			<button
				type="button"
				class="secondary small"
				disabled={!!busy}
				onclick={() => act('try', () => chat.checkAgent(a.id, true))}
			>
				{busy === 'try' ? t.trying : t.tryIt}
			</button>
			{#each a.choices as c (c.id)}
				{#if a.chosen === c.id}
					<button type="button" class="secondary small" disabled={!!busy} onclick={() => act('use', () => chat.useAgentChoice(a.id, null))}>
						{t.stopUsing}
					</button>
				{:else}
					<button
						type="button"
						class="secondary small"
						onclick={() => act('use', () => chat.useAgentChoice(a.id, c.id))}
						disabled={!!busy || (!!c.uses && uses(c.uses)?.signedIn !== true)}
					>
						{c.label}
					</button>
				{/if}
			{/each}
		</div>
	{/if}

	{#if checked && !busy}
		<div class="checked">
			{#if checked.tried && checked.reply && !checked.error}
				<span class="ok">✓ {t.worksReply(checked.reply.slice(0, 60), checked.seconds, ago(checked.at))}</span>
			{:else if checked.needsSignIn}
				<span class="warn">{t.needsSignInMsg(checked.error ?? '', ago(checked.at))}</span>
			{:else if checked.error}
				<span class="bad">{checked.starts ? t.startedErr : t.startErr}</span>
				<span class="hint">{checked.error} · {ago(checked.at)}</span>
			{:else if checked.starts}
				<span class="ok">✓ {t.startsOk(checked.seconds, ago(checked.at))}</span>
			{/if}
		</div>
		{#if !a.login && !a.chosen && checked.authMethods?.length && !(checked.tried && checked.reply && !checked.error)}
			<div class="howto">
				{t.authHowtoPrefix}{checked.authMethods.map((m) => m.name).join(' · ')} —
				<button type="button" class="link demo-link" onclick={onterminal}>{t.authHowtoAction}</button>.
			</div>
		{/if}
	{/if}

	{#if error}<p class="bad err">{error}</p>{/if}
	{#if job}<JobWizard {job} {chat} />{/if}

	{#if keyOpen}
		<form class="key-form" onsubmit={(e) => (e.preventDefault(), saveKey())}>
			{#if a.keys.length > 1}
				<select bind:value={keyName}>{#each a.keys as k (k)}<option>{k}</option>{/each}</select>
			{:else}
				<code>{keyName}</code>
			{/if}
			<input
				type="password"
				bind:value={keyValue}
				placeholder={a.keysSet.includes(keyName) ? t.keyReplace : t.keyPaste}
				autocomplete="off"
			/>
			<button type="submit" class="small" disabled={!keyValue.trim() || !!busy}>{t.save}</button>
			{#if a.keysSet.includes(keyName)}
				<button type="button" class="link demo-link danger" onclick={() => act('key', () => chat.setAgentKey(a.id, keyName, null))}>{t.remove}</button>
			{/if}
			<button type="button" class="link demo-link" onclick={() => (keyOpen = false)}>{t.cancel}</button>
			<p class="hint">{t.keyNote}</p>
		</form>
	{/if}
</li>

<style>
	.row-item {
		display: grid;
		gap: 8px;
		padding: 11px 12px;
	}
	.agent-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		flex-wrap: wrap;
	}
	.identity {
		display: flex;
		align-items: center;
		gap: 10px;
		min-width: 0;
		flex: 1;
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		flex: none;
		background: var(--faint);
	}
	.dot.ok {
		background: var(--ok);
	}
	.dot.warn {
		background: var(--warn);
	}
	.dot.neutral {
		background: var(--accent);
	}
	.meta {
		min-width: 0;
		display: grid;
		gap: 2px;
	}
	.name-line {
		display: flex;
		align-items: center;
		gap: 6px;
		flex-wrap: wrap;
	}
	.name-line strong {
		font-size: 14px;
		font-weight: 600;
	}
	.pill {
		font-size: 11.5px;
		font-weight: 500;
		padding: 1px 7px;
		border-radius: 4px;
		border: 1px solid var(--line);
		color: var(--muted);
		background: var(--panel);
	}
	.pill.ok {
		color: var(--ok);
		border-color: color-mix(in srgb, var(--ok) 35%, transparent);
		background: color-mix(in srgb, var(--ok) 8%, transparent);
	}
	.pill.warn {
		color: var(--warn);
		border-color: color-mix(in srgb, var(--warn) 40%, transparent);
		background: color-mix(in srgb, var(--warn) 8%, transparent);
	}
	.pill.mono {
		font-family: var(--mono);
		font-size: 11px;
	}
	.detail {
		font-size: 12.5px;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 6px;
		flex-wrap: wrap;
	}
	.small {
		padding: 5px 10px;
		font-size: 12.5px;
	}
	.drawer {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		padding-left: 18px;
	}
	.checked,
	.howto {
		padding-left: 18px;
		font-size: 12.5px;
		line-height: 1.45;
	}
	.howto {
		color: var(--muted);
	}
	.howto .link {
		color: var(--accent);
	}
	.key-form {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		padding: 10px;
		border-radius: 6px;
		background: var(--panel);
		border: 1px solid var(--line);
	}
	.key-form input {
		flex: 1;
		min-width: 170px;
		font-family: var(--mono);
		font-size: 13px;
	}
	.key-form p {
		width: 100%;
		margin: 0;
	}
	.hint {
		color: var(--muted);
		font-size: 12px;
	}
	.ok {
		color: var(--ok);
	}
	.warn {
		color: var(--warn);
	}
	.bad {
		color: var(--bad);
	}
	.err {
		margin: 0;
		padding-left: 18px;
		font-size: 12.5px;
	}
	.danger {
		color: var(--bad);
	}
</style>
