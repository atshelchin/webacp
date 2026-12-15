// The person's message: attachments (image thumbnails, pasted-text cards, file
// chips), a voice message (./voice.ts), and the text in a right-aligned bubble.
import { lineCount } from '../../chat/index.ts';
import type { UserItem } from '../../chat/types.ts';
import { t } from '../../i18n/i18n.ts';
import { h, icon } from '../dom.ts';
import type { ItemFactory } from './types.ts';
import type { VoiceBubble } from './voice.ts';

type VoiceModule = typeof import('./voice.ts');
let voiceModule: VoiceModule | null = null;
let voiceLoading: Promise<VoiceModule> | null = null;

/** The voice row (./voice.ts, a chunk): an empty row of the same shape until its code comes. */
function voiceBubble(a: NonNullable<UserItem['audio']>, s: Parameters<VoiceModule['voiceBubble']>[1]): VoiceBubble {
	if (voiceModule) return voiceModule.voiceBubble(a, s);
	const shell = h('div', 'c-voice');
	let real: VoiceBubble | null = null;
	let gone = false;
	voiceLoading ??= import('./voice.ts').then(
		(m) => (voiceModule = m),
		(e) => {
			voiceLoading = null;
			throw e;
		},
	);
	voiceLoading.then(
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
				} else row.append(h('span', 'c-file-chip', icon('file-text', { size: 14 }), h('span', '', a.name)));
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
		if (next.text) parts.push(h('div', 'c-bubble', next.text));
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
