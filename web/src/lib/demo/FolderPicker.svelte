<script lang="ts">
	// Pick the folder the agent works in, from the page: browse the folders
	// the computer shares, make a new one, or share another folder. (A device
	// older than 0.1.2 cannot list folders: then the path is typed.)
	import { untrack } from 'svelte';
	import Icon from './Icon.svelte';
	import type { Chat, FolderList } from './chat.svelte.ts';
	let { chat, onclose }: { chat: Chat; onclose: () => void } = $props();

	let list = $state<FolderList | null>(null);
	let loading = $state(false);
	let problem = $state('');
	let legacy = $state(false);
	let typed = $state(untrack(() => chat.cwd));
	let naming = $state(false);
	let newName = $state('');
	let sharing = $state(false);
	let shareInput = $state('');

	const tilde = (path: string) => {
		const home = list?.home ?? chat.info?.roots.find((r) => /^\/(Users|home)\/[^/]+$/.test(r));
		return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
	};
	const short = (path: string) => {
		const parts = path.split('/').filter(Boolean);
		return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : tilde(path);
	};
	const recent = $derived(chat.recentFolders.filter((f) => f !== chat.cwd && (chat.info?.roots ?? []).some((r) => f.startsWith(r))).slice(0, 4));

	async function open(path: string | null) {
		loading = true;
		problem = '';
		try {
			list = await chat.listFolders(path);
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			if (/Unknown webacp method/.test(text)) legacy = true;
			else problem = text;
		} finally {
			loading = false;
		}
	}

	async function pick(path: string) {
		await chat.useFolder(path);
		onclose();
	}

	async function makeFolder() {
		if (!list?.path || !newName.trim()) return;
		try {
			const made = await chat.createFolder(list.path, newName.trim());
			naming = false;
			newName = '';
			await open(made);
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
	}

	async function share() {
		if (!shareInput.trim()) return;
		try {
			const added = await chat.addRoot(shareInput.trim());
			sharing = false;
			shareInput = '';
			await open(added);
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
	}

	$effect(() => {
		// Start where the agent works now.
		open(chat.cwd || null);
	});
</script>

<div class="sheet" role="dialog" aria-label="Choose a folder">
	<div class="head">
		<strong>Work in</strong>
		<button class="x" onclick={onclose} aria-label="Close"><Icon name="x" size={16} /></button>
	</div>

	{#if legacy}
		<p class="hint">Type a folder inside one your computer shares (update webacp on it to browse folders here).</p>
		<input bind:value={typed} list="webacp-roots" spellcheck="false" autocapitalize="off" />
		<datalist id="webacp-roots">
			{#each chat.info?.roots ?? [] as root (root)}<option value={root}></option>{/each}
		</datalist>
		<button class="primary" onclick={() => pick(typed)}>Use this folder</button>
	{:else}
		{#if recent.length && list?.path === chat.cwd}
			<div class="label">Recent</div>
			{#each recent as folder (folder)}
				<button class="row" onclick={() => pick(folder)} title={folder}><Icon name="clock" size={15} /><span>{short(folder)}</span></button>
			{/each}
		{/if}

		<div class="where">
			{#if list?.path}
				<button class="up" onclick={() => open(list?.parent ?? null)} aria-label="Up one folder"><Icon name="chevron-right" size={16} /></button>
				<span class="path" title={list.path}><span dir="ltr">{tilde(list.path)}</span></span>
			{:else}
				<span class="path">Folders this computer shares</span>
			{/if}
		</div>

		<div class="folders" aria-busy={loading}>
			{#if problem}<div class="problem">{problem}</div>{/if}
			{#each list?.folders ?? [] as folder (folder.path)}
				<button class="row" onclick={() => open(folder.path)}>
					<Icon name="folder" size={16} /><span>{list?.path ? folder.name : tilde(folder.path)}</span><Icon name="chevron-right" size={14} />
				</button>
			{:else}
				{#if !loading && list}<div class="empty">No folders in here.</div>{/if}
			{/each}
			{#if list?.truncated}<div class="empty">Only the first 1000 are listed.</div>{/if}
		</div>

		{#if naming}
			<form class="inline" onsubmit={(e) => (e.preventDefault(), makeFolder())}>
				<input bind:value={newName} placeholder="New folder name" autocapitalize="off" spellcheck="false" />
				<button class="primary small" type="submit">Make</button>
			</form>
		{/if}
		{#if sharing}
			<form class="inline" onsubmit={(e) => (e.preventDefault(), share())}>
				<input bind:value={shareInput} placeholder="~/projects or /srv/code" autocapitalize="off" spellcheck="false" />
				<button class="primary small" type="submit">Share</button>
			</form>
		{/if}

		<div class="actions">
			{#if list?.path}<button class="link" onclick={() => ((naming = !naming), (sharing = false))}><Icon name="plus" size={14} /> New folder</button>{/if}
			{#if !chat.info?.lockRoots}<button class="link" onclick={() => ((sharing = !sharing), (naming = false))}><Icon name="folder" size={14} /> Share another folder</button>{/if}
			<span class="spacer"></span>
			<button class="primary" disabled={!list?.path} onclick={() => list?.path && pick(list.path)}>{list?.path === chat.cwd ? 'Keep this folder' : 'Work here'}</button>
		</div>
		{#if chat.phase !== 'idle' || chat.items.length}<p class="hint">Another folder starts a new chat.</p>{/if}
	{/if}
</div>

<style>
	.sheet {
		position: absolute;
		bottom: 40px;
		left: 0;
		width: min(440px, 86vw);
		max-height: min(70vh, 560px);
		display: flex;
		flex-direction: column;
		gap: 6px;
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 16px;
		box-shadow: var(--shadow-lg);
		padding: 12px;
		z-index: 6;
		box-sizing: border-box;
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: 14px;
	}
	.x,
	.up {
		all: unset;
		cursor: pointer;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 8px;
		color: var(--muted);
		flex: none;
	}
	.x:hover,
	.up:hover {
		background: var(--hover);
	}
	.up :global(svg) {
		transform: rotate(180deg);
	}
	.label {
		font-size: 11.5px;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.04em;
		margin-top: 4px;
	}
	.where {
		display: flex;
		align-items: center;
		gap: 4px;
		min-height: 30px;
		border-top: 1px solid var(--line);
		padding-top: 6px;
		margin-top: 2px;
	}
	.path {
		font-family: var(--mono);
		font-size: 12.5px;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		direction: rtl;
		text-align: left;
	}
	.folders {
		overflow-y: auto;
		min-height: 60px;
		flex: 1;
	}
	.row {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		padding: 8px 8px;
		border-radius: 8px;
		font-size: 14px;
		color: var(--text);
	}
	.row span {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.row :global(svg) {
		color: var(--muted);
		flex: none;
	}
	.row:hover {
		background: var(--hover);
	}
	.empty,
	.problem,
	.hint {
		font-size: 12.5px;
		color: var(--muted);
		padding: 6px 8px;
		margin: 0;
	}
	.problem {
		color: var(--bad);
	}
	.inline {
		display: flex;
		gap: 6px;
	}
	.inline input,
	.sheet > input {
		flex: 1;
		font-family: var(--mono);
		font-size: 13px;
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
		border-top: 1px solid var(--line);
		padding-top: 8px;
	}
	.spacer {
		flex: 1;
	}
	.link {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: 13px;
		color: var(--muted);
	}
	.link:hover {
		color: var(--text);
	}
	.primary {
		border-radius: 999px;
		padding: 7px 14px;
		font-size: 13.5px;
	}
	.primary.small {
		padding: 5px 12px;
	}
	@media (max-width: 640px) {
		/* A bottom sheet. */
		.sheet {
			position: fixed;
			left: 0;
			right: 0;
			bottom: 0;
			width: auto;
			max-height: 78dvh;
			border-radius: 18px 18px 0 0;
			padding: 14px 14px max(14px, env(safe-area-inset-bottom));
			z-index: 30;
		}
		.row {
			padding: 11px 8px;
			font-size: 15px;
		}
	}
</style>
