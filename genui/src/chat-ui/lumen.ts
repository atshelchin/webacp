// "Show as a code": a file of the conversation (an image, a text file, a draft
// attachment) played as a Lumen Code, for another device to receive through its
// camera with no network. The same sender and safeguards as the `lumencode`
// component (src/components/codes.ts): nothing moves before Start, a
// photosensitivity warning (stronger with prefers-reduced-motion), full screen,
// pause / stop; it stops when hidden and is destroyed when the dialog closes.
import { formatSize } from '../chat/index.ts';
import { lumenControls } from '../components/lumen-controls.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { gButton, h, icon, modal } from './dom.ts';
import '../i18n/i18n-more.ts';

export { dataUrlBytes, imageName } from './data-url.ts';

/** Larger files take minutes to receive this way: they are refused with a clear message. */
export const LUMEN_CHAT_MAX = 1024 * 1024;

export function openLumenDialog(ctx: Ctx, file: { name: string; bytes: Uint8Array }): void {
	const { s } = ctx;
	let destroy: (() => void) | undefined;
	const m = modal(s.lumenDialogTitle, { size: 'md', closeLabel: s.close, cls: 'c-lumen-dialog', onClose: () => destroy?.() });
	if (file.bytes.length > LUMEN_CHAT_MAX) {
		const ok = gButton(s.close, 'secondary', () => m.close());
		const note = h('p', 'c-dialog-text c-lumen-big', icon('circle-alert', { size: 16 }), h('span', '', t(s.lumenTooBig, { name: file.name, size: formatSize(file.bytes.length), max: formatSize(LUMEN_CHAT_MAX) })));
		note.setAttribute('role', 'alert');
		m.body.append(note, h('div', 'c-dialog-actions', ok));
		m.show();
		ok.focus();
		return;
	}

	const figure = h('figure', 'g-lumen c-lumen');
	const controls = lumenControls(figure, s, formatSize, 'dialog');
	destroy = controls.destroy;
	m.body.append(h('p', 'c-dialog-text c-lumen-lead', s.lumenDialogLead), figure);
	void controls.load(file.bytes, file.name);
	m.show();
	m.heading.tabIndex = -1;
	m.heading.focus();
}
