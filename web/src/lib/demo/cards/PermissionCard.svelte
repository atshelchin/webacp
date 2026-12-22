<script lang="ts">
	import './requests.css';
	import '../ui/controls.css';
	import { lang, permissionOptionLabel, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import { fade, fold } from '../ui/motion.ts';
	import type { Item } from '../chat/chat.svelte.ts';
	import { RELOADED } from '../chat/keeping.svelte.ts';
	import { CLOSED, orderedOptions } from '../chat/permissions.ts';
	type Permission = Extract<Item, { kind: 'permission' }>;
	/** `away`: the connection is gone for now; the question stays. */
	let { item, agent, away = false, onanswer }: { item: Permission; agent: string; away?: boolean; onanswer: (optionId: string | null) => void } = $props();
	const t = $derived(ui($lang).thread);
	const tone = (kind: string | undefined) => ((kind ?? '').startsWith('reject') ? 'reject' : kind === 'allow_always' ? 'always' : 'allow');
</script>

{#if item.answer === RELOADED || item.answer === 'No answer (the page was reloaded)'}
	<div class="answered expired" title={item.title}>
		<Icon name="shield" size={13} /><span class="what demo-truncate">{item.title}</span><span class="note">{t.permReloaded}</span>
	</div>
{:else if item.answer === CLOSED}
	<div class="answered expired" title={item.title}>
		<Icon name="shield" size={13} /><span class="what demo-truncate">{item.title}</span><span class="note">{t.permClosed}</span>
	</div>
{:else if item.answer}
	<div class="answered" title={item.title} in:fade>
		<Icon name="shield" size={13} /><span class="what demo-truncate">{item.auto ? t.autoApproved : item.callId ? t.youChose : item.title}</span><strong>{permissionOptionLabel($lang, item.answer)}</strong>
	</div>
{:else}
	<div class="card demo-request" out:fold={{ out: true }} role="group" aria-label={t.permissionRequest}>
		<div class="head"><span><Icon name="shield" size={16} /> {t.wantsTo(agent)}</span><span class="perm-hint keys-only">{t.permKeyHint}</span></div>
		<div class="title">{item.title}</div>
		<div class="options">
			{#each orderedOptions(item.options) as option, i (option.optionId)}
				<button class={tone(option.kind)} disabled={away} onclick={() => onanswer(option.optionId)}>
					<kbd class="keys-only">{i + 1}</kbd>{permissionOptionLabel($lang, option.name, option.kind)}
				</button>
			{/each}
		</div>
	</div>
{/if}

<style>
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		font-size: 13px;
		color: var(--muted);
	}
	.head span:first-child {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}
	.perm-hint {
		font-family: var(--mono);
		font-size: 11px;
		color: var(--muted);
		white-space: nowrap;
	}
	.title {
		margin: 6px 0 12px;
		font-family: var(--mono);
		font-size: 13.5px;
		overflow-wrap: anywhere;
	}
	.options {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.options button {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		border-radius: 999px;
		padding: 6px 14px 6px 8px;
		font-size: 13.5px;
		font-weight: 550;
		border: 1px solid var(--line);
		background: var(--bg);
		color: var(--text);
		cursor: pointer;
	}
	.options button.allow {
		background: var(--text);
		color: var(--bg);
		border-color: var(--text);
	}
	.options button.always {
		border-style: dashed;
		border-color: var(--warn, var(--accent));
	}
	.options button:hover:not(:disabled) {
		filter: brightness(0.95);
	}
	.options button:disabled {
		opacity: 0.45;
		cursor: default;
	}
	kbd {
		font-family: var(--mono);
		font-size: 11px;
		min-width: 18px;
		height: 18px;
		display: inline-grid;
		place-items: center;
		border-radius: 999px;
		background: color-mix(in srgb, currentColor 15%, transparent);
	}
	.answered {
		display: grid;
		grid-template-columns: auto auto minmax(0, 1fr);
		align-items: center;
		gap: 8px;
		font-size: 12.5px;
		color: var(--muted);
		padding: 0 12px;
		margin-top: -6px;
	}
	.answered strong {
		font-weight: 550;
		color: var(--text);
		white-space: nowrap;
	}
	.answered.expired {
		display: flex;
	}
	.answered.expired .what {
		min-width: 0;
	}
	.answered.expired .note {
		white-space: nowrap;
	}
	/* Fingers: no number keys to press, and choices big enough to hit. */
	@media (hover: none) and (pointer: coarse) {
		.keys-only {
			display: none;
		}
		.options button {
			min-height: 44px;
			padding: 0 18px;
			font-size: 15px;
		}
		.answered {
			min-height: 28px;
		}
	}
</style>
