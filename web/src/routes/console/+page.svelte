<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';

	onMount(() => {
		const params = new URLSearchParams(location.search);
		params.set('panel', 'console');
		const search = params.toString();
		void goto(`/app${search ? `?${search}` : ''}${location.hash}`, { replaceState: true });
	});
</script>

<svelte:head><title>webacp console</title></svelte:head>

<div class="redirect">
	<a href="/app?panel=console">Continue to webacp console →</a>
</div>

<style>
	.redirect {
		min-height: 100dvh;
		display: grid;
		place-items: center;
		padding: 24px;
		font-size: 14px;
	}
	a {
		color: var(--accent);
		text-decoration: none;
		font-weight: 550;
	}
	a:hover {
		text-decoration: underline;
	}
</style>
