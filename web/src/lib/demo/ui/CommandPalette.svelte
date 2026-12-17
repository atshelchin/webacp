<script lang="ts">
	import './controls.css';
	import { tick } from 'svelte';
	import { lang, modeDescription, modeLabel, ui } from '#lib/i18n.ts';
	import Icon, { type IconName } from './Icon.svelte';
	import { said, type Chat } from '../chat/chat.svelte.ts';
	import { conversationToMarkdown, downloadMarkdown } from '../chat/export.ts';
	import { pinnedMap, splitPinnedHistory, togglePin } from '../chat/pinned.ts';

	let { chat, open, onclose, onopenshortcuts }: { chat: Chat; open: boolean; onclose: () => void; onopenshortcuts?: () => void } = $props();
	/** A touch screen: no arrow keys to hint at, no shortcuts to list. */
	const touch = typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
	let query = $state('');
	let active = $state(0);
	let inputEl: HTMLInputElement | undefined = $state();
	let prevOpen = false;

	const t = $derived(ui($lang).palette);

	type PaletteItem = {
		key: string;
		group: string;
		icon: IconName;
		label: string;
		sub?: string;
		badge?: string;
		run: () => unknown;
	};

	const items = $derived.by((): PaletteItem[] => {
		const out: PaletteItem[] = [];
		const q = query.trim().toLowerCase();
		const ready = chat.status === 'online' && !!chat.agentId && !!chat.cwd;
		const denied = chat.agent?.deniedModes ?? [];
		const deviceKey = chat.device?.id ?? 'default';
		const pinnedIds = $pinnedMap[deviceKey] ?? [];
		const currentPinned = !!chat.conversation && pinnedIds.includes(chat.conversation);

		// 1. Quick actions
		out.push({
			key: 'act-new',
			group: t.groupActions,
			icon: 'plus',
			label: t.actNewChat,
			run: () => chat.newChat()
		});
		if (ready) {
			out.push({
				key: 'act-voice',
				group: t.groupActions,
				icon: 'voice',
				label: t.actVoice,
				run: () => chat.setVoiceMode(true)
			});
		}
		if (chat.info?.manage && chat.status === 'online') {
			out.push({
				key: 'act-term',
				group: t.groupActions,
				icon: 'terminal',
				label: t.actTerminal,
				run: () => (chat.terminalOpen = !chat.terminalOpen)
			});
		}
		if (chat.info?.manage) {
			out.push({
				key: 'act-console',
				group: t.groupActions,
				icon: 'tool',
				label: t.actConsole,
				run: () => (chat.settingsTab = 'agents')
			});
		}
		out.push({
			key: 'act-settings',
			group: t.groupActions,
			icon: 'settings',
			label: t.actSettings,
			run: () => (chat.settingsTab = chat.pairing && chat.device ? 'computer' : chat.account ? 'account' : 'connection')
		});
		if (chat.items.length > 0) {
			out.push({
				key: 'act-export-md',
				group: t.groupActions,
				icon: 'file',
				label: t.actExportMd,
				run: () => {
					const { filename, markdown } = conversationToMarkdown(chat, $lang);
					downloadMarkdown(filename, markdown);
				}
			});
			out.push({
				key: 'act-copy-md',
				group: t.groupActions,
				icon: 'copy',
				label: t.actCopyMd,
				run: async () => {
					const { markdown } = conversationToMarkdown(chat, $lang);
					try {
						await navigator.clipboard.writeText(markdown);
						chat.toast(t.copiedMdToast);
					} catch {
						// clipboard unavailable
					}
				}
			});
		}
		if (chat.conversation) {
			const sid = chat.conversation;
			out.push({
				key: 'act-pin',
				group: t.groupActions,
				icon: 'pin',
				label: currentPinned ? t.actUnpin : t.actPin,
				run: () => togglePin(deviceKey, sid)
			});
		}
		if (onopenshortcuts && !touch) {
			out.push({
				key: 'act-shortcuts',
				group: t.groupActions,
				icon: 'globe',
				label: t.actShortcuts,
				run: () => onopenshortcuts()
			});
		}

		// 2. Permission modes
		if (chat.modes?.available?.length) {
			for (const mode of chat.modes.available) {
				if (denied.includes(mode.id)) continue;
				const label = modeLabel($lang, mode);
				const desc = modeDescription($lang, mode);
				out.push({
					key: `mode-${mode.id}`,
					group: t.groupModes,
					icon: 'shield',
					label,
					sub: desc,
					badge: mode.id === chat.modes.current ? '✓' : undefined,
					run: () => chat.setMode(mode.id)
				});
			}
		}

		// 3. Agents
		for (const agent of chat.info?.agents ?? []) {
			if (!agent.available) continue;
			out.push({
				key: `agent-${agent.id}`,
				group: t.groupAgents,
				icon: 'model',
				label: agent.name,
				badge: agent.id === chat.agentId ? '✓' : undefined,
				run: () => chat.setAgent(agent.id)
			});
		}

		// 4. Conversations (pinned first)
		const { pinned, rest } = splitPinnedHistory(chat.history, pinnedIds);
		const orderedHistory = [...pinned, ...rest];
		const convLimit = q ? 30 : 12;
		for (const entry of orderedHistory.slice(0, convLimit)) {
			const shortDir = entry.record ? '' : (entry.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || entry.cwd);
			const isPinned = pinnedIds.includes(entry.sessionId);
			out.push({
				key: `conv-${entry.sessionId}`,
				group: t.groupConversations,
				icon: isPinned ? 'pin' : entry.record ? 'data' : 'clock',
				label: said(entry.title),
				sub: [isPinned ? t.pinnedTag : '', entry.agentName, shortDir].filter(Boolean).join(' · '),
				badge: entry.sessionId === chat.conversation ? '✓' : undefined,
				run: () => chat.openHistory(entry)
			});
		}

		// 5. Recent folders
		if (chat.status === 'online') {
			for (const folder of chat.recentFolders) {
				out.push({
					key: `dir-${folder}`,
					group: t.groupFolders,
					icon: 'folder',
					label: folder.split(/[\\/]/).filter(Boolean).at(-1) || folder,
					sub: folder,
					badge: folder === chat.cwd ? '✓' : undefined,
					run: () => chat.useFolder(folder)
				});
			}
		}

		if (!q) return out;
		const tokens = q.split(/\s+/).filter(Boolean);
		return out.filter((item) => {
			const hay = `${item.label} ${item.sub ?? ''} ${item.group}`.toLowerCase();
			return tokens.every((tok) => hay.includes(tok));
		});
	});

	$effect(() => {
		if (open && !prevOpen) {
			prevOpen = true;
			query = '';
			active = 0;
			void tick().then(() => inputEl?.focus());
		} else if (!open && prevOpen) {
			prevOpen = false;
		}
	});

	$effect(() => {
		if (active >= items.length) active = Math.max(0, items.length - 1);
	});

	function choose(item: PaletteItem) {
		onclose();
		void item.run();
	}

	function onKey(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			onclose();
			return;
		}
		if (!items.length) return;
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			active = (active + 1) % items.length;
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			active = (active - 1 + items.length) % items.length;
		} else if (event.key === 'Enter' && !event.isComposing) {
			event.preventDefault();
			choose(items[active] ?? items[0]);
		}
	}
