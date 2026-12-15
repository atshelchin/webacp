<script lang="ts">
	let { size = 12, duration = 0.7, label }: { size?: number; duration?: number; label?: string } = $props();
</script>

<span class="spin" aria-label={label} style:width="{size}px" style:height="{size}px" style:animation-duration="{duration}s"></span>

<style>
	.spin {
		border-radius: 50%;
		border: 2px solid var(--line);
		border-top-color: var(--accent);
		animation: spin linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
</style>
