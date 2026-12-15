<script lang="ts">
	// Pick the folder the agent works in, from the page: breadcrumbs, a
	// filter that also takes a typed path, recent folders, a "use" button on
	// every row, folders already seen open at once (cached), a new folder,
	// and sharing another folder of the computer. (A device older than 0.1.2
	// cannot list folders: then the path is typed.)
	import { untrack } from 'svelte';
	import Icon from '../ui/Icon.svelte';
	import ShareTree from './ShareTree.svelte';
	import type { Chat, FolderList } from '../chat/chat.svelte.ts';
	let { chat, onclose }: { chat: Chat; onclose: () => void } = $props();

	const cache = new Map<string, FolderList>();
	let list = $state<FolderList | null>(null);
	let loading = $state(false);
	let problem = $state('');
	let legacy = $state(false);
	let query = $state('');
	let naming = $state(false);
	let newName = $state('');
	let input: HTMLInputElement | undefined = $state();
	let active = $state(-1);
	/** Choosing a folder of the computer to share (a tree). */
	let sharingMode = $state(false);

	const roots = $derived(chat.info?.roots ?? []);
	const home = $derived(list?.home ?? cache.get('')?.home ?? '');
	const tilde = (path: string) => (home && path.startsWith(home) ? `~${path.slice(home.length)}` : path);
	const rootOf = (path: string) => roots.filter((r) => path.startsWith(r)).sort((a, b) => b.length - a.length)[0];
	const isPath = $derived(/^(\/|~)/.test(query.trim()));

	/** The trail from the shared folder down to here. */
	const crumbs = $derived.by(() => {
		const path = list?.path;
		if (!path) return [];
		const root = rootOf(path) ?? path;
		const named = tilde(root);
		const out = [{ name: named.startsWith('~') ? named : `…/${short(root)}`, path: root }];
		let at = root;
		for (const part of path.slice(root.length).split('/').filter(Boolean)) out.push({ name: part, path: (at = `${at}/${part}`) });
		return out;
	});
	const shown = $derived.by(() => {
		const folders = list?.folders ?? [];
		const q = query.trim().toLowerCase();
		return q && !isPath ? folders.filter((f) => f.name.toLowerCase().includes(q)) : folders;
	});
	const recent = $derived(chat.recentFolders.filter((f) => f !== chat.cwd && roots.some((r) => f.startsWith(r))).slice(0, 5));
	const short = (path: string) => path.split('/').filter(Boolean).slice(-2).join('/');

	async function open(path: string | null) {
		problem = '';
		active = -1;
		query = '';
		const key = path ?? '';
		const known = cache.get(key);
		if (known) list = known; // at once; refreshed below
		else loading = true;
		try {
			const fresh = await chat.listFolders(path);
			cache.set(key, fresh);
			if (fresh.path) cache.set(fresh.path, fresh);
			// Still looking at this folder: show the fresh listing.
			if (!known || list === known) list = fresh;
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			if (/Unknown webacp method/.test(text)) legacy = true;
			else problem = text;
		} finally {
			loading = false;
		}
	}

	async function useApp() {
		try {
			await chat.useAppFolder();
			onclose();
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
	}

	async function pick(path: string) {
		await chat.useFolder(path);
		onclose();
	}

	/** A typed path: open it if it is shared. */
	async function goTo(typed: string) {
		problem = '';
		try {
			const listed = await chat.listFolders(typed);
			if (listed.path) cache.set(listed.path, listed);
			list = listed;
			query = '';
		} catch {
			problem = `${typed} is not in a shared folder${chat.info?.lockRoots ? '.' : ': share it below.'}`;
		}
	}

	async function share(typed: string) {
		try {
			const added = await chat.addRoot(typed);
			await open(added);
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
	}

	async function makeFolder() {
		if (!list?.path || !newName.trim()) return;
		try {
			const made = await chat.createFolder(list.path, newName.trim());
			cache.delete(list.path);
			naming = false;
			newName = '';
			await open(made);
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
	}

	function onKey(event: KeyboardEvent) {
		if (event.key === 'Escape') return onclose();
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			active = Math.min(shown.length - 1, active + 1);
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			active = Math.max(-1, active - 1);
		} else if (event.key === 'Enter') {
			event.preventDefault();
			if (isPath) goTo(query.trim());
			else if (active >= 0 && shown[active]) open(shown[active].path);
			else if (shown.length === 1) open(shown[0].path);
		} else if (event.key === 'Backspace' && !query && list?.path) {
			open(list.parent ?? null);
		}
	}

	$effect(() => {
		// The app's own folder is not among the shared ones: start at the top.
		untrack(() => open(chat.inAppFolder ? null : chat.cwd || null));
		// Typing filters at once on a computer; on a phone the keyboard would cover the list.
		if (!matchMedia('(hover: none)').matches) setTimeout(() => input?.focus({ preventScroll: true }), 50);
	});
</script>

<div class="picker" role="dialog" aria-label="Choose a folder">
	{#if !sharingMode}
		<div class="head">
			<strong>Work in</strong>
			<button class="icon-btn" onclick={onclose} aria-label="Close"><Icon name="x" size={16} /></button>
		</div>
	{/if}

	{#if sharingMode}
		<ShareTree
			{chat}
			onback={() => (sharingMode = false)}
			onshared={(path) => {
				sharingMode = false;
				cache.delete('');
				open(path);
			}}
		/>
	{:else if legacy}
		<p class="hint">Type a folder inside one your computer shares (update webacp on it to browse folders here).</p>
		<input class="plain" bind:value={query} spellcheck="false" autocapitalize="off" placeholder={chat.cwd} />
		<button class="primary" onclick={() => pick(query.trim() || chat.cwd)}>Use this folder</button>
	{:else}
		<div class="search-box">
			<Icon name="search" size={15} />
			<input
				class="search"
				bind:this={input}
				bind:value={query}
				onkeydown={onKey}
				spellcheck="false"
				autocapitalize="off"
				autocomplete="off"
				placeholder="Filter, or type a path like ~/projects"
			/>
			{#if loading}<span class="spin" aria-label="Loading"></span>{/if}
		</div>

		{#if recent.length && !query}
			<div class="recent">
				{#each recent as folder (folder)}
					<button class="pill" onclick={() => pick(folder)} title={folder}><Icon name="clock" size={13} />{short(folder)}</button>
				{/each}
			</div>
		{/if}

		{#if chat.hasAppFolder && !query}
			<button class="app-row" class:current={chat.inAppFolder} onclick={useApp} title={chat.info?.workspace ?? ''}>
				<Icon name="data" size={16} />
				<span class="app-text">
					<span class="name">This app's own folder</span>
					<span class="sub">The agents keep this app's data there, on your computer</span>
				</span>
				<span class="app-use">{chat.inAppFolder ? 'Current' : 'Use'}</span>
			</button>
		{/if}

		<nav class="crumbs" aria-label="Where">
			<button class="crumb" class:here={!list?.path} onclick={() => open(null)}>Shared</button>
			{#each crumbs as c, i (c.path)}
				<Icon name="chevron-right" size={13} />
				<button class="crumb" class:here={i === crumbs.length - 1} onclick={() => open(c.path)} title={c.path}>{c.name}</button>
			{/each}
		</nav>

		<div class="rows" role="listbox" aria-label="Folders">
			{#if isPath}
				<button class="row" onclick={() => goTo(query.trim())}><Icon name="folder" size={16} /><span class="name">Open {query.trim()}</span></button>
				{#if !chat.info?.lockRoots}<button class="row" onclick={() => share(query.trim())}><Icon name="plus" size={16} /><span class="name">Share {query.trim()} with pages</span></button>{/if}
			{:else}
				{#each shown as folder, i (folder.path)}
					<div class="row-wrap" class:active={i === active} class:current={folder.path === chat.cwd}>
						<button class="row" onclick={() => open(folder.path)} role="option" aria-selected={i === active}>
							<Icon name="folder" size={16} />
							<span class="name">{list?.path ? folder.name : tilde(folder.path)}</span>
						</button>
						<button class="use" onclick={() => pick(folder.path)} title="Work in {folder.path}">{folder.path === chat.cwd ? 'Current' : 'Use'}</button>
					</div>
				{:else}
					{#if list && !loading}<div class="empty">{query ? `No folder matches “${query}”.` : 'No folders in here.'}</div>{/if}
				{/each}
				{#if list?.truncated}<div class="empty">Only the first 1000 are listed: filter to find one.</div>{/if}
			{/if}
			{#if problem}<div class="problem">{problem}</div>{/if}
		</div>

		{#if naming}
			<form class="inline" onsubmit={(e) => (e.preventDefault(), makeFolder())}>
				<input class="plain" bind:value={newName} placeholder="New folder name" autocapitalize="off" spellcheck="false" />
				<button class="primary small" type="submit">Create</button>
			</form>
		{/if}

		<div class="foot">
			{#if list?.path}<button class="link" onclick={() => (naming = !naming)}><Icon name="plus" size={14} /> New folder</button>{/if}
			{#if !chat.info?.lockRoots}<button class="link" onclick={() => (sharingMode = true)}><Icon name="folder" size={14} /> Share another…</button>{/if}
			<span class="spacer"></span>
			{#if list?.path}
				<button class="primary" onclick={() => list?.path && pick(list.path)}>
					{list.path === chat.cwd ? 'Keep' : 'Work in'}
					{list.path.split('/').filter(Boolean).at(-1)}
				</button>
			{/if}
		</div>
		{#if chat.phase !== 'idle' || chat.items.length}<p class="hint">Another folder starts a new chat.</p>{/if}
	{/if}
</div>

<style>
	.picker {
		position: absolute;
		bottom: 44px;
		left: 0;
		width: min(460px, 88vw);
		max-height: min(72vh, 600px);
		display: flex;
		flex-direction: column;
		gap: 10px;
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
		padding-left: 4px;
	}
	.icon-btn {
		all: unset;
		cursor: pointer;
		display: grid;
		place-items: center;
		width: 30px;
		height: 30px;
		border-radius: 8px;
		color: var(--muted);
	}
	.icon-btn:hover {
		background: var(--hover);
	}
	.search-box {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 0 12px;
		height: 40px;
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--panel);
		color: var(--muted);
		flex: none;
	}
	.search-box:focus-within {
		border-color: var(--accent-line);
		background: var(--bg);
	}
	.search {
		all: unset;
		flex: 1;
		min-width: 0;
		font-size: 14px;
		color: var(--text);
	}
	.spin {
		width: 14px;
		height: 14px;
		border-radius: 50%;
		border: 2px solid var(--line);
		border-top-color: var(--accent);
		animation: spin 0.7s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	.recent {
		display: flex;
		gap: 6px;
		overflow-x: auto;
		scrollbar-width: none;
		flex: none;
	}
	.pill {
		all: unset;
		cursor: pointer;
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 5px 10px;
		border-radius: 999px;
		border: 1px solid var(--line);
		font-size: 12.5px;
		color: var(--text);
		max-width: 200px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.pill:hover {
		background: var(--hover);
	}
	.crumbs {
		display: flex;
		align-items: center;
		gap: 2px;
		overflow-x: auto;
		scrollbar-width: none;
		color: var(--faint);
		flex: none;
	}
	.crumb {
		all: unset;
		cursor: pointer;
		flex: none;
		font-size: 13px;
		color: var(--muted);
		padding: 3px 6px;
		border-radius: 6px;
		max-width: 180px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.crumb:hover {
		background: var(--hover);
		color: var(--text);
	}
	.crumb.here {
		color: var(--text);
		font-weight: 600;
	}
	.rows {
		overflow-y: auto;
		min-height: 120px;
		flex: 1;
		margin: 0 -4px;
	}
	.app-row {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		flex: none;
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 9px 10px;
		border: 1px solid var(--line);
		border-radius: 12px;
		color: var(--text);
	}
	.app-row:hover {
		background: var(--hover);
	}
	.app-row.current {
		border-color: var(--accent-line);
		background: var(--accent-soft);
	}
	.app-row :global(svg) {
		color: var(--accent);
		flex: none;
	}
	.app-text {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 1px;
		font-size: 14px;
	}
	.app-text .sub {
		font-size: 12px;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.app-use {
		font-size: 12.5px;
		font-weight: 550;
		color: var(--accent);
		padding: 0 4px;
	}
	.app-row.current .app-use {
		color: var(--muted);
	}
	.row-wrap {
		display: flex;
		align-items: center;
		border-radius: 10px;
	}
	.row-wrap:hover,
	.row-wrap.active {
		background: var(--hover);
	}
	.row {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 9px 10px;
		font-size: 14px;
		color: var(--text);
		width: 100%;
		border-radius: 10px;
	}
	.rows > .row:hover {
		background: var(--hover);
	}
	.row :global(svg) {
		color: var(--muted);
		flex: none;
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.use {
		all: unset;
		cursor: pointer;
		font-size: 12.5px;
		font-weight: 550;
		color: var(--accent);
		padding: 5px 10px;
		margin-right: 4px;
		border-radius: 8px;
		opacity: 0;
	}
	.row-wrap:hover .use,
	.row-wrap.active .use,
	.row-wrap.current .use {
		opacity: 1;
	}
	.row-wrap.current .use {
		color: var(--muted);
	}
	.use:hover {
		background: var(--accent-soft);
	}
	@media (hover: none) {
		.use {
			opacity: 1;
		}
	}
	.empty,
	.problem,
	.hint {
		font-size: 12.5px;
		color: var(--muted);
		padding: 8px 10px;
		margin: 0;
	}
	.problem {
		color: var(--bad);
	}
	.inline {
		display: flex;
		gap: 6px;
	}
	.plain {
		flex: 1;
		font-size: 14px;
	}
	.foot {
		display: flex;
		align-items: center;
		gap: 10px;
		border-top: 1px solid var(--line);
		padding-top: 10px;
		flex: none;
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
		padding: 8px 16px;
		font-size: 13.5px;
		max-width: 60%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.primary.small {
		padding: 6px 12px;
	}
	@media (max-width: 640px) {
		/* A bottom sheet. */
		.picker {
			position: fixed;
			left: 0;
			right: 0;
			bottom: 0;
			width: auto;
			max-height: 82dvh;
			border-radius: 20px 20px 0 0;
			padding: 14px 14px max(14px, env(safe-area-inset-bottom));
			z-index: 30;
		}
		.row {
			padding: 12px 10px;
			font-size: 15px;
		}
		.search {
			font-size: 16px;
		}
	}
</style>
