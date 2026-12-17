// The person's message: attachments (image thumbnails, pasted-text cards, file
// chips), a voice message (./voice.ts), and the text in a right-aligned bubble.
import { loadOnce } from '../../load-once.ts';
import {
	attachmentBadgeLabel,
	attachmentPreviewKind,
	formatSize,
	isExtractableDocument,
	lineCount,
	officeDocumentKind,
} from '../../chat/index.ts';
import type { UserItem } from '../../chat/types.ts';
import { t } from '../../i18n/i18n.ts';
import { copyButton, copyText, h, icon, iconButton, onLongPress, openMenuAt } from '../dom.ts';
import type { ItemFactory } from './types.ts';
import type { VoiceBubble } from './voice.ts';

const loadVoice = loadOnce(() => import('./voice.ts'));

/** The voice row (./voice.ts, a chunk): an empty row of the same shape until its code comes. */
function voiceBubble(a: NonNullable<UserItem['audio']>, s: Parameters<typeof import('./voice.ts').voiceBubble>[1]): VoiceBubble {
	const voiceModule = loadVoice.now();
	if (voiceModule) return voiceModule.voiceBubble(a, s);
	const shell = h('div', 'c-voice');
	let real: VoiceBubble | null = null;
	let gone = false;
	loadVoice().then(
		(m) => {
			if (gone) return;
			real = m.voiceBubble(a, s);
			shell.replaceWith(real.el);
		},
		() => {},
	);
	return {
		get el() {
			return real?.el ?? shell;
		},
		dispose() {
			gone = true;
			real?.dispose();
		},
	};
}

export const userView: ItemFactory<UserItem> = (item, _place, ctx) => {
	const { s } = ctx;
	const el = h('div', 'c-item c-user');
	let shown: UserItem | null = null;
	let voice: { url: string; view: VoiceBubble } | null = null;

	function render(next: UserItem) {
		shown = next;
		const parts: HTMLElement[] = [];
		if (next.attachments?.length) {
			const row = h('div', 'c-attached');
			for (const a of next.attachments) {
				if (a.src) {
					const b = h('button', 'c-thumb');
					b.type = 'button';
					b.setAttribute('aria-label', t(s.viewImage, { name: a.name }));
					const img = h('img');
					img.src = a.src;
					img.alt = a.name;
					img.decoding = 'async';
					b.append(img);
					b.addEventListener('click', () => ctx.openImage(a.src!, a.name, b));
					ctx.warm(b, 'viewer');
					row.append(b);
				} else if (a.pasted !== undefined) {
					const d = h('details', 'c-pasted');
					d.append(
						h('summary', '', icon('clipboard', { size: 15 }), h('span', 'c-pasted-name', a.name), h('small', 'c-pasted-meta', t(s.pastedText, { n: lineCount(a.pasted) }))),
						h('pre', 'c-pre', a.pasted),
					);
					row.append(d);
				} else {
					const pKind = attachmentPreviewKind(a.mime ?? '', a.name, a.kind === 'text' || a.text !== undefined);
					const officeKind = officeDocumentKind(a.mime ?? '', a.name);
					const badgeLabel = attachmentBadgeLabel(a.mime ?? '', a.name, a.kind === 'text' || a.text !== undefined);
					const badge =
						pKind === 'pdf' || officeKind !== null
							? h('span', 'c-file-badge', badgeLabel)
							: h('span', 'c-file-badge', icon('file-text', { size: 14 }));
					badge.dataset.kind = officeKind ?? pKind;
					const meta = h('span', 'c-file-meta', h('span', 'c-file-name', a.name), ...(a.size ? [h('small', 'c-file-size', formatSize(a.size))] : []));
					const chip = h('button', 'c-file-chip c-file-btn', badge, meta);
					chip.type = 'button';
					chip.setAttribute('aria-label', t(s.viewAttachment, { name: a.name }));
					chip.addEventListener('click', () => {
						if (a.url || a.text !== undefined || a.data || !a.path || isExtractableDocument(a.mime ?? '', a.name)) {
							ctx.openAttachment({ ...a, ...(a.data ? { base64: a.data } : {}) }, chip);
						} else {
							ctx.hub.current.peek()?.openFile(a.path);
						}
					});
					ctx.warm(chip, 'viewer');
					row.append(chip);
				}
			}
			parts.push(row);
		}
		// The play button stays the same node across updates (a click in progress is never lost).
		if (next.audio) {
			if (voice?.url !== next.audio.url) {
				voice?.view.dispose();
				voice = { url: next.audio.url, view: voiceBubble(next.audio, s) };
			}
			parts.push(voice.view.el);
		}
		if (next.text) {
			const bubble = h('div', 'c-bubble', next.text);
			parts.push(bubble);
			// On hover (or focus): copy it, or put it back in the message box to change and send again.
			// A phone has no hover: a long press on the bubble opens the same two.
			const text = next.text;
			onLongPress(bubble, () =>
				openMenuAt(
					bubble,
					[
						{
							label: s.copyMessage,
							icon: 'copy',
							run: () => void copyText(text).then((ok) => ok && ctx.toast(s.copied)),
						},
						{ label: s.editMessage, icon: 'pencil', run: () => ctx.fill(text) },
					],
					{ align: 'end', label: s.copyMessage },
				),
			);
			const edit = iconButton('pencil', s.editMessage, () => ctx.fill(text), 'c-icon-btn c-small', 15);
			parts.push(h('div', 'c-msg-actions c-user-actions', copyButton(() => text, { copy: s.copyMessage, copied: s.copied }), edit));
		}
		else if (next.audio) parts.push(h('div', 'c-bubble c-bubble-pending', next.heard ? s.voiceToAgent : s.voiceTranscribing));
		if (next.segments?.some((x) => !x.main)) parts.push(h('div', 'c-user-note', s.otherVoices));
		// Sent from another browser on the same agent: a quiet "from iPhone".
		if (next.from) parts.push(h('div', 'c-from', t(s.fromDevice, { device: next.from })));
		el.replaceChildren(...parts);
	}
	render(item);

	return {
		el,
		update(next) {
			if (next === shown) return;
			// Only the voice transcript changes after sending: keep the audio row playing.
			if (shown && next.audio && shown.audio?.url === next.audio.url && next.attachments === shown.attachments) {
				const bubble = el.querySelector('.c-bubble');
				if (bubble && next.text) {
					bubble.className = 'c-bubble';
					bubble.textContent = next.text;
					shown = next;
					if (next.segments?.some((x) => !x.main) && !el.querySelector('.c-user-note')) el.append(h('div', 'c-user-note', s.otherVoices));
					return;
				}
			}
			render(next);
		},
		dispose() {
			voice?.view.dispose();
			voice = null;
		},
	};
};
