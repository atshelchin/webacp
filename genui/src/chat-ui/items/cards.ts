// Cards: a text file the person opened (preview of 14 lines, Show all, Show as
// a code, Copy) and the "update webacp" card (the commands, each with Copy, and
// the done state once the computer has the newer version).
import { SELF_UPDATE } from '../../chat/conversation.ts';
import { formatSize } from '../../chat/index.ts';
import { MAX_ASSEMBLED } from '../../chat/file-open.ts';
import type { FileItem, TransferItem, UpdateItem } from '../../chat/types.ts';
import { atLeast } from '../../chat/util.ts';
import { t } from '../../i18n/i18n.ts';
import '../../i18n/i18n-more.ts';
import { Scope, copyButton, h, icon, iconButton } from '../dom.ts';
import { showAsCode, warmShowAsCode } from '../surfaces.ts';
import type { ItemFactory } from './types.ts';

const PREVIEW_LINES = 14;
/** Lines shown before the one a link named. */
const LEAD_LINES = 6;

export const fileView: ItemFactory<FileItem> = (item, _place, ctx) => {
	const { s } = ctx;
	const el = h('div', 'c-item c-file-card');
	let open = false;
	// The file to another device through its camera (a Lumen Code).
	const code = iconButton('qr-code', s.showAsCode, () => showAsCode(ctx, code, () => ({ name: item.name, bytes: new TextEncoder().encode(item.text) })), 'c-icon-btn c-small c-show-code');
	code.title = s.showAsCodeHint;
	warmShowAsCode(code);
	const paint = () => {
		const lines = item.text.split('\n');
		const line = item.line && item.line <= lines.length ? item.line - 1 : -1;
		const from = open ? 0 : Math.max(0, Math.min(line - LEAD_LINES, lines.length - PREVIEW_LINES));
		const part = lines.slice(from, open ? undefined : from + PREVIEW_LINES);
		const at = line - from;
		const pre = h('pre', 'c-pre c-scroll', ...(line < 0 ? [part.join('\n')] : [part.slice(0, at).map((l) => `${l}\n`).join(''), h('mark', 'c-file-line', part[at] || ' '), part.slice(at + 1).map((l) => `\n${l}`).join('')]));
		const head = h(
			'div',
			'c-card-head',
			icon('file-text', { size: 15 }),
			h('span', 'c-file-name', line < 0 ? item.name : `${item.name}:${line + 1}`),
			h('span', 'c-file-meta', `${item.mime} · ${formatSize(item.size)}`),
		);
		head.querySelector('.c-file-name')!.setAttribute('title', item.name);
		if (lines.length > PREVIEW_LINES) {
			const more = h('button', 'c-link', open ? s.fileCollapse : t(s.fileShowAll, { n: lines.length }));
			more.type = 'button';
			more.setAttribute('aria-expanded', String(open));
			more.addEventListener('click', () => ((open = !open), paint()));
			head.append(more);
		}
		head.append(code, copyButton(() => item.text, { copy: s.copy, copied: s.copied }));
		el.replaceChildren(head, pre);
	};
	paint();
	return { el, update: (n) => n !== item && ((item = n), paint()), dispose() {} };
};

/** A file read from the computer in parts (chat/file-open.ts): progress and Cancel while it reads,
 * then a player for audio and video (with Save) or "saved"; or why it stopped. Built once; an
 * update (every part read) only patches the bar and the line. */
