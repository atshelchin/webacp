<script lang="ts">
	import Icon from './Icon.svelte';
	import type { Chat } from './chat.svelte.ts';
	import { PASTE_CARD_CHARS, PASTE_CARD_LINES, formatSize, lineCount, pastedText, readAttachment, type Attachment } from './files.ts';
	import { MAX_SECONDS, Mic, Recorder, formatSeconds } from './voice.ts';
	let { chat, autofocus = false }: { chat: Chat; autofocus?: boolean } = $props();
	let draft = $state('');
	let box: HTMLTextAreaElement | undefined = $state();
	let folderOpen = $state(false);
	let attachments = $state<Attachment[]>([]);
	let dragging = $state(false);
	let picker: HTMLInputElement | undefined = $state();

	const ready = $derived(chat.status === 'online' && !!chat.agentId && !!chat.cwd);
	// While the agent works, a message waits for its turn to end (chat.queued).
	const hasDraft = $derived(!!draft.trim() || attachments.length > 0);
	const canSend = $derived(ready && hasDraft);

	// ---- ↑ / ↓: earlier prompts; the unsent draft comes back at the end ----
	let recall = $state(-1); // index into chat.prompts, -1: the draft
	let saved = '';
	function onFirstLine() {
		return !!box && box.selectionStart === box.selectionEnd && !draft.slice(0, box.selectionStart).includes('\n');
	}
	function onLastLine() {
		return !!box && box.selectionStart === box.selectionEnd && !draft.slice(box.selectionEnd).includes('\n');
	}
	function browse(step: -1 | 1): boolean {
		const prompts = chat.prompts;
		if (!prompts.length) return false;
		if (recall === -1 && step > 0) return false;
		let next = recall === -1 ? prompts.length - 1 : recall + step;
		if (next < 0) return false;
		if (next >= prompts.length) next = -1;
		if (recall === -1) saved = draft;
		recall = next;
		draft = next === -1 ? saved : prompts[next];
		queueMicrotask(() => {
			grow();
			if (!box) return;
			const at = step < 0 ? 0 : draft.length;
			box.setSelectionRange(at, at);
		});
		return true;
	}

	// ---- Voice message -----------------------------------------------------
	let mic: Mic | null = null;
	let recorder = $state<Recorder | null>(null);
	let elapsed = $state(0);
	let levels = $state<number[]>([]);
	let preparing = $state(false);
	let frame = 0;

	async function record() {
		if (!ready || recorder) return;
		try {
			mic = new Mic();
			await mic.open();
			recorder = new Recorder(mic.stream!);
			levels = [];
			const tick = () => {
				if (!recorder || !mic) return;
				elapsed = recorder.seconds;
				levels = [...levels.slice(-47), mic.level()];
				if (elapsed >= MAX_SECONDS) return void finishRecording();
				frame = requestAnimationFrame(tick);
			};
			tick();
		} catch (error) {
			mic?.close();
			mic = null;
			chat.notice(`Microphone: ${error instanceof Error ? error.message : error}`, 'error');
		}
	}

	async function finishRecording() {
		if (!recorder) return;
		cancelAnimationFrame(frame);
		preparing = true;
		const current = recorder;
		try {
			const recording = await current.finish();
			if (recording.seconds >= 0.5) chat.send(draft, $state.snapshot(attachments) as Attachment[], recording);
			draft = '';
			attachments = [];
			queueMicrotask(grow);
		} catch (error) {
			chat.notice(`Could not use the recording: ${error instanceof Error ? error.message : error}`, 'error');
		} finally {
			stopMic();
		}
	}

	function cancelRecording() {
		recorder?.cancel();
		stopMic();
	}

	function stopMic() {
		cancelAnimationFrame(frame);
		mic?.close();
		mic = null;
		recorder = null;
		preparing = false;
	}

	$effect(() => () => stopMic());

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
		recall = -1;
		saved = '';
		queueMicrotask(grow);
		chat.send(text, files);
	}

	// On a phone, Enter makes a new line; the send button sends.
	const touch = typeof matchMedia !== 'undefined' && matchMedia('(hover: none) and (pointer: coarse)').matches;
	const plain = (e: KeyboardEvent) => !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;

	function onKey(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === 'Enter' && !event.shiftKey && !touch) {
			event.preventDefault();
			submit();
		} else if (event.key === 'ArrowUp' && plain(event) && onFirstLine()) {
			if (browse(-1)) event.preventDefault();
		} else if (event.key === 'ArrowDown' && plain(event) && onLastLine()) {
			if (browse(1)) event.preventDefault();
		} else if (event.key === 'Escape' && recall !== -1) {
			recall = -1;
			draft = saved;
			queueMicrotask(grow);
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
	{#if chat.queued.length}
		<div class="queued" aria-label="Waiting to be sent">
			{#each chat.queued as q (q.id)}
				<div class="q">
					<Icon name="clock" size={14} />
					<span class="q-text">{q.text || (q.recording ? `Voice message · ${formatSeconds(q.recording.seconds)}` : q.attachments.map((a) => a.name).join(', '))}</span>
					<button class="q-now" onclick={() => chat.sendNow(q.id)} title="Stop the agent's turn and send this now">Send now</button>
					<button class="q-x" onclick={() => chat.unqueue(q.id)} aria-label="Remove"><Icon name="x" size={13} /></button>
				</div>
			{/each}
			<div class="q-note">Sent when {chat.agentName || 'the agent'} finishes this turn.</div>
		</div>
	{/if}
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
	{#if recorder}
		<div class="recording" aria-live="polite">
			<button class="round ghost" onclick={cancelRecording} aria-label="Discard the recording" disabled={preparing}><Icon name="x" size={18} /></button>
			<div class="wave" aria-hidden="true">
				{#each levels as level, i (i)}<i style:height="{Math.max(3, level * 30)}px"></i>{/each}
			</div>
			<span class="time"><b class="rec-dot"></b>{formatSeconds(elapsed)}</span>
			<button class="send" onclick={finishRecording} aria-label="Send the voice message" disabled={preparing}><Icon name="arrow-up" size={18} /></button>
		</div>
	{:else}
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
					<span class="shown">{(option.category === 'thought_level' ? `${option.name}: ` : '') + (option.options.find((o) => o.value === option.currentValue)?.name ?? option.currentValue)}</span>
					<select value={option.currentValue} onchange={(e) => chat.setOption(option.id, e.currentTarget.value)} aria-label={option.name} disabled={chat.busy}>
						{#each option.options as o (o.value)}<option value={o.value} title={o.description}>{option.category === 'thought_level' ? `${option.name}: ${o.name}` : o.name}</option>{/each}
					</select>
				</label>
			{/each}
			{#if chat.modes}
				<label class="chip select">
					<Icon name="shield" size={14} />
					<span class="shown">{chat.modes.available.find((m) => m.id === chat.modes?.current)?.name ?? chat.modes.current}</span>
					<select value={chat.modes.current} onchange={(e) => chat.setMode(e.currentTarget.value)} aria-label="Permission mode">
						{#each chat.modes.available as mode (mode.id)}
							<option value={mode.id} disabled={chat.agent?.deniedModes.includes(mode.id)}>{mode.name}</option>
						{/each}
					</select>
				</label>
			{/if}
		</div>
		<div class="actions">
			{#if hasDraft}
				<button class="send" onclick={submit} disabled={!canSend} aria-label={chat.busy ? 'Send when the agent is done' : 'Send'}><Icon name="arrow-up" size={18} /></button>
			{:else if chat.busy}
				<button class="send stop" onclick={() => chat.cancel()} aria-label="Stop"><Icon name="stop" size={14} /></button>
			{:else}
				<button class="round ghost" onclick={record} disabled={!ready} aria-label="Record a voice message" title="Record a voice message"><Icon name="mic" size={18} /></button>
				<button class="send" onclick={() => chat.setVoiceMode(true)} disabled={!ready} aria-label="Voice conversation" title="Voice conversation: talk, and hear the replies"><Icon name="voice" size={18} /></button>
			{/if}
		</div>
	</div>
	{/if}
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
	/* The native select lies invisible over the chip: the system picker on
	   phones, and no zoom on iOS (it is 16px). */
	.chip.select {
		position: relative;
	}
	.chip.select .shown {
		max-width: 160px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.chip.select select {
		position: absolute;
		inset: 0;
		width: 100%;
		opacity: 0;
		cursor: pointer;
		font-size: 16px;
		appearance: none;
	}
	.chip.select:has(select:disabled) {
		opacity: 0.7;
	}
	.chip.select:has(select:focus-visible) {
		outline: 2px solid var(--accent);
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
	.actions {
		display: flex;
		align-items: center;
		gap: 6px;
		flex: none;
		align-self: flex-end;
	}
	.round {
		flex: none;
		width: 36px;
		height: 36px;
		border-radius: 50%;
		padding: 0;
		display: grid;
		place-items: center;
		border: none;
	}
	.round.ghost {
		background: transparent;
		color: var(--text);
	}
	.round.ghost:hover:not(:disabled) {
		background: var(--hover);
	}
	.queued {
		display: grid;
		gap: 4px;
		margin: 0 0 10px;
		padding-bottom: 10px;
		border-bottom: 1px dashed var(--line);
	}
	.q {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13.5px;
		color: var(--muted);
	}
	.q-text {
		flex: 1;
		min-width: 0;
		color: var(--text);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.q-now {
		all: unset;
		cursor: pointer;
		font-size: 12.5px;
		font-weight: 550;
		padding: 3px 9px;
		border-radius: 999px;
		border: 1px solid var(--line);
		white-space: nowrap;
	}
	.q-now:hover {
		background: var(--hover);
		color: var(--text);
	}
	.q-x {
		all: unset;
		cursor: pointer;
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 50%;
	}
	.q-x:hover {
		background: var(--hover);
	}
	.q-note {
		font-size: 11.5px;
		color: var(--faint);
	}
	.recording {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 44px;
		margin-left: -6px;
	}
	.wave {
		flex: 1;
		min-width: 0;
		height: 34px;
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 2px;
		overflow: hidden;
	}
	.wave i {
		flex: none;
		width: 3px;
		border-radius: 2px;
		background: var(--text);
		opacity: 0.75;
		transition: height 0.08s linear;
	}
	.time {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-variant-numeric: tabular-nums;
		font-size: 13.5px;
		color: var(--muted);
	}
	.rec-dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--bad);
		animation: pulse 1.2s infinite;
	}
	@keyframes pulse {
		50% {
			opacity: 0.3;
		}
	}
	@media (max-width: 640px) {
		.composer {
			border-radius: 24px;
			padding: 10px 10px 8px 14px;
		}
		textarea {
			font-size: 16px; /* smaller makes iOS zoom in */
		}
		.bar {
			gap: 8px;
		}
		/* One row of chips that scrolls sideways. */
		.chips {
			flex-wrap: nowrap;
			overflow-x: auto;
			scrollbar-width: none;
			margin-right: -2px;
		}
		.chips::-webkit-scrollbar {
			display: none;
		}
		.chip {
			flex: none;
			height: 34px;
		}
		.chip.select .shown {
			max-width: 120px;
		}
		.folder .popover {
			position: fixed;
			left: 12px;
			right: 12px;
			bottom: auto;
			top: 72px;
			width: auto;
		}
		.popover input {
			font-size: 16px;
		}
		.q-note {
			display: none;
		}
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
