<script lang="ts">
	import Icon from './Icon.svelte';
	import type { Chat } from '../chat/chat.svelte.ts';
	import { PASTE_CARD_CHARS, PASTE_CARD_LINES, formatSize, lineCount, pastedText, readAttachment, type Attachment } from '../files/files.ts';
	import { MAX_SECONDS, Mic, Recorder, formatSeconds } from '../voice/voice.ts';
	import FolderPicker from '../files/FolderPicker.svelte';
	import ImageViewer from '../files/ImageViewer.svelte';
	let { chat, autofocus = false }: { chat: Chat; autofocus?: boolean } = $props();
	let draft = $state('');
	let box: HTMLTextAreaElement | undefined = $state();
	let folderOpen = $state(false);
	let attachments = $state<Attachment[]>([]);
	let dragging = $state(false);
	let picker: HTMLInputElement | undefined = $state();
	let camera: HTMLInputElement | undefined = $state();
	/** On a phone, everything but typing and talking sits in a sheet behind "+". */
	let sheetOpen = $state(false);
	/** An attached image, open full screen. */
	let viewing = $state<{ src: string; alt: string } | null>(null);
	/** The long model list stays folded until asked for. */
	let modelsOpen = $state(false);
	const sheetOptions = $derived([...chat.configOptions].sort((a, b) => Number(a.category === 'model') - Number(b.category === 'model')));
	const modeName = $derived(chat.modes?.available.find((m) => m.id === chat.modes?.current)?.name ?? '');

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
	/** Bars in the recording wave: enough for the widest composer (the narrower clips the oldest). */
	const BARS = 160;
	let preparing = $state(false);
	let frame = 0;

	async function record() {
		if (!ready || mic) return;
		const source = new Mic();
		mic = source;
		try {
			if (!(await source.open()) || mic !== source) return;
			recorder = new Recorder(source.stream!);
			chat.warmSpeech();
			// The wave fills the bar from the start (quiet dots), the newest level coming in on the right.
			levels = new Array(BARS).fill(0);
			const tick = () => {
				if (!recorder || !mic) return;
				elapsed = recorder.seconds;
				levels = [...levels.slice(1 - BARS), mic.level()];
				if (elapsed >= MAX_SECONDS) return void finishRecording();
				frame = requestAnimationFrame(tick);
			};
			tick();
		} catch (error) {
			if (mic !== source) return;
			stopMic();
			chat.notice(`Microphone: ${error instanceof Error ? error.message : error}`, 'error');
		}
	}

	async function finishRecording() {
		if (!recorder || preparing) return;
		cancelAnimationFrame(frame);
		preparing = true;
		const current = recorder;
		try {
			const recording = await current.finish();
			if (recorder !== current || recording.seconds < 0.5) {
				URL.revokeObjectURL(recording.url);
				return;
			}
			chat.send(draft, $state.snapshot(attachments) as Attachment[], recording);
			draft = '';
			attachments = [];
			queueMicrotask(grow);
		} catch (error) {
			if (recorder !== current) return;
			chat.notice(`Could not use the recording: ${error instanceof Error ? error.message : error}`, 'error');
		} finally {
			if (recorder === current) stopMic();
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

	$effect(() => {
		// Do not carry a recording into a different conversation.
		void chat;
		return cancelRecording;
	});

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
	const shortCwd = $derived(chat.inAppFolder ? 'App data' : (chat.cwd.split('/').filter(Boolean).at(-1) ?? chat.cwd));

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
	{#if folderOpen}
		<button class="scrim" aria-label="Close" onclick={() => (folderOpen = false)}></button>
		<FolderPicker {chat} onclose={() => (folderOpen = false)} />
	{/if}
	{#if sheetOpen}
		<button class="scrim sheet-scrim" aria-label="Close" onclick={() => (sheetOpen = false)}></button>
		<div class="sheet" role="dialog" aria-label="Attach and options">
			<div class="grabber" aria-hidden="true"></div>
			<div class="tiles">
				<button class="tile" onclick={() => ((sheetOpen = false), picker?.click())} disabled={!ready}><Icon name="paperclip" size={22} /><span>Files</span></button>
				<button class="tile" onclick={() => ((sheetOpen = false), camera?.click())} disabled={!ready}><Icon name="camera" size={22} /><span>Camera</span></button>
				<button class="tile" onclick={() => ((sheetOpen = false), (folderOpen = true))}><Icon name="folder" size={22} /><span class="tile-name">{shortCwd || 'Folder'}</span></button>
			</div>
			{#if chat.modes}
				<div class="group">
					<div class="group-title"><Icon name="shield" size={14} />Permissions · {modeName}</div>
					<div class="choices compact">
						{#each chat.modes.available as mode (mode.id)}
							<button class="choice" class:on={mode.id === chat.modes.current} disabled={chat.agent?.deniedModes.includes(mode.id)} onclick={() => chat.setMode(mode.id)}>
								<span class="choice-name">{mode.name}</span>
							</button>
						{/each}
					</div>
				</div>
			{/if}
			{#each sheetOptions as option (option.id)}
				{@const current = option.options.find((o) => o.value === option.currentValue)}
				<div class="group">
					<div class="group-title"><Icon name={option.category === 'model' ? 'model' : 'effort'} size={14} />{option.name}</div>
					{#if option.category === 'model' && !modelsOpen}
						<div class="choices">
							<button class="choice" onclick={() => (modelsOpen = true)}>
								<span class="choice-name">{current?.name ?? option.currentValue}</span>
								{#if current?.description}<span class="choice-about">{current.description}</span>{/if}
								<Icon name="chevron-down" size={16} />
							</button>
						</div>
					{:else}
						<div class="choices" class:compact={option.category !== 'model'}>
							{#each option.options as o (o.value)}
								<button class="choice" class:on={o.value === option.currentValue} onclick={() => (chat.setOption(option.id, o.value), option.category === 'model' && (modelsOpen = false))}>
									<span class="choice-name">{o.name}</span>
									{#if o.description && option.category === 'model'}<span class="choice-about">{o.description}</span>{/if}
									{#if o.value === option.currentValue && option.category === 'model'}<Icon name="check" size={16} />{/if}
								</button>
							{/each}
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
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
						<button class="thumb" onclick={() => (viewing = { src: a.dataUrl!, alt: a.name })} aria-label="View {a.name}"><img src={a.dataUrl} alt={a.name} /></button>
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
		<button class="round more" onclick={() => (sheetOpen = true)} disabled={chat.status !== 'online'} aria-label="Attach, folder, model and more"><Icon name="plus" size={20} /></button>
		<div class="chips">
			<input bind:this={picker} type="file" multiple hidden onchange={(e) => (attach(e.currentTarget.files ?? []), (e.currentTarget.value = ''))} />
			<input bind:this={camera} type="file" accept="image/*" capture="environment" hidden onchange={(e) => (attach(e.currentTarget.files ?? []), (e.currentTarget.value = ''))} />
			<button class="chip icon" onclick={() => picker?.click()} disabled={!ready} aria-label="Attach images or files" title="Attach images or files (or paste, or drop them here)">
				<Icon name="paperclip" size={16} />
			</button>
			<div class="folder">
				<button class="chip" onclick={() => (folderOpen = !folderOpen)} disabled={chat.status !== 'online'} title={chat.cwd}>
					<Icon name={chat.inAppFolder ? 'data' : 'folder'} size={14} />{shortCwd || 'Folder'}
				</button>
			</div>
			{#each chat.configOptions as option (option.id)}
				<label class="chip select" title={option.name}>
					<Icon name={option.category === 'model' ? 'model' : 'effort'} size={14} />
					<span class="shown">{(option.category === 'thought_level' ? `${option.name}: ` : '') + (option.options.find((o) => o.value === option.currentValue)?.name ?? option.currentValue)}</span>
					<select value={option.currentValue} onchange={(e) => chat.setOption(option.id, e.currentTarget.value)} aria-label={option.name}>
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

{#if viewing}<ImageViewer src={viewing.src} alt={viewing.alt} onclose={() => (viewing = null)} />{/if}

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
	.thumb {
		all: unset;
		cursor: zoom-in;
		display: block;
		border-radius: 11px;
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
		white-space: nowrap;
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
	.scrim {
		all: unset;
		position: fixed;
		inset: 0;
		z-index: 5;
	}
	@media (max-width: 640px) {
		.scrim {
			background: rgba(0, 0, 0, 0.32);
			z-index: 29;
		}
	}
	/* "+" and its sheet: phones only. */
	.bar .more {
		display: none;
	}
	.sheet {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		z-index: 30;
		max-height: 82dvh;
		overflow-y: auto;
		background: var(--bg);
		border-radius: 20px 20px 0 0;
		box-shadow: var(--shadow-lg);
		padding: 8px 16px max(16px, env(safe-area-inset-bottom));
		display: grid;
		gap: 16px;
		animation: up 0.2s ease-out;
	}
	@keyframes up {
		from {
			transform: translateY(24px);
			opacity: 0;
		}
	}
	.grabber {
		justify-self: center;
		width: 38px;
		height: 5px;
		border-radius: 3px;
		background: var(--faint);
	}
	.tiles {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 10px;
	}
	.tile {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		display: grid;
		justify-items: center;
		gap: 6px;
		padding: 14px 6px;
		border-radius: 14px;
		background: var(--panel);
		font-size: 13px;
		color: var(--text);
		min-width: 0;
	}
	.tile:disabled {
		opacity: 0.5;
	}
	.tile-name {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.group {
		display: grid;
		gap: 8px;
	}
	.group-title {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 12.5px;
		font-weight: 600;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.03em;
	}
	.choices {
		display: grid;
		border: 1px solid var(--line);
		border-radius: 14px;
		overflow: hidden;
	}
	.choice {
		all: unset;
		box-sizing: border-box;
		cursor: pointer;
		display: grid;
		grid-template-columns: 1fr auto;
		align-items: center;
		column-gap: 10px;
		padding: 11px 14px;
		font-size: 15px;
		color: var(--text);
	}
	.choice + .choice {
		border-top: 1px solid var(--line);
	}
	.choice-about {
		grid-column: 1;
		font-size: 12.5px;
		color: var(--muted);
	}
	.choice :global(svg) {
		grid-column: 2;
		grid-row: 1 / span 2;
		color: var(--accent);
	}
	.choice.on .choice-name {
		font-weight: 650;
	}
	.choice:disabled {
		opacity: 0.45;
	}
	/* Short choices (effort, permissions): a segmented row. */
	.choices.compact {
		grid-auto-flow: column;
		grid-auto-columns: 1fr;
		border: none;
		background: var(--panel);
		padding: 3px;
		gap: 3px;
	}
	.choices.compact .choice {
		display: block;
		text-align: center;
		padding: 9px 4px;
		font-size: 13px;
		border-radius: 11px;
		border: none;
	}
	.choices.compact .choice.on {
		background: var(--bg);
		box-shadow: 0 1px 3px rgb(0 0 0 / 0.12);
	}
	.choices.compact .choice-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		display: block;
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
		gap: 8px;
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
		.bar .more {
			display: grid;
			background: transparent;
			color: var(--text);
			border: 1px solid var(--line);
		}
		.chips {
			display: none !important;
		}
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
