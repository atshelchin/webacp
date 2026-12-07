<script lang="ts">
	import Icon from './Icon.svelte';
	import type { Chat } from './chat.svelte.ts';
	let { chat, autofocus = false }: { chat: Chat; autofocus?: boolean } = $props();
	let draft = $state('');
	let box: HTMLTextAreaElement | undefined = $state();
	let folderOpen = $state(false);

	const ready = $derived(chat.status === 'online' && !!chat.agentId && !!chat.cwd);
	const canSend = $derived(ready && !!draft.trim() && !chat.busy && chat.phase !== 'starting');
	const shortCwd = $derived(chat.cwd.split('/').filter(Boolean).at(-1) ?? chat.cwd);

	$effect(() => {
		if (autofocus) box?.focus();
	});

	function grow() {
		if (!box) return;
		box.style.height = 'auto';
		box.style.height = `${Math.min(box.scrollHeight, 240)}px`;
	}

	export function fill(text: string) {
		draft = text;
		queueMicrotask(() => {
			grow();
			box?.focus();
		});
	}

	function submit() {
		if (!canSend) return;
		const text = draft;
		draft = '';
		queueMicrotask(grow);
		chat.send(text);
	}

	function onKey(event: KeyboardEvent) {
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			submit();
		}
	}
</script>

<div class="composer" class:disabled={!ready}>
	<textarea
		bind:this={box}
		bind:value={draft}
		oninput={grow}
		onkeydown={onKey}
		rows="1"
		placeholder={chat.status === 'offline' ? 'Your computer is offline' : `Message ${chat.agentName || chat.agent?.name || 'your agent'}`}
		disabled={!ready}
	></textarea>
	<div class="bar">
		<div class="chips">
			<div class="folder">
				<button class="chip" onclick={() => (folderOpen = !folderOpen)} disabled={chat.phase !== 'idle'} title={chat.cwd}>
					<Icon name="folder" size={14} />{shortCwd || 'Folder'}
				</button>
				{#if folderOpen}
					<div class="popover">
						<div class="pop-label">Work in (must be inside a folder your computer shares)</div>
						<input bind:value={chat.cwd} list="webacp-roots" spellcheck="false" />
						<datalist id="webacp-roots">
							{#each chat.info?.roots ?? [] as root (root)}<option value={root}></option>{/each}
						</datalist>
						<button class="done" onclick={() => (folderOpen = false)}>Done</button>
					</div>
				{/if}
			</div>
			{#if chat.modes}
				<label class="chip select">
					<Icon name="shield" size={14} />
					<select value={chat.modes.current} onchange={(e) => chat.setMode(e.currentTarget.value)} aria-label="Permission mode">
						{#each chat.modes.available as mode (mode.id)}
							<option value={mode.id} disabled={chat.agent?.deniedModes.includes(mode.id)}>{mode.name}</option>
						{/each}
					</select>
				</label>
			{/if}
		</div>
		{#if chat.busy}
			<button class="send stop" onclick={() => chat.cancel()} aria-label="Stop"><Icon name="stop" size={14} /></button>
		{:else}
			<button class="send" onclick={submit} disabled={!canSend} aria-label="Send"><Icon name="arrow-up" size={18} /></button>
		{/if}
	</div>
</div>

<style>
	.composer {
		border: 1px solid var(--line);
		border-radius: 26px;
		background: var(--bg);
		box-shadow: var(--shadow);
		padding: 12px 12px 10px 18px;
	}
	.composer:focus-within {
		border-color: var(--faint);
	}
	textarea {
		all: unset;
		box-sizing: border-box;
		display: block;
		width: 100%;
		resize: none;
		font-size: 15.5px;
		line-height: 1.55;
		min-height: 26px;
		max-height: 240px;
		overflow-y: auto;
		padding: 4px 6px 4px 0;
		white-space: pre-wrap;
	}
	textarea::placeholder {
		color: var(--muted);
	}
	.bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-top: 8px;
	}
	.chips {
		display: flex;
		gap: 6px;
		align-items: center;
		min-width: 0;
	}
	.chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		height: 32px;
		padding: 0 12px;
		border-radius: 999px;
		border: 1px solid var(--line);
		background: transparent;
		color: var(--muted);
		font-size: 13px;
		font-weight: 500;
		cursor: pointer;
		max-width: 220px;
	}
	.chip:hover:not(:disabled) {
		background: var(--hover);
		color: var(--text);
	}
	.chip:disabled {
		cursor: default;
		opacity: 0.7;
	}
	.chip.select select {
		all: unset;
		cursor: pointer;
		font-size: 13px;
		field-sizing: content;
		max-width: 160px;
	}
	.folder {
		position: relative;
	}
	.popover {
		position: absolute;
		bottom: 40px;
		left: 0;
		width: min(420px, 80vw);
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 14px;
		box-shadow: var(--shadow-lg);
		padding: 12px;
		display: grid;
		gap: 8px;
		z-index: 5;
	}
	.pop-label {
		font-size: 12px;
		color: var(--muted);
	}
	.popover input {
		font-family: var(--mono);
		font-size: 12.5px;
	}
	.done {
		justify-self: end;
	}
	.send {
		flex: none;
		width: 36px;
		height: 36px;
		border-radius: 50%;
		padding: 0;
		display: grid;
		place-items: center;
		background: var(--text);
		color: var(--bg);
		border: none;
	}
	.send:disabled {
		background: var(--faint);
		opacity: 1;
	}
	.disabled {
		opacity: 0.75;
	}
</style>
