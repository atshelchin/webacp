// The scanner: a trusted full-screen <dialog> (our strings, never agent markup) with the live
// camera, a framing guide, torch and camera switch, a photo fallback for QR codes, and the
// Lumen receiver's progress. The camera and the worker are always released when it closes.
import { formatBytes, strings } from '../components/codes.ts';
import { h } from '../components/layout.ts';
import { t } from '../i18n/i18n.ts';
import { icon } from '../icons/icons.ts';
import { DEFAULT_MAX_BYTES } from '../lumen/index.ts';
import type { ScanOptions, ScanResult } from './scan.ts';
import { CameraError, ExposureHold, capabilities, listCameras, openCamera, prepareTrack, problemOf, setTorch, stopStream } from './camera.ts';
import { type LumenResult, LumenClient } from './lumen-client.ts';
import { type QrDetector, createQrDetector } from './qr-detect.ts';
import '../i18n/i18n-more.ts';

function iconButton(cls: string, name: Parameters<typeof icon>[0], label: string): HTMLButtonElement {
	const b = h('button', `g-scan-icon ${cls}`);
	b.type = 'button';
	b.setAttribute('aria-label', label);
	b.title = label;
	b.append(icon(name, { size: 20 }));
	return b;
}

function textButton(cls: string, name: Parameters<typeof icon>[0], label: string): HTMLButtonElement {
	const b = h('button', `g-button ${cls}`);
	b.type = 'button';
	b.dataset.variant = 'secondary';
	b.append(icon(name, { size: 18 }), h('span', '', label));
	return b;
}

let current: { close(): void } | null = null;

export interface ScannerOptions extends ScanOptions {
	/** Largest Lumen file accepted (default 32 MiB). */
	maxBytes?: number;
}

