<script lang="ts">
	import { lang, toolGroupAbout, toolGroupTitle, toolLabel, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import Markdown from '../render/Markdown.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import { GROUPS, TOOLS } from './tools.ts';
	let { chat, onclose, oninsert }: { chat: Chat; onclose: () => void; oninsert?: (text: string) => void } = $props();
	let tab = $state<'notes' | 'access' | 'log'>('notes');
	let editing = $state(false);
	const t = $derived(ui($lang).toolsPanel);
	const note = $derived(chat.notes.get(chat.notes.selected));
	const on = (name: string) => chat.enabled[name] !== false;
</script>

<aside class="panel">
	<div class="head">
		<h2>{t.title}</h2>
		<button class="close" onclick={onclose} aria-label={t.close}><Icon name="x" size={16} /></button>
	</div>
	<div class="tabs" role="tablist">
		<button role="tab" aria-selected={tab === 'notes'} class:on={tab === 'notes'} onclick={() => (tab = 'notes')}>{t.tabNotes}</button>
		<button role="tab" aria-selected={tab === 'access'} class:on={tab === 'access'} onclick={() => (tab = 'access')}>{t.tabAccess}</button>
		<button role="tab" aria-selected={tab === 'log'} class:on={tab === 'log'} onclick={() => (tab = 'log')}>{t.tabLog}{chat.toolLog.length ? ` · ${chat.toolLog.length}` : ''}</button>
	</div>

	{#if tab === 'notes'}
		{#if note}
			<div class="note">
				<div class="note-head">
					<button class="link" onclick={() => ((chat.notes.selected = ''), (editing = false))}>{t.allNotes}</button>
					<div class="note-acts">
						{#if oninsert}
							<button class="link" onclick={() => oninsert(`### ${note.title}\n${note.body}`)}>{t.insertNote}</button>
						{/if}
						<button class="link" onclick={() => (editing = !editing)}>{editing ? t.done : t.edit}</button>
						<button class="link danger" onclick={() => ((chat.notes.remove(note.id)), (editing = false))}>{t.deleteNote}</button>
					</div>
				</div>
				{#if editing}
					<input bind:value={note.title} oninput={() => chat.notes.touch()} />
					<textarea bind:value={note.body} oninput={() => chat.notes.touch()} rows="12"></textarea>
				{:else}
					<h3>{note.title}</h3>
					<div class="body"><Markdown text={note.body} /></div>
				{/if}
			</div>
		{:else}
			<ul class="notes">
				{#each chat.notes.items as n (n.id)}
					<li><button onclick={() => (chat.notes.selected = n.id)}><strong>{n.title}</strong><span>{new Date(n.updated).toLocaleString()}</span></button></li>
				{:else}
					<li class="intro">{t.noNotes}</li>
				{/each}
			</ul>
			<button class="secondary new" onclick={() => ((editing = true), chat.notes.save({ title: t.untitled, body: '' }))}><Icon name="plus" size={14} /> {t.newNote}</button>
		{/if}
	{:else if tab === 'access'}
		{#each GROUPS as group (group.id)}
			<section>
				<h3>{toolGroupTitle($lang, group)}</h3>
				{#if group.id === 'device'}<p class="intro">{toolGroupAbout($lang, group)}</p>{/if}
				{#each TOOLS.filter((tool) => tool.group === group.id) as tool (tool.name)}
					<label class="toggle">
						<span title={tool.name}>{toolLabel($lang, tool)}</span>
						<input type="checkbox" role="switch" checked={on(tool.name)} onchange={(e) => chat.setEnabled(tool.name, e.currentTarget.checked)} />
					</label>
				{/each}
			</section>
		{/each}
		<p class="intro">{t.accessFoot}</p>
	{:else}
		{#if chat.toolLog.length}
			<div class="log-head">
				<button class="link" onclick={() => (chat.toolLog = [])}>{t.clearLog}</button>
			</div>
			<ul class="log">
				{#each chat.toolLog.slice(0, 50) as entry, i (i)}
					<li><span class="at">{entry.at}</span> <code>{entry.name}</code> <span class="detail">{entry.detail}</span></li>
				{/each}
			</ul>
		{:else}
			<p class="intro">{t.noCalls}</p>
		{/if}
	{/if}
</aside>

<style>
	.panel {
		border-left: 1px solid var(--line);
		background: var(--sidebar);
		padding: 14px 16px;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	h2 {
		margin: 0;
		font-size: 15px;
	}
	h3 {
		margin: 4px 0;
		font-size: 14px;
	}
	.close {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		margin: -6px -8px -6px 0;
		border-radius: 8px;
	}
	.close:hover {
		background: var(--hover);
		color: var(--text);
	}
	.close:focus-visible {
		outline: 2px solid var(--accent);
	}
	.intro {
		margin: 0;
		font-size: 12.5px;
		color: var(--muted);
		line-height: 1.55;
	}
	.tabs {
		display: flex;
		gap: 4px;
		border-bottom: 1px solid var(--line);
	}
	.tabs button {
		all: unset;
		cursor: pointer;
		font-size: 13px;
		padding: 6px 8px;
		color: var(--muted);
		border-bottom: 2px solid transparent;
		margin-bottom: -1px;
	}
	.tabs button.on {
		color: var(--text);
		border-color: var(--accent);
	}
	.notes {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 6px;
	}
	.notes button {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		width: 100%;
		display: grid;
		gap: 2px;
		padding: 10px 12px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--card);
	}
	.notes button:hover {
		border-color: var(--faint);
	}
	.notes strong {
		font-size: 14px;
	}
	.notes span {
		font-size: 12px;
		color: var(--muted);
	}
	.new {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		justify-self: start;
		align-self: flex-start;
		border-radius: 999px;
	}
	.note {
		display: grid;
		gap: 8px;
	}
	.note-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}
	.note-acts {
		display: inline-flex;
		align-items: center;
		gap: 10px;
	}
	.link.danger {
		color: var(--bad);
	}
	.log-head {
		display: flex;
		justify-content: flex-end;
	}
	.note textarea {
		font-family: var(--mono);
		font-size: 12.5px;
		resize: vertical;
	}
	.body {
		font-size: 14px;
		background: var(--card);
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 10px 12px;
	}
	.link {
		all: unset;
		cursor: pointer;
		font-size: 13px;
		color: var(--accent);
	}
	section {
		display: grid;
		gap: 6px;
	}
	.toggle {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 8px 10px;
		background: var(--card);
		border: 1px solid var(--line);
		border-radius: 8px;
		cursor: pointer;
	}
	.toggle span {
		font-size: 13px;
		font-weight: 500;
	}
	.toggle input {
		appearance: none;
		flex: none;
		width: 34px;
		height: 20px;
		border-radius: 999px;
		background: var(--faint);
		position: relative;
		cursor: pointer;
		padding: 0;
		border: none;
		transition: background 0.15s;
	}
	.toggle input::after {
		content: '';
		position: absolute;
		top: 2px;
		left: 2px;
		width: 16px;
		height: 16px;
		border-radius: 50%;
		background: #fff;
		transition: transform 0.15s;
	}
	.toggle input:checked {
		background: var(--ok);
	}
	.toggle input:checked::after {
		transform: translateX(14px);
	}
	.log {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 6px;
		font-size: 12.5px;
	}
	.at {
		color: var(--muted);
	}
	.detail {
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	/* A phone: the whole screen, sized for fingers. */
	@media (max-width: 640px) {
		.panel {
			border-left: none;
			padding: max(10px, env(safe-area-inset-top)) 16px max(16px, env(safe-area-inset-bottom));
		}
		.close {
			width: 44px;
			height: 44px;
			margin: -4px -10px -4px 0;
		}
		h2 {
			font-size: 17px;
		}
		.tabs button {
			font-size: 15px;
			padding: 12px 10px;
		}
		.intro {
			font-size: 14px;
		}
	}
</style>
