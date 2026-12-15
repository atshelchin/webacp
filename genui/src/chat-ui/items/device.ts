// A device card: the agent's tool waits for the person (a photo, files to
// choose, a link to open, a code to scan). Answered through `answerDevice`;
// once it has an outcome it is one quiet line (sent, declined, cancelled).
// Camera: an explanation, then "Turn on the camera", then the live preview with
// Take photo / Cancel. The camera stream is stopped whatever happens: a photo,
// Cancel, an outcome from elsewhere (the agent cancelled), or the card leaving.
// The waiting card is built once; nothing in it is rebuilt while it waits.
import { formatSize } from '../../chat/index.ts';
import { chatStrings } from '../../chat/strings.ts';
import type { DeviceItem } from '../../chat/types.ts';
import type { IconName } from '../../icons/icons.ts';
import { t } from '../../i18n/i18n.ts';
import { Scope, gButton, h, icon } from '../dom.ts';
import type { ItemFactory } from './types.ts';

const ICONS: Record<DeviceItem['request']['action'], IconName> = { camera: 'camera', files: 'paperclip', open_url: 'external-link', scan: 'scan-line' };

export const deviceView: ItemFactory<DeviceItem> = (item, _place, ctx, c) => {
	const { s } = ctx;
	const engine = chatStrings(ctx.lang);
	const el = h('div', 'c-item c-device');
	el.dataset.action = item.request.action;
	let scope = new Scope();
	let shown: DeviceItem | null = null;
	let stream: MediaStream | null = null;
	const stopStream = () => {
		for (const track of stream?.getTracks() ?? []) track.stop();
		stream = null;
	};
	const decline = () => {
		stopStream();
		void c.answerDevice(item.id, { decline: true });
	};
	const button = (label: string, variant: 'primary' | 'secondary' | 'ghost', run: () => void) => gButton(label, variant, run);

	function done(outcome: string) {
		stopStream();
		const r = item.request;
		const declined = [engine.declined, engine.cancelled, engine.cancelledByAgent, engine.expired, engine.scanClosed].some((x) => outcome === x || outcome.startsWith(`${x}:`));
		el.dataset.state = 'done';
		el.dataset.tone = declined ? 'no' : 'ok';
		const line = h('div', 'c-device-done', icon(ICONS[r.action], { size: 15 }), h('span', 'c-device-outcome', outcome));
		if (r.action === 'open_url') {
			const where = h('span', 'c-device-host', hostOf(r.url));
			where.title = r.url;
			line.append(where);
		}
		line.setAttribute('role', 'status');
		el.replaceChildren(line);
	}

	function waiting() {
		const r = item.request;
		const mine = scope;
		el.dataset.state = 'waiting';
		const agent = ctx.agentName(c);
		const head = (key: string) => h('div', 'c-card-head', icon(ICONS[r.action], { size: 16 }), h('span', '', t(key, { agent })));
		const about = (words: string) => h('p', 'c-card-text', words);
		const actions = h('div', 'c-card-actions');
		if (r.action === 'open_url') {
			const url = h('code', 'c-device-url', r.url);
			actions.append(button(s.openNewTab, 'primary', () => void c.answerDevice(item.id, { open: true })), button(s.dontOpen, 'secondary', decline));
			el.replaceChildren(head(s.deviceOpen), url, about(s.deviceLinkAbout), actions);
		} else if (r.action === 'files') {
			const input = h('input', 'c-hidden-input');
			input.type = 'file';
			input.hidden = true;
			input.multiple = !!r.multiple;
			if (r.accept) input.accept = r.accept;
			const list = h('ul', 'c-device-files');
			const none = h('p', 'c-device-none', s.filesNone);
			const send = button(s.sendToAgent, 'primary', () => {
				if (!input.files?.length) return;
				send.disabled = choose.disabled = true;
				void c.answerDevice(item.id, { files: input.files });
			});
			send.disabled = true;
			const choose = button(r.multiple ? s.chooseFilesMore : s.chooseFileOne, 'secondary', () => input.click());
			input.addEventListener('change', () => {
				const files = [...(input.files ?? [])];
				list.replaceChildren(...files.map((f) => h('li', '', icon(f.type.startsWith('image/') ? 'image' : 'file-text', { size: 14 }), h('span', 'c-device-file', f.name), h('span', 'c-device-size', formatSize(f.size)))));
				list.hidden = !files.length;
				none.hidden = !!files.length;
				send.disabled = !files.length;
				if (files.length) send.focus();
			});
			list.hidden = true;
			const accept = r.accept ? h('p', 'c-device-accept', t(s.filesAccept, { types: r.accept.split(',').map((x) => x.trim()).filter(Boolean).join(', ') })) : null;
			actions.append(choose, send, button(s.notNow, 'ghost', decline), input);
			el.replaceChildren(head(s.deviceFiles), about(s.deviceFilesAbout), list, none, ...(accept ? [accept] : []), actions);
		} else if (r.action === 'scan') {
			actions.append(button(s.openScanner, 'primary', () => void c.answerDevice(item.id, { scan: true })), button(s.notNow, 'secondary', decline));
			el.replaceChildren(head(s.deviceScan), about(s.deviceScanAbout), actions);
		} else {
			const video = h('video', 'c-device-video');
			video.muted = true;
			video.playsInline = true;
			video.autoplay = true;
			video.setAttribute('aria-label', s.scanPreview);
			// The front camera previews like a mirror; the photo is not mirrored.
			if ((r.facing ?? 'user') === 'user') video.dataset.mirror = '';
			const preview = h('div', 'c-device-preview', video);
			preview.hidden = true;
			const problem = h('p', 'c-device-problem');
			problem.setAttribute('role', 'alert');
			problem.hidden = true;
			const text = about(s.deviceCameraAbout);
			const start = button(s.startCamera, 'primary', async () => {
				start.disabled = true;
				problem.hidden = true;
				let opened: MediaStream | null = null;
				try {
					opened = await navigator.mediaDevices.getUserMedia({ video: { facingMode: r.facing ?? 'user' }, audio: false });
					// Answered or gone meanwhile: never keep a camera nobody sees.
					if (mine.disposed || shown?.outcome !== undefined) {
						for (const track of opened.getTracks()) track.stop();
						return;
					}
					stream = opened;
					video.srcObject = opened;
					preview.hidden = false;
					text.hidden = true;
					await video.play().catch(() => {});
					start.hidden = true;
					notNow.hidden = true;
					shutter.hidden = cancel.hidden = false;
					shutter.focus();
				} catch (e) {
					problem.textContent = t(s.cameraFailed, { error: e instanceof Error ? e.message : String(e) });
					problem.hidden = false;
					start.disabled = false;
				}
			});
			const shutter = button(s.takePhoto, 'primary', async () => {
				shutter.disabled = cancel.disabled = true;
				try {
					await c.answerDevice(item.id, { photo: video });
				} finally {
					stopStream();
				}
			});
			const cancel = button(s.cancel, 'secondary', decline);
			const notNow = button(s.notNow, 'secondary', decline);
			shutter.hidden = cancel.hidden = true;
			actions.append(start, shutter, cancel, notNow);
			el.replaceChildren(head(s.deviceCamera), text, preview, problem, actions);
		}
	}

	function paint() {
		shown = item;
		scope.dispose();
		scope = new Scope();
		scope.add(stopStream);
		if (item.outcome !== undefined) done(item.outcome);
		else waiting();
	}
	paint();

	return {
		el,
		update(next) {
			if (next === shown) return;
			const was = shown;
			item = next;
			// Waiting → waiting (a copy of the same request): keep the card and its camera as they are.
			if (was && was.outcome === undefined && next.outcome === undefined) {
				shown = next;
				return;
			}
			paint();
		},
		dispose: () => scope.dispose(),
	};
};

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}
