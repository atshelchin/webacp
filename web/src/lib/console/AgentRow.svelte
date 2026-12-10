<script lang="ts">
	// One agent on the computer: is it there, is it signed in (and how), does
	// it work (Check: starts it; Try it: one short message), and what can be
	// done about it from here.
	import JobPanel from './JobPanel.svelte';
	import { message, type Console, type ManagedAgent } from './console.svelte.ts';

	let { a, app, onterminal }: { a: ManagedAgent; app: Console; onterminal: () => void } = $props();
	let keyName = $state('');
	let keyValue = $state('');
	let keyOpen = $state(false);
	let busy = $state('');
	let error = $state('');
	const job = $derived(app.jobs[a.id]);
	const running = $derived(job?.state === 'running');
	const checked = $derived(a.checked);
	const uses = (id: string | null) => app.agents.find((x) => x.id === id);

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
		await act('key', () => app.setKey(a.id, keyName, keyValue.trim()));
		if (!error) {
			keyOpen = false;
			keyValue = '';
		}
	}
	const ago = (ms: number) => {
		const s = Math.round((Date.now() - ms) / 1000);
		return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
	};
</script>

<li>
	<div class="agent">
		<strong>{a.name}</strong>
		<span class="state">
			{#if !a.available}
				<span class="hint">not installed</span>
			{:else if a.signedIn === true}
				<span class="ok">signed in</span>
			{:else if a.chosen}
				<span class="ok">using {uses(a.choices.find((c) => c.id === a.chosen)?.uses ?? null)?.name ?? a.chosen}'s sign-in</span>
			{:else if a.signedIn === false}
				<span class="warn">not signed in</span>
			{:else}
				<span>installed</span>
			{/if}
			{#if a.detail}<span class="hint"> · {a.detail}</span>{/if}
			{#if a.keysSet.length}<span class="hint"> · API key set</span>{/if}
		</span>
		<span class="spacer"></span>
		{#if !running}
			{#if !a.available && a.install}
				<button onclick={() => act('install', () => app.install(a.id))}>Install</button>
			{/if}
			{#if a.available && a.login && (a.signedIn !== true || a.loginLabel)}
				<button onclick={() => act('login', () => app.login(a.id))}>{a.loginLabel ?? 'Sign in'}</button>
			{/if}
			{#if a.available}
				{#each a.choices as c (c.id)}
					{#if a.chosen === c.id}
						<button class="link" onclick={() => act('use', () => app.use(a.id, null))}>Stop using it</button>
					{:else}
						<button
							class="secondary"
							onclick={() => act('use', () => app.use(a.id, c.id))}
							disabled={!!c.uses && uses(c.uses)?.signedIn !== true}
							title={c.uses && uses(c.uses)?.signedIn !== true ? `Sign ${uses(c.uses)?.name ?? c.uses} in first` : ''}>{c.label}</button
						>
					{/if}
				{/each}
				<button class="link" disabled={!!busy} onclick={() => act('check', () => app.check(a.id, false))}>{busy === 'check' ? 'Checking…' : 'Check'}</button>
				<button class="link" disabled={!!busy} title="Sends it one short message: uses a little of its quota" onclick={() => act('try', () => app.check(a.id, true))}
					>{busy === 'try' ? 'Trying…' : 'Try it'}</button
				>
			{/if}
			{#if a.keys.length}
				<button class="link" onclick={() => ((keyOpen = !keyOpen), (keyName = a.keys[0]), (keyValue = ''))}>API key</button>
			{/if}
		{/if}
	</div>

	{#if checked && !busy}
		<div class="checked">
			{#if checked.tried && checked.reply && !checked.error}
				<span class="ok">✓ It works</span> <span class="hint">replied “{checked.reply.slice(0, 60)}” · {checked.seconds} s · {ago(checked.at)}</span>
			{:else if checked.needsSignIn}
				<span class="warn">It needs signing in</span> <span class="hint">· {checked.error} · {ago(checked.at)}</span>
			{:else if checked.error}
				<span class="bad">{checked.starts ? 'It started, but' : 'It does not start:'}</span> <span class="hint">{checked.error} · {ago(checked.at)}</span>
			{:else if checked.starts}
				<span class="ok">✓ It starts</span> <span class="hint">· {checked.seconds} s · {ago(checked.at)} · Try it to be sure it is signed in</span>
			{/if}
		</div>
		{#if !a.login && !a.chosen && checked.authMethods?.length && !(checked.tried && checked.reply && !checked.error)}
			<div class="howto">
				It signs in with {checked.authMethods.map((m) => m.name).join(' · ')}. Sign in once in its own terminal program:
				<button class="link" onclick={onterminal}>open a terminal on this computer</button>.
			</div>
		{/if}
	{/if}
	{#if error}<p class="bad">{error}</p>{/if}
	{#if job}<JobPanel {job} {app} />{/if}
	{#if keyOpen}
		<form class="key" onsubmit={(e) => (e.preventDefault(), saveKey())}>
			{#if a.keys.length > 1}
				<select bind:value={keyName}>{#each a.keys as k (k)}<option>{k}</option>{/each}</select>
			{:else}
				<code>{keyName}</code>
			{/if}
			<input type="password" bind:value={keyValue} placeholder={a.keysSet.includes(keyName) ? 'set: type a new one to replace it' : 'paste the key'} autocomplete="off" />
			<button type="submit" disabled={!keyValue.trim()}>Save</button>
			{#if a.keysSet.includes(keyName)}<button type="button" class="link" onclick={() => act('key', () => app.setKey(a.id, keyName, null))}>Remove</button>{/if}
			<button type="button" class="link" onclick={() => (keyOpen = false)}>Cancel</button>
			<p class="hint">Sent encrypted to the computer and kept there; it is never shown again.</p>
		</form>
	{/if}
</li>

<style>
	li {
		padding: 10px 0;
		border-bottom: 1px solid var(--line);
	}
	.agent {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
	}
	.spacer {
		flex: 1;
	}
	.checked,
	.howto {
		margin-top: 4px;
		font-size: 13px;
	}
	.howto {
		color: var(--muted);
	}
	.key {
		display: flex;
		gap: 8px;
		align-items: center;
		flex-wrap: wrap;
		margin-top: 8px;
	}
	.key input {
		flex: 1;
		min-width: 200px;
	}
	.key p {
		width: 100%;
		margin: 0;
	}
	.hint {
		color: var(--muted);
		font-size: 13px;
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
</style>
