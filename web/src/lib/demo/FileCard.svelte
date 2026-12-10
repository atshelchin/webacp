<script lang="ts">
	// A text file the agent named, opened by the person: the name, size, and a
	// short preview that expands to the whole file; `link`: the same file in the
	// file viewer (/f/), to open in a tab or share.
	let { name, mime, size, text, link }: { name: string; mime: string; size: number; text: string; link?: string } = $props();
	let open = $state(false);
	const lines = $derived(text.split('\n'));
	const shown = $derived(open ? text : lines.slice(0, 14).join('\n'));
	const kb = $derived(Math.max(1, Math.round(size / 1024)));
	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			// clipboard blocked: the text is on screen to copy by hand
		}
	}
</script>

<div class="file-card">
	<div class="file-head">
		<span class="file-name" title={name}>{name}</span>
		<span class="file-meta">{mime} · {kb} KB</span>
		{#if lines.length > 14}<button class="link" onclick={() => (open = !open)}>{open ? 'Collapse' : 'Show all ' + lines.length + ' lines'}</button>{/if}
		<button class="link" onclick={copy}>Copy</button>
		{#if link}<a class="link" href={link} target="_blank" rel="noopener">Open</a>{/if}
	</div>
	<pre>{shown}</pre>
</div>

<style>
	.file-card {
		border: 1px solid var(--line);
		border-radius: 12px;
		overflow: hidden;
		background: var(--panel);
		margin: 14px 0;
	}
	.file-head {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
		padding: 8px 12px;
		font-size: 12.5px;
		color: var(--muted);
		border-bottom: 1px solid var(--line);
	}
	.file-name {
		font-weight: 600;
		color: var(--text);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		max-width: 60%;
	}
	.file-meta {
		flex: 1;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--muted);
	}
	.link:hover {
		color: var(--text);
	}
	pre {
		margin: 0;
		padding: 14px 16px;
		overflow: auto;
		max-height: 420px;
		font-family: var(--mono);
		font-size: 13px;
		line-height: 1.6;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		color: var(--text);
	}
</style>
