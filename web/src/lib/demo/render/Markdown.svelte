<script lang="ts">
	import { untrack } from 'svelte';
	import { lang, ui } from '#lib/i18n.ts';
	import { copyCodeButtons, loadMath, renderBlocks, waitsForMath, type Rendered } from './markdown.ts';
	import type { Chat } from '../chat/chat.svelte.ts';
	let { text, chat }: { text: string; chat?: Chat } = $props();
	let root: HTMLDivElement;
	/** What is drawn, and the nodes of each of its blocks. */
	let drawn: Rendered | undefined;
	const nodes: Node[][] = [];

	$effect(() => {
		const value = text;
		if (!waitsForMath(value)) {
			// Only the text is a reason to draw again (not what asking about files reads).
			untrack(() => draw(value));
			return;
		}
		// Drawn once KaTeX is here, so a formula does not show as its source first
		// (and as its source if KaTeX cannot be loaded).
		let latest = true;
		const later = () => latest && draw(text);
		loadMath().then(later, later);
		return () => (latest = false);
	});

	/** As a reply streams in, the blocks the new text cannot change keep their nodes
	 * (markdown.ts renderBlocks): a chunk costs the last block or two, not the whole reply. */
	function draw(value: string) {
		const next = renderBlocks(value, drawn);
		const old = drawn?.blocks ?? [];
		let same = 0;
		while (same < old.length && same < next.blocks.length && old[same].html === next.blocks[same].html) same++;
		for (const gone of nodes.splice(same)) for (const node of gone) node.parentNode?.removeChild(node);
		const added: Node[] = [];
		for (const block of next.blocks.slice(same)) {
			const template = document.createElement('template');
			template.innerHTML = block.html;
			const made = [...template.content.childNodes];
			root.append(template.content);
			nodes.push(made);
			added.push(...made);
		}
		drawn = next;
		syncCopyLabels();
		checkFiles(added);
	}

	function syncCopyLabels() {
		if (!root) return;
		const l = ui($lang).cards;
		for (const btn of root.querySelectorAll('.copy-code')) btn.textContent = l.copy;
		for (const btn of root.querySelectorAll('.wrap-code')) {
			const wrapped = btn.closest('.code')?.classList.contains('wrapped');
			btn.textContent = wrapped ? l.unwrap : l.wrap;
		}
		for (const btn of root.querySelectorAll('.expand-code')) {
			const box = btn.closest<HTMLElement>('.code');
			const collapsed = box?.classList.contains('collapsed');
			const n = Number(box?.dataset.lines || 0);
			btn.textContent = collapsed ? l.showAllLines(n) : l.collapse;
		}
	}

	$effect(() => {
		void $lang;
		syncCopyLabels();
	});

	/** Inline code that may name a file (`files/report.html`) becomes a link to it, once the
	 * computer says the file is there. Only new nodes: the others were asked about already. */
	function checkFiles(added: Node[]) {
		if (!chat) return;
		for (const node of added) {
			if (!(node instanceof HTMLElement)) continue;
			const codes = node.matches('code[data-webacp-maybe]') ? [node] : node.querySelectorAll<HTMLElement>('code[data-webacp-maybe]');
			for (const code of codes) {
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
		}
	}

	/** A link to a file on the computer opens it on the device instead. */
	function fileLinks(node: HTMLElement) {
		const open = (event: Event) => {
			const link = (event.target as HTMLElement).closest('[data-webacp-file]');
			const path = link?.getAttribute('data-webacp-file');
			if (!link || !path || !chat) return;
			if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return;
			event.preventDefault();
			chat.openFile(path);
		};
		node.addEventListener('click', open);
		node.addEventListener('keydown', open);
		return {
			destroy: () => {
				node.removeEventListener('click', open);
				node.removeEventListener('keydown', open);
			}
		};
	}
</script>

<div class="md" bind:this={root} use:copyCodeButtons={() => ui($lang).cards} use:fileLinks></div>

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
	/* Cells keep their words whole (the table scrolls sideways instead): `anywhere` above would let a narrow
	   screen squeeze a column to one letter per line. A cell wraps at about 22em; a long URL still breaks. */
	.md :global(th),
	.md :global(td) {
		border: 1px solid var(--line);
		padding: 6px 12px;
		text-align: left;
		vertical-align: top;
		overflow-wrap: break-word;
		word-break: normal;
		max-width: 22em;
	}
	.md :global(th) {
		background: var(--panel);
		font-weight: 600;
		white-space: nowrap;
	}
	.md :global(table) {
		-webkit-overflow-scrolling: touch;
		overscroll-behavior-x: contain;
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
		gap: 8px;
		padding: 6px 12px;
		font-size: 12px;
		color: var(--code-muted);
		background: var(--code-head);
	}
	.md :global(.code-btns) {
		display: inline-flex;
		align-items: center;
		gap: 10px;
	}
	.md :global(.copy-code),
	.md :global(.wrap-code) {
		all: unset;
		cursor: pointer;
		font-size: 12px;
		color: var(--code-muted);
	}
	.md :global(.copy-code:hover),
	.md :global(.wrap-code:hover),
	.md :global(.wrap-code[aria-pressed='true']) {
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
	.md :global(.code.wrapped pre) {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.md :global(.code.collapsed pre) {
		max-height: 360px;
		overflow-y: hidden;
		mask-image: linear-gradient(to bottom, #000 76%, transparent 100%);
		-webkit-mask-image: linear-gradient(to bottom, #000 76%, transparent 100%);
	}
	.md :global(.expand-code) {
		all: unset;
		box-sizing: border-box;
		display: block;
		width: 100%;
		text-align: center;
		cursor: pointer;
		padding: 7px 12px;
		font-size: 12px;
		font-weight: 500;
		color: var(--code-muted);
		background: var(--code-head);
		border-top: 1px solid rgb(255 255 255 / 0.06);
	}
	.md :global(.expand-code:hover) {
		color: var(--code-fg);
	}
	/* Fingers: the code's buttons are a whole 44px tall, not a 12px line of text. */
	@media (hover: none) and (pointer: coarse) {
		.md :global(.code-head) {
			padding: 0 2px 0 14px;
		}
		.md :global(.code-btns) {
			gap: 0;
		}
		.md :global(.copy-code),
		.md :global(.wrap-code) {
			display: inline-flex;
			align-items: center;
			min-height: 44px;
			padding: 0 12px;
			font-size: 13px;
		}
		.md :global(.expand-code) {
			min-height: 44px;
			padding: 12px;
			font-size: 13px;
		}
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
