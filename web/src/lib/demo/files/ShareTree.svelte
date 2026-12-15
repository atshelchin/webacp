<script lang="ts">
	// Choose a folder of the computer to share with pages: a tree of the
	// computer's folders (names only), opened level by level, starting from
	// home and the other disks. Tap a row to select it, the chevron to open
	// it; a typed path works too. Desktop: arrows move and open, Enter shares.
	import { tick, untrack } from 'svelte';
	import Icon from '../ui/Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	let { chat, onshared, onback }: { chat: Chat; onshared: (path: string) => void; onback: () => void } = $props();

	type Node = { name: string; path: string; shared: boolean; kind?: string; depth: number; open: boolean; loading: boolean; children: Node[] | null; empty?: boolean };

	let roots = $state<Node[]>([]);
	let selected = $state<string | null>(null);
	let filter = $state('');
	let problem = $state('');
	let sharing = $state(false);
	let unsupported = $state(false);
	let tree: HTMLDivElement;

	const isPath = $derived(/^(\/|~|[A-Za-z]:\\)/.test(filter.trim()));
	/** The visible rows, depth first; the filter keeps matches and the way to them. */
	const rows = $derived.by(() => {
		const out: Node[] = [];
		const q = filter.trim().toLowerCase();
		const visit = (nodes: Node[]) => {
			for (const n of nodes) {
				if (q && !isPath && !matches(n, q)) continue;
				out.push(n);
				if (n.open && n.children) visit(n.children);
			}
		};
		visit(roots);
		return out;
	});
	function matches(n: Node, q: string): boolean {
		return n.name.toLowerCase().includes(q) || (n.open && !!n.children?.some((c) => matches(c, q)));
	}
	const chosen = $derived(rows.find((r) => r.path === selected));

	async function load(node: Node | null): Promise<Node[]> {
		const listed = await chat.browse(node?.path ?? null);
		return listed.folders.map((f) => ({ ...f, depth: node ? node.depth + 1 : 0, open: false, loading: false, children: null }));
	}

	async function toggle(node: Node) {
		if (node.open) {
			node.open = false;
			return;
		}
		node.open = true;
		if (node.children) return;
		node.loading = true;
		try {
			node.children = await load(node);
			node.empty = node.children.length === 0;
		} catch (error) {
			problem = message(error);
			node.open = false;
		} finally {
			node.loading = false;
		}
	}

	async function share(path: string) {
		sharing = true;
		problem = '';
		try {
			const added = await chat.addRoot(path);
			onshared(added);
		} catch (error) {
			problem = message(error);
		} finally {
			sharing = false;
		}
	}

	function onKey(event: KeyboardEvent) {
		const i = rows.findIndex((r) => r.path === selected);
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			selected = rows[Math.min(rows.length - 1, i + 1)]?.path ?? selected;
		} else if (event.key === 'ArrowUp') {
			event.preventDefault();
			selected = rows[Math.max(0, i - 1)]?.path ?? selected;
		} else if (event.key === 'ArrowRight' && chosen && !chosen.open) {
			event.preventDefault();
			toggle(chosen);
		} else if (event.key === 'ArrowLeft' && chosen?.open) {
			event.preventDefault();
			chosen.open = false;
		} else if (event.key === 'Enter') {
			event.preventDefault();
			if (isPath) share(filter.trim());
			else if (chosen && !chosen.shared) share(chosen.path);
		} else if (event.key === 'Escape') {
			onback();
		}
	}

	/** Jump to one place (home, a disk): it opens, the others close. */
	async function jump(place: Node) {
		for (const r of roots) if (r !== place) r.open = false;
		selected = null;
		filter = '';
		if (!place.open) await toggle(place);
		await tick();
		const row = Array.from(tree.querySelectorAll<HTMLElement>('.row-wrap')).find((el) => el.dataset.path === place.path);
		if (row) tree.scrollTo({ top: tree.scrollTop + row.getBoundingClientRect().top - tree.getBoundingClientRect().top, behavior: 'smooth' });
	}

	const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

	$effect(() => {
		untrack(async () => {
			try {
				roots = await load(null);
				// Home open from the start: most folders people share are there.
				const home = roots.find((r) => r.kind === 'home');
				if (home) await toggle(home);
			} catch (error) {
				if (/Unknown webacp method/.test(message(error))) unsupported = true;
				else problem = message(error);
			}
		});
	});
</script>

