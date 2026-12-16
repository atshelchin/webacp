<script lang="ts">
	import { lang, ui } from '#lib/i18n.ts';
	import { message, type Chat, type ManageJob } from '../chat/chat.svelte.ts';
	import Icon from '../ui/Icon.svelte';

	let { job, chat }: { job: ManageJob; chat: Chat } = $props();
	let pasted = $state('');
	let copied = $state(false);
	let error = $state('');
	const t = $derived(ui($lang).settings.job);

	async function send() {
		error = '';
		try {
			await chat.answerManageJob(job, pasted.trim());
			pasted = '';
		} catch (e) {
			error = message(e);
		}
	}

	async function copyCode(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// user can select the code manually
		}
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

<div class="wizard" class:failed={job.state === 'failed'} class:done={job.state === 'done'}>
	{#if job.kind === 'login' && job.state === 'running'}
		<div class="steps">
			<div class="step">
				<span class="badge">01</span>
				{#if loginLink}
					<div class="step-body">
						<span>{t.step1}:</span>
						<a class="auth-link" href={loginLink.href} target="_blank" rel="noopener noreferrer">{loginLink.host} ↗</a>
					</div>
				{:else}
					<div class="step-body muted"><span class="pulse"></span>{t.startingLogin}</div>
				{/if}
			</div>

			{#if job.code}
				<div class="step">
					<span class="badge">02</span>
					<div class="step-body">
						<span>{t.step2}:</span>
						<div class="code-row">
							<code class="code">{job.code}</code>
							<button type="button" class="secondary small" onclick={() => copyCode(job.code!)}>
								<Icon name={copied ? 'check' : 'copy'} size={13} />
								{copied ? t.copied : t.copy}
							</button>
						</div>
					</div>
				</div>
			{/if}

			{#if job.prompt === 'code'}
				<form class="step" onsubmit={(e) => (e.preventDefault(), send())}>
					<span class="badge">{job.code ? '03' : '02'}</span>
					<div class="step-body paste">
						<label for="code-{job.job}">{t.step3}:</label>
						<div class="paste-row">
							<input id="code-{job.job}" bind:value={pasted} autocomplete="off" spellcheck="false" />
							<button type="submit" disabled={!pasted.trim()}>{t.send}</button>
						</div>
					</div>
				</form>
			{/if}
		</div>

		<div class="foot">
			<span class="hint">{t.waitingHint}</span>
			<button type="button" class="link demo-link" onclick={() => chat.cancelManageJob(job)}>{t.cancel}</button>
		</div>
	{:else if job.state === 'running'}
		<div class="foot">
			<span class="running"><span class="pulse"></span>{t.installing}</span>
			<button type="button" class="link demo-link" onclick={() => chat.cancelManageJob(job)}>{t.cancel}</button>
		</div>
	{:else if job.state === 'done'}
		<div class="foot">
			<span class="ok"><Icon name="check" size={14} /> {job.kind === 'install' ? t.installed : t.signedIn}</span>
			<button type="button" class="link demo-link" onclick={() => chat.dismissManageJob(job.agent)}>{t.close}</button>
		</div>
	{:else}
		<div class="foot">
			<span class="bad">{job.state === 'cancelled' ? t.cancelled : t.failed(job.detail)}</span>
			<button type="button" class="link demo-link" onclick={() => chat.dismissManageJob(job.agent)}>{t.close}</button>
		</div>
	{/if}

	{#if error}<p class="bad err">{error}</p>{/if}
	{#if job.output.trim()}
		<details open={job.state === 'failed'}>
			<summary>{t.output}</summary>
			<pre>{job.output.trim().split('\n').slice(-30).join('\n')}</pre>
		</details>
	{/if}
</div>

<style>
	.wizard {
		margin-top: 8px;
		padding: 12px;
		border: 1px solid var(--accent-line);
		background: var(--accent-soft);
		border-radius: 8px;
		font-size: 13.5px;
		display: grid;
		gap: 10px;
	}
	.wizard.done {
		border-color: color-mix(in srgb, var(--ok) 45%, transparent);
		background: color-mix(in srgb, var(--ok) 8%, var(--card));
	}
	.wizard.failed {
		border-color: color-mix(in srgb, var(--bad) 50%, transparent);
		background: color-mix(in srgb, var(--bad) 6%, var(--card));
	}
	.steps {
		display: grid;
		gap: 10px;
	}
	.step {
		display: flex;
		align-items: flex-start;
		gap: 10px;
	}
	.badge {
		flex: none;
		font-family: var(--mono);
		font-size: 11px;
		font-weight: 700;
		padding: 2px 6px;
		border-radius: 4px;
		border: 1px solid var(--accent-line);
		background: var(--card);
		color: var(--accent);
	}
	.step-body {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.step-body.paste {
		flex-direction: column;
		align-items: stretch;
		gap: 6px;
	}
	.paste-row {
		display: flex;
		gap: 8px;
	}
	.paste-row input {
		flex: 1;
		min-width: 0;
		font-family: var(--mono);
		font-size: 13px;
	}
	.auth-link {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 4px 10px;
		border-radius: 6px;
		background: var(--accent);
		color: #fff;
		text-decoration: none;
		font-weight: 550;
		font-size: 13px;
	}
	.auth-link:hover {
		background: var(--accent-hover);
	}
	.code-row {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.code {
		font-family: var(--mono);
		font-size: 17px;
		font-weight: 700;
		letter-spacing: 0.1em;
		padding: 3px 10px;
		border-radius: 6px;
		background: var(--card);
		border: 1px solid var(--line-strong);
		color: var(--text);
	}
	.small {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 4px 9px;
		font-size: 12px;
	}
	.foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		flex-wrap: wrap;
	}
	.running {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-weight: 500;
	}
	.muted {
		color: var(--muted);
	}
	.pulse {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--accent);
		animation: pulse 1.3s ease-in-out infinite;
	}
	@keyframes pulse {
		50% {
			opacity: 0.25;
		}
	}
	.hint {
		color: var(--muted);
		font-size: 12.5px;
	}
	.ok {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		color: var(--ok);
		font-weight: 550;
	}
	.bad {
		color: var(--bad);
	}
	.err {
		margin: 0;
		font-size: 12.5px;
	}
	.link {
		color: var(--accent);
	}
	summary {
		cursor: pointer;
		color: var(--muted);
		font-size: 12.5px;
	}
	pre {
		margin: 6px 0 0;
		max-height: 200px;
		overflow: auto;
		font-size: 12px;
		background: var(--code-bg);
		color: var(--code-fg);
		padding: 8px 10px;
		border-radius: 6px;
		white-space: pre-wrap;
		word-break: break-all;
	}
</style>
