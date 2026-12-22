// The composer: one element, placed centered in the empty state and docked
// under a conversation (app.ts moves it). It follows the current conversation;
// the unsent text is kept per conversation.
//
// Enter sends, Shift+Enter is a new line (on touch screens Enter is always a
// new line); never while an IME composes. ↑ / ↓ at the first / last line walk
// through earlier prompts, Esc returns to the draft. Long pastes and dropped or
// picked files become attachments. While the agent works a message waits in the
// queue. The bar is calm: attach (on phones "+", a short sheet of attach
// actions: sheet.ts), the options button (folder, model, effort, permissions:
// options.ts, a popover or on phones a bottom sheet), mic, voice conversation,
// send / stop. A badge on the options button tells when the permission mode
// lets the agent act without asking.
import { usageLevel } from '../chat/context-use.ts';
import {
	attachmentBadgeLabel,
	attachmentPreviewKind,
	formatSize,
	lineCount,
	officeDocumentKind,
} from '../chat/index.ts';
import type { Attachment, Conversation } from '../chat/types.ts';
import { localized } from '../app/config.ts';
import { t } from '../i18n/i18n.ts';
import { signal } from '../signal.ts';
import type { Ctx } from './context.ts';
import { Scope, type View, clock, h, icon, iconButton, placeInOrder, touchDevice } from './dom.ts';
import { dataUrlBytes } from './data-url.ts';
import { actsWithoutAsking, optionRows } from './pickers.ts';
import { readAlongReady, warmReadAlong } from './reading.ts';
import type { RecordingRow, VoiceBar, VoiceRowsCtx } from './composer-voice.ts';
import { lazy } from './lazy.ts';
import { openSheet } from './sheet.ts';
import { openFolderPanel, openFolderPicker, openOptions, openOptionsPanel, showAsCode, warmOptions, warmShowAsCode } from './surfaces.ts';

export interface ComposerView extends View {
	fill(text: string): void;
	focus(): void;
	/** Files are being dragged over the conversation: show the box as where they go. */
	dropping(on: boolean): void;
	readonly input: HTMLTextAreaElement;
}

const MAX_HEIGHT = 240;

/** The recording row and the voice-conversation bar (./composer-voice.ts): a chunk, loaded
 * with the voice code (the mic and talk buttons warm it). */
const voiceRows = lazy(() => import('./composer-voice.ts'));

