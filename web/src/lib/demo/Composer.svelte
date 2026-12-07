<script lang="ts">
	import Icon from './Icon.svelte';
	import type { Chat } from './chat.svelte.ts';
	import { PASTE_CARD_CHARS, PASTE_CARD_LINES, formatSize, lineCount, pastedText, readAttachment, type Attachment } from './files.ts';
	let { chat, autofocus = false }: { chat: Chat; autofocus?: boolean } = $props();
	let draft = $state('');
	let box: HTMLTextAreaElement | undefined = $state();
	let folderOpen = $state(false);
	let attachments = $state<Attachment[]>([]);
	let dragging = $state(false);
	let picker: HTMLInputElement | undefined = $state();

	const ready = $derived(chat.status === 'online' && !!chat.agentId && !!chat.cwd);
	const canSend = $derived(ready && (!!draft.trim() || attachments.length > 0) && !chat.busy && chat.phase !== 'starting');

	async function attach(files: Iterable<File>) {
		for (const file of files) attachments.push(await readAttachment(file));
		box?.focus();
	}

	function onPaste(event: ClipboardEvent) {
		const files = [...(event.clipboardData?.files ?? [])];
		if (files.length) {
			event.preventDefault();
			attach(files);
			return;
		}
		// A long text: a card, like a file, so the box stays readable.
		const text = event.clipboardData?.getData('text/plain') ?? '';
		if (text.length > PASTE_CARD_CHARS || lineCount(text) > PASTE_CARD_LINES) {
			event.preventDefault();
			attachments.push(pastedText(text));
		}
	}

	function onDrop(event: DragEvent) {
		event.preventDefault();
		dragging = false;
		if (event.dataTransfer?.files.length) attach(event.dataTransfer.files);
	}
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
		const files = $state.snapshot(attachments) as Attachment[];
		draft = '';
		attachments = [];
		queueMicrotask(grow);
		chat.send(text, files);
	}

	function onKey(event: KeyboardEvent) {
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			submit();
		}
	}
</script>

<div
	class="composer"
	class:disabled={!ready}
	class:dragging
	role="group"
	aria-label="Message"
	ondragover={(e) => {
		if (!ready || !e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		dragging = true;
	}}
	ondragleave={(e) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node)) dragging = false;
	}}
	ondrop={onDrop}
>
	{#if dragging}<div class="drop">Drop files to attach</div>{/if}
	{#if attachments.length}
		<div class="chips-row">
			{#each attachments as a (a.id)}
				<div class="att" title="{a.name} · {formatSize(a.size)}">
					{#if a.kind === 'image' && a.dataUrl}
						<img src={a.dataUrl} alt={a.name} />
					{:else if a.pasted}
						<span class="file-icon pasted"><Icon name="pasted" size={16} /></span>
						<span class="meta"><span class="name">{a.name}</span><span class="size">Pasted text · {lineCount(a.text)} lines</span></span>
					{:else}
						<span class="file-icon"><Icon name="text" size={16} /></span>
						<span class="meta"><span class="name">{a.name}</span><span class="size">{a.kind === 'text' ? 'Text' : 'File'} · {formatSize(a.size)}</span></span>
					{/if}
					<button class="remove" onclick={() => (attachments = attachments.filter((x) => x.id !== a.id))} aria-label="Remove {a.name}"><Icon name="x" size={12} /></button>
				</div>
			{/each}
		</div>
	{/if}
	<textarea
		onpaste={onPaste}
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
			<input bind:this={picker} type="file" multiple hidden onchange={(e) => (attach(e.currentTarget.files ?? []), (e.currentTarget.value = ''))} />
			<button class="chip icon" onclick={() => picker?.click()} disabled={!ready} aria-label="Attach images or files" title="Attach images or files (or paste, or drop them here)">
				<Icon name="paperclip" size={16} />
			</button>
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
			{#each chat.configOptions as option (option.id)}
				<label class="chip select" title={option.name}>
					<Icon name={option.category === 'model' ? 'model' : 'effort'} size={14} />
					<select value={option.currentValue} onchange={(e) => chat.setOption(option.id, e.currentTarget.value)} aria-label={option.name} disabled={chat.busy}>
						{#each option.options as o (o.value)}<option value={o.value} title={o.description}>{option.category === 'thought_level' ? `${option.name}: ${o.name}` : o.name}</option>{/each}
					</select>
				</label>
			{/each}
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
	.composer {
		position: relative;
	}
	.composer:focus-within {
		border-color: var(--faint);
	}
	.composer.dragging {
		border-color: var(--accent);
		border-style: dashed;
	}
	.drop {
		position: absolute;
		inset: 0;
		border-radius: inherit;
		display: grid;
		place-items: center;
		background: color-mix(in srgb, var(--accent-soft) 85%, transparent);
		color: var(--accent);
		font-weight: 600;
		z-index: 2;
		pointer-events: none;
	}
	.chips-row {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin: 2px 0 10px;
	}
	.att {
		position: relative;
		display: flex;
		align-items: center;
		gap: 8px;
		height: 56px;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--panel);
		overflow: visible;
	}
	.att img {
		width: 56px;
		height: 56px;
		object-fit: cover;
		border-radius: 11px;
	}
	.file-icon {
		display: grid;
		place-items: center;
		width: 36px;
		height: 36px;
		margin-left: 10px;
		border-radius: 8px;
		background: var(--accent);
		color: #fff;
	}
	.file-icon.pasted {
		background: var(--hover);
		color: var(--text);
	}
	.meta {
		display: grid;
		padding-right: 14px;
		max-width: 180px;
	}
	.name {
		font-size: 13px;
		font-weight: 550;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.size {
		font-size: 11.5px;
		color: var(--muted);
	}
	.remove {
		all: unset;
		cursor: pointer;
		position: absolute;
		top: -7px;
		right: -7px;
		width: 20px;
		height: 20px;
		border-radius: 50%;
		background: var(--text);
		color: var(--bg);
		display: grid;
		place-items: center;
		box-shadow: 0 0 0 2px var(--bg);
	}
	.chip.icon {
		width: 32px;
		padding: 0;
		justify-content: center;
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
		flex-wrap: wrap;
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
