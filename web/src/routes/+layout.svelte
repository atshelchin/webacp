<script lang="ts">
	import favicon from '#lib/assets/favicon.svg';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
</svelte:head>

{@render children()}

<style>
	:global(:root) {
		--bg: #ffffff;
		--panel: #f7f7f8;
		--line: #e3e4e8;
		--text: #17181c;
		--muted: #686b75;
		--faint: #c4c6cc;
		--accent: #3b5bdb;
		--accent-soft: #e8edfd;
		--ok: #2f9e6e;
		--warn: #d08a17;
		--bad: #c92a2a;
		--mono: ui-monospace, 'SF Mono', Menlo, monospace;
		color-scheme: light;
	}
	:global(body) {
		margin: 0;
		background: var(--bg);
		color: var(--text);
		font: 14px/1.4 system-ui, -apple-system, 'Segoe UI', 'PingFang SC', sans-serif;
	}
	:global(input, select, textarea) {
		font: inherit;
		color: inherit;
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 7px 9px;
	}
	:global(input:focus, select:focus, textarea:focus) {
		outline: 2px solid var(--accent-soft);
		border-color: var(--accent);
	}
	:global(button) {
		font: inherit;
		font-weight: 550;
		border: 1px solid var(--accent);
		background: var(--accent);
		color: #fff;
		border-radius: 6px;
		padding: 7px 14px;
		cursor: pointer;
	}
	:global(button.secondary) {
		background: var(--bg);
		color: var(--text);
		border-color: var(--line);
	}
	:global(button:disabled) {
		opacity: 0.45;
		cursor: default;
	}
	:global(code) {
		font-family: var(--mono);
		font-size: 0.92em;
	}
</style>
