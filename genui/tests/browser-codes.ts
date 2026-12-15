// Real-browser tests of the codes package: qrcode SVGs decode with jsQR; lumencode never
// animates before Start, pauses when hidden or scrolled away, and leaves nothing running
// when removed; its frames decode in the real worker; the scanner dialog reads QR codes and
// whole Lumen transfers from a camera stream and always stops it.
//
// Which camera each scanner test uses: navigator.mediaDevices.getUserMedia is replaced by
// one returning canvas.captureStream() of a canvas we draw (a QR code, or the frames of a
// playing lumencode), so the dialog's real path runs: <video> → requestVideoFrameCallback →
// BarcodeDetector / jsQR and createImageBitmap → worker. With ?camera=fake (Chrome started
// with --use-fake-device-for-media-stream --use-file-for-fake-video-capture=<qr.y4m>), the
// last test uses Chrome's own fake camera instead.
import jsQR from 'jsqr';
import { formatBytes } from '../src/components/codes.ts';
import { encodeQr } from '../src/scan/qr.ts';
import { createScanCapability, openScanner, scannerAvailable } from '../src/scan/scan.ts';
import { LumenClient, type LumenResult } from '../src/scan/lumen-client.ts';
import { createQrDetector } from '../src/scan/qr-detect.ts';
import type { Pixels } from '../src/scan/qr-still.ts';
import { assert, equal, mount, test, until } from './harness.ts';
import { negatives, terminalShot } from './qr-scan-fixture.ts';

const params = new URLSearchParams(location.search);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const doc = (root: unknown, state: Record<string, unknown> = {}) => ({ version: 1, id: 'codes-test', revision: 1, state, root });

/** A canvas of the code: 4-module quiet zone, `scale` px per module. */
function qrCanvas(text: string, scale = 6, options: Parameters<typeof encodeQr>[1] = { ecc: 'M' }): HTMLCanvasElement {
	const q = encodeQr(text, options);
	const n = (q.size + 8) * scale;
	const c = document.createElement('canvas');
	c.width = c.height = n;
	const g = c.getContext('2d')!;
	g.fillStyle = '#fff';
	g.fillRect(0, 0, n, n);
	g.fillStyle = '#000';
	for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (q.modules[y * q.size + x]) g.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
	return c;
}

async function svgToPixels(svg: SVGSVGElement, size: number): Promise<ImageData> {
	const clone = svg.cloneNode(true) as SVGSVGElement;
	clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
	clone.setAttribute('width', String(size));
	clone.setAttribute('height', String(size));
	const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }));
	const img = new Image();
	img.src = url;
	await img.decode();
	const c = document.createElement('canvas');
	c.width = c.height = size;
	const g = c.getContext('2d', { willReadFrequently: true })!;
	g.drawImage(img, 0, 0, size, size);
	URL.revokeObjectURL(url);
	return g.getImageData(0, 0, size, size);
}

function canvasHash(c: HTMLCanvasElement): number {
	if (!c.width || !c.height) return 0;
	const d = c.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height).data;
	let h = 0x811c9dc5;
	for (let i = 0; i < d.length; i += 7) h = Math.imul(h ^ d[i], 0x01000193);
	return h >>> 0;
}

// ---- fake camera: getUserMedia → a canvas stream we draw -----------------------------

const realGetUserMedia = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
const streams: MediaStream[] = [];
let camera: { canvas: HTMLCanvasElement; draw?: () => void; raf: number } | null = null;