<div class="share" role="dialog" aria-label="Share a folder">
	<div class="head">
		<button class="icon-btn" onclick={onback} aria-label="Back"><Icon name="chevron-right" size={16} /></button>
		<strong>Share a folder</strong>
		<span class="spacer"></span>
	</div>
	<p class="about">The agent can then work in it and everything inside. Only folder names are shown here.</p>

	{#if unsupported}
		<p class="about">Update webacp on your computer to browse its folders here; until then, type a path.</p>
	{/if}

	<div class="search-box">
		<Icon name="search" size={15} />
		<input bind:value={filter} onkeydown={onKey} placeholder="Filter, or type a path like ~/projects" spellcheck="false" autocapitalize="off" autocomplete="off" />
	</div>

	{#if roots.length > 1 && !filter}
		<div class="places">
			{#each roots as place (place.path)}
				<button class="place" class:on={place.open} onclick={() => jump(place)}><Icon name={place.kind === 'home' ? 'computer' : 'folder'} size={13} />{place.name}</button>
			{/each}
		</div>
	{/if}

	<div class="tree" role="tree" aria-label="Folders on your computer" tabindex="-1" onkeydown={onKey} bind:this={tree}>
		{#if isPath}
			<button class="row" onclick={() => share(filter.trim())}><Icon name="plus" size={16} /><span class="name">Share {filter.trim()}</span></button>
		{:else}
			{#each rows as node (node.path)}
				<div class="row-wrap" class:selected={node.path === selected} style:--depth={node.depth} role="treeitem" aria-expanded={node.open} aria-selected={node.path === selected} data-path={node.path}>
					<button class="twisty" class:open={node.open} onclick={() => toggle(node)} aria-label={node.open ? 'Close' : 'Open'} tabindex="-1">
						{#if node.loading}<span class="spin"></span>{:else}<Icon name="chevron-right" size={14} />{/if}
					</button>
					<button class="row" onclick={() => (selected = node.path)} ondblclick={() => toggle(node)}>
						<Icon name={node.kind === 'home' ? 'computer' : 'folder'} size={16} />
						<span class="name">{node.name}</span>
						{#if node.shared}<span class="badge">Shared</span>{/if}
					</button>
				</div>
				{#if node.open && node.empty}<div class="none" style:--depth={node.depth + 1}>No folders inside</div>{/if}
			{/each}
		{/if}
		{#if problem}<div class="problem">{problem}</div>{/if}
	</div>

	<div class="foot">
		<span class="where" title={chosen?.path}><span dir="ltr">{chosen ? chosen.path : 'Choose a folder above'}</span></span>
		<button class="primary" disabled={!chosen || chosen.shared || sharing} onclick={() => chosen && share(chosen.path)}>
			{chosen?.shared ? 'Already shared' : sharing ? 'Sharing…' : `Share${chosen ? ` ${chosen.name}` : ''}`}
		</button>
	</div>
</div>

<style>
	.share {
		display: flex;
		flex-direction: column;
		gap: 10px;
		min-height: 0;
		flex: 1;
	}
	.head {
		display: flex;
		align-items: center;
		gap: 4px;
		font-size: 14px;
	}
	.spacer {
		flex: 1;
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
	.icon-btn :global(svg) {
		transform: rotate(180deg);
	}
	.icon-btn:hover {
		background: var(--hover);
	}
	.about {
		margin: 0;
		font-size: 12.5px;
		color: var(--muted);
		padding: 0 4px;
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
	.search-box input {
		all: unset;
		flex: 1;
		min-width: 0;
		font-size: 14px;
		color: var(--text);
	}
	.places {
		display: flex;
		gap: 6px;
		overflow-x: auto;
		scrollbar-width: none;
		flex: none;
	}
	.place {
		all: unset;
		cursor: pointer;
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 5px 11px;
		border-radius: 999px;
		border: 1px solid var(--line);
		font-size: 12.5px;
		color: var(--text);
	}
	.place:hover {
		background: var(--hover);
	}
	.place.on {
		background: var(--accent-soft);
		border-color: var(--accent-line);
		color: var(--accent);
	}
	.tree {
		overflow: auto;
		flex: 1;
		min-height: 160px;
		margin: 0 -4px;
		outline: none;
	}
	.row-wrap {
		display: flex;
		align-items: center;
		padding-left: calc(var(--depth) * 16px);
		border-radius: 10px;
	}
	.row-wrap:hover {
		background: var(--hover);
	}
	.row-wrap.selected {
		background: var(--accent-soft);
	}
	.twisty {
		all: unset;
		cursor: pointer;
		flex: none;
		width: 28px;
		height: 36px;
		display: grid;
		place-items: center;
		color: var(--muted);
	}
	.twisty :global(svg) {
		transition: transform 0.15s;
	}
	.twisty.open :global(svg) {
		transform: rotate(90deg);
	}
	.row {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 10px 8px 2px;
		font-size: 14px;
		color: var(--text);
	}
	.row :global(svg) {
		color: var(--muted);
		flex: none;
	}
	.row-wrap.selected .row :global(svg) {
		color: var(--accent);
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.badge {
		flex: none;
		margin-left: auto;
		font-size: 11.5px;
		font-weight: 600;
		color: var(--ok);
		background: color-mix(in srgb, var(--ok) 12%, transparent);
		padding: 2px 8px;
		border-radius: 999px;
	}
	.none {
		padding: 6px 0 6px calc(var(--depth) * 16px + 38px);
		font-size: 12.5px;
		color: var(--faint);
	}
	.problem {
		font-size: 12.5px;
		color: var(--bad);
		padding: 8px 10px;
	}
	.spin {
		width: 12px;
		height: 12px;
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
	.foot {
		display: flex;
		align-items: center;
		gap: 10px;
		border-top: 1px solid var(--line);
		padding-top: 10px;
		flex: none;
	}
	.where {
		flex: 1;
		min-width: 0;
		font-family: var(--mono);
		font-size: 12px;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		direction: rtl;
		text-align: left;
	}
	.primary {
		border-radius: 999px;
		padding: 8px 16px;
		font-size: 13.5px;
		max-width: 55%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		flex: none;
	}
	@media (max-width: 640px) {
		.row-wrap {
			padding-left: calc(var(--depth) * 12px);
		}
		.twisty {
			width: 36px;
			height: 44px;
		}
		.row {
			font-size: 15px;
			padding: 11px 10px 11px 2px;
		}
		.search-box input {
			font-size: 16px;
		}
	}
</style>