</script>

{#if open}
	<div class="pal-backdrop" role="presentation" onclick={(e) => e.target === e.currentTarget && onclose()}>
		<div class="pal-dialog" role="dialog" aria-modal="true" aria-label={t.label}>
			<div class="pal-head">
				<Icon name="search" size={16} />
				<input
					bind:this={inputEl}
					bind:value={query}
					type="search"
					placeholder={t.placeholder}
					aria-label={t.label}
					onkeydown={onKey}
				/>
				<button type="button" class="demo-icon" onclick={onclose} aria-label="Close"><Icon name="x" size={15} /></button>
			</div>
			<div class="pal-list" role="listbox" aria-label={t.label}>
				{#if !items.length}
					<div class="pal-empty">{t.empty}</div>
				{:else}
					{#each items as item, idx (item.key)}
						{#if idx === 0 || items[idx - 1].group !== item.group}
							<div class="pal-group">{item.group}</div>
						{/if}
						<button
							type="button"
							role="option"
							aria-selected={idx === active}
							class="pal-item"
							class:on={idx === active}
							onmouseenter={() => (active = idx)}
							onclick={() => choose(item)}
						>
							<span class="pal-ico"><Icon name={item.icon} size={15} /></span>
							<span class="pal-main">
								<span class="pal-title demo-truncate">{item.label}</span>
								{#if item.sub}<span class="pal-sub demo-truncate">{item.sub}</span>{/if}
							</span>
							{#if item.badge}<span class="pal-badge">{item.badge}</span>{/if}
						</button>
					{/each}
				{/if}
			</div>
			{#if !touch}<div class="pal-foot">{t.navHint}</div>{/if}
		</div>
	</div>
{/if}

<style>
	.pal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 40;
		background: rgba(0, 0, 0, 0.36);
		display: grid;
		align-items: start;
		justify-items: center;
		padding: min(12vh, 96px) 16px 24px;
	}
	.pal-dialog {
		width: min(580px, 100%);
		max-height: min(540px, 76dvh);
		display: flex;
		flex-direction: column;
		border: 1px solid var(--line);
		border-radius: 14px;
		background: var(--card);
		box-shadow: var(--shadow-lg);
		overflow: hidden;
	}
	.pal-head {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 12px 14px;
		border-bottom: 1px solid var(--line);
		color: var(--muted);
	}
	.pal-head input {
		all: unset;
		flex: 1;
		min-width: 0;
		font-size: 14.5px;
		color: var(--text);
	}
	.pal-head input::placeholder {
		color: var(--muted);
	}
	.pal-list {
		flex: 1;
		overflow-y: auto;
		padding: 6px;
		display: grid;
		gap: 2px;
	}
	@media (hover: none) and (pointer: coarse) {
		.pal-item {
			min-height: 48px;
			box-sizing: border-box;
		}
		.pal-head input {
			font-size: 16px;
		}
		.pal-head :global(.demo-icon) {
			width: 44px;
			height: 44px;
			margin: -8px -8px -8px 0;
		}
	}
	.pal-group {
		font-family: var(--mono);
		font-size: 12px;
		font-weight: 600;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
		padding: 8px 10px 3px;
	}
	.pal-item {
		all: unset;
		box-sizing: border-box;
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 8px 10px;
		border-radius: 8px;
		cursor: pointer;
		color: var(--text);
	}
	.pal-item:hover,
	.pal-item.on {
		background: var(--hover);
	}
	.pal-ico {
		color: var(--muted);
		display: inline-flex;
		flex: none;
	}
	.pal-item.on .pal-ico {
		color: var(--accent);
	}
	.pal-main {
		flex: 1;
		min-width: 0;
		display: grid;
		gap: 1px;
	}
	.pal-title {
		font-size: 13.5px;
		font-weight: 500;
	}
	.pal-sub {
		font-size: 12px;
		color: var(--muted);
	}
	.pal-badge {
		font-size: 12px;
		font-weight: 600;
		color: var(--accent);
	}
	.pal-empty {
		padding: 28px 16px;
		text-align: center;
		font-size: 13.5px;
		color: var(--muted);
	}
	.pal-foot {
		border-top: 1px solid var(--line);
		padding: 8px 14px;
		font-size: 11.5px;
		color: var(--muted);
		background: var(--panel);
	}
</style>