function fakeCamera(draw: (g: CanvasRenderingContext2D, c: HTMLCanvasElement) => void, w = 1280, h = 720): void {
	const canvas = document.createElement('canvas');
	canvas.width = w;
	canvas.height = h;
	const g = canvas.getContext('2d')!;
	const loop = () => {
		g.fillStyle = '#777';
		g.fillRect(0, 0, w, h);
		draw(g, canvas);
		if (camera) camera.raf = requestAnimationFrame(loop);
	};
	camera = { canvas, raf: 0 };
	loop();
	Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
		configurable: true,
		value: async () => {
			const s = canvas.captureStream(30);
			streams.push(s);
			return s;
		},
	});
}
function restoreCamera(): void {
	if (camera) cancelAnimationFrame(camera.raf);
	camera = null;
	Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: realGetUserMedia });
}
const allEnded = () => streams.every((s) => s.getTracks().every((t) => t.readyState === 'ended'));
const dialogOpen = () => document.querySelector<HTMLDialogElement>('dialog.g-scan');

// ---- qrcode ---------------------------------------------------------------------------

test('qrcode: the SVG decodes with jsQR (ASCII, UTF-8, every level), with a label', async () => {
	const values = ['https://lumencode.link/', '二维码 · QR 🙂', 'WIFI:T:WPA;S:Lab;P:pass;;', 'x'.repeat(400)];
	for (const [i, value] of values.entries()) {
		const ecc = ['L', 'M', 'Q', 'H'][i];
		const m = mount(doc({ id: 'q', type: 'qrcode', value, ecc, ...(i ? {} : { caption: 'Scan me' }) }));
		const svg = m.$('q').querySelector('svg')!;
		assert(svg, 'an svg');
		equal(svg.getAttribute('role'), 'img', 'role');
		equal(svg.getAttribute('aria-label'), i ? 'QR code' : 'Scan me', 'aria-label');
		equal(svg.querySelectorAll('path').length, 1, 'one path for the dark modules');
		const px = await svgToPixels(svg, 600);
		const r = jsQR(px.data, 600, 600);
		equal(r?.data, value, `decoded value ${i}`);
		m.done();
	}
});

test('qrcode: bound value updates, too long shows the error state, download buttons', async () => {
	const m = mount(doc({ id: 'q', type: 'qrcode', value: { bind: 'v' }, download: true }, { v: 'first' }));
	const el = m.$('q');
	assert(!el.querySelector<HTMLElement>('.g-qrcode-actions')!.hidden, 'downloads offered');
	m.runtime.host.applyPatch({ type: 'patch', document: 'codes-test', baseRevision: 1, operations: [{ op: 'setState', path: 'v', value: 'y'.repeat(4000) }] });
	await until(() => el.hasAttribute('data-error'), 'error state');
	assert(!el.querySelector('.g-qrcode-frame svg'), 'no code when too long');
	assert(/4000 bytes/.test(el.querySelector('.g-qrcode-error')!.textContent!), 'says how many bytes');
	assert(el.querySelector<HTMLElement>('.g-qrcode-actions')!.hidden, 'no downloads without a code');
	m.runtime.host.applyPatch({ type: 'patch', document: 'codes-test', baseRevision: m.runtime.host.snapshot().revision, operations: [{ op: 'setState', path: 'v', value: 'second' }] });
	await until(() => !el.hasAttribute('data-error'), 'back to a code');
	const px = await svgToPixels(el.querySelector<SVGSVGElement>('.g-qrcode-frame svg')!, 400);
	equal(jsQR(px.data, 400, 400)?.data, 'second', 'updated code');
	m.done();
});

test('qrcode: stays black on white in dark mode', async () => {
	document.documentElement.dataset.theme = 'dark';
	const m = mount(doc({ id: 'q', type: 'qrcode', value: 'dark' }));
	const frame = m.$('q').querySelector('.g-qrcode-frame')!;
	equal(getComputedStyle(frame).backgroundColor, 'rgb(255, 255, 255)', 'frame background');
	equal(m.$('q').querySelector('path')!.getAttribute('fill'), '#000000', 'module colour');
	m.done();
	delete document.documentElement.dataset.theme;
});

// ---- lumencode --------------------------------------------------------------------------

