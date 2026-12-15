<script lang="ts" generics="Place extends { path: string; name: string; kind?: string; open?: boolean }">
	import Icon from '../ui/Icon.svelte';
	import Spinner from '../ui/Spinner.svelte';

	let {
		sharing = false, legacy, onleave, query = $bindable(), input = $bindable(),
		onkeydown, loading = false, places, onchoose
	}: {
		sharing?: boolean;
		legacy: boolean;
		onleave: () => void;
		query: string;
		input?: HTMLInputElement;
		onkeydown: (event: KeyboardEvent) => void;
		loading?: boolean;
		places: Place[];
		onchoose: (place: Place) => void;
	} = $props();
</script>

{#if sharing}
	<div class="head back">
		<button class="icon-btn" onclick={onleave} aria-label="Back"><Icon name="chevron-right" size={16} /></button>
		<strong>Share a folder</strong>
		<span class="spacer"></span>
	</div>
	<p class="about">The agent can then work in it and everything inside. Only folder names are shown here.</p>
	{#if legacy}
		<p class="about">Update webacp on your computer to browse its folders here; until then, type a path.</p>
	{/if}
{:else}
	<div class="head">
		<strong>Work in</strong>
		<button class="icon-btn" onclick={onleave} aria-label="Close"><Icon name="x" size={16} /></button>
	</div>
{/if}

{#if sharing || !legacy}
	<div class="search-box">
		<Icon name="search" size={15} />
		<input
			class="search"
			bind:this={input}
			bind:value={query}
			{onkeydown}
			spellcheck="false"
			autocapitalize="off"
			autocomplete="off"
			placeholder="Filter, or type a path like ~/projects"
		/>
		{#if loading}<Spinner size={14} label="Loading" />{/if}
	</div>
	{#if !query && places.length}
		<div class={sharing ? 'places' : 'recent'}>
			{#each places as place (place.path)}
				<button class={sharing ? 'place' : 'pill'} class:on={place.open} onclick={() => onchoose(place)} title={sharing ? undefined : place.path}>
					<Icon name={!sharing ? 'clock' : place.kind === 'home' ? 'computer' : 'folder'} size={13} />{place.name}
				</button>
			{/each}
		</div>
	{/if}
{/if}

<style>
	.head {
		display: flex;
		align-items: center;
		font-size: 14px;
		justify-content: space-between;
		padding-left: 4px;
	}
	.head.back {
		justify-content: flex-start;
		padding-left: 0;
		gap: 4px;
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
	.back .icon-btn :global(svg) {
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
	.search {
		all: unset;
		flex: 1;
		min-width: 0;
		font-size: 14px;
		color: var(--text);
	}
	.recent,
	.places {
		display: flex;
		gap: 6px;
		overflow-x: auto;
		scrollbar-width: none;
		flex: none;
	}
	.pill,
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
	.pill {
		padding: 5px 10px;
		max-width: 200px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.pill:hover,
	.place:hover {
		background: var(--hover);
	}
	.place.on {
		background: var(--accent-soft);
		border-color: var(--accent-line);
		color: var(--accent);
	}
	@media (max-width: 640px) {
		.search {
			font-size: 16px;
		}
	}
</style>
