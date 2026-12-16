<script lang="ts">
	let { size = 20, label = '' }: { size?: number; label?: string } = $props();
</script>

<svg
	width={size}
	height={size}
	viewBox="0 0 100 100"
	fill="currentColor"
	aria-hidden={label ? undefined : 'true'}
	role={label ? 'img' : undefined}
	aria-label={label || undefined}
	class="webacp-mark"
>
	<polygon points="10,23 27,23 33.5,46.5 40,23 57,23 42,77 25,77" />
	<polygon points="53.25,59.9 61.75,29.3 66.5,46.5 73,23 90,23 75,77 58,77" />
</svg>

<style>
	.webacp-mark {
		display: block;
		flex-shrink: 0;
	}
</style>
