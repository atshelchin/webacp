<script lang="ts">
	// console.webacp.dev: your computers, their agents, your membership
	// (webacp DESIGN.md §16). Everything you used to do at the computer.
	import { onMount } from 'svelte';
	import { Console, message } from '#lib/console/console.svelte.ts';
	import JobPanel from '#lib/console/JobPanel.svelte';
	import TerminalView from '#lib/console/TerminalView.svelte';

	const app = new Console();
	onMount(() => {
		app.init();
		const timer = setInterval(() => !app.selected && app.refresh(), 20_000);
		return () => clearInterval(timer);
	});

	const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
	const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
	let keyFor = $state('');
	let keyName = $state('');
	let keyValue = $state('');
	let error = $state('');
	let terminal = $state(false);
	// A terminal belongs to the computer it was opened on.
	$effect(() => {
		void app.selected;
		terminal = false;
	});

	async function saveKey() {
		error = '';
		try {
			await app.setKey(keyFor, keyName, keyValue.trim());
			keyFor = '';
			keyValue = '';
		} catch (e) {
			error = message(e);
		}
	}
	async function act(run: () => Promise<unknown>) {
		error = '';
		try {
			await run();
		} catch (e) {
			error = message(e);
		}
	}
	const m = $derived(app.membership);
</script>