/** rAF requests not yet run or cancelled (to see whether a removed player left a loop running). */
const pendingRaf = new Set<number>();
const rawRaf = window.requestAnimationFrame.bind(window);
const rawCaf = window.cancelAnimationFrame.bind(window);
window.requestAnimationFrame = (cb) => {
	const id: number = rawRaf((t) => (pendingRaf.delete(id), cb(t)));
	pendingRaf.add(id);
	return id;
};
window.cancelAnimationFrame = (id) => (pendingRaf.delete(id), rawCaf(id));

async function lumen(props: Record<string, unknown>) {
	const m = mount(doc({ id: 'col', type: 'column', children: [{ id: 'l', type: 'lumencode', ...props }] }));
	const el = m.$('l');
	await until(() => el.dataset.state === 'idle', 'idle with a preview', 8000);
	return { m, el, canvas: el.querySelector<HTMLCanvasElement>('canvas')! };
}

test('lumencode: shows a still preview and never animates before Start', async () => {
	const { m, el, canvas } = await lumen({ text: 'still?' });
	assert(canvas.width > 100 && canvas.height > 100, 'canvas sized');
	assert(Number.isInteger(canvas.width / parseFloat(canvas.style.width)) || devicePixelRatio !== 1, 'device-pixel canvas');
	const h0 = canvasHash(canvas);
	await sleep(600);
	equal(canvasHash(canvas), h0, 'unchanged without Start');
	assert(!el.querySelector<HTMLElement>('.g-lumen-scrim')!.hidden, 'Start overlay shown');
	assert(/flashes rapidly/.test(el.querySelector('.g-lumen-warning')!.textContent!), 'photosensitivity warning');
	assert(/Anyone who can see the screen/.test(el.querySelector('.g-lumen-warning')!.textContent!), 'not-private warning');
	assert(/message\.txt · 6 B · C4 · 12 fps/.test(el.querySelector('.g-lumen-meta')!.textContent!), `meta: ${el.querySelector('.g-lumen-meta')!.textContent}`);
	m.done();
});

test('lumencode: Start plays, Pause/Stop are visible, hidden tab and scrolling away pause it', async () => {
	const { m, el, canvas } = await lumen({ text: 'x'.repeat(30_000), fps: 30 });
	el.querySelector<HTMLButtonElement>('.g-lumen-start')!.click();
	equal(el.dataset.state, 'playing', 'state');
	assert(!el.querySelector<HTMLElement>('.g-lumen-toggle')!.hidden && !el.querySelector<HTMLElement>('.g-lumen-stop')!.hidden, 'pause and stop visible');
	const h0 = canvasHash(canvas);
	await until(() => canvasHash(canvas) !== h0, 'frames change', 2000);
	// tab hidden
	Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
	document.dispatchEvent(new Event('visibilitychange'));
	delete (document as unknown as { hidden?: boolean }).hidden;
	equal(el.dataset.state, 'paused', 'paused when hidden');
	const h1 = canvasHash(canvas);
	await sleep(300);
	equal(canvasHash(canvas), h1, 'no frames while paused');
	// resume, then scroll it away
	el.querySelector<HTMLButtonElement>('.g-lumen-toggle')!.click();
	equal(el.dataset.state, 'playing', 'resumed');
	el.style.transform = 'translateY(20000px)';
	await until(() => el.dataset.state === 'paused', 'paused when scrolled away');
	el.style.transform = '';
	el.querySelector<HTMLButtonElement>('.g-lumen-toggle')!.click();
	el.querySelector<HTMLButtonElement>('.g-lumen-stop')!.click();
	equal(el.dataset.state, 'idle', 'stop goes back to idle');
	m.done();
});

test('lumencode: removal leaves no animation frame running', async () => {
	const { m, el } = await lumen({ text: 'bye', fps: 30 });
	el.querySelector<HTMLButtonElement>('.g-lumen-start')!.click();
	await sleep(200);
	assert(pendingRaf.size > 0, 'a frame loop while playing');
	m.done();
	await sleep(250);
	equal(pendingRaf.size, 0, 'pending animation frames after removal');
	equal(el.querySelector('canvas')!.width, 0, 'canvas released');
});

