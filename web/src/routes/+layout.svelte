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
		--bg: #fafaf8;
		--card: #ffffff;
		--panel: #f2f2ee;
		--sidebar: #f3f3ef;
		--hover: #e8e8e2;
		--bubble: #eeeeea;
		--line: #dcdcd5;
		--line-strong: #bebeb6;
		--text: #0e1014;
		--muted: #565b66;
		--faint: #9ca1ad;
		--accent: #0038ff;
		--accent-hover: #002cd1;
		--accent-soft: #edf1ff;
		--accent-line: #c5d2ff;
		--ok: #1f8a5b;
		--warn: #b87400;
		--bad: #c92a2a;
		/* Data colors, in this order, for every series, curve and point
		   (graphs, widgets, charts): one palette, tuned to the accent. */
		--c1: #0038ff;
		--c2: #e8590c;
		--c3: #1f8a5b;
		--c4: #9c36b5;
		--c5: #0c8599;
		--c6: #d6336c;
		--code-bg: #14161b;
		--code-head: #1d2027;
		--code-fg: #ececef;
		--code-muted: #9ca1ad;
		--code-inline: #eaeae4;
		--shadow: 0 1px 2px rgb(14 16 20 / 0.04), 0 4px 16px rgb(14 16 20 / 0.04);
		--shadow-lg: 0 12px 40px rgb(14 16 20 / 0.16);
		--sans: 'Helvetica Neue', 'Neue Haas Grotesk Display Pro', -apple-system, BlinkMacSystemFont,
			'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', system-ui, sans-serif;
		--mono: 'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace;
		color-scheme: light;
	}
	@media (prefers-color-scheme: dark) {
		:global(:root) {
			--bg: #101114;
			--card: #15171c;
			--panel: #17191e;
			--sidebar: #0c0d10;
			--hover: #20232a;
			--bubble: #1e2028;
			--line: #272a32;
			--line-strong: #3d414d;
			--text: #f3f3ef;
			--muted: #9ca1ad;
			--faint: #585d69;
			--accent: #4f7bff;
			--accent-hover: #6c91ff;
			--accent-soft: #18213d;
			--accent-line: #2d3e73;
			--ok: #4cc38a;
			--warn: #e5a53a;
			--bad: #ff6b6b;
			--c1: #4f7bff;
			--c2: #ff922b;
			--c3: #51cf66;
			--c4: #da77f2;
			--c5: #3bc9db;
			--c6: #f783ac;
			--code-bg: #0b0c0f;
			--code-head: #14161b;
			--code-inline: #22252d;
			--shadow: 0 1px 2px rgb(0 0 0 / 0.35), 0 4px 16px rgb(0 0 0 / 0.25);
			color-scheme: dark;
		}
	}
	:global(body) {
		margin: 0;
		background: var(--bg);
		color: var(--text);
		font: 14px/1.45 var(--sans);
		-webkit-font-smoothing: antialiased;
	}
	:global(:where(input, select, textarea)) {
		font: inherit;
		color: inherit;
		background: var(--card);
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 7px 9px;
	}
	:global(:where(input:focus, select:focus, textarea:focus)) {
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
	:global(:where(button)) {
		font: inherit;
		font-weight: 550;
		border: 1px solid var(--accent);
		background: var(--accent);
		color: #fff;
		border-radius: 6px;
		padding: 7px 14px;
		cursor: pointer;
		transition: background-color 120ms ease, border-color 120ms ease;
	}
	:global(:where(button:hover:not(:disabled):not(.secondary):not(.demo-icon):not(.demo-action):not(.demo-link))) {
		background: var(--accent-hover);
		border-color: var(--accent-hover);
	}
	:global(:where(button.secondary)) {
		background: var(--card);
		color: var(--text);
		border-color: var(--line);
	}
	:global(:where(button.secondary:hover:not(:disabled))) {
		background: var(--hover);
		border-color: var(--line-strong);
	}
	:global(:where(button:disabled)) {
		opacity: 0.45;
		cursor: default;
	}
	:global(code) {
		font-family: var(--mono);
		font-size: 0.92em;
	}
</style>