export const transferView: ItemFactory<TransferItem> = (item, _place, ctx, c) => {
	const { s } = ctx;
	const el = h('div', 'c-item c-file-card c-transfer');
	const name = h('span', 'c-file-name', item.name);
	name.setAttribute('title', item.name);
	const save = h('a', 'c-chip-btn c-transfer-save', s.transferSave) as HTMLAnchorElement;
	save.download = item.name;
	save.hidden = true;
	const cancel = h('button', 'c-chip-btn c-transfer-cancel', s.transferCancel) as HTMLButtonElement;
	cancel.type = 'button';
	cancel.addEventListener('click', () => c.cancelTransfer(item.id));
	const head = h('div', 'c-card-head', icon(item.mime.startsWith('video/') ? 'video' : 'file', { size: 15 }), name, h('span', 'c-file-meta', `${item.mime} · ${formatSize(item.size)}`), save, cancel);
	const bar = h('progress', 'c-transfer-bar') as HTMLProgressElement;
	bar.max = Math.max(1, item.size);
	bar.setAttribute('aria-label', item.name);
	const line = h('p', 'c-transfer-line');
	line.setAttribute('role', 'status');
	el.append(head, bar, line);
	let player: HTMLMediaElement | null = null;
	const paint = () => {
		const reading = item.state === 'reading';
		el.dataset.state = item.state;
		bar.hidden = !reading;
		bar.value = item.read;
		cancel.hidden = !reading;
		line.textContent = reading
			? t(s.transferReading, { read: formatSize(item.read), size: formatSize(item.size) })
			: item.state === 'cancelled'
				? s.transferCancelled
				: item.state === 'failed'
					? (item.error ?? '')
					: item.state === 'large'
						? t(s.transferLarge, { size: formatSize(item.size), limit: formatSize(MAX_ASSEMBLED) })
						: item.url
							? ''
							: s.transferSaved;
		line.hidden = !line.textContent;
		if (item.url && !player) {
			const video = item.mime.startsWith('video/');
			player = h(video ? 'video' : 'audio', 'c-transfer-media') as HTMLMediaElement;
			player.controls = true;
			player.preload = 'metadata';
			if (video) (player as HTMLVideoElement).playsInline = true;
			player.src = item.url;
			el.append(player);
			save.href = item.url;
			save.hidden = false;
		}
	};
	paint();
	return { el, update: (n) => n !== item && ((item = n), paint()), dispose() {} };
};

/** A computer whose webacp cannot update itself: the two commands, then, once the page sees
 * the newer version (it notices on its own), a quiet line that it is done. */
export const updateView: ItemFactory<UpdateItem> = (item, _place, ctx) => {
	const { s, hub } = ctx;
	const scope = new Scope();
	const el = h('div', 'c-item c-update-card');
	const headText = h('span', 'c-update-why');
	const head = h('div', 'c-card-head', icon('laptop', { size: 16 }), headText);
	const cmd = (label: string, value: () => string) => {
		const code = h('code', 'c-cmd-text');
		const row = h('div', 'c-cmd', h('span', 'c-cmd-label', label), h('div', 'c-cmd-row', code, copyButton(value, { copy: s.copy, copied: s.copied }, true, 'c-chip-btn')));
		return { row, code };
	};
	const unix = cmd(s.updateUnix, () => item.commands.unix);
	const windows = cmd(s.updateWindows, () => item.commands.windows);
	const lead = h('p', 'c-card-text', s.updateRunOnce);
	const foot = h('p', 'c-update-foot', s.updateNotices);
	const steps = h('div', 'c-update-steps', lead, unix.row, windows.row, foot);
	el.append(head, steps);
	scope.effect(() => {
		const info = hub.info.get();
		// Updated on that computer: from 0.1.2 on webacp keeps itself current.
		const done = !!info && info.name === item.device && atLeast(info.version, SELF_UPDATE);
		el.toggleAttribute('data-done', done);
		steps.hidden = done;
		head.firstChild!.replaceWith(icon(done ? 'circle-check' : 'laptop', { size: 16 }));
		headText.textContent = done ? t(s.updateDone, { device: item.device, version: info!.version }) : t(s.updateNeed, { why: item.why, device: item.device, version: item.version });
		el.setAttribute('role', done ? 'status' : 'group');
		unix.code.textContent = item.commands.unix;
		windows.code.textContent = item.commands.windows;
	});
	return {
		el,
		update(n) {
			if (n === item) return;
			item = n;
			// The effect reads `item` when the device info changes; a new item object repaints now.
			headText.textContent = t(s.updateNeed, { why: item.why, device: item.device, version: item.version });
			unix.code.textContent = item.commands.unix;
			windows.code.textContent = item.commands.windows;
		},
		dispose: () => scope.dispose(),
	};
};
