<script lang="ts">
	import './controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from './Icon.svelte';

	let { open, onclose }: { open: boolean; onclose: () => void } = $props();
	const t = $derived(ui($lang).shortcuts);
	const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
	const mod = isMac ? '⌘' : 'Ctrl';

	const groups = $derived([
		{
			title: t.groupGlobal,
			rows: [
				{ keys: [mod, 'K'], desc: t.items.cmdK },
				{ keys: [mod, '/'], desc: t.items.shortcuts },
				{ keys: [mod, '.'], desc: t.items.stopTurn },
				{ keys: ['Ctrl', '`'], desc: t.items.toggleTerminal }
			]
		},
		{
			title: t.groupComposer,
			rows: [
				{ keys: ['Enter'], desc: t.items.send },
				{ keys: ['Shift', 'Enter'], desc: t.items.newline },
				{ keys: ['Shift', 'Tab'], desc: t.items.cycleMode },
				{ keys: ['/'], desc: t.items.slash },
				{ keys: ['@'], desc: t.items.atFile },
				{ keys: ['↑ / ↓'], desc: t.items.history }
			]
		},
		{
			title: t.groupThread,
			rows: [
				{ keys: ['1…9 / Alt+1…9'], desc: t.items.permKeys },
				{ keys: ['Alt', '↑ / ↓'], desc: t.items.prevNextTurn }
			]
		},
		{
			title: t.groupVoice,
			rows: [
				{ keys: ['Space'], desc: t.items.voiceSpace },
				{ keys: ['M'], desc: t.items.voiceMute },
				{ keys: ['Esc'], desc: t.items.voiceEsc }
			]
		}
	]);

	function onKey(event: KeyboardEvent) {
		if (!open) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			onclose();
		}
	}
</script>

<svelte:window onkeydown={onKey} />
{#if open}
	<div class="sc-backdrop" role="presentation" onclick={(e) => e.target === e.currentTarget && onclose()}>
		<div class="sc-dialog" role="dialog" aria-modal="true" aria-label={t.title}>
			<div class="sc-head">
				<h3>{t.title}</h3>
				<button type="button" class="demo-icon" onclick={onclose} aria-label={t.close}><Icon name="x" size={16} /></button>
			</div>
			<div class="sc-grid">
				{#each groups as group (group.title)}
					<section class="sc-group">
						<h4>{group.title}</h4>
						{#each group.rows as row (row.desc)}
							<div class="sc-row">
								<span class="sc-desc">{row.desc}</span>
								<span class="sc-keys">
									{#each row.keys as k (k)}<kbd>{k}</kbd>{/each}
								</span>
							</div>
						{/each}
					</section>
				{/each}
			</div>
		</div>
	</div>
{/if}

<style>
	.sc-backdrop {
		position: fixed;
		inset: 0;
		z-index: 42;
		background: rgba(0, 0, 0, 0.36);
		display: grid;
		place-items: center;
		padding: 20px;
	}
	.sc-dialog {
		width: min(640px, 100%);
		max-height: 82dvh;
		overflow-y: auto;
		border: 1px solid var(--line);
		border-radius: 14px;
		background: var(--card);
		box-shadow: var(--shadow-lg);
		padding: 18px 20px;
		display: grid;
		gap: 14px;
	}
	.sc-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	h3 {
		margin: 0;
		font-size: 16px;
		font-weight: 650;
	}
	.sc-grid {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 16px 22px;
	}
	@media (max-width: 600px) {
		.sc-grid {
			grid-template-columns: 1fr;
		}
	}
	.sc-group {
		display: grid;
		align-content: start;
		gap: 8px;
	}
	h4 {
		margin: 0;
		font-family: var(--mono);
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.sc-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		font-size: 13px;
	}
	.sc-desc {
		color: var(--text);
		line-height: 1.35;
	}
	.sc-keys {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		flex: none;
	}
	kbd {
		font-family: var(--mono);
		font-size: 11px;
		font-weight: 550;
		padding: 2px 6px;
		border-radius: 5px;
		border: 1px solid var(--line-strong);
		background: var(--panel);
		color: var(--text);
		white-space: nowrap;
	}
</style>
