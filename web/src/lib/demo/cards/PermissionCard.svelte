<script lang="ts">
	import './requests.css';
	import '../ui/controls.css';
	import { lang, permissionOptionLabel, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import type { Item } from '../chat/chat.svelte.ts';
	type Permission = Extract<Item, { kind: 'permission' }>;
	let { item, agent, onanswer }: { item: Permission; agent: string; onanswer: (optionId: string | null) => void } = $props();
	const t = $derived(ui($lang).thread);
	const tone = (kind: string | undefined) => ((kind ?? '').startsWith('reject') ? 'reject' : kind === 'allow_always' ? 'always' : 'allow');
</script>

{#if item.answer}
	<div class="answered" title={item.title}>
		<Icon name="shield" size={13} /><span class="what demo-truncate">{item.auto ? t.autoApproved : item.callId ? t.youChose : item.title}</span><strong>{permissionOptionLabel($lang, item.answer)}</strong>
	</div>
{:else}
	<div class="card demo-request" role="group" aria-label={t.permissionRequest}>
		<div class="head"><span><Icon name="shield" size={16} /> {t.wantsTo(agent)}</span><span class="perm-hint">{t.permKeyHint}</span></div>
		<div class="title">{item.title}</div>
		<div class="options">
			{#each item.options as option, i (option.optionId)}
				<button class={tone(option.kind)} onclick={() => onanswer(option.optionId)}>
					<kbd>{i + 1}</kbd>{permissionOptionLabel($lang, option.name, option.kind)}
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
		color: var(--faint);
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
	.options button:hover {
		filter: brightness(0.95);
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
</style>