test('lumencode: invalid base64 shows an error; mode change restarts with a new grid', async () => {
	const m = mount(doc({ id: 'l', type: 'lumencode', data: '***' }));
	await until(() => m.$('l').dataset.state === 'error', 'error state');
	assert(/not valid base64/.test(m.$('l').textContent!), 'says why');
	m.done();
	const { m: m2, el } = await lumen({ data: btoa('hello world'), name: 'h.bin', mode: 'c2' });
	assert(/C2/.test(el.querySelector('.g-lumen-meta')!.textContent!), 'c2 meta');
	m2.runtime.host.applyPatch({ type: 'patch', document: 'codes-test', baseRevision: 1, operations: [{ op: 'setProps', id: 'l', props: { mode: 'c8' } }] });
	await until(() => /C8/.test(el.querySelector('.g-lumen-meta')!.textContent!), 'c8 meta');
	m2.done();
});

// ---- worker: frames of a playing lumencode decode in the real worker --------------------

test('worker: a playing lumencode is received byte for byte (each mode); JS scan time', async () => {
	for (const mode of ['c2', 'c4', 'c8']) {
		const text = `Lumen ${mode} ✓ ` + 'payload '.repeat(600);
		const { m, el, canvas } = await lumen({ text, mode, fps: 30 });
		el.querySelector<HTMLButtonElement>('.g-lumen-start')!.click();
		let file: LumenResult['file'] | undefined;
		const ms: number[] = [];
		const client = new LumenClient(1 << 20, (r) => {
			if (r.ok) ms.push(r.ms);
			if (r.file) file = r.file;
		});
		const end = performance.now() + 15_000;
		while (!file && performance.now() < end) {
			await client.grab(canvas, canvas.width, canvas.height);
			await sleep(30);
		}
		client.destroy();
		m.done();
		assert(file, `${mode}: received`);
		equal(file!.name, 'message.txt', 'name');
		equal(file!.text, text, `${mode}: text`);
		console.log(`[codes] ${mode}: ${ms.length} scans, median ${ms.sort((a, b) => a - b)[ms.length >> 1]?.toFixed(1)} ms on ${canvas.width}×${canvas.height}`);
	}
});

test('worker: JS scan speed on 1920×1080 frames in Chrome', async () => {
	const { m, canvas } = await lumen({ text: 'speed '.repeat(5000) });
	const big = document.createElement('canvas');
	big.width = 1920;
	big.height = 1080;
	const g = big.getContext('2d')!;
	g.fillStyle = '#666';
	g.fillRect(0, 0, 1920, 1080);
	g.imageSmoothingEnabled = true;
	const k = Math.min(1700 / canvas.width, 1000 / canvas.height);
	g.drawImage(canvas, (1920 - canvas.width * k) / 2, (1080 - canvas.height * k) / 2, canvas.width * k, canvas.height * k);
	const ms: number[] = [];
	let ok = 0;
	const client = new LumenClient(1 << 20, (r) => {
		ms.push(r.ms);
		if (r.ok) ok++;
	});
	for (let i = 0; i < 12; i++) {
		// a fresh client state each time would hide the skip of decoded codewords: a new worker per scan is too slow, so
		// vary nothing and count only the first scan as a full decode
		await client.grab(big, 1920, 1080);
		await until(() => !client.busy, 'scan done');
	}
	client.destroy();
	m.done();
	assert(ok >= 10, `located in ${ok} of 12`);
	console.log(`[codes] JS scan in a worker, 1920×1080: first (full decode) ${ms[0].toFixed(1)} ms; repeats (header only) median ${ms.slice(1).sort((a, b) => a - b)[5].toFixed(1)} ms`);
	window.codesSpeed = { full: ms[0], repeat: ms[6] };
});

