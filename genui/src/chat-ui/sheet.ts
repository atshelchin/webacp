// Phones: the composer's "+" attaches, nothing else: a short bottom sheet with
// one row of tiles (files, camera, and scanning a code where the browser can).
// The conversation's options are behind the options button, as on wide screens
// (options.ts).
import { openScanner, scannerAvailable } from '../scan/scan.ts';
import type { Ctx } from './context.ts';
import { h, icon } from './dom.ts';
import { dragToClose } from './sheet-drag.ts';

export function openSheet(ctx: Ctx, anchor: HTMLElement, actions: { files(): void; camera(): void; voice?(): void }): void {
	const { s } = ctx;
	const d = h('dialog', 'c-sheet c-attach-sheet');
	d.setAttribute('aria-label', s.attach);
	const close = () => d.open && d.close();
	d.addEventListener('close', () => {
		d.remove();
		if (anchor.isConnected) anchor.focus();
	});
	d.addEventListener('click', (e) => e.target === d && close());
	const tile = (name: Parameters<typeof icon>[0], label: string, run: () => void) => {
		const b = h('button', 'c-tile', icon(name, { size: 22 }), h('span', '', label));
		b.type = 'button';
		b.addEventListener('click', () => (close(), run()));
		return b;
	};
	const tiles = h('div', 'c-tiles', tile('paperclip', s.files, actions.files), tile('camera', s.camera, actions.camera));
	if (actions.voice) tiles.append(tile('audio-waveform', s.voiceMessageShort, actions.voice));
	if (scannerAvailable()) tiles.append(tile('scan-line', s.scanQr, () => void scan()));
	const grabber = h('button', 'c-grabber');
	grabber.type = 'button';
	grabber.setAttribute('aria-label', s.close);
	grabber.addEventListener('click', close);
	dragToClose(d, grabber, close);
	d.append(grabber, tiles);
	document.body.append(d);
	d.showModal();

	/** A scanned invitation pairs; any other code's text goes into the message. */
	async function scan() {
		const r = await openScanner({ kinds: ['qr'], title: s.scanQr });
		if (r?.kind !== 'qr' || ctx.hub.join(r.text)) return;
		ctx.fill(r.text);
	}
}
