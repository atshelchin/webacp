<script lang="ts">
	// A file the agent named, in the file viewer (/f/) inside the conversation: it reads through this page's
	// connection (lib/files/link.ts). Its own bar has Download, Copy link and Open in a tab.
	import { kindOf } from '../../files/link.ts';

	let { link, mime }: { link: string; mime: string } = $props();
	const kind = $derived(kindOf(mime));
	const height = $derived(kind === 'audio' ? 120 : kind === 'other' ? 150 : kind === 'video' ? 420 : 560);
	const src = $derived(link.replace('#', '#embed=1&'));
</script>

<iframe class="file-viewer" {src} title="File" style:height="{height}px" allow="fullscreen; picture-in-picture"></iframe>

<style>
	.file-viewer {
		display: block;
		width: 100%;
		border: 1px solid var(--line);
		border-radius: 12px;
		margin: 14px 0;
		background: var(--bg);
	}
</style>
