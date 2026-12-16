<script lang="ts">
	// A web page or an SVG from the person's computer, shown on preview.webacp.dev (DESIGN.md §17.4): that site's
	// shell asks this page for the files it needs over a port, and this page reads them, from the page's folder
	// only, through its connection. Nothing in the file runs, and nothing there can reach this page.
	import { PART, type Reader } from './link.ts';
	import { inFolder, PREVIEW_ORIGIN } from './preview.ts';
	let { reader, path, name }: { reader: Reader; path: string; name: string } = $props();

	let frame: HTMLIFrameElement | undefined = $state();

	$effect(() => {
		const target = frame;
		if (!target) return;
		let port: MessagePort | null = null;
		const onMessage = (event: MessageEvent) => {
			if (port || event.source !== target.contentWindow || event.origin !== PREVIEW_ORIGIN || event.data?.type !== 'webacp/preview-ready') return;
			const channel = new MessageChannel();
			port = channel.port1;
			port.onmessage = async (e) => {
				const { id, path: rel, offset, length } = e.data ?? {};
				const reply = (answer: object, transfer: Transferable[] = []) => port?.postMessage({ id, ...answer }, transfer);
				const file = inFolder(path, rel);
				if (!file) return reply({ error: 'Not in this page\'s folder' });
				if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) return reply({ error: 'Bad range' });
				try {
					const part = await reader.read(file, offset, Math.min(length, PART));
					const bytes = part.bytes.slice().buffer;
					reply({ name: part.name, mime: part.mime, size: part.size, modified: part.modified, bytes }, [bytes]);
				} catch (error) {
					reply({ error: error instanceof Error ? error.message : String(error) });
				}
			};
			target.contentWindow?.postMessage({ type: 'webacp/preview', name }, PREVIEW_ORIGIN, [channel.port2]);
		};
		window.addEventListener('message', onMessage);
		return () => {
			window.removeEventListener('message', onMessage);
			port?.close();
		};
	});
</script>

{#key `${path}\0${name}`}
	<iframe bind:this={frame} src="{PREVIEW_ORIGIN}/p/" title={name} referrerpolicy="no-referrer"></iframe>
{/key}

<style>
	iframe {
		display: block;
		width: 100%;
		height: 100%;
		border: 0;
		background: #fff;
	}
</style>
