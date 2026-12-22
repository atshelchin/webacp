// One sandboxed widget frame and its bridge (page side). The frame is
//   <iframe sandbox="allow-scripts" src="/widget.html#<nonce>" referrerpolicy="no-referrer"
//           allow="<every feature> 'none'" loading="lazy">
// i.e. an opaque origin: it cannot read this page's DOM, storage, cookies, keys or
// connection, open popups, submit forms, download, or navigate the top window.
// On its first load the page posts ONE message to it (target "*": the origin is
// opaque) carrying the widget payload and a MessagePort; everything else goes over
// that private port. Every message from the frame is validated (messages.ts), rate
// limited and never evaluated.
import type { Json, JsonObject } from '../core/protocol.ts';
import { libNames, loadLib } from './libs.ts';
import { type InitMessage, type ToFrame, WIDGET_LIMITS, type WidgetMode, type WidgetTheme, clampHeight, floodGuard, parseFrameMessage, rateLimiter } from './messages.ts';

export const HOST_URL = '/widget.html';

/** Permissions-Policy features a widget could otherwise ask for, all denied explicitly. */
export const FRAME_ALLOW = [
	'accelerometer',
	'autoplay',
	'bluetooth',
	'camera',
	'clipboard-read',
	'clipboard-write',
	'display-capture',
	'encrypted-media',
	'fullscreen',
	'gamepad',
	'geolocation',
	'gyroscope',
	'hid',
	'idle-detection',
	'local-fonts',
	'magnetometer',
	'microphone',
	'midi',
	'payment',
	'picture-in-picture',
	'publickey-credentials-get',
	'screen-wake-lock',
	'serial',
	'storage-access',
	'usb',
	'web-share',
	'window-management',
	'xr-spatial-tracking',
]
	.map((f) => `${f} 'none'`)
	.join('; ');

export interface AppApiRequest {
	path: string;
	method?: string;
	query?: Record<string, string>;
	body?: Json;
}

export interface AppApiResponse {
	status: number;
	ok: boolean;
	body: unknown;
}

export interface FrameOptions {
	html: string;
	title: string;
	data: Json | null;
	theme: WidgetTheme;
	approved: string[];
	mode: WidgetMode;
	visible: boolean;
	/** The bootstrap answered: the widget is about to run. */
	onReady(): void;
	/** The widget's HTML is in place (its synchronous scripts ran). */
	onLoaded(): void;
	/** It answered the heartbeat. */
	onAnswer?(): void;
	onHeight(h: number): void;
	onSet(value: Json): void;
	/** genui.send that passed the gesture and rate checks. */
	onSend(name: string, payload: JsonObject | undefined, label: string | undefined): void;
	/** genui.api bridge to this app's local Bun TypeScript endpoints. */
	onApi?(req: AppApiRequest): Promise<AppApiResponse>;
	onEscape(): void;
	/** 'timeout': the bootstrap never answered; 'navigated': the frame left widget.html;
	 * 'unresponsive': it stopped answering the heartbeat (a script that never yields). */
	onFail(reason: FailReason): void;
	/** Whether the person is interacting with this frame right now (tests replace it). */
	gesture?(iframe: HTMLIFrameElement): boolean;
	hostUrl?: string;
}

export type FailReason = 'timeout' | 'navigated' | 'unresponsive';

export interface WidgetFrame {
	iframe: HTMLIFrameElement;
	post(message: ToFrame): void;
	destroy(): void;
}

/** Real user activation, inside this frame: the page shares the frame's transient
 * activation (it propagates to ancestors) and the frame holds the focus. */
export function frameHasGesture(iframe: HTMLIFrameElement): boolean {
	const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
	return (ua ? ua.isActive : true) && document.activeElement === iframe;
}

