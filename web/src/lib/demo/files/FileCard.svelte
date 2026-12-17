<script lang="ts">
	// A text file the agent named, opened by the person: the name, size, and a
	// short preview that expands to the whole file; `link`: the same file in the
	// file viewer (/f/), to open in a tab or share.
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import { formatSize } from './files.ts';
	let { name, mime, size, text, link }: { name: string; mime: string; size: number; text: string; link?: string } = $props();
	let open = $state(false);
	let wrap = $state(true);
	let copied = $state(false);
	const t = $derived(ui($lang).cards);
	const lines = $derived(text.split('\n'));
	const shown = $derived(open ? text : lines.slice(0, 14).join('\n'));
	const sizeText = $derived(formatSize(size));
	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// clipboard blocked: the text is on screen to copy by hand
		}
	}
</script>

<div class="file-card">
	<div class="file-head">
		<span class="file-name demo-truncate" title={name}>{name}</span>
		<span class="file-meta">{mime} · {sizeText}</span>
		{#if lines.length > 14}<button class="link demo-link" onclick={() => (open = !open)}>{open ? t.collapse : t.showAllLines(lines.length)}</button>{/if}
		<button class="link demo-link" onclick={() => (wrap = !wrap)}>{wrap ? t.unwrap : t.wrap}</button>
		<button class="link demo-link" onclick={copy}>{copied ? t.copied : t.copy}</button>
		{#if link}<a class="link demo-link" href={link} target="_blank" rel="noopener">{t.open}</a>{/if}
	</div>
	<pre class:nowrap={!wrap}>{shown}</pre>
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
		max-width: 60%;
	}
	.file-meta {
		flex: 1;
	}
	.link {
		font-size: inherit;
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
	pre.nowrap {
		white-space: pre;
		overflow-wrap: normal;
	}
</style>
