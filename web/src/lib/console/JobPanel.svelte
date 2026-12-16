<script lang="ts">
	// An install or a sign-in running on the computer: its link, its one-time
	// code, a box for the code the sign-in page gives, and its output.
	import type { Console, Job } from './console.svelte.ts';
	let { job, app }: { job: Job; app: Console } = $props();
	let pasted = $state('');
	let copied = $state(false);
	let error = $state('');

	async function send() {
		error = '';
		try {
			await app.answer(job, pasted.trim());
			pasted = '';
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
	}
	async function copy(text: string) {
		await navigator.clipboard.writeText(text);
		copied = true;
		setTimeout(() => (copied = false), 1500);
	}
	function safeUrl(raw: string | null | undefined): { href: string; host: string } | null {
		if (!raw) return null;
		try {
			const u = new URL(raw);
			if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
			return { href: u.href, host: u.host };
		} catch {
			return null;
		}
	}
	const loginLink = $derived(safeUrl(job.url));
</script>

<div class="job" class:failed={job.state === 'failed'}>
	{#if job.kind === 'login' && job.state === 'running'}
		{#if loginLink}
			<p><strong>1.</strong> Open this page and sign in: <a href={loginLink.href} target="_blank" rel="noopener noreferrer">{loginLink.host}</a></p>
		{:else}
			<p>Starting the sign-in on the computer…</p>
		{/if}
		{#if job.code}
			<p>
				<strong>2.</strong> Enter this code there: <code class="code">{job.code}</code>
				<button class="link" onclick={() => copy(job.code!)}>{copied ? 'Copied' : 'Copy'}</button>
			</p>
		{/if}
		{#if job.prompt === 'code'}
			<form class="paste" onsubmit={(e) => (e.preventDefault(), send())}>
				<label for="code-{job.job}"><strong>{job.code ? 3 : 2}.</strong> Paste the code the page gives you:</label>
				<input id="code-{job.job}" bind:value={pasted} autocomplete="off" spellcheck="false" />
				<button type="submit" disabled={!pasted.trim()}>Send</button>
			</form>
		{/if}
		<p class="hint">It finishes by itself once you are signed in. <button class="link" onclick={() => app.cancel(job)}>Cancel</button></p>
	{:else if job.state === 'running'}
		<p>Installing… <button class="link" onclick={() => app.cancel(job)}>Cancel</button></p>
	{:else if job.state === 'done'}
		<p class="ok">{job.kind === 'install' ? 'Installed.' : 'Signed in.'} <button class="link" onclick={() => app.dismiss(job.agent)}>Close</button></p>
	{:else}
		<p class="bad">
			{job.state === 'cancelled' ? 'Cancelled.' : `It did not work${job.detail ? `: ${job.detail}` : '.'}`}
			<button class="link" onclick={() => app.dismiss(job.agent)}>Close</button>
		</p>
	{/if}
	{#if error}<p class="bad">{error}</p>{/if}
	{#if job.output.trim()}
		<details open={job.state === 'failed'}>
			<summary>What the computer shows</summary>
			<pre>{job.output.trim().split('\n').slice(-30).join('\n')}</pre>
		</details>
	{/if}
</div>

<style>
	.job {
		margin-top: 10px;
		padding: 10px 12px;
		border: 1px solid var(--accent-line);
		background: var(--accent-soft);
		border-radius: 10px;
		font-size: 14px;
	}
	.job.failed {
		border-color: var(--bad);
		background: transparent;
	}
	p {
		margin: 4px 0;
	}
	.code {
		font-family: var(--mono);
		font-size: 18px;
		letter-spacing: 0.08em;
		padding: 2px 8px;
		border-radius: 6px;
		background: var(--bg);
		border: 1px solid var(--line);
	}
	.paste {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		align-items: center;
		margin: 6px 0;
	}
	.paste input {
		flex: 1;
		min-width: 200px;
		font-family: var(--mono);
	}
	pre {
		max-height: 220px;
		overflow: auto;
		font-size: 12px;
		background: var(--code-bg);
		color: var(--code-fg);
		padding: 8px;
		border-radius: 8px;
		white-space: pre-wrap;
		word-break: break-all;
	}
	.hint {
		color: var(--muted);
		font-size: 13px;
	}
	.ok {
		color: var(--ok);
	}
	.bad {
		color: var(--bad);
	}
	summary {
		cursor: pointer;
		color: var(--muted);
		font-size: 13px;
		margin-top: 6px;
	}
</style>