<div class="console">
<header>
	<a class="brand" href="/console" onclick={(e) => (e.preventDefault(), app.select(''))}>webacp <span>console</span></a>
	{#if app.account}
		<div class="who">
			<code title={app.account.address}>{short(app.account.address)}</code>
			<button class="link" onclick={() => app.signOut()}>Sign out</button>
		</div>
	{/if}
</header>

<main>
	{#if !app.account}
		<section class="hero">
			<h1>Your computers, from anywhere</h1>
			<p>
				Install agents, sign them in, set their keys and restart webacp on your computers, from this page or your phone. Sign
				in with the wallet your computers signed in with.
			</p>
			<button class="primary" onclick={() => app.signIn()} disabled={app.signingIn}>
				{app.signingIn ? 'Waiting for your wallet…' : 'Sign in with your wallet'}
			</button>
			{#if app.note}<p class="bad">{app.note}</p>{/if}
			<div class="setup">
				<h2>No computer yet?</h2>
				<p>On it, once:</p>
				<pre>curl -fsSL https://webacp.dev/install.sh | sh
webacp login</pre>
				<p class="hint">On Windows: <code>irm https://webacp.dev/install.ps1 | iex</code>, then <code>webacp login</code>.</p>
			</div>
		</section>
	{:else}
		{#if app.upgrade}
			<div class="banner">
				The free week is over. <a href={app.checkout} target="_blank" rel="noopener noreferrer">Become a member</a>, then
				<button class="link" onclick={() => app.select(app.selected)}>try again</button>.
			</div>
		{/if}

		<section class="card membership">
			<h2>Membership</h2>
			{#if m?.member}
				<p>Member{m.memberEnds ? ` until ${day(m.memberEnds)}` : ''}.</p>
				<a class="button" href={app.checkout} target="_blank" rel="noopener noreferrer">Renew</a>
			{:else if m?.trialEnds && m.trialEnds > Date.now()}
				<p>Free until {day(m.trialEnds)}. After that, a membership keeps your computers working from the web.</p>
				<a class="button" href={app.checkout} target="_blank" rel="noopener noreferrer">Become a member</a>
			{:else if m?.trialEnds}
				<p class="bad">The free week is over.</p>
				<a class="button primary" href={app.checkout} target="_blank" rel="noopener noreferrer">Become a member</a>
			{:else}
				<p class="hint">The free week starts when your first computer signs in.</p>
			{/if}
		</section>

		{#if !app.selected}
			<section class="card">
				<h2>Computers</h2>
				{#if app.computers.length === 0}
					<p>No computer has signed in with this wallet yet. On it: <code>webacp login</code>.</p>
				{/if}
				<ul class="computers">
					{#each app.computers as c (c.id)}
						<li>
							<button class="row" onclick={() => app.select(c.id)}>
								<span class="dot" class:on={c.online}></span>
								<strong>{c.name || c.id.slice(0, 8)}</strong>
								<span class="hint">{c.online ? 'online' : 'offline'} · since {day(c.since)}</span>
							</button>
						</li>
					{/each}
				</ul>
				{#if app.note}<p class="bad">{app.note}</p>{/if}
			</section>
		{:else}
			<section class="card">
				<div class="title">
					<h2>{app.computer?.name ?? 'Computer'}</h2>
					<span class="dot" class:on={app.status === 'online'}></span>
					<span class="hint">
						{app.status === 'online' ? `webacp ${app.version}${app.encrypted ? ' · encrypted end to end' : ''}` : app.status === 'offline' ? 'offline: it reconnects by itself when it is on' : 'connecting…'}
					</span>
					<span class="spacer"></span>
					{#if app.canManage && app.status === 'online'}
						<button class="link" onclick={() => (terminal = !terminal)}>{terminal ? 'Hide terminal' : 'Terminal'}</button>
						<button class="link" onclick={() => act(() => app.restart())}>Restart webacp</button>
					{/if}
					<button class="link" onclick={() => app.select('')}>All computers</button>
				</div>
				{#if app.computerNote}<p class="bad">{app.computerNote}</p>{/if}
				{#if error}<p class="bad">{error}</p>{/if}

				{#if terminal && app.status === 'online'}
					<TerminalView {app} name={app.computer?.name ?? 'the computer'} onclose={() => (terminal = false)} />
				{/if}

				{#if app.canManage}
					<h3>Agents</h3>
					<ul class="agents">
						{#each app.agents as a (a.id)}
							{@const job = app.jobs[a.id]}
							<li>
								<div class="agent">
									<strong>{a.name}</strong>
									<span class="state">
										{#if !a.available}
											<span class="hint">not installed</span>
										{:else if a.signedIn === true}
											<span class="ok">signed in</span>
										{:else if a.chosen}
											<span class="ok">{a.choices.find((c) => c.id === a.chosen)?.label.replace(/^Use /, 'using ')}</span>
										{:else if a.signedIn === false}
											<span class="warn">not signed in</span>
										{:else}
											<span class="ok">installed</span>
										{/if}
										{#if a.keysSet.length}<span class="hint"> · key set</span>{/if}
									</span>
									<span class="spacer"></span>
									{#if !job || job.state !== 'running'}
										{#if !a.available && a.install}
											<button onclick={() => act(() => app.install(a.id))}>Install</button>
										{/if}
										{#if a.available && a.login && a.signedIn !== true}
											<button onclick={() => act(() => app.login(a.id))}>Sign in</button>
										{/if}
										{#if a.available}
											{#each a.choices as c (c.id)}
												{#if a.chosen === c.id}
													<button class="link" onclick={() => act(() => app.use(a.id, null))}>Stop using it</button>
												{:else}
													<button onclick={() => act(() => app.use(a.id, c.id))} disabled={!!c.uses && app.agents.find((x) => x.id === c.uses)?.signedIn !== true} title={c.uses && app.agents.find((x) => x.id === c.uses)?.signedIn !== true ? `Sign ${app.agents.find((x) => x.id === c.uses)?.name ?? c.uses} in first` : ''}>{c.label}</button>
												{/if}
											{/each}
										{/if}
										{#if a.keys.length}
											<button class="link" onclick={() => ((keyFor = a.id), (keyName = a.keys[0]), (keyValue = ''))}>API key</button>
										{/if}
									{/if}
								</div>
								{#if job}<JobPanel {job} {app} />{/if}
								{#if keyFor === a.id}
									<form class="key" onsubmit={(e) => (e.preventDefault(), saveKey())}>
										{#if a.keys.length > 1}
											<select bind:value={keyName}>{#each a.keys as k (k)}<option>{k}</option>{/each}</select>
										{:else}
											<code>{keyName}</code>
										{/if}
										<input type="password" bind:value={keyValue} placeholder={a.keysSet.includes(keyName) ? 'set: type a new one to replace it' : 'paste the key'} autocomplete="off" />
										<button type="submit" disabled={!keyValue.trim()}>Save</button>
										{#if a.keysSet.includes(keyName)}<button type="button" class="link" onclick={() => act(() => app.setKey(a.id, keyName, null))}>Remove</button>{/if}
										<button type="button" class="link" onclick={() => (keyFor = '')}>Cancel</button>
										<p class="hint">Sent encrypted to the computer and kept there; it is never shown again.</p>
									</form>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}

				{#if app.status === 'online'}
					<h3>Browsers using this computer through your wallet</h3>
					<ul class="grants">
						{#each app.grants as g (g.key)}
							<li>
								<span><strong>{g.label || 'A browser'}</strong>{#if g.this} <span class="tag">this one</span>{/if}</span>
								<span class="hint">{g.origin} · last used {day(g.lastUsed)} · until {day(g.expires)}</span>
								<span class="spacer"></span>
								{#if !g.this}<button class="link bad" onclick={() => confirm(`Revoke ${g.label || 'this browser'}?`) && act(() => app.revoke(g.key))}>Revoke</button>{/if}
							</li>
						{:else}
							<li class="hint">None.</li>
						{/each}
					</ul>
					<button class="link bad" onclick={() => confirm('Shut out every browser signed in with your wallet until now, this one too? Use it if a phone or laptop is lost.') && act(() => app.revokeAll())}>Shut out every browser…</button>
				{/if}
			</section>
		{/if}
	{/if}
</main>
</div>

<svelte:head><title>webacp console</title></svelte:head>

<style>
	/* A button that reads as a link. */
	.console :global(button.link) {
		background: none;
		border: none;
		padding: 0;
		color: var(--accent);
		font-weight: 500;
	}
	.console :global(button.link.bad) {
		color: var(--bad);
	}
	.console :global(button.link:hover) {
		text-decoration: underline;
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 14px 20px;
		border-bottom: 1px solid var(--line);
	}
	.brand {
		font-weight: 700;
		color: var(--text);
		text-decoration: none;
	}
	.brand span {
		color: var(--muted);
		font-weight: 500;
	}
	.who {
		display: flex;
		gap: 10px;
		align-items: center;
	}
	main {
		max-width: 760px;
		margin: 0 auto;
		padding: 24px 16px 60px;
		display: flex;
		flex-direction: column;
		gap: 16px;
	}
	.hero {
		text-align: center;
		padding: 40px 0;
	}
	.hero h1 {
		font-size: 30px;
		margin: 0 0 10px;
	}
	.hero p {
		color: var(--muted);
		max-width: 520px;
		margin: 0 auto 18px;
	}
	.setup {
		margin-top: 40px;
		text-align: left;
		max-width: 520px;
		margin-inline: auto;
	}
	.setup pre {
		background: var(--code-bg);
		color: var(--code-fg);
		padding: 12px;
		border-radius: 10px;
		font-size: 13px;
	}
	.card {
		border: 1px solid var(--line);
		border-radius: 14px;
		padding: 16px 18px;
		background: var(--bg);
		box-shadow: var(--shadow);
	}
	h2 {
		font-size: 17px;
		margin: 0 0 8px;
	}
	h3 {
		font-size: 14px;
		color: var(--muted);
		margin: 18px 0 6px;
		font-weight: 600;
	}
	.title {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.title h2 {
		margin: 0;
	}
	.spacer {
		flex: 1;
	}
	ul {
		list-style: none;
		padding: 0;
		margin: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.row {
		width: 100%;
		display: flex;
		align-items: center;
		gap: 10px;
		text-align: left;
		padding: 10px 12px;
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--panel);
		cursor: pointer;
	}
	.agents li,
	.grants li {
		padding: 8px 0;
		border-bottom: 1px solid var(--line);
	}
	.agent,
	.grants li {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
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
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--faint);
		display: inline-block;
	}
	.dot.on {
		background: var(--ok);
	}
	.banner {
		padding: 10px 14px;
		border-radius: 10px;
		border: 1px solid var(--warn);
	}
	.tag {
		font-size: 11px;
		color: var(--muted);
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 0 5px;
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
	.button {
		display: inline-block;
		padding: 6px 14px;
		border: 1px solid var(--line);
		border-radius: 999px;
		text-decoration: none;
		color: var(--text);
	}
	:global(header button.link) {
		color: var(--muted);
	}
	.primary {
		background: var(--text);
		color: var(--bg);
		border: none;
		padding: 10px 20px;
		border-radius: 999px;
		font-size: 15px;
	}
	a.primary {
		color: var(--bg);
	}
</style>
