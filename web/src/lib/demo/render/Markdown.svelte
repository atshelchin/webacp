<script lang="ts">
	import 'katex/dist/katex.min.css';
	import { copyCodeButtons, renderMarkdown } from './markdown.ts';
	import type { Chat } from '../chat/chat.svelte.ts';
	let { text, chat }: { text: string; chat?: Chat } = $props();
	const html = $derived(renderMarkdown(text));
	/** A link to a file on the computer opens it on the device instead. Inline code that may name a file
	 * (`files/report.html`) becomes one too, once the computer says the file is there. */
	function fileLinks(node: HTMLElement) {
		const open = (event: Event) => {
			const link = (event.target as HTMLElement).closest('[data-webacp-file]');
			const path = link?.getAttribute('data-webacp-file');
			if (!link || !path || !chat) return;
			if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return;
			event.preventDefault();
			chat.openFile(path);
		};
		const check = () => {
			if (!chat) return;
			for (const code of node.querySelectorAll<HTMLElement>('code[data-webacp-maybe]')) {
				const path = code.dataset.webacpMaybe!;
				code.removeAttribute('data-webacp-maybe');
				chat.fileExists(path).then((there) => {
					if (!there || !code.isConnected) return;
					code.dataset.webacpFile = path;
					code.setAttribute('role', 'link');
					code.tabIndex = 0;
					code.title = 'Open';
				});
			}
		};
		// Again as the message streams in (the HTML is replaced).
		const observer = new MutationObserver(check);
		observer.observe(node, { childList: true, subtree: true });
		check();
		node.addEventListener('click', open);
		node.addEventListener('keydown', open);
		return {
			destroy: () => {
				observer.disconnect();
				node.removeEventListener('click', open);
				node.removeEventListener('keydown', open);
			}
		};
	}
</script>

<div class="md" use:copyCodeButtons use:fileLinks>{@html html}</div>

<style>
	.md {
		line-height: 1.7;
		overflow-wrap: anywhere;
	}
	.md :global(> :first-child) {
		margin-top: 0;
	}
	.md :global(> :last-child) {
		margin-bottom: 0;
	}
	.md :global(p),
	.md :global(ul),
	.md :global(ol),
	.md :global(blockquote),
	.md :global(table) {
		margin: 0 0 14px;
	}
	.md :global(h1),
	.md :global(h2),
	.md :global(h3),
	.md :global(h4) {
		margin: 22px 0 10px;
		line-height: 1.35;
		font-weight: 650;
	}
	.md :global(h1) {
		font-size: 1.45em;
	}
	.md :global(h2) {
		font-size: 1.25em;
	}
	.md :global(h3) {
		font-size: 1.1em;
	}
	.md :global(ul),
	.md :global(ol) {
		padding-left: 1.5em;
	}
	.md :global(li) {
		margin: 4px 0;
	}
	.md :global(li > p) {
		margin: 0;
	}
	.md :global(a) {
		color: var(--accent);
		text-decoration: underline;
		text-underline-offset: 2px;
	}
	.md :global(blockquote) {
		border-left: 3px solid var(--line);
		padding-left: 14px;
		color: var(--muted);
	}
	.md :global(hr) {
		border: none;
		border-top: 1px solid var(--line);
		margin: 20px 0;
	}
	.md :global(code[data-webacp-file]) {
		color: var(--accent);
		cursor: pointer;
		text-decoration: underline;
		text-decoration-color: color-mix(in srgb, var(--accent) 45%, transparent);
		text-underline-offset: 3px;
	}
	.md :global(code[data-webacp-file]:hover) {
		text-decoration-color: var(--accent);
	}
	.md :global(:not(pre) > code) {
		font-family: var(--mono);
		font-size: 0.88em;
		background: var(--code-inline);
		padding: 2px 5px;
		border-radius: 5px;
	}
	.md :global(table) {
		border-collapse: collapse;
		display: block;
		overflow-x: auto;
		font-size: 0.94em;
	}
	.md :global(th),
	.md :global(td) {
		border: 1px solid var(--line);
		padding: 6px 12px;
		text-align: left;
	}
	.md :global(th) {
		background: var(--panel);
		font-weight: 600;
	}
	.md :global(.code) {
		margin: 0 0 14px;
		border-radius: 10px;
		overflow: hidden;
		background: var(--code-bg);
		color: var(--code-fg);
	}
	.md :global(.code-head) {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 6px 12px;
		font-size: 12px;
		color: var(--code-muted);
		background: var(--code-head);
	}
	.md :global(.copy-code) {
		all: unset;
		cursor: pointer;
		font-size: 12px;
		color: var(--code-muted);
	}
	.md :global(.copy-code:hover) {
		color: var(--code-fg);
	}
	.md :global(pre) {
		margin: 0;
		padding: 14px 16px;
		overflow-x: auto;
		font-family: var(--mono);
		font-size: 13px;
		line-height: 1.6;
	}
	/* highlight.js tokens */
	.md :global(.hljs-keyword),
	.md :global(.hljs-selector-tag),
	.md :global(.hljs-built_in) {
		color: #c792ea;
	}
	.md :global(.hljs-string),
	.md :global(.hljs-attr),
	.md :global(.hljs-addition) {
		color: #a5d6a7;
	}
	.md :global(.hljs-number),
	.md :global(.hljs-literal) {
		color: #f78c6c;
	}
	.md :global(.hljs-comment),
	.md :global(.hljs-quote) {
		color: #7f8794;
		font-style: italic;
	}
	.md :global(.hljs-title),
	.md :global(.hljs-section),
	.md :global(.hljs-name) {
		color: #82aaff;
	}
	.md :global(.hljs-type),
	.md :global(.hljs-variable),
	.md :global(.hljs-template-variable) {
		color: #ffcb6b;
	}
	.md :global(.hljs-deletion) {
		color: #ef9a9a;
	}
	.md :global(.hljs-meta) {
		color: #89ddff;
	}
</style>