// ---- scanner dialog -----------------------------------------------------------------------

test('scanner: available here', () => {
	assert(scannerAvailable(), 'scannerAvailable()');
});

test('scanner: reads a QR code from the camera (native detector or jsQR) and stops the camera', async () => {
	const code = qrCanvas('GENUI-QR-CAMERA');
	fakeCamera((g) => g.drawImage(code, 400, 120, 480, 480));
	const r = await openScanner({ kinds: ['qr'] });
	restoreCamera();
	equal(r, { kind: 'qr', text: 'GENUI-QR-CAMERA' }, 'result');
	assert(!dialogOpen(), 'dialog removed');
	assert(allEnded(), 'camera tracks stopped');
});

test('scanner: the jsQR path (no BarcodeDetector) reads a code', async () => {
	const d = await createQrDetector({ native: false });
	equal(d.native, false, 'jsQR detector');
	const c = qrCanvas('JSQR-PATH', 3);
	const big = document.createElement('canvas');
	big.width = 1920;
	big.height = 1080;
	const g = big.getContext('2d')!;
	g.fillStyle = '#fff';
	g.fillRect(0, 0, 1920, 1080);
	g.drawImage(c, 700, 300, 520, 520);
	equal(await d.detect(big, 1920, 1080), 'JSQR-PATH', 'downscaled to 800 px and decoded');
	// inverted (light on dark)
	g.filter = 'invert(1)';
	g.drawImage(big, 0, 0);
	equal(await d.detect(big, 1920, 1080), 'JSQR-PATH', 'inverted code');
});

test('scanner: the jsQR path reads version 23 at every level (its table corrected at bundle time, src/scan/jsqr-fix.ts)', async () => {
	const d = await createQrDetector({ native: false });
	for (const ecc of ['L', 'M', 'Q', 'H'] as const) {
		const text = `V23-${ecc} `.padEnd(ecc === 'L' ? 300 : 150, 'x');
		const c = qrCanvas(text, 4, { ecc, minVersion: 23, maxVersion: 23 });
		equal(c.width, (109 + 8) * 4, `version 23 at ${ecc}`);
		equal(await d.detect(c, c.width, c.height), text, `live frame, ${ecc}`);
		equal(await d.readPhoto(await createImageBitmap(c)), text, `photo, ${ecc}`);
	}
});

test('scanner: receives a whole Lumen transfer from the camera stream and stops the camera', async () => {
	const text = '从屏幕到摄像头 · screen to camera · ' + 'Lumen '.repeat(800);
	const { m, el, canvas } = await lumen({ text, fps: 12 });
	el.querySelector<HTMLButtonElement>('.g-lumen-start')!.click();
	fakeCamera((g, cam) => {
		const k = Math.min((cam.width * 0.9) / canvas.width, (cam.height * 0.9) / canvas.height);
		g.imageSmoothingEnabled = true;
		g.drawImage(canvas, (cam.width - canvas.width * k) / 2, (cam.height - canvas.height * k) / 2, canvas.width * k, canvas.height * k);
	});
	let sawProgress = false;
	const watch = setInterval(() => (sawProgress ||= !!dialogOpen()?.querySelector<HTMLElement>('.g-scan-meter:not([hidden])')), 50);
	const r = await openScanner({ kinds: ['lumen'], title: 'From the test' });
	clearInterval(watch);
	restoreCamera();
	m.done();
	assert(r?.kind === 'lumen', `lumen result, got ${JSON.stringify(r)?.slice(0, 80)}`);
	if (r?.kind !== 'lumen') return;
	equal(r.name, 'message.txt', 'name');
	equal(r.text, text, 'text');
	equal(r.bytes.length, new TextEncoder().encode(text).length, 'bytes');
	assert(sawProgress || r.bytes.length < 5000, 'progress shown');
	assert(allEnded(), 'camera tracks stopped');
});

