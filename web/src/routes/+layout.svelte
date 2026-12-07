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
		--sidebar: #f9f9f9;
		--hover: #ececee;
		--bubble: #f1f1f3;
		--line: #e5e5e8;
		--text: #17181c;
		--muted: #6b6e78;
		--faint: #c9cbd1;
		--accent: #3b5bdb;
		--accent-soft: #eef2fe;
		--accent-line: #cfd9fb;
		--ok: #2f9e6e;
		--warn: #d08a17;
		--bad: #c92a2a;
		/* Data colors, in this order, for every series, curve and point
		   (graphs, widgets, charts): one palette, tuned to the accent. */
		--c1: #3b5bdb;
		--c2: #e8590c;
		--c3: #2b8a3e;
		--c4: #9c36b5;
		--c5: #0c8599;
		--c6: #d6336c;
		--code-bg: #1e1f24;
		--code-head: #2a2b31;
		--code-fg: #e6e6e8;
		--code-muted: #9a9ca5;
		--code-inline: #ececee;
		--shadow: 0 1px 2px rgb(0 0 0 / 0.04), 0 4px 16px rgb(0 0 0 / 0.05);
		--shadow-lg: 0 12px 40px rgb(0 0 0 / 0.16);
		--mono: ui-monospace, 'SF Mono', Menlo, monospace;
		color-scheme: light;
	}
	@media (prefers-color-scheme: dark) {
		:global(:root) {
			--bg: #1b1c20;
			--panel: #222328;
			--sidebar: #16171a;
			--hover: #2b2c32;
			--bubble: #2c2d33;
			--line: #33353c;
			--text: #ececef;
			--muted: #9d9fa8;
			--faint: #4a4c55;
			--accent: #7c94ff;
			--accent-soft: #1f2440;
			--accent-line: #343d6b;
			--ok: #4cc38a;
			--warn: #e5a53a;
			--bad: #ff6b6b;
			--c1: #7c94ff;
			--c2: #ff922b;
			--c3: #51cf66;
			--c4: #da77f2;
			--c5: #3bc9db;
			--c6: #f783ac;
			--code-bg: #111215;
			--code-head: #1a1b1f;
			--code-inline: #2b2c32;
			--shadow: 0 1px 2px rgb(0 0 0 / 0.3), 0 4px 16px rgb(0 0 0 / 0.25);
			color-scheme: dark;
		}
	}
	:global(body) {
		margin: 0;
		background: var(--bg);
		color: var(--text);
		font: 14px/1.4 system-ui, -apple-system, 'Segoe UI', 'PingFang SC', sans-serif;
		-webkit-font-smoothing: antialiased;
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
	/* iOS zooms into any field under 16px: never on touch screens. */
	@media (hover: none) and (pointer: coarse) {
		:global(input:not([type='checkbox']):not([type='radio']):not([type='range'])),
		:global(select),
		:global(textarea) {
			font-size: max(16px, 1em) !important;
		}
		:global(body) {
			-webkit-tap-highlight-color: transparent;
		}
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
