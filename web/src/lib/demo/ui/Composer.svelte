<script lang="ts" module>
	import type { Attachment as SavedAttachment } from '../files/files.ts';
	const savedDrafts = new Map<string, string>();
	const savedAttachments = new Map<string, SavedAttachment[]>();
</script>

<script lang="ts">
	import './controls.css';
	import { untrack } from 'svelte';
	import { lang, modeDescription, modeLabel, optionLabel, optionValueLabel, ui } from '#lib/i18n.ts';
	import Icon from './Icon.svelte';
	import type { Chat, WorkspaceFileEntry } from '../chat/chat.svelte.ts';
	import {
		attachmentBadgeLabel,
		attachmentPreviewKind,
		isExtractableDocument,
		isLongPaste,
		formatSize,
		lineCount,
		officeDocumentKind,
		pastedText,
		readAttachment,
		type Attachment
	} from '../files/files.ts';
	import { MAX_SECONDS, Mic, PcmStreamer, Recorder, formatSeconds } from '../voice/voice.ts';
	import FolderPicker from '../files/FolderPicker.svelte';
	import ImageViewer from '../files/ImageViewer.svelte';
	import AttachmentPreview from './AttachmentPreview.svelte';
	let { chat, autofocus = false }: { chat: Chat; autofocus?: boolean } = $props();
	let draft = $state('');
	let box: HTMLTextAreaElement | undefined = $state();
	let folderOpen = $state(false);
	let attachments = $state<Attachment[]>([]);
	let attaching = $state(0);
	let imageSeq = 0;
	let dragging = $state(false);
	let picker: HTMLInputElement | undefined = $state();
	let camera: HTMLInputElement | undefined = $state();
	/** On a phone, everything but typing and talking sits in a sheet behind "+". */
	let sheetOpen = $state(false);
	/** An attached image, open full screen. */
	let viewing = $state<{ src: string; alt: string } | null>(null);
	/** An attached file or long paste, open for preview before sending. */
	let previewingAtt = $state<Attachment | null>(null);
	/** The long model list stays folded until asked for. */
	let modelsOpen = $state(false);
	let recorder = $state<Recorder | null>(null);
	const t = $derived(ui($lang).composer);
	const sheetOptions = $derived([...chat.configOptions].sort((a, b) => Number(a.category === 'model') - Number(b.category === 'model')));
	const modeObj = $derived(chat.modes?.available.find((m) => m.id === chat.modes?.current));
	const modeName = $derived(modeObj ? modeLabel($lang, modeObj) : chat.modes?.current);
	const modeDesc = $derived(modeObj ? modeDescription($lang, modeObj) : undefined);
	const isTurbo = $derived(
		chat.modes?.current === 'turbo' ||
		chat.modes?.current === 'bypassPermissions' ||
		chat.modes?.current === 'fullAccess' ||
		chat.modes?.current === 'full-access'
	);

	const ready = $derived(chat.status === 'online' && !!chat.agentId && !!chat.cwd);
	// While the agent works, a message waits for its turn to end (chat.queued).
	const hasDraft = $derived(!!draft.trim() || attachments.length > 0);
	const canSend = $derived(ready && hasDraft && attaching === 0);

	// ---- Slash commands (/turbo, /plan, /voice, /new, …) ------------------
	type SlashCmd = { id: 'turbo' | 'plan' | 'default' | 'voice' | 'compact' | 'review' | 'new' | 'clear'; modeId?: string };
	let slashIndex = $state(0);
	let slashDismissed = $state(false);
	const slashAll = $derived.by((): SlashCmd[] => {
		const out: SlashCmd[] = [];
		const denied = chat.agent?.deniedModes ?? [];
		const available = chat.modes?.available ?? [];
		for (const id of ['turbo', 'plan', 'default'] as const) {
			if (available.some((m) => m.id === id) && !denied.includes(id)) out.push({ id, modeId: id });
		}
		out.push({ id: 'voice' }, { id: 'compact' }, { id: 'review' }, { id: 'new' }, { id: 'clear' });
		return out;
	});
	const slashQuery = $derived(/^\/([a-z-]*)$/i.exec(draft)?.[1]?.toLowerCase() ?? null);
	const slashMatches = $derived(slashQuery === null ? [] : slashAll.filter((c) => c.id.startsWith(slashQuery)));
	const slashOpen = $derived(ready && !recorder && !slashDismissed && slashMatches.length > 0);

	async function runSlash(cmd: SlashCmd) {
		draft = '';
		if (activeDraftKey) savedDrafts.delete(activeDraftKey);
		slashDismissed = false;
		slashIndex = 0;
		queueMicrotask(() => {
			grow();
			box?.focus();
		});
		if (cmd.modeId) {
			await chat.setMode(cmd.modeId);
			return;
		}
		if (cmd.id === 'voice') {
			await chat.setVoiceMode(true);
			return;
		}
		if (cmd.id === 'new') {
			chat.newChat();
			return;
		}
		if (cmd.id === 'clear') {
			await chat.reset();
			return;
		}
		const prompt =
			cmd.id === 'compact'
				? $lang === 'zh'
					? '请总结并压缩当前对话上下文，保留关键结论、文件路径与待办事项。'
					: 'Summarize and compact our conversation context, keeping key decisions, file paths, and open items.'
				: $lang === 'zh'
					? '请检查并评审当前工作区的代码改动。'
					: 'Please review the current workspace changes.';
		chat.send(prompt, []);
	}

	// ---- Workspace @ file mentions ----------------------------------------
	let cursorPos = $state(0);
	let prevDraftLen = 0;
	const convId = $derived(chat.conversation);
	const draftKey = $derived(`${chat.device?.id ?? ''}:${convId || '__new__'}`);
	let activeDraftKey = '';
	let activeChat: Chat | null = null;
	let activeConv = '';
	$effect(() => {
		const nextChat = chat;
		const nextConv = convId;
		const nextKey = draftKey;
		if (nextKey === activeDraftKey && activeChat === nextChat) return;
		untrack(() => {
			if (activeChat === nextChat && activeConv === '' && nextConv !== '' && !nextChat.items.length && !nextChat.restored) {
				if (activeDraftKey) {
					savedDrafts.delete(activeDraftKey);
					savedAttachments.delete(activeDraftKey);
				}
				activeDraftKey = nextKey;
				activeConv = nextConv;
				if (draft) savedDrafts.set(nextKey, draft);
				if (attachments.length) savedAttachments.set(nextKey, $state.snapshot(attachments) as Attachment[]);
				return;
			}
			if (activeDraftKey) {
				if (draft) savedDrafts.set(activeDraftKey, draft);
				else savedDrafts.delete(activeDraftKey);
				if (attachments.length) savedAttachments.set(activeDraftKey, $state.snapshot(attachments) as Attachment[]);
				else savedAttachments.delete(activeDraftKey);
			}
			activeChat = nextChat;
			activeConv = nextConv;
			activeDraftKey = nextKey;
			const restored = savedDrafts.get(nextKey) ?? '';
			draft = restored;
			attachments = [...(savedAttachments.get(nextKey) ?? [])];
			cursorPos = restored.length;
			prevDraftLen = restored.length;
			recall = -1;
			saved = '';
			modelsOpen = false;
			folderOpen = false;
			atFiles = [];
			slashDismissed = false;
			atDismissed = false;
			queueMicrotask(grow);
		});
	});
	let atDismissed = $state(false);
	let atIndex = $state(0);
	let atLoading = $state(false);
	let atFiles = $state<WorkspaceFileEntry[]>([]);
	let atReqSeq = 0;

	const atMatch = $derived.by(() => {
		if (!ready || recorder || slashOpen || atDismissed) return null;
		const pos = Math.max(0, Math.min(cursorPos, draft.length));
		const before = draft.slice(0, pos);
		const m = /(?:^|\s)@([^\s`]*)$/.exec(before);
		if (!m) return null;
		const query = m[1];
		return { start: before.length - query.length - 1, end: before.length, query };
	});
	const atOpen = $derived(!!atMatch);

	$effect(() => {
		const m = atMatch;
		if (!m) {
			atFiles = [];
			atLoading = false;
			return;
		}
		const seq = ++atReqSeq;
		const query = m.query;
		untrack(() => {
			if (!atFiles.length) atLoading = true;
			void chat.listWorkspaceFiles(query).then((list) => {
				if (seq !== atReqSeq) return;
				atFiles = list;
				atIndex = 0;
				atLoading = false;
			});
		});
	});

	async function attachRemoteFile(file: WorkspaceFileEntry) {
		attaching++;
		try {
			const att = await chat.attachWorkspaceFile(file.path || file.rel);
			if (!attachments.some((a) => a.name === att.name && a.size === att.size && a.kind === att.kind)) {
				attachments.push(att);
			}
		} catch (error) {
			chat.notice(t.readError(file.rel, error instanceof Error ? error.message : String(error)), 'error');
		} finally {
			attaching = Math.max(0, attaching - 1);
			box?.focus();
		}
	}

	function insertAtFile(file: WorkspaceFileEntry, attachContent: boolean) {
		const m = atMatch;
		if (!m) return;
		const head = draft.slice(0, m.start);
		const tail = draft.slice(m.end);
		const token = attachContent ? `${file.rel} ` : `@${file.rel} `;
		draft = `${head}${token}${tail}`;
		const nextPos = head.length + token.length;
		cursorPos = nextPos;
		atDismissed = false;
		atIndex = 0;
		queueMicrotask(() => {
			grow();
			box?.focus();
			box?.setSelectionRange(nextPos, nextPos);
		});
		if (attachContent) void attachRemoteFile(file);
	}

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
				if (recorder === current) chat.notice(t.recordingTooShort, 'info');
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
		if (dictating) void stopDictation(false);
	}

	// ---- Dictation: the computer hears it, the words come into the box ------
	let dictating = $state(false);
	let dictStream: PcmStreamer | null = null;
	/** The text before dictation began (cancel puts it back). */
	let dictBase = '';

	/** Words heard after what is written: a space between Latin words, none for CJK. */
	function joinDictated(before: string, words: string): string {
		if (!before) return words;
		const cjk = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;
		const sep = /\s$/.test(before) || cjk.test(before.at(-1) ?? '') || cjk.test(words[0] ?? '') ? '' : ' ';
		return before + sep + words;
	}

	async function dictate() {
		if (!ready || mic) return;
		if (!chat.speech?.hasDictation) return record();
		const source = new Mic();
		mic = source;
		dictBase = draft;
		try {
			if (!(await source.open()) || mic !== source) return;
			chat.speech.ondictated = (words) => {
				draft = joinDictated(draft, words);
				queueMicrotask(grow);
			};
			await chat.speech.startDictation();
			if (mic !== source) return;
			dictating = true;
			const pcm = new PcmStreamer();
			dictStream = pcm;
			await pcm.start(source.stream!, (data) => chat.speech.sendCallAudio(data));
			levels = new Array(BARS).fill(0);
			const tick = () => {
				if (!dictating || !mic) return;
				levels = [...levels.slice(1 - BARS), mic.level()];
				frame = requestAnimationFrame(tick);
			};
			tick();
		} catch (error) {
			if (mic !== source) return;
			void stopDictation(false);
			chat.notice(`${t.dictateFailed}: ${error instanceof Error ? error.message : error}`, 'error');
		}
	}

	/** Done (`keep`: the words being said still come in) or cancelled (the box as it was). */
	async function stopDictation(keep: boolean) {
		if (!keep) chat.speech.ondictated = null;
		await chat.speech.endDictation(keep);
		chat.speech.ondictated = null;
		dictating = false;
		dictStream?.close();
		dictStream = null;
		cancelAnimationFrame(frame);
		mic?.close();
		mic = null;
		if (!keep) draft = dictBase;
		queueMicrotask(() => {
			grow();
			if (keep) box?.focus();
		});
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

	function normalizeClipboardFile(file: File): File {
		if (file.name && file.name !== 'image.png' && file.name !== 'blob') return file;
		const ext = file.type === 'image/jpeg' ? '.jpg' : file.type === 'image/webp' ? '.webp' : file.type === 'image/gif' ? '.gif' : file.type.startsWith('image/') ? '.png' : '';
		const base = file.type.startsWith('image/') ? `pasted-image-${++imageSeq}` : `pasted-file-${++imageSeq}`;
		return new File([file], `${base}${ext}`, { type: file.type, lastModified: file.lastModified });
	}

	function extractClipboardFiles(data: DataTransfer | null): File[] {
		const direct = [...(data?.files ?? [])];
		if (direct.length) return direct.map(normalizeClipboardFile);
		const out: File[] = [];
		for (const item of [...(data?.items ?? [])]) {
			if (item.kind !== 'file') continue;
			const file = item.getAsFile();
			if (file) out.push(normalizeClipboardFile(file));
		}
		return out;
	}

	async function attach(files: Iterable<File>) {
		const list = [...files];
		if (!list.length) return;
		attaching += list.length;
		try {
			for (const file of list) {
				try {
					attachments.push(await readAttachment(file));
				} catch (error) {
					chat.notice(t.readError(file.name || 'file', error instanceof Error ? error.message : String(error)), 'error');
				} finally {
					attaching = Math.max(0, attaching - 1);
				}
			}
		} finally {
			box?.focus();
		}
	}

	function handlePaste(event: ClipboardEvent, allowShortText: boolean) {
		const files = extractClipboardFiles(event.clipboardData);
		if (files.length) {
			event.preventDefault();
			void attach(files);
			return true;
		}
		// A long text: a card, like a file, so the box stays readable.
		const text = event.clipboardData?.getData('text/plain') ?? '';
		if (isLongPaste(text)) {
			event.preventDefault();
			attachments.push(pastedText(text));
			box?.focus();
			return true;
		}
		if (!allowShortText && text) {
			event.preventDefault();
			draft = draft ? `${draft}${draft.endsWith('\n') ? '' : '\n'}${text}` : text;
			queueMicrotask(() => {
				grow();
				box?.focus();
			});
			return true;
		}
		return false;
	}

	function onPaste(event: ClipboardEvent) {
		handlePaste(event, true);
	}

	function onWindowPaste(event: ClipboardEvent) {
		if (!ready || recorder || folderOpen || sheetOpen || viewing || previewingAtt) return;
		const target = event.target;
		if (target === box) return;
		if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
		if (target instanceof HTMLElement && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable)) {
			return;
		}
		handlePaste(event, false);
	}

	function onWindowKey(event: KeyboardEvent) {
		if (previewingAtt && event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			previewingAtt = null;
			return;
		}
		if (recorder && !preparing) {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				cancelRecording();
			} else if (event.key === 'Enter' && !event.shiftKey) {
				event.preventDefault();
				void finishRecording();
			}
		}
	}

	function onDrop(event: DragEvent) {
		event.preventDefault();
		event.stopPropagation();
		dragging = false;
		if (event.dataTransfer?.files.length) void attach(event.dataTransfer.files);
	}
	export function attachFiles(files: Iterable<File>) {
		void attach(files);
	}
	const shortCwd = $derived(chat.inAppFolder ? t.appData : (chat.cwd.split('/').filter(Boolean).at(-1) ?? chat.cwd));

	$effect(() => {
		if (autofocus) box?.focus();
	});

	/** The tallest the box grows: whole lines only (never half a line cut off), about 40% of what is visible
	 * on a phone (the keyboard taken off), nine lines elsewhere. */
	function maxBoxHeight(el: HTMLTextAreaElement) {
		const style = getComputedStyle(el);
		const line = parseFloat(style.lineHeight) || 24;
		const pad = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
		const seen = window.visualViewport?.height ?? window.innerHeight;
		const lines = window.matchMedia('(max-width: 640px)').matches ? Math.max(3, Math.floor((seen * 0.4 - pad) / line)) : 9;
		return Math.round(lines * line + pad);
	}

	function grow() {
		if (!box) return;
		const max = maxBoxHeight(box);
		box.style.maxHeight = `${max}px`;
		box.style.height = 'auto';
		box.style.height = `${Math.min(box.scrollHeight, max)}px`;
	}

	$effect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		viewport.addEventListener('resize', grow);
		return () => viewport.removeEventListener('resize', grow);
	});

	export function fill(text: string) {
		draft = text;
		if (activeDraftKey) {
			if (text) savedDrafts.set(activeDraftKey, text);
			else savedDrafts.delete(activeDraftKey);
		}
		cursorPos = text.length;
		prevDraftLen = text.length;
		slashDismissed = false;
		atDismissed = false;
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
		if (activeDraftKey) {
			savedDrafts.delete(activeDraftKey);
			savedAttachments.delete(activeDraftKey);
		}
		cursorPos = 0;
		prevDraftLen = 0;
		attachments = [];
		recall = -1;
		saved = '';
		queueMicrotask(grow);
		chat.send(text, files);
	}

	// On a phone, Enter makes a new line; the send button sends.
	const touch = typeof matchMedia !== 'undefined' && matchMedia('(hover: none) and (pointer: coarse)').matches;
	const plain = (e: KeyboardEvent) => !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;

	function syncCursor() {
		cursorPos = box?.selectionStart ?? draft.length;
	}

	function onInput() {
		slashDismissed = false;
		atDismissed = false;
		slashIndex = 0;
		const val = box?.value ?? draft;
		if (activeDraftKey) {
			if (val) savedDrafts.set(activeDraftKey, val);
			else savedDrafts.delete(activeDraftKey);
		}
		const sel = box?.selectionStart ?? val.length;
		cursorPos = prevDraftLen === 0 && val.length > 0 && sel === 0 ? val.length : sel;
		prevDraftLen = val.length;
		grow();
	}

	function onKey(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === 'Tab' && event.shiftKey && chat.modes) {
			event.preventDefault();
			void chat.cycleMode(1);
			return;
		}
		if (slashOpen && slashMatches.length) {
			if (event.key === 'ArrowDown') {
				event.preventDefault();
				slashIndex = (slashIndex + 1) % slashMatches.length;
				return;
			}
			if (event.key === 'ArrowUp') {
				event.preventDefault();
				slashIndex = (slashIndex - 1 + slashMatches.length) % slashMatches.length;
				return;
			}
			if ((event.key === 'Tab' && !event.shiftKey) || (event.key === 'Enter' && !event.shiftKey && !touch)) {
				event.preventDefault();
				void runSlash(slashMatches[slashIndex] ?? slashMatches[0]);
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				slashDismissed = true;
				return;
			}
		}
		if (atOpen) {
			if (atFiles.length) {
				if (event.key === 'ArrowDown') {
					event.preventDefault();
					atIndex = (atIndex + 1) % atFiles.length;
					return;
				}
				if (event.key === 'ArrowUp') {
					event.preventDefault();
					atIndex = (atIndex - 1 + atFiles.length) % atFiles.length;
					return;
				}
				if ((event.key === 'Tab' && !event.shiftKey) || (event.key === 'Enter' && !touch)) {
					event.preventDefault();
					insertAtFile(atFiles[atIndex] ?? atFiles[0], event.shiftKey);
					return;
				}
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				atDismissed = true;
				return;
			}
		}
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
		} else if (event.key === 'Escape' && !slashOpen && !atOpen && !draft && chat.busy) {
			event.preventDefault();
			chat.cancel();
		}
	}
</script>

<svelte:window onkeydown={onWindowKey} onpaste={onWindowPaste} />
<div
	class="composer"
	class:disabled={!ready}
	class:dragging
	role="group"
	aria-label={t.messageGroup}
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
	{#if dragging}<div class="drop">{t.dropFiles}</div>{/if}
	{#if folderOpen}
		<button class="scrim" aria-label="Close" onclick={() => (folderOpen = false)}></button>
		<FolderPicker {chat} onclose={() => (folderOpen = false)} />
	{/if}
	{#if sheetOpen}
		<button class="scrim sheet-scrim" aria-label="Close" onclick={() => (sheetOpen = false)}></button>
		<div class="sheet" role="dialog" aria-modal="true" aria-label={t.attachOptionsLabel}>
			<div class="grabber" aria-hidden="true"></div>
			<div class="tiles">
				<button class="tile" onclick={() => ((sheetOpen = false), picker?.click())} disabled={!ready}><Icon name="paperclip" size={22} /><span>{t.filesTile}</span></button>
				<button class="tile" onclick={() => ((sheetOpen = false), camera?.click())} disabled={!ready}><Icon name="camera" size={22} /><span>{t.cameraTile}</span></button>
				{#if chat.speech?.hasDictation}
					<!-- The microphone dictates; a voice message (the recording kept, its words with it) is here. -->
					<button class="tile" onclick={() => ((sheetOpen = false), void record())} disabled={!ready} aria-label={t.recordTitle}><Icon name="speaker" size={22} /><span>{t.voiceMsgTile}</span></button>
				{/if}
				<button class="tile" onclick={() => ((sheetOpen = false), (folderOpen = true))}><Icon name="folder" size={22} /><span class="tile-name demo-truncate">{shortCwd || t.folder}</span></button>
			</div>
			{#if chat.modes}
				{@const compactModes = chat.modes.available.length <= 3}
				<div class="group">
					<div class="group-title"><Icon name="shield" size={14} />{t.permissionsLabel} · {modeName ?? ''}</div>
					<div class="choices" class:compact={compactModes}>
						{#each chat.modes.available as mode (mode.id)}
							{@const desc = modeDescription($lang, mode)}
							<button class="choice" class:on={mode.id === chat.modes.current} disabled={chat.agent?.deniedModes.includes(mode.id)} onclick={() => chat.setMode(mode.id)}>
								<span class="choice-name">{modeLabel($lang, mode)}</span>
								{#if !compactModes && desc}<span class="choice-about">{desc}</span>{/if}
								{#if !compactModes && mode.id === chat.modes.current}<Icon name="check" size={16} />{/if}
							</button>
						{/each}
					</div>
				</div>
			{/if}
			{#each sheetOptions as option (option.id)}
				{@const current = option.options.find((o) => o.value === option.currentValue)}
				{@const optTitle = optionLabel($lang, option)}
				<div class="group">
					<div class="group-title"><Icon name={option.category === 'model' ? 'model' : 'effort'} size={14} />{optTitle}</div>
					{#if option.category === 'model' && !modelsOpen}
						<div class="choices">
							<button class="choice" onclick={() => (modelsOpen = true)}>
								<span class="choice-name">{current ? optionValueLabel($lang, option, current) : option.currentValue}</span>
								{#if current?.description}<span class="choice-about">{current.description}</span>{/if}
								<Icon name="chevron-down" size={16} />
							</button>
						</div>
					{:else}
						<div class="choices" class:compact={option.category !== 'model'}>
							{#each option.options as o (o.value)}
								<button class="choice" class:on={o.value === option.currentValue} onclick={() => (chat.setOption(option.id, o.value), option.category === 'model' && (modelsOpen = false))}>
									<span class="choice-name">{optionValueLabel($lang, option, o)}</span>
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
		<div class="queued" aria-label={t.waitingToSend}>
			{#each chat.queued as q (q.id)}
				<div class="q">
					<Icon name="clock" size={14} />
					<span class="q-text demo-truncate">{q.text || (q.recording ? t.voiceMsgSummary(formatSeconds(q.recording.seconds)) : q.attachments.map((a) => a.name).join(', '))}</span>
					<button class="q-now" onclick={() => chat.sendNow(q.id)} title={t.sendNowTitle}>{t.sendNow}</button>
					<button class="q-x" onclick={() => chat.unqueue(q.id)} aria-label={t.remove}><Icon name="x" size={13} /></button>
				</div>
			{/each}
			<div class="q-note">{t.queuedNote(chat.agentName)}</div>
		</div>
	{/if}
	{#if attachments.length}
		<div class="chips-row">
			{#each attachments as a (a.id)}
				<div class="att" title="{a.name} · {formatSize(a.size)}">
					{#if a.kind === 'image' && a.dataUrl}
						<button class="thumb" onclick={() => (viewing = { src: a.dataUrl!, alt: a.name })} aria-label={t.viewItem(a.name)}><img src={a.dataUrl} alt={a.name} /></button>
						{#if chat.phase === 'ready' && chat.promptCaps.image === false}
							<span class="img-warn" title={t.imageUnsupported(chat.agentName || chat.agent?.name || '')}>!</span>
						{/if}
					{:else if a.pasted || a.kind === 'text'}
						<button type="button" class="att-open" onclick={() => (previewingAtt = a)} title={t.viewItem(a.name)}>
							<span class="file-icon" class:pasted={a.pasted}><Icon name={a.pasted ? 'pasted' : 'text'} size={16} /></span>
							<span class="meta">
								<span class="name demo-truncate">{a.name}</span>
								<span class="size">{a.pasted ? t.pastedLines(lineCount(a.text)) : `${t.textKind} · ${formatSize(a.size)}`}</span>
							</span>
						</button>
					{:else}
						{@const attKind = attachmentPreviewKind(a.mime, a.name)}
						{@const officeKind = officeDocumentKind(a.mime, a.name)}
						{@const badgeKind = officeKind ?? attKind}
						{@const badge = attachmentBadgeLabel(a.mime, a.name)}
						{@const attLabel = officeKind === 'word' ? t.wordKind : officeKind === 'sheet' ? t.sheetKind : officeKind === 'slides' ? t.slidesKind : attKind === 'pdf' ? t.pdfKind : attKind === 'audio' ? t.audioKind : attKind === 'video' ? t.videoKind : t.fileKind}
						<button type="button" class="att-open" onclick={() => (previewingAtt = a)} title={t.viewItem(a.name)}>
							<span class="file-icon" data-kind={badgeKind}>
								{#if badge === 'PDF' || badge === 'DOC' || badge === 'XLS' || badge === 'PPT'}
									<span class="ext-tag">{badge}</span>
								{:else}
									<Icon name={attKind === 'audio' ? 'voice' : 'file'} size={16} />
								{/if}
							</span>
							<span class="meta"><span class="name demo-truncate">{a.name}</span><span class="size">{attLabel} · {formatSize(a.size)}</span></span>
						</button>
					{/if}
					<button class="remove" onclick={() => (attachments = attachments.filter((x) => x.id !== a.id))} aria-label="{t.remove} {a.name}"><Icon name="x" size={12} /></button>
				</div>
			{/each}
		</div>
	{/if}
	{#if recorder}
		<div class="recording" aria-live="polite">
			<button class="round ghost demo-round" onclick={cancelRecording} aria-label={t.discardRec} disabled={preparing}><Icon name="x" size={18} /></button>
			<div class="wave" aria-hidden="true">
				{#each levels as level, i (i)}<i style:height="{Math.max(3, level * 30)}px"></i>{/each}
			</div>
			<span class="time"><b class="rec-dot"></b>{formatSeconds(elapsed)}</span>
			<button class="send demo-round" onclick={finishRecording} aria-label={t.sendRec} disabled={preparing}><Icon name="arrow-up" size={18} /></button>
		</div>
	{:else}
	{#if slashOpen}
		<div class="slash-menu" role="listbox" aria-label={t.slashTitle}>
			<div class="slash-title">{t.slashTitle}</div>
			{#each slashMatches as cmd, idx (cmd.id)}
				<button
					type="button"
					role="option"
					aria-selected={idx === slashIndex}
					class="slash-item"
					class:on={idx === slashIndex}
					onmouseenter={() => (slashIndex = idx)}
					onmousedown={(e) => {
						e.preventDefault();
						void runSlash(cmd);
					}}
				>
					<span class="slash-cmd">/{cmd.id}</span>
					<span class="slash-desc demo-truncate">{t.slashDesc[cmd.id]}</span>
				</button>
			{/each}
		</div>
	{:else if atOpen}
		<div class="at-menu" role="listbox" aria-label={t.atTitle}>
			<div class="at-head">
				<span class="slash-title">{t.atTitle}</span>
				<span class="at-hint">{t.atHint}</span>
			</div>
			{#if atLoading && !atFiles.length}
				<div class="at-empty">{t.atLoading}</div>
			{:else if !atFiles.length}
				<div class="at-empty">{t.atEmpty}</div>
			{:else}
				<div class="at-list">
					{#each atFiles as file, idx (file.rel)}
						<div class="at-row" class:on={idx === atIndex}>
							<button
								type="button"
								role="option"
								aria-selected={idx === atIndex}
								class="at-pick"
								onmouseenter={() => (atIndex = idx)}
								onmousedown={(e) => {
									e.preventDefault();
									insertAtFile(file, false);
								}}
							>
								<Icon name="text" size={14} />
								<span class="at-rel demo-truncate">{file.rel}</span>
								<span class="at-size">{formatSize(file.size)}</span>
							</button>
							<button
								type="button"
								class="at-attach"
								title={t.atAttachTitle}
								onmouseenter={() => (atIndex = idx)}
								onmousedown={(e) => {
									e.preventDefault();
									insertAtFile(file, true);
								}}
							>
								{t.atAttach}
							</button>
						</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}
	<textarea
		onpaste={onPaste}
		bind:this={box}
		bind:value={draft}
		oninput={onInput}
		onclick={syncCursor}
		onkeyup={syncCursor}
		onkeydown={onKey}
		rows="1"
		placeholder={chat.status === 'offline' ? t.offlinePlaceholder : t.messagePlaceholder(chat.agentName || chat.agent?.name || '')}
		disabled={!ready}
	></textarea>
	{#if dictating}
		<p class="dict-live" class:heard={!!chat.callPartial} aria-live="polite">{chat.callPartial || t.dictateListening}</p>
	{/if}
	<div class="bar">
		<button class="round more demo-round" onclick={() => (sheetOpen = true)} disabled={chat.status !== 'online'} aria-label={t.moreLabel}><Icon name="plus" size={20} /></button>
		<div class="chips">
			<input bind:this={picker} type="file" multiple hidden onchange={(e) => (attach(e.currentTarget.files ?? []), (e.currentTarget.value = ''))} />
			<input bind:this={camera} type="file" accept="image/*" capture="environment" hidden onchange={(e) => (attach(e.currentTarget.files ?? []), (e.currentTarget.value = ''))} />
			<button class="chip icon" onclick={() => picker?.click()} disabled={!ready} aria-label={t.attachLabel} title={t.attachTitle}>
				<Icon name="paperclip" size={16} />
			</button>
			{#if chat.speech?.hasDictation && !dictating}
				<button class="chip icon" onclick={record} disabled={!ready} aria-label={t.recordTitle} title={t.recordTitle}>
					<Icon name="speaker" size={16} />
				</button>
			{/if}
			<div class="folder">
				<button class="chip" onclick={() => (folderOpen = !folderOpen)} disabled={chat.status !== 'online'} title={chat.cwd}>
					<Icon name={chat.inAppFolder ? 'data' : 'folder'} size={14} />{shortCwd || t.folder}
				</button>
			</div>
			{#each chat.configOptions as option (option.id)}
				{@const optTitle = optionLabel($lang, option)}
				{@const currentItem = option.options.find((o) => o.value === option.currentValue)}
				{@const shownVal = currentItem ? optionValueLabel($lang, option, currentItem) : option.currentValue}
				<label class="chip select" title={optTitle}>
					<Icon name={option.category === 'model' ? 'model' : 'effort'} size={14} />
					<span class="shown demo-truncate">{(option.category === 'thought_level' ? `${optTitle}: ` : '') + shownVal}</span>
					<select value={option.currentValue} onchange={(e) => chat.setOption(option.id, e.currentTarget.value)} aria-label={optTitle}>
						{#each option.options as o (o.value)}
							{@const valLabel = optionValueLabel($lang, option, o)}
							<option value={o.value} selected={o.value === option.currentValue} title={o.description}>{option.category === 'thought_level' ? `${optTitle}: ${valLabel}` : valLabel}</option>
						{/each}
					</select>
				</label>
			{/each}
			{#if chat.modes}
				<label class="chip select" class:turbo={isTurbo} title={`${modeDesc ?? modeName ?? ''} (Shift+Tab)`.trim()}>
					<Icon name="shield" size={14} />
					<span class="shown demo-truncate">{modeName ?? chat.modes.current}</span>
					<select value={chat.modes.current} onchange={(e) => chat.setMode(e.currentTarget.value)} aria-label={t.permissionMode}>
						{#each chat.modes.available as mode (mode.id)}
							<option value={mode.id} selected={mode.id === chat.modes.current} disabled={chat.agent?.deniedModes.includes(mode.id)} title={modeDescription($lang, mode)}>{modeLabel($lang, mode)}</option>
						{/each}
					</select>
				</label>
			{/if}
		</div>
		<div class="actions">
			{#if dictating}
				<button class="round ghost demo-round" onclick={() => stopDictation(false)} aria-label={t.dictateCancel} title={t.dictateCancel}><Icon name="x" size={18} /></button>
				<span class="dict-wave" aria-hidden="true">
					{#each levels.slice(-18) as level, i (i)}<i style:height="{Math.max(3, Math.min(22, level * 26))}px"></i>{/each}
				</span>
				<button class="send demo-round" onclick={() => stopDictation(true)} aria-label={t.dictateDone} title={t.dictateDone}><Icon name="check" size={18} /></button>
			{:else if hasDraft}
				{#if chat.speech?.hasDictation}
					<button class="round ghost demo-round" onclick={dictate} disabled={!ready} aria-label={t.dictateTitle} title={t.dictateTitle}><Icon name="mic" size={18} /></button>
				{/if}
				<button class="send demo-round" onclick={submit} disabled={!canSend} aria-label={chat.busy ? t.sendWhenDone : t.send}><Icon name="arrow-up" size={18} /></button>
			{:else if chat.busy}
				<button class="send stop demo-round" onclick={() => chat.cancel()} aria-label={t.stop}><Icon name="stop" size={14} /></button>
			{:else}
				<button class="round ghost demo-round" onclick={dictate} disabled={!ready} aria-label={chat.speech?.hasDictation ? t.dictateTitle : t.recordTitle} title={chat.speech?.hasDictation ? t.dictateTitle : t.recordTitle}><Icon name="mic" size={18} /></button>
				<button class="send demo-round" onclick={() => chat.setVoiceMode(true)} disabled={!ready} aria-label={t.voiceCallLabel} title={t.voiceCallTitle}><Icon name="voice" size={18} /></button>
			{/if}
		</div>
	</div>
	{/if}
</div>

{#if viewing}<ImageViewer src={viewing.src} alt={viewing.alt} onclose={() => (viewing = null)} />{/if}
{#if previewingAtt}
	<AttachmentPreview
		name={previewingAtt.name}
		mime={previewingAtt.mime}
		size={previewingAtt.size}
		text={previewingAtt.text}
		pasted={previewingAtt.pasted}
		url={previewingAtt.blobUrl}
		extract={chat.status === 'online' && isExtractableDocument(previewingAtt.mime, previewingAtt.name) && (previewingAtt.workspacePath || previewingAtt.base64)
			? (opts) =>
					previewingAtt!.workspacePath
						? chat.extractDocument({ path: previewingAtt!.workspacePath, ...(opts ?? {}) })
						: chat.extractDocument({ name: previewingAtt!.name, base64: previewingAtt!.base64, ...(opts ?? {}) })
			: undefined}
		onclose={() => (previewingAtt = null)}
	/>
{/if}

<style>
	.composer {
		position: relative;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--card);
		box-shadow: var(--shadow);
		padding: 12px 12px 10px 16px;
	}
	.composer:focus-within {
		border-color: var(--accent);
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
	.att-open {
		all: unset;
		cursor: pointer;
		display: flex;
		align-items: center;
		gap: 8px;
		height: 100%;
		border-radius: 11px;
		transition: background-color 120ms ease;
	}
	.att-open:hover {
		background: var(--hover);
	}
	.att:has(.att-open):hover {
		border-color: color-mix(in srgb, var(--accent) 45%, var(--line));
	}
	.img-warn {
		position: absolute;
		left: 4px;
		bottom: 4px;
		width: 16px;
		height: 16px;
		border-radius: 50%;
		background: var(--warn);
		color: #fff;
		font-size: 11px;
		font-weight: 700;
		display: grid;
		place-items: center;
		box-shadow: 0 0 0 1.5px var(--bg);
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
		flex: none;
	}
	.file-icon[data-kind='pdf'] {
		background: color-mix(in srgb, #dc2626 14%, var(--card));
		color: #dc2626;
		border: 1px solid color-mix(in srgb, #dc2626 28%, transparent);
	}
	.file-icon[data-kind='word'] {
		background: color-mix(in srgb, #2563eb 14%, var(--card));
		color: #2563eb;
		border: 1px solid color-mix(in srgb, #2563eb 28%, transparent);
	}
	.file-icon[data-kind='sheet'] {
		background: color-mix(in srgb, #059669 14%, var(--card));
		color: #059669;
		border: 1px solid color-mix(in srgb, #059669 28%, transparent);
	}
	.file-icon[data-kind='slides'] {
		background: color-mix(in srgb, #d97706 14%, var(--card));
		color: #d97706;
		border: 1px solid color-mix(in srgb, #d97706 28%, transparent);
	}
	.file-icon[data-kind='audio'] {
		background: color-mix(in srgb, #7c3aed 14%, var(--card));
		color: #7c3aed;
	}
	.file-icon[data-kind='video'] {
		background: color-mix(in srgb, #0d9488 14%, var(--card));
		color: #0d9488;
	}
	.file-icon .ext-tag {
		font-size: 10px;
		font-weight: 750;
		letter-spacing: 0.03em;
	}
	.file-icon.pasted {
		background: var(--hover);
		color: var(--text);
	}
	.meta {
		display: grid;
		padding-right: 18px;
		max-width: 180px;
	}
	.name {
		font-size: 13px;
		font-weight: 550;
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
		max-height: calc(9lh + 8px);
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
		height: 30px;
		padding: 0 10px;
		border-radius: 6px;
		border: 1px solid var(--line);
		background: transparent;
		color: var(--muted);
		font-size: 12.5px;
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
	.chip.select.turbo {
		border-color: var(--accent-line);
		background: var(--accent-soft);
		color: var(--accent);
	}
	.chip.select.turbo:hover:not(:has(select:disabled)) {
		border-color: var(--accent);
		background: color-mix(in srgb, var(--accent) 16%, transparent);
		color: var(--accent);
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
		font-size: 12px;
		color: var(--muted);
	}
	.dict-live {
		margin: 2px 16px 0;
		font-size: 15px;
		line-height: 1.45;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.dict-live.heard {
		color: var(--text);
		opacity: 0.6;
	}
	.dict-wave {
		display: flex;
		align-items: center;
		gap: 2px;
		height: 24px;
		padding: 0 4px;
	}
	.dict-wave i {
		width: 3px;
		border-radius: 2px;
		background: var(--accent);
		transition: height 80ms linear;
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
			border-radius: 12px;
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
	/* Fingers: 40 px buttons, each 44 px to touch. */
	@media (hover: none) and (pointer: coarse) {
		.bar {
			gap: 10px;
		}
		.bar .demo-round {
			position: relative;
			width: 40px;
			height: 40px;
		}
		.bar .demo-round::after {
			content: '';
			position: absolute;
			inset: -2px;
		}
		.actions {
			gap: 8px;
		}
	}
	.send {
		flex: none;
		background: var(--accent);
		color: #fff;
		border-radius: 8px;
	}
	.send:hover:not(:disabled) {
		background: var(--accent-hover);
	}
	.send:disabled {
		background: var(--faint);
		opacity: 1;
	}
	.disabled {
		opacity: 0.75;
	}
	.slash-menu {
		position: absolute;
		left: 0;
		right: 0;
		bottom: calc(100% + 8px);
		z-index: 12;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--card);
		box-shadow: var(--shadow);
		padding: 6px;
		display: grid;
		gap: 2px;
	}
	.slash-title {
		font-size: 11px;
		font-weight: 600;
		color: var(--muted);
		padding: 4px 10px 6px;
	}
	.slash-item {
		all: unset;
		box-sizing: border-box;
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 8px 10px;
		border-radius: 8px;
		cursor: pointer;
	}
	.slash-item:hover,
	.slash-item.on {
		background: var(--hover);
	}
	.slash-cmd {
		font-family: var(--mono);
		font-size: 13px;
		font-weight: 600;
		color: var(--accent);
		min-width: 82px;
	}
	.slash-desc {
		font-size: 13px;
		color: var(--muted);
		flex: 1;
		min-width: 0;
	}
	.at-menu {
		position: absolute;
		left: 0;
		right: 0;
		bottom: calc(100% + 8px);
		z-index: 12;
		border: 1px solid var(--line);
		border-radius: 12px;
		background: var(--card);
		box-shadow: var(--shadow);
		padding: 6px;
		display: grid;
		gap: 4px;
	}
	.at-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding-right: 8px;
	}
	.at-hint {
		font-size: 11px;
		color: var(--muted);
	}
	.at-list {
		max-height: 260px;
		overflow-y: auto;
		display: grid;
		gap: 2px;
	}
	.at-row {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 3px 6px 3px 8px;
		border-radius: 8px;
	}
	.at-row:hover,
	.at-row.on {
		background: var(--hover);
	}
	.at-pick {
		all: unset;
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 2px;
		font-size: 13px;
		cursor: pointer;
		color: var(--text);
	}
	.at-rel {
		font-family: var(--mono);
		font-size: 12.5px;
		flex: 1;
		min-width: 0;
	}
	.at-size {
		font-size: 11.5px;
		color: var(--muted);
		white-space: nowrap;
	}
	.at-attach {
		all: unset;
		cursor: pointer;
		font-size: 11.5px;
		font-weight: 550;
		padding: 3px 8px;
		border-radius: 6px;
		border: 1px solid var(--line);
		background: var(--bg);
		color: var(--text);
		white-space: nowrap;
	}
	.at-attach:hover {
		border-color: var(--accent);
		color: var(--accent);
	}
	.at-empty {
		font-size: 12.5px;
		color: var(--muted);
		padding: 10px;
	}
</style>