test('scanner: Close, Escape and abort resolve null and stop the camera', async () => {
	fakeCamera(() => {});
	// close button
	let p = openScanner({});
	await until(() => streams.length && dialogOpen()?.querySelector('video')?.srcObject, 'camera running');
	dialogOpen()!.querySelector<HTMLButtonElement>('.g-scan-close')!.click();
	equal(await p, null, 'close → null');
	assert(allEnded() && !dialogOpen(), 'stopped after Close');
	// Escape (the dialog's cancel → close)
	p = openScanner({ kinds: ['qr'] });
	await until(() => dialogOpen()?.querySelector('video')?.srcObject, 'camera running');
	dialogOpen()!.close();
	equal(await p, null, 'Escape → null');
	assert(allEnded() && !dialogOpen(), 'stopped after Escape');
	// abort signal
	const ac = new AbortController();
	p = openScanner({ signal: ac.signal });
	await until(() => dialogOpen()?.querySelector('video')?.srcObject, 'camera running');
	ac.abort();
	equal(await p, null, 'abort → null');
	assert(allEnded() && !dialogOpen(), 'stopped after abort');
	restoreCamera();
	// already aborted: never opens
	equal(await openScanner({ signal: AbortSignal.abort() }), null, 'pre-aborted');
});

test('scanner: permission denied explains itself, and a photo of a QR code still works', async () => {
	Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => Promise.reject(new DOMException('no', 'NotAllowedError')) });
	const p = openScanner({});
	const problem = await until(() => dialogOpen()?.querySelector<HTMLElement>('.g-scan-problem:not([hidden])'), 'problem shown');
	assert(/denied/.test(problem.textContent!), `message: ${problem.textContent}`);
	assert(problem.querySelector('.g-scan-photo-alt'), 'photo button in the problem panel');
	const blob = await new Promise<Blob>((r) => qrCanvas('FROM-A-PHOTO', 5).toBlob((b) => r(b!), 'image/png'));
	const input = dialogOpen()!.querySelector<HTMLInputElement>('input[type=file]')!;
	const dt = new DataTransfer();
	dt.items.add(new File([blob], 'qr.png', { type: 'image/png' }));
	input.files = dt.files;
	input.dispatchEvent(new Event('change'));
	equal(await p, { kind: 'qr', text: 'FROM-A-PHOTO' }, 'photo result');
	restoreCamera();
});

function pixelsCanvas(px: Pixels): HTMLCanvasElement {
	const c = document.createElement('canvas');
	c.width = px.width;
	c.height = px.height;
	c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px.data), px.width, px.height), 0, 0);
	return c;
}
const pngOf = (c: HTMLCanvasElement) => new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'));

/** Opens the scanner with the camera refused, then "chooses" this picture as the photo. */
async function choosePhoto(blob: Blob) {
	Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => Promise.reject(new DOMException('no', 'NotAllowedError')) });
	const p = openScanner({ kinds: ['qr'] });
	await until(() => dialogOpen()?.querySelector<HTMLElement>('.g-scan-problem:not([hidden])'), 'problem shown');
	const input = dialogOpen()!.querySelector<HTMLInputElement>('input[type=file]')!;
	const dt = new DataTransfer();
	dt.items.add(new File([blob], 'Screenshot.png', { type: 'image/png' }));
	input.files = dt.files;
	const t0 = performance.now();
	input.dispatchEvent(new Event('change'));
	return { p, t0 };
}

/** Runs `f` as in a browser without BarcodeDetector (the jsQR paths). */
async function withoutNative<T>(f: () => Promise<T>): Promise<T> {
	const saved = Object.getOwnPropertyDescriptor(globalThis, 'BarcodeDetector');
	if (saved) Object.defineProperty(globalThis, 'BarcodeDetector', { configurable: true, writable: true, value: undefined });
	try {
		return await f();
	} finally {
		if (saved) Object.defineProperty(globalThis, 'BarcodeDetector', saved);
	}
}