export function runScanner(options: ScannerOptions = {}): Promise<ScanResult | null> {
	current?.close();
	const s = strings();
	const kinds = new Set((options.kinds ?? ['qr', 'lumen']).filter((k) => k === 'qr' || k === 'lumen'));
	if (!kinds.size) (kinds.add('qr'), kinds.add('lumen'));
	const wantQr = kinds.has('qr');
	const wantLumen = kinds.has('lumen');
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const signal = options.signal;
	if (signal?.aborted) return Promise.resolve(null);

	// ---- DOM
	const dialog = h('dialog', 'g-scan');
	const head = h('div', 'g-scan-head');
	const titles = h('div', 'g-scan-titles');
	const title = h('h2', 'g-scan-title', wantQr && wantLumen ? s.scanTitle : wantQr ? s.scanTitleQr : s.scanTitleLumen);
	title.id = `g-scan-title-${Math.random().toString(36).slice(2)}`;
	dialog.setAttribute('aria-labelledby', title.id);
	titles.append(title);
	if (options.title) titles.append(h('p', 'g-scan-subtitle', String(options.title).slice(0, 80)));
	const close = iconButton('g-scan-close', 'x', s.close);
	head.append(titles, close);

	const view = h('div', 'g-scan-view');
	const video = h('video', 'g-scan-video');
	video.muted = true;
	video.playsInline = true;
	video.autoplay = true;
	video.setAttribute('aria-label', s.scanPreview);
	const guide = h('div', 'g-scan-guide');
	guide.setAttribute('aria-hidden', 'true');
	guide.dataset.kind = wantLumen && !wantQr ? 'lumen' : 'qr';
	const tools = h('div', 'g-scan-tools');
	const torch = iconButton('g-scan-torch', 'zap', s.scanTorch);
	torch.hidden = true;
	torch.setAttribute('aria-pressed', 'false');
	const flip = iconButton('g-scan-flip', 'refresh-cw', s.scanSwitch);
	flip.hidden = true;
	tools.append(torch, flip);
	const problem = h('div', 'g-scan-problem');
	problem.hidden = true;
	problem.setAttribute('role', 'alert');
	const problemText = h('p', 'g-scan-problem-text');
	const problemActions = h('div', 'g-scan-problem-actions');
	const retry = textButton('g-scan-retry', 'refresh-cw', s.scanRetry);
	problem.append(icon('camera', { size: 28 }), problemText, problemActions);
	view.append(video, guide, tools, problem);

	const foot = h('div', 'g-scan-foot');
	const status = h('p', 'g-scan-status', s.scanStarting);
	status.setAttribute('role', 'status');
	status.setAttribute('aria-live', 'polite');
	const meter = h('div', 'g-scan-meter');
	meter.hidden = true;
	const meterText = h('p', 'g-scan-meter-text');
	const bar = h('progress', 'g-scan-bar');
	bar.max = 1;
	bar.value = 0;
	meter.append(meterText, bar);
	const footRow = h('div', 'g-scan-foot-row');
	const local = h('p', 'g-scan-local', s.scanLocal);
	const photo = textButton('g-scan-photo', 'image', s.scanPhoto);
	photo.hidden = !wantQr;
	const file = h('input', 'g-scan-file');
	file.type = 'file';
	file.accept = 'image/*';
	file.hidden = true;
	footRow.append(local, photo, file);
	foot.append(status, meter, footRow);
	dialog.append(head, view, foot);
	document.body.append(dialog);

	// ---- state
	let finished = false;
	let stream: MediaStream | null = null;
	let track: MediaStreamTrack | null = null;
	let exposure: ExposureHold | null = null;
	let client: LumenClient | null = null;
	let detector: QrDetector | null = null;
	let loop = 0;
	let videoLoop = 0;
	let nextLumen = 0;
	let nextQr = 0;
	let qrBusy = false;
	let photoBusy = false;
	const closing = new AbortController();
	let workerErrors = 0;
	let lastCodeAt = 0;
	let startedAt = performance.now();
	let cameras: Awaited<ReturnType<typeof listCameras>> = { all: [] };
	let cameraIndex = -1;
	let torchOn = false;
	let resolve!: (r: ScanResult | null) => void;
	const result = new Promise<ScanResult | null>((r) => (resolve = r));
	// receiver statistics
	const recent: { at: number; ok: number; total: number; located: boolean }[] = [];
	const seqs: { at: number; seq: number }[] = [];
	let speed = { at: 0, bytes: 0, rate: 0 };

	function finish(r: ScanResult | null): void {
		if (finished) return;
		finished = true;
		closing.abort();
		cancelAnimationFrame(loop);
		if (videoLoop && 'cancelVideoFrameCallback' in video) video.cancelVideoFrameCallback(videoLoop);
		stopStream(stream);
		stream = track = null;
		video.srcObject = null;
		client?.destroy();
		client = null;
		signal?.removeEventListener('abort', onAbort);
		if (dialog.open) dialog.close();
		dialog.remove();
		if (current === handle) current = null;
		resolve(r);
	}
	const onAbort = () => finish(null);
	const handle = { close: () => finish(null) };
	current = handle;
	signal?.addEventListener('abort', onAbort, { once: true });
	dialog.addEventListener('close', () => finish(null));
	close.addEventListener('click', () => finish(null));

	function setStatus(text: string): void {
		if (status.textContent !== text) status.textContent = text;
	}
	const hint = () => (wantQr && wantLumen ? s.scanHint : wantQr ? s.scanHintQr : s.scanHintLumen);

	function showProblem(text: string, canRetry: boolean): void {
		problemText.textContent = text;
		problemActions.replaceChildren(...(canRetry ? [retry] : []), ...(wantQr ? [photoFromProblem()] : []));
		problem.hidden = false;
		guide.hidden = true;
		photo.hidden = true; // offered in the panel
		setStatus(''); // the panel is the alert
	}
	function photoFromProblem(): HTMLButtonElement {
		const b = textButton('g-scan-photo-alt', 'image', s.scanPhoto);
		b.dataset.variant = 'primary';
		b.addEventListener('click', () => file.click());
		return b;
	}

	// ---- camera
	async function startCamera(deviceId?: string): Promise<void> {
		problem.hidden = true;
		guide.hidden = false;
		photo.hidden = !wantQr;
		setStatus(s.scanStarting);
		stopStream(stream);
		stream = track = null;
		try {
			const next = await openCamera(deviceId);
			if (finished) return stopStream(next);
			stream = next;
		} catch (e) {
			if (finished) return;
			const p = problemOf(e);
			const text = { insecure: s.scanInsecure, unsupported: s.scanUnsupported, denied: wantQr ? s.scanDenied : s.scanDeniedLumen, notfound: s.scanNoCamera, busy: s.scanBusy, failed: s.scanFailed }[p];
			showProblem(text, p !== 'insecure' && p !== 'unsupported');
			return;
		}
		track = stream.getVideoTracks()[0] ?? null;
		video.srcObject = stream;
		try {
			await video.play();
		} catch {
			// autoplay of a muted inline video is allowed; a failure here shows as no frames
		}
		if (finished) return;
		if (track) {
			prepareTrack(track);
			exposure = wantLumen ? new ExposureHold(track) : null;
			torchOn = false;
			torch.setAttribute('aria-pressed', 'false');
			torch.hidden = !capabilities(track).torch;
		}
		cameras = await listCameras();
		if (finished) return;
		flip.hidden = cameras.all.length < 2;
		if (cameraIndex < 0) {
			const id = track?.getSettings().deviceId;
			cameraIndex = Math.max(0, cameras.all.findIndex((d) => d.deviceId === id));
			// Chrome on Android may give the ultra-wide when asked for "back": take the main one
			if (!deviceId && cameras.back && id && id !== cameras.back) return startCamera(cameras.back);
		}
		setStatus(hint());
		startedAt = performance.now();
		schedule();
	}

	retry.addEventListener('click', () => void startCamera(cameras.all[cameraIndex]?.deviceId));
	flip.addEventListener('click', () => {
		if (cameras.all.length < 2) return;
		const ids = cameras.back && cameras.front ? [cameras.back, cameras.front] : cameras.all.map((d) => d.deviceId);
		const now = track?.getSettings().deviceId;
		const next = ids[(Math.max(0, ids.indexOf(now ?? '')) + 1) % ids.length];
		cameraIndex = cameras.all.findIndex((d) => d.deviceId === next);
		void startCamera(next);
	});
	torch.addEventListener('click', async () => {
		if (!track) return;
		if (await setTorch(track, !torchOn)) {
			torchOn = !torchOn;
			torch.setAttribute('aria-pressed', String(torchOn));
		}
	});

	// ---- scanning loop: one step per camera frame (requestVideoFrameCallback where available)
	function schedule(): void {
		if (finished) return;
		if ('requestVideoFrameCallback' in video) videoLoop = video.requestVideoFrameCallback(() => step());
		else loop = requestAnimationFrame(() => step());
	}

	function step(): void {
		if (finished || !stream) return;
		const now = performance.now();
		const w = video.videoWidth;
		const hh = video.videoHeight;
		if (w && hh) {
			if (client && !client.busy && now >= nextLumen) void client.grab(video, w, hh);
			if (detector && !qrBusy && !photoBusy && now >= nextQr) {
				qrBusy = true;
				const receiving = now - lastCodeAt < 1500;
				nextQr = now + (receiving ? 1000 : detector.native ? 150 : 250);
				detector
					.detect(video, w, hh)
					.then((text) => {
						if (text !== null && !finished) finish({ kind: 'qr', text });
					})
					.finally(() => (qrBusy = false));
			}
		}
		schedule();
	}

	function onLumen(r: LumenResult): void {
		if (finished) return;
		const now = performance.now();
		if (r.file) {
			const out: ScanResult = { kind: 'lumen', name: r.file.name, bytes: r.file.bytes };
			if (r.file.text !== undefined) out.text = r.file.text;
			return finish(out);
		}
		if (r.reason === 'error') {
			// the worker cannot run here (e.g. its script was refused): QR scanning goes on
			if ((r.fatal || ++workerErrors >= 3) && client) {
				client.destroy();
				client = null;
				if (!wantQr) showProblem(s.scanLumenUnavailable, false);
			}
			return;
		}
		workerErrors = 0;
		const located = r.ok || r.reason === 'header';
		if (r.ok) lastCodeAt = now;
		if (r.seq !== undefined && !seqs.some((x) => x.seq === r.seq)) seqs.push({ at: now, seq: r.seq });
		while (seqs.length && now - seqs[0].at > 2000) seqs.shift();
		const senderFps = seqs.length >= 4 ? seqs.length / 2 : 0;
		exposure?.note(located, senderFps);
		// no code in view: 5 scans a second, 2 after ten seconds (the reference's power budget)
		nextLumen = r.ok ? 0 : r.reason === 'finders' ? now + (now - Math.max(lastCodeAt, startedAt) > 10_000 ? 500 : 200) : now + 30;
		recent.push({ at: now, ok: r.cwOk, total: r.cwTotal, located });
		while (recent.length && now - recent[0].at > 2000) recent.shift();
		const p = r.progress;
		if (p?.state === 'refused') return void ((meter.hidden = true), setStatus(t(s.scanTooBig, { max: formatBytes(maxBytes) })));
		if (r.failed === 'checksum') setStatus(s.scanChecksum);
		if (p && p.state === 'receiving' && p.needed) {
			const fraction = Math.min(1, p.received / p.needed);
			const bytes = Math.round(fraction * (p.size ?? 0));
			if (now - speed.at > 1000) {
				if (speed.at) speed.rate = Math.max(0, (bytes - speed.bytes) / ((now - speed.at) / 1000));
				speed = { at: now, bytes, rate: speed.rate };
			}
			meter.hidden = false;
			bar.value = fraction;
			const name = t(s.scanReceiving, { name: p.name || '…' });
			meterText.textContent = `${name} · ${Math.floor(fraction * 100)} % · ${formatBytes(bytes)} / ${formatBytes(p.size ?? 0)}${speed.rate ? ` · ${formatBytes(Math.round(speed.rate))}/s` : ''}`;
		} else if (located && meter.hidden) setStatus(s.scanFound);
		// a code in view but few codewords decode: too small, blurred or cut off
		const seen = recent.filter((x) => x.located);
		const ok = seen.reduce((a, x) => a + x.ok, 0);
		const total = seen.reduce((a, x) => a + x.total, 0);
		const poor = seen.length >= 6 && (total === 0 || ok / total < 0.5 || (r.cellPx !== undefined && r.cellPx < 3.6));
		if (poor) setStatus(s.scanCloser);
		else if (!meter.hidden) setStatus(s.scanFound);
		else if (!located && now - lastCodeAt > 3000) setStatus(hint());
	}

	// ---- photo fallback (QR only)
	photo.addEventListener('click', () => file.click());
	file.addEventListener('change', async () => {
		const f = file.files?.[0];
		file.value = '';
		if (!f || finished || photoBusy) return;
		let bmp: ImageBitmap;
		try {
			bmp = await createImageBitmap(f);
		} catch {
			return setStatus(s.scanPhotoBad);
		}
		// reading a photo takes up to ~1.5 s: say so, and pause the camera's QR attempts meanwhile
		photoBusy = true;
		const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('.g-scan-photo, .g-scan-photo-alt')];
		for (const b of buttons) b.disabled = true;
		dialog.setAttribute('aria-busy', 'true');
		setStatus(s.working);
		try {
			detector ??= await createQrDetector();
			const text = await detector.readPhoto(bmp, { signal: closing.signal });
			if (text !== null) return finish({ kind: 'qr', text });
			if (!finished) setStatus(s.scanPhotoNone);
		} finally {
			bmp.close();
			photoBusy = false;
			for (const b of buttons) b.disabled = false;
			dialog.removeAttribute('aria-busy');
		}
	});

	// ---- go
	dialog.showModal();
	close.focus();
	if (wantLumen) {
		try {
			client = new LumenClient(maxBytes, onLumen);
		} catch {
			client = null;
			if (!wantQr) showProblem(s.scanLumenUnavailable, false);
		}
	}
	if (wantQr) void createQrDetector().then((d) => (detector = finished ? null : d));
	if (!problem.hidden) return result;
	if (!globalThis.isSecureContext) showProblem(s.scanInsecure, false);
	else void startCamera().catch((e) => showProblem(e instanceof CameraError ? s.scanFailed : String(e), true));
	return result;
}