function nonce(): string {
	const b = crypto.getRandomValues(new Uint8Array(16));
	return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createFrame(o: FrameOptions): WidgetFrame {
	const id = nonce();
	const iframe = document.createElement('iframe');
	iframe.className = 'g-widget-frame';
	iframe.setAttribute('sandbox', 'allow-scripts');
	iframe.setAttribute('allow', FRAME_ALLOW);
	iframe.setAttribute('referrerpolicy', 'no-referrer');
	iframe.setAttribute('credentialless', '');
	iframe.title = o.title || 'Widget';
	iframe.src = `${o.hostUrl ?? HOST_URL}#${id}`;

	const channel = new MessageChannel();
	const port = channel.port1;
	const flood = floodGuard(WIDGET_LIMITS.messagesPerSecond);
	const sends = rateLimiter(WIDGET_LIMITS.sendBurst, WIDGET_LIMITS.sendInterval);
	const copies = rateLimiter(WIDGET_LIMITS.copyBurst, WIDGET_LIMITS.copyInterval);
	const apis = rateLimiter(WIDGET_LIMITS.apiBurst, WIDGET_LIMITS.apiInterval);
	const gesture = () => (o.gesture ?? frameHasGesture)(iframe);
	let loads = 0;
	let ready = false;
	let destroyed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let height = -1;
	let raf = 0;

	const post = (m: ToFrame) => {
		if (!destroyed) port.postMessage(m);
	};
	const fail = (reason: FailReason) => {
		if (destroyed) return;
		clearTimeout(timer);
		clearInterval(heartbeat);
		o.onFail(reason);
	};
	// Heartbeat while the page is visible: a frame whose script never yields stops answering.
	// (In Chrome all sandboxed frames of a tab share one process, so such a script also
	// starves the other widgets; the page itself keeps running. Firefox and Safari run the
	// frame in the page's process: there the page stops too, and ./fuse.ts remembers it.)
	let waiting = 0;
	const heartbeat = setInterval(() => {
		if (!ready || document.hidden) return;
		if (waiting && performance.now() - waiting > WIDGET_LIMITS.hangMs) return fail('unresponsive');
		if (!waiting) (waiting = performance.now()), post({ t: 'ping' });
	}, WIDGET_LIMITS.hangMs / 3);

	// More load events are normal (the bootstrap's document.open/write/close fires one, and
	// so may the widget's own document.write). Leaving widget.html is seen on the port: its
	// other end closes with the document ('close' event), or, where that event does not
	// exist, it stops answering a ping.
	let pinged: ReturnType<typeof setTimeout> | undefined;
	iframe.addEventListener('load', () => {
		if (destroyed) return;
		if (++loads > 1) {
			if (ready && !('onclose' in port) && !pinged) {
				pinged = setTimeout(() => fail('navigated'), WIDGET_LIMITS.bootMs);
				post({ t: 'ping' });
			}
			return;
		}
		const init: InitMessage = {
			t: 'init',
			nonce: id,
			html: o.html,
			title: o.title,
			data: o.data,
			theme: o.theme,
			approved: o.approved,
			mode: o.mode,
			visible: o.visible,
			libs: libNames(),
		};
		iframe.contentWindow?.postMessage(init, '*', [channel.port2]);
		timer = setTimeout(() => !ready && fail('timeout'), WIDGET_LIMITS.bootMs);
	});
	// The host page itself never loading (blocked, offline) is a timeout too.
	timer = setTimeout(() => !loads && fail('timeout'), WIDGET_LIMITS.bootMs * 2);

	port.addEventListener('close', () => fail('navigated'));
	port.onmessage = (e) => {
		if (destroyed || !flood.allow()) return;
		const m = parseFrameMessage(e.data);
		if (!m) return;
		switch (m.t) {
			case 'ready':
				if (!ready) (ready = true), clearTimeout(timer), o.onReady();
				return;
			case 'loaded':
				return o.onLoaded();
			case 'pong':
				clearTimeout(pinged);
				pinged = undefined;
				waiting = 0;
				o.onAnswer?.();
				return;
			case 'resize':
				height = clampHeight(m.h);
				if (!raf) raf = requestAnimationFrame(() => ((raf = 0), !destroyed && o.onHeight(height)));
				return;
			case 'set':
				return o.onSet(m.v);
			case 'send': {
				const ok = gesture() && sends.take();
				if (ok) o.onSend(m.name, m.payload, m.label);
				return post({ t: 'reply', id: m.id, ok });
			}
			case 'copy': {
				if (!gesture() || !copies.take()) return post({ t: 'reply', id: m.id, ok: false });
				const clip = navigator.clipboard;
				if (!clip?.writeText) return post({ t: 'reply', id: m.id, ok: false });
				clip.writeText(m.text).then(
					() => post({ t: 'reply', id: m.id, ok: true }),
					() => post({ t: 'reply', id: m.id, ok: false }),
				);
				return;
			}
			case 'lib':
				loadLib(m.name).then(
					(source) => post({ t: 'lib', id: m.id, ok: true, source }),
					(err: unknown) => post({ t: 'lib', id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
				);
				return;
			case 'api': {
				if (!o.onApi) return post({ t: 'api', id: m.id, ok: false, status: 501, error: 'App API is not available' });
				if (!apis.take()) return post({ t: 'api', id: m.id, ok: false, status: 429, error: 'Too many API calls' });
				o.onApi({
					path: m.path,
					...(m.method ? { method: m.method } : {}),
					...(m.query ? { query: m.query } : {}),
					...(m.body !== undefined ? { body: m.body } : {}),
				}).then(
					(res) => post({ t: 'api', id: m.id, ok: !!res.ok, status: res.status ?? 200, body: (res.body ?? null) as Json }),
					(err: unknown) => post({ t: 'api', id: m.id, ok: false, status: 500, error: err instanceof Error ? err.message : String(err) }),
				);
				return;
			}
			case 'key':
				return o.onEscape();
		}
	};

	return {
		iframe,
		post,
		destroy() {
			if (destroyed) return;
			destroyed = true;
			clearTimeout(timer);
			clearTimeout(pinged);
			clearInterval(heartbeat);
			cancelAnimationFrame(raf);
			port.onmessage = null;
			port.close();
			iframe.remove();
		},
	};
}