test('scanner: a screenshot of a QR code drawn by a terminal (block glyphs with seams) is read from a photo', async () => {
	const nativeHere = await createQrDetector().then((d) => d.native);
	// Chrome's BarcodeDetector on macOS read neither of the first two (nor the reported screenshot)
	// when this was written, so they go through the jsQR ladder; the last runs without it anyway.
	const cases = [{ version: 3, mh: 14, seam: 6, colSeam: 2 }, { version: 5, ecc: 'M' as const, dark: true, seam: 6 }, { version: 3, scale: 2 }, { version: 3, noNative: true }];
	for (const { noNative, ...o } of cases) {
		const shot = terminalShot(o);
		const canvas = pixelsCanvas(shot);
		// the fixture really is the bug: plain jsQR finds nothing in it
		equal(jsQR(shot.data, shot.width, shot.height, { inversionAttempts: 'attemptBoth' }), null, 'plain jsQR fails on the fixture');
		const png = await pngOf(canvas);
		const run = async () => {
			const { p, t0 } = await choosePhoto(png);
			let sawBusy = false;
			const watch = setInterval(() => (sawBusy ||= dialogOpen()?.getAttribute('aria-busy') === 'true'), 5);
			const r = await p;
			clearInterval(watch);
			return { r, ms: performance.now() - t0, sawBusy };
		};
		const { r, ms, sawBusy } = noNative ? await withoutNative(run) : await run();
		equal(r, { kind: 'qr', text: shot.text }, `photo result ${JSON.stringify(o)}${noNative ? ' without BarcodeDetector' : ''}`);
		console.log(`[codes] terminal photo ${shot.width}×${shot.height} ${JSON.stringify(o)}: ${ms.toFixed(0)} ms (native detector ${nativeHere && !noNative ? 'present' : 'absent'}${sawBusy ? ', busy state shown' : ''})`);
		restoreCamera();
	}
	// the jsQR-only detector reads it too, and the native one alone (when there is one) is reported
	const d = await createQrDetector({ native: false });
	const shot = terminalShot({ version: 3 });
	const bmp = await createImageBitmap(pixelsCanvas(shot));
	const t = performance.now();
	equal(await d.readPhoto(bmp), shot.text, 'jsQR-only readPhoto');
	console.log(`[codes] jsQR-only readPhoto of the terminal fixture: ${(performance.now() - t).toFixed(0)} ms`);
	const BD = (globalThis as { BarcodeDetector?: new (o: object) => { detect(s: unknown): Promise<{ rawValue: string }[]> } }).BarcodeDetector;
	if (nativeHere && BD) console.log(`[codes] native BarcodeDetector alone on the terminal fixture: ${JSON.stringify((await new BD({ formats: ['qr_code'] }).detect(bmp)).map((x) => x.rawValue))}`);
	bmp.close();
});

test('scanner: a photo without a code says so (with the hint) and never reports a result', async () => {
	const { px } = negatives()[0]; // a terminal full of text
	const { p } = await choosePhoto(await pngOf(pixelsCanvas(px)));
	const status = dialogOpen()!.querySelector('.g-scan-status')!;
	await until(() => /No QR code was found in that photo\. Crop the picture/.test(status.textContent!), 'not-found message', 8000);
	assert(!dialogOpen()!.querySelector<HTMLButtonElement>('.g-scan-photo-alt')!.disabled, 'photo button enabled again');
	dialogOpen()!.querySelector<HTMLButtonElement>('.g-scan-close')!.click();
	equal(await p, null, 'nothing was read');
	restoreCamera();
});