export function createComposer(ctx: Ctx): ComposerView {
	const { s, hub } = ctx;
	const scope = new Scope();
	const drafts = new Map<number, string>();
	const el = h('div', 'c-composer');
	el.setAttribute('role', 'group');
	el.setAttribute('aria-label', s.messageLabel);

	const queued = h('div', 'c-queue');
	queued.setAttribute('aria-label', s.queuedLabel);
	const meter = h('div', 'c-meter');
	meter.hidden = true;
	const chips = h('div', 'c-attachments');
	const box = h('div', 'c-box');
	const input = h('textarea', 'c-input');
	input.rows = 1;
	input.id = 'c-composer-input';
	input.setAttribute('aria-label', s.messageLabel);
	input.spellcheck = true;
	const recordingRow = h('div', 'c-recording');
	recordingRow.setAttribute('aria-live', 'polite');
	const voiceRow = h('div', 'c-voicebar');
	voiceRow.tabIndex = -1;
	voiceRow.setAttribute('role', 'group');
	voiceRow.setAttribute('aria-label', s.voiceConversation);
	voiceRow.setAttribute('aria-description', s.voicePermission);
	const bar = h('div', 'c-bar');
	const drop = h('div', 'c-drop', icon('upload', { size: 18 }), h('span', '', s.dropFiles));
	drop.hidden = true;
	box.append(input, recordingRow, voiceRow, bar);
	el.append(meter, queued, chips, box, drop);

	const picker = h('input', 'c-hidden-input');
	picker.type = 'file';
	picker.multiple = true;
	picker.hidden = true;
	const camera = h('input', 'c-hidden-input');
	camera.type = 'file';
	camera.accept = 'image/*';
	camera.setAttribute('capture', 'environment');
	camera.hidden = true;
	el.append(picker, camera);

	// ---- the bar -----------------------------------------------------------------
	const more = iconButton('plus', s.attach, () => openSheet(ctx, more, { files: () => picker.click(), camera: () => camera.click(), ...(conv().voice.canDictate.peek() ? { voice: () => void recordMessage() } : {}) }), 'c-round c-more');
	const attach = iconButton('paperclip', s.attach, () => picker.click(), 'c-round c-attach');
	const memo = iconButton('audio-waveform', s.record, () => void recordMessage(), 'c-round c-memo');
	const options = iconButton('sliders-horizontal', s.conversationOptions, () => {
		const open = openOptionsPanel() ?? openFolderPanel();
		if (open) return open.close(true);
		openOptions(ctx, conv(), options);
	}, 'c-round c-options-btn');
	warmOptions(options);
	options.setAttribute('aria-haspopup', 'dialog');
	options.setAttribute('aria-expanded', 'false');
	const optionsBadge = h('span', 'c-opt-badge', icon('shield', { size: 10 }));
	optionsBadge.setAttribute('aria-hidden', 'true');
	optionsBadge.hidden = true;
	options.append(optionsBadge);
	const actions = h('div', 'c-actions');
	bar.append(more, attach, memo, options, actions);
	scope.add(() => (openOptionsPanel()?.close(), openFolderPanel()?.close()));
	const send = iconButton('arrow-up', s.send, () => submit(), 'c-send');
	const queue = iconButton('clock', s.queuePrompt, () => submit(), 'c-send c-queue-send');
	// Pressing send keeps the message box focused. On a phone the box losing focus closes the keyboard,
	// the page grows back and the button slides out from under the finger before the tap ends:
	// on an iPhone the message was then never sent.
	for (const b of [send, queue]) scope.on(b, 'pointerdown', (e: PointerEvent) => {
		if (document.activeElement === input) e.preventDefault();
	});
	queue.append(h('span', '', s.queuePrompt));
	const stop = iconButton('square', s.stop, () => conv().cancel(), 'c-round c-stop', 14);
	const opening = signal<{ cv: Conversation } | null>(null);
	// The mic: dictation into the box when the computer can write down what is said (`voice-dictate`),
	// else a voice message. With dictation, a voice message has its own button (and tile on phones).
	const mic = iconButton('mic', s.record, async () => {
		const cv = conv();
		if (cv.voice.canDictate.peek()) return toggleDictation(cv);
		await recordMessage();
	}, 'c-round c-mic');
	async function recordMessage() {
		const request = { cv: conv() };
		opening.set(request);
		// The trigger is now hidden. Keep Escape available even after a pointer click.
		recordingRow.querySelector('button')?.focus({ preventScroll: true });
		try {
			await request.cv.voice.record();
		} finally {
			if (opening.peek() === request) opening.set(null);
		}
	}

	// ---- dictation: the words arrive in the box as they are said ----
	let dictBase = '';
	let dictSaid = '';
	/** Two pieces of text joined as they are written: a space between words of spaced scripts, none for CJK. */
	const joinWords = (a: string, b: string) => {
		if (!a) return b;
		if (!b) return a;
		const cjk = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;
		return cjk.test(a.at(-1)!) || cjk.test(b[0]!) || /\s$/.test(a) ? a + b : `${a} ${b}`;
	};
	function toggleDictation(cv: Conversation) {
		if (cv.voice.dictation.peek()) return void cv.voice.dictate(false);
		dictBase = input.value.replace(/\s+$/, '');
		dictSaid = '';
		void cv.voice.dictate(true, (text) => {
			dictSaid = joinWords(dictSaid, text);
			setDraft(joinWords(dictBase, dictSaid));
		});
		input.focus({ preventScroll: true });
	}
	const talk = iconButton('audio-lines', s.voiceConversation, () => {
		void conv().voice.converse(true);
		voiceRow.focus({ preventScroll: true });
		// Its replies are read with the highlight: read-along's code comes now (usually already here).
		void readAlongReady(ctx).catch(() => {});
	}, 'c-send c-talk');
	talk.append(h('span', '', s.talk));
	talk.title = `${s.voiceConversation} · ${s.voicePermission}`;
	talk.setAttribute('aria-description', s.voicePermission);
	warmReadAlong(talk, hub);
	// The microphone's code is in the voice chunk: on its way before the tap.
	warmReadAlong(mic, hub);
	voiceRows.warm(mic);
	voiceRows.warm(talk);
	// Holding Enter must not activate Cancel after focus moves, or undo a mute.
	for (const control of [mic, talk, recordingRow, voiceRow]) {
		scope.on(control, 'keydown', (e: KeyboardEvent) => {
			if (e.key === 'Enter' && e.repeat) e.preventDefault();
		});
	}

	const conv = () => hub.current.peek();
	let c: Conversation = conv();
	let inner = new Scope();
	scope.add(() => inner.dispose());

	const grow = () => {
		input.style.height = 'auto';
		const height = input.scrollHeight;
		input.style.height = `${Math.min(height, MAX_HEIGHT)}px`;
		input.style.overflowY = height > MAX_HEIGHT ? 'auto' : 'hidden';
	};
	const draftText = signal(false);

	function setDraft(text: string, caret: 'start' | 'end' = 'end') {
		input.value = text;
		draftText.set(!!input.value.trim());
		grow();
		const at = caret === 'start' ? 0 : text.length;
		input.setSelectionRange(at, at);
	}

	// Paired is enough: written before the computer answers, a message waits in the queue.
	const canSend = () => c.indicator.peek() !== 'unpaired';
	const hasDraft = () => draftText.peek() || c.draftAttachments.peek().length > 0;

	function submit() {
		if (!hasDraft() || !canSend()) return;
		// An app about the person's project: which one comes first; what they wrote stays.
		if (c.needsProject.peek()) return openFolderPicker(ctx, c, options);
		if (c.voice.dictation.peek()) void c.voice.dictate(false);
		const text = input.value;
		setDraft('');
		c.recall.reset();
		void c.send(text);
		// On a touch screen the keyboard goes: it would cover the answer.
		if (touchDevice()) input.blur();
		else input.focus();
	}

	// ---- keys, paste, drop -------------------------------------------------------
	const firstLine = () => input.selectionStart === input.selectionEnd && !input.value.slice(0, input.selectionStart).includes('\n');
	const lastLine = () => input.selectionStart === input.selectionEnd && !input.value.slice(input.selectionEnd).includes('\n');
	const plain = (e: KeyboardEvent) => !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
	scope.on(input, 'keydown', (e: KeyboardEvent) => {
		// keyCode 229: some browsers end an IME composition with an Enter whose isComposing is false.
		if (e.isComposing || e.keyCode === 229) return;
		if (e.key === 'Enter' && !e.shiftKey && !e.altKey && (!touchDevice() || e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			submit();
		} else if (e.key === 'ArrowUp' && plain(e) && firstLine()) {
			const prev = c.recall.step(-1, input.value);
			if (prev !== null) {
				e.preventDefault();
				setDraft(prev, 'start');
			}
		} else if (e.key === 'ArrowDown' && plain(e) && lastLine()) {
			const next = c.recall.step(1, input.value);
			if (next !== null) {
				e.preventDefault();
				setDraft(next, 'end');
			}
		} else if (e.key === 'Escape') {
			const back = c.recall.escape();
			if (back !== null) {
				e.preventDefault();
				setDraft(back);
			}
		}
	});
	scope.on(input, 'input', () => {
		grow();
		draftText.set(!!input.value.trim());
		// Typing takes over from dictation.
		if (c.voice.dictation.peek()) void c.voice.dictate(false);
	});
	scope.on(input, 'paste', (e: ClipboardEvent) => {
		const files = [...(e.clipboardData?.files ?? [])];
		if (files.length) {
			e.preventDefault();
			void c.addFiles(files);
			return;
		}
		const text = e.clipboardData?.getData('text/plain') ?? '';
		if (text && c.addPastedText(text)) e.preventDefault();
	});
	const pick = (target: HTMLInputElement) => {
		if (target.files?.length) void c.addFiles([...target.files]);
		target.value = '';
		if (!touchDevice()) input.focus();
	};
	scope.on(picker, 'change', () => pick(picker));
	scope.on(camera, 'change', () => pick(camera));
	// Files dragged over the conversation (the app listens, ./app.ts): this box shows where they go.

	// ---- per conversation --------------------------------------------------------
	scope.effect(() => {
		const next = hub.current.get();
		if (next !== c) {
			if (opening.peek()?.cv === c) {
				c.voice.discard();
				opening.set(null);
			}
			drafts.set(c.key, input.value);
			c = next;
			setDraft(drafts.get(c.key) ?? '');
			openOptionsPanel()?.close();
		}
		inner.dispose();
		inner = new Scope();
		bind(inner, c);
	});

	function bind(sc: Scope, cv: Conversation) {
		// placeholder
		sc.effect(() => {
			const indicator = cv.indicator.get();
			const agent = cv.agentName.get() || cv.agent.get()?.name || s.yourAgent;
			const words = cv.voice.dictation.get()
				? s.dictating
				: indicator === 'unpaired' ? s.placeholderUnpaired : indicator === 'offline' ? s.placeholderOffline : (localized(ctx.app.chat?.placeholder, ctx.lang) ?? t(s.placeholder, { agent }));
			input.placeholder = words;
		});
		// dictation: what is being said shows at the end of the draft until it is final
		sc.effect(() => {
			const d = cv.voice.dictation.get();
			input.toggleAttribute('data-dictating', !!d);
			if (!d) return;
			if (d.phase === 'listening') setDraft(joinWords(joinWords(dictBase, dictSaid), d.partial));
			if (d.phase === 'error' && d.problem) ctx.toast(d.problem, 'error');
		});
		sc.add(() => void cv.voice.dictate(false));
		// attachments
		sc.effect(() => {
			const list = cv.draftAttachments.get();
			chips.replaceChildren(...list.map((a) => attachmentChip(a, cv)));
			chips.hidden = !list.length;
		});
		// queue: this page's, or the computer's (several browsers, the unreleased `terminals` patch). A row is made once per
		// entry and patched: the queue changes while the pointer is on "Send now" (rebuilt buttons lose clicks).
		const rows = new Map<number, { el: HTMLElement; words: HTMLElement; from: HTMLElement; now: HTMLElement }>();
		const note = h('div', 'c-queue-note');
		sc.add(() => rows.clear());
		sc.effect(() => {
			const list = cv.queued.get();
			queued.hidden = !list.length;
			const agent = cv.agentName.get() || cv.agent.get()?.name || s.yourAgent;
			const waitsForComputer = cv.status.get() !== 'online';
			const busy = cv.busy.get();
			const computer = hub.info.peek()?.name ?? hub.device.peek()?.label ?? s.yourComputer;
			const seen = new Set<number>();
			const nodes: HTMLElement[] = [];
			for (const q of list) {
				seen.add(q.id);
				let row = rows.get(q.id);
				if (!row) {
					const now = h('button', 'c-link c-queue-now', s.sendNow);
					now.type = 'button';
					now.title = s.sendNowHint;
					now.addEventListener('click', () => cv.sendNow(q.id));
					const words = h('span', 'c-queued-text');
					const from = h('span', 'c-queued-from');
					const el = h('div', 'c-queued', icon('clock', { size: 14 }), words, from, now, iconButton('x', s.unqueue, () => cv.unqueue(q.id), 'c-icon-btn c-tiny', 13));
					row = { el, words, from, now };
					rows.set(q.id, row);
				}
				const words = q.text || (q.recording ? t(s.queuedVoice, { time: clock(q.recording.seconds) }) : q.attachments.map((a) => a.name).join(', '));
				if (row.words.textContent !== words) row.words.textContent = words;
				const from = q.from ? t(s.queuedFrom, { device: q.from }) : '';
				if (row.from.textContent !== from) row.from.textContent = from;
				row.from.hidden = !from;
				// Nothing to interrupt while the conversation is still connecting or starting.
				row.now.hidden = !busy && !q.remote;
				nodes.push(row.el);
			}
			for (const [id, row] of rows) if (!seen.has(id)) (row.el.remove(), rows.delete(id));
			const words = waitsForComputer
				? t(s.queuedOffline, { computer })
				: list.some((q) => q.remote)
					? t(s.queuedShared, { computer })
					: busy
						? t(s.queuedNote, { agent })
						: t(s.queuedStarting, { agent });
			if (note.textContent !== words) note.textContent = words;
			if (list.length) placeInOrder(queued, [...nodes, note]);
			else queued.replaceChildren();
		});
		// how full the agent's context is: nothing below chat.context.warnAt, then a quiet
		// line with one action (tidy up where the agent can compact, else a fresh conversation)
		sc.effect(() => renderMeter(cv));
		// the options button: shown when there is something to choose; a badge when the agent acts without asking
		sc.effect(() => {
			const online = cv.status.get() === 'online';
			options.hidden = !optionRows(ctx, cv).length;
			const free = actsWithoutAsking(ctx, cv);
			optionsBadge.hidden = !free;
			const words = free ? `${s.conversationOptions} · ${t(s.permissionsNoAsk, { mode: free })}` : s.conversationOptions;
			options.title = words;
			options.setAttribute('aria-label', words);
			options.toggleAttribute('data-free', !!free);
			more.disabled = !online;
			attach.disabled = !online;
		});
		// send / stop / mic / voice
		sc.effect(() => {
			const busy = cv.busy.get();
			const online = cv.status.get() === 'online';
			const paired = cv.indicator.get() !== 'unpaired';
			const draft = draftText.get() || cv.draftAttachments.get().length > 0;
			if (draft && busy) {
				const label = t(s.sendQueued, { agent: cv.agentName.get() || s.theAgent });
				queue.setAttribute('aria-label', label);
				queue.title = label;
			}
			send.disabled = queue.disabled = !paired;
			mic.disabled = talk.disabled = memo.disabled = !online;
			const dictating = cv.voice.dictation.get();
			const canDictate = cv.voice.canDictate.get();
			memo.hidden = !canDictate;
			const micLabel = dictating ? s.dictateStop : canDictate ? s.dictate : s.record;
			if (mic.title !== micLabel) (mic.title = micLabel), mic.setAttribute('aria-label', micLabel);
			mic.toggleAttribute('data-on', !!dictating);
			mic.setAttribute('aria-pressed', String(!!dictating));
			// Dictating: its stop stays beside Send (the words already make a draft).
			setChildren(actions, dictating ? (draft ? [mic, busy ? queue : send] : [mic]) : busy ? (draft ? [stop, queue] : [stop]) : draft ? [send] : [mic, talk]);
		});
		// a voice message being recorded, and a voice conversation: their rows are
		// built once when they start and only patched while they run. The engine
		// publishes many times a second; a row rebuilt per update would replace
		// its buttons between a press and its release, so no click would land.
		let recording: RecordingRow | null = null;
		let talking: VoiceBar | null = null;
		// A draft or ongoing reply replaces both voice buttons with send/stop.
		const restoreFocus = (button: HTMLButtonElement) => {
			(button.isConnected && !button.disabled ? button : input).focus({ preventScroll: true });
		};
		const hangUp = () => {
			void cv.voice.converse(false);
			restoreFocus(talk);
		};
		const rowsCtx: VoiceRowsCtx = { s, lang: ctx.lang, hub, recordingRow, voiceRow, input, setDraft, hangUp };
		// The browser can leave a microphone request pending indefinitely.
		// Keep an exit available even while the voice UI chunk is loading.
		const cancel = iconButton('x', s.cancel, (e) => {
			if (cv.voice.conversing.peek()) hangUp();
			else {
				opening.set(null);
				cv.voice.discard();
				if (!e.detail) restoreFocus(mic);
			}
		}, 'c-round c-rec-discard');
		cancel.setAttribute('aria-keyshortcuts', 'Escape');
		// Only while the call's own controls have focus. GenUI fields keep their keys.
		sc.on(voiceRow, 'keydown', (e: KeyboardEvent) => {
			if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.repeat) return;
			if (e.key === 'Escape') hangUp();
			else if (e.key.toLowerCase() === 'm') cv.voice.toggleMute();
			else return;
			e.preventDefault();
			e.stopPropagation();
		});
		sc.on(recordingRow, 'keydown', (e: KeyboardEvent) => {
			if (e.key !== 'Escape' || e.isComposing) return;
			e.preventDefault();
			cancel.click();
		});
		const pending = h('span', 'c-rec-opening', s.openingMic);
		pending.setAttribute('role', 'status');
		// Observe the import once per composer, even while the level meter is ticking.
		const controls = signal(voiceRows.now());
		let loading = false;
		function loadRows() {
			if (loading) return;
			loading = true;
			voiceRows.load().then(rows => {
				if (!sc.disposed) controls.set(rows);
			}, () => {
				loading = false;
				if (sc.disposed || !pending.isConnected) return;
				// Never leave an unseen microphone running behind a failed control bar.
				cancel.click();
				ctx.toast(s.lazyFailed, 'error');
			});
		}
		sc.add(() => {
			talking?.dispose();
			recording = talking = null;
			recordingRow.replaceChildren();
			voiceRow.replaceChildren();
		});
		sc.effect(() => {
			const rec = cv.voice.message.get();
			const conversing = cv.voice.conversing.get();
			const waiting = opening.get()?.cv === cv;
			setHidden(recordingRow, !rec && !waiting);
			setHidden(input, !!rec || waiting || conversing);
			setHidden(bar, !!rec || waiting || conversing);
			if (!rec && !waiting) {
				recording = null;
				if (recordingRow.firstChild) recordingRow.replaceChildren();
				return;
			}
			const rows = controls.get();
			if (!rows || !rec) {
				cancel.setAttribute('aria-label', cancel.title = s.cancel);
				setChildren(recordingRow, [cancel, pending]);
				if (!rows) loadRows();
				return;
			}
			if (!recording) {
				// Keep Cancel mounted through permission, capture and conversion.
				pending.remove();
				if (!cancel.parentNode) recordingRow.append(cancel);
				recording = rows.recordingRowFor(rowsCtx, cv, cancel);
			}
			recording.update(rec);
		});
		sc.effect(() => {
			const on = cv.voice.conversing.get();
			setHidden(voiceRow, !on);
			if (!on) {
				talking?.dispose();
				talking = null;
				if (voiceRow.firstChild) voiceRow.replaceChildren();
				return;
			}
			const rows = controls.get();
			if (!rows) {
				setChildren(voiceRow, [cancel, pending]);
				return loadRows();
			}
			talking ??= rows.voiceBarFor(rowsCtx, cv);
			talking.update();
		});
	}

	function renderMeter(cv: Conversation) {
		const usage = cv.usage.get();
		const level = usageLevel(usage, cv.contextPolicy);
		const busy = cv.busy.get() || cv.tidying.get() || !!cv.waitingItem.get();
		const canTidy = cv.canTidy.get();
		meter.hidden = level === 'none';
		if (!usage || level === 'none') return meter.replaceChildren();
		const percent = `${Math.round(usage.fraction * 100)} %`;
		const strong = level === 'strong';
		const words = usage.estimated ? t(strong ? s.contextEstimateFull : s.contextEstimate, { percent }) : t(strong ? s.contextFull : s.contextLong, { percent });
		const fill = h('div', 'c-meter-fill');
		fill.style.width = `${Math.round(usage.fraction * 100)}%`;
		const bar = h('div', 'c-meter-bar', fill);
		bar.setAttribute('role', 'meter');
		bar.setAttribute('aria-valuemin', '0');
		bar.setAttribute('aria-valuemax', '100');
		bar.setAttribute('aria-valuenow', String(Math.round(usage.fraction * 100)));
		bar.setAttribute('aria-label', words);
		const act = h('button', 'c-link c-meter-act', canTidy ? s.tidyUp : s.continueFresh);
		act.type = 'button';
		act.title = canTidy ? s.tidyUpHint : s.continueFreshHint;
		act.disabled = busy;
		act.addEventListener('click', () => void (canTidy ? cv.tidy() : cv.continueFresh()));
		meter.dataset.level = level;
		meter.replaceChildren(bar, h('span', 'c-meter-text', words), act);
	}

	function attachmentChip(a: Attachment, cv: Conversation): HTMLElement {
		const wrap = h('div', 'c-att');
		wrap.title = `${a.name} · ${formatSize(a.size)}`;
		const kind = a.pasted ? t(s.pastedText, { n: lineCount(a.text ?? '') }) : `${a.kind === 'image' ? s.kindImage : a.kind === 'text' ? s.kindText : s.kindFile} · ${formatSize(a.size)}`;
		if (a.kind === 'image' && a.dataUrl) {
			const thumb = h('button', 'c-att-thumb');
			thumb.type = 'button';
			thumb.setAttribute('aria-label', t(s.viewImage, { name: a.name }));
			const img = h('img');
			img.src = a.dataUrl;
			img.alt = '';
			thumb.append(img);
			thumb.addEventListener('click', () => ctx.openImage(a.dataUrl!, a.name, thumb));
			ctx.warm(thumb, 'viewer');
			wrap.append(thumb, h('span', 'c-att-meta', h('span', 'c-att-name', a.name), h('span', 'c-att-kind', kind)));
		} else {
			const pKind = attachmentPreviewKind(a.mime, a.name, a.kind === 'text' || a.pasted);
			const officeKind = officeDocumentKind(a.mime, a.name);
			const badgeLabel = attachmentBadgeLabel(a.mime, a.name, a.kind === 'text' || a.pasted);
			const iconEl =
				pKind === 'pdf' || officeKind !== null
					? h('span', 'c-att-icon c-att-badge', badgeLabel)
					: h('span', 'c-att-icon', icon(a.pasted ? 'clipboard' : 'file-text', { size: 16 }));
			iconEl.dataset.kind = officeKind ?? pKind;
			const open = h(
				'button',
				'c-att-open',
				iconEl,
				h('span', 'c-att-meta', h('span', 'c-att-name', a.name), h('span', 'c-att-kind', kind)),
			);
			open.type = 'button';
			open.setAttribute('aria-label', t(s.viewAttachment, { name: a.name }));
			open.addEventListener('click', () =>
				ctx.openAttachment(
					{
						name: a.name,
						mime: a.mime,
						size: a.size,
						...(a.text !== undefined ? { text: a.text } : {}),
						...(a.blobUrl ? { url: a.blobUrl } : {}),
						...(a.base64 ? { base64: a.base64 } : {}),
					},
					open,
				),
			);
			ctx.warm(open, 'viewer');
			wrap.append(open);
		}
		wrap.append(iconButton('x', t(s.removeAttachment, { name: a.name }), () => cv.removeAttachment(a.id), 'c-att-x', 12));
		// An image or a text file to another device through its camera (a Lumen Code).
		const bytes = () => (a.kind === 'image' && a.dataUrl ? dataUrlBytes(a.dataUrl) : typeof a.text === 'string' ? new TextEncoder().encode(a.text) : null);
		if ((a.kind === 'image' && a.dataUrl) || (typeof a.text === 'string' && !a.pasted)) {
			const code = iconButton('qr-code', `${s.showAsCode}: ${a.name}`, () => showAsCode(ctx, code, () => {
				const data = bytes();
				return data ? { name: a.name, bytes: data } : null;
			}), 'c-att-code', 12);
			code.title = s.showAsCodeHint;
			warmShowAsCode(code);
			wrap.append(code);
			wrap.toggleAttribute('data-code', true);
		}
		return wrap;
	}

	return {
		el,
		input,
		fill(text: string) {
			setDraft(text);
			input.focus();
		},
		focus: () => input.focus(),
		dropping(on: boolean) {
			drop.hidden = !on;
		},
		dispose: () => scope.dispose(),
	};
}

/** Puts `nodes` in `parent` only when they are not there already (a button moved out and back loses a press). */
function setChildren(parent: HTMLElement, nodes: HTMLElement[]) {
	if (parent.children.length === nodes.length && nodes.every((n, i) => parent.children[i] === n)) return;
	parent.replaceChildren(...nodes);
}

/** Sets `hidden` only when it changes (effects re-run many times a second while recording). */
export function setHidden(el: HTMLElement, hidden: boolean) {
	if (el.hidden !== hidden) el.hidden = hidden;
}