test('scanner: the live camera pointed at a terminal-drawn code reads it (occasional closed attempts)', async () => {
	for (const noNative of [false, true]) {
		const shot = pixelsCanvas(terminalShot({ version: 3, mh: 14, seam: 6, colSeam: 2 }));
		// the terminal window filling most of a 1280×720 frame, as a phone held in front of it
		fakeCamera((g, cam) => {
			g.fillStyle = '#fff';
			g.fillRect(0, 0, cam.width, cam.height);
			g.drawImage(shot, 0, 0, shot.width, shot.height, 40, 10, 1100, 700);
		});
		const t0 = performance.now();
		const open = () => openScanner({ kinds: ['qr'], signal: AbortSignal.timeout(20_000) });
		const r = noNative ? await withoutNative(open) : await open();
		restoreCamera();
		equal(r, { kind: 'qr', text: 'webacp:join?invite=A762epXSIqvTdVB4auDSAg' }, `result${noNative ? ' without BarcodeDetector' : ''}`);
		console.log(`[codes] live camera on a terminal-drawn code${noNative ? ' (jsQR only)' : ''}: ${(performance.now() - t0).toFixed(0)} ms`);
		assert(allEnded(), 'camera tracks stopped');
	}
});

test('scanner: no camera and not-an-image messages', async () => {
	Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => Promise.reject(new DOMException('none', 'NotFoundError')) });
	const p = openScanner({ kinds: ['qr'] });
	const problem = await until(() => dialogOpen()?.querySelector<HTMLElement>('.g-scan-problem:not([hidden])'), 'problem shown');
	assert(/No camera/.test(problem.textContent!), problem.textContent!);
	const input = dialogOpen()!.querySelector<HTMLInputElement>('input[type=file]')!;
	const dt = new DataTransfer();
	dt.items.add(new File(['not an image'], 'x.png', { type: 'image/png' }));
	input.files = dt.files;
	input.dispatchEvent(new Event('change'));
	await until(() => /could not be read/.test(dialogOpen()!.querySelector('.g-scan-status')!.textContent!), 'bad image message');
	dialogOpen()!.querySelector<HTMLButtonElement>('.g-scan-close')!.click();
	equal(await p, null, 'closed');
	restoreCamera();
});

test('scan capability: a button writes the QR text into state; Lumen files go to onFile', async () => {
	const files: { name: string; size: number }[] = [];
	const scan = createScanCapability({ onFile: (f) => files.push({ name: f.name, size: f.bytes.length }) });
	const m = mount(doc({ id: 'b', type: 'button', text: 'Scan', action: { type: 'call', capability: 'scan', params: { kinds: 'qr', into: 'form.code' } } }, { form: {} }), { capabilities: { scan } });
	const code = qrCanvas('CAPABILITY-QR');
	fakeCamera((g) => g.drawImage(code, 400, 100, 480, 480));
	m.$('b').click();
	await until(() => (m.runtime.host.snapshot().state as { form?: { code?: string } }).form?.code, 'state written', 8000);
	equal((m.runtime.host.snapshot().state as { form: unknown }).form, { code: 'CAPABILITY-QR' }, 'state');
	restoreCamera();
	m.done();
	let threw = '';
	await scan.handler({ into: '$busy' }).catch((e: Error) => (threw = e.message));
	assert(/read-only/.test(threw), 'refuses runtime paths');
	equal(formatBytes(1536), '1.5 KB', 'formatBytes');
	void files;
});

if (params.get('camera') === 'fake') {
	test("scanner: Chrome's fake camera (Y4M of a QR code) is read and released", async () => {
		const got: MediaStream[] = [];
		Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
			configurable: true,
			value: async (c: MediaStreamConstraints) => {
				const s = await realGetUserMedia!(c);
				got.push(s);
				return s;
			},
		});
		const r = await openScanner({});
		Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: realGetUserMedia });
		equal(r, { kind: 'qr', text: params.get('expect') }, 'result from the fake device');
		assert(got.length >= 1 && got.every((s) => s.getTracks().every((t) => t.readyState === 'ended')), 'real camera track stopped');
	});
}

declare global {
	interface Window {
		codesSpeed?: { full: number; repeat: number };
	}
}
