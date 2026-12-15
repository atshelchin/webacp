// The browser behind the engine's seams (`ChatEnv`). Tests replace any part.
import type { Json } from '../core/protocol.ts';
import { openScanner, scannerAvailable } from '../scan/scan.ts';
import { createStorage } from '../storage.ts';
import { createSurfaces } from '../core/surfaces.ts';
import { browserCodec, readAttachment } from './attachments.ts';
import { indexedDbTranscripts, memoryTranscripts } from './transcripts.ts';
import type { AudioOut, ChatEnv, PrefStore, TranscriptStore } from './types.ts';
import { unlockAudio } from './voice-base.ts';
import { loadVoiceKit, voiceKitNow } from './voice-load.ts';
import { memoryPrefs } from './util.ts';

/** The browser's audio (./voice.ts browserAudioOut, in the voice chunk). A tap's unlock works
 * before that code has come (./voice-base.ts unlockAudio, the same <audio> element); the rest is
 * only asked for by the speaker, which is made once the chunk is there. */
function lazyAudio(language: () => string): AudioOut {
	let real: AudioOut | null = null;
	const out = () => (real ??= voiceKitNow()!.browserAudioOut(language));
	return new Proxy({} as AudioOut, {
		get(_, key) {
			if (!voiceKitNow()) return key === 'unlock' ? () => void unlockAudio() : key === 'stop' ? () => {} : undefined;
			return Reflect.get(out(), key);
		},
	});
}

function store(get: () => Storage | undefined): PrefStore {
	try {
		const s = get();
		if (s) return s;
	} catch {
		// the getter throws in some sandboxes
	}
	return memoryPrefs();
}

/** IndexedDB until its first failure, then memory for the page's life. */
function resilientTranscripts(name: string): TranscriptStore {
	const memory = memoryTranscripts();
	let primary: TranscriptStore | null = null;
	try {
		if (globalThis.indexedDB) primary = indexedDbTranscripts(name, globalThis.indexedDB);
	} catch {
		primary = null;
	}
	const call = async <T>(op: (s: TranscriptStore) => Promise<T>): Promise<T> => {
		if (primary) {
			try {
				return await op(primary);
			} catch {
				primary = null;
			}
		}
		return op(memory);
	};
	return {
		get: (k) => call((s) => s.get(k)),
		put: (k, v) => call((s) => s.put(k, v)),
		delete: (k) => call((s) => s.delete(k)),
		list: (p) => call((s) => s.list(p)),
	};
}

const live = new Set<Notification>();

/** Web Push through the page's service worker (src/app/sw.ts at ./sw.js, scope: the app's folder).
 * The worker is registered only when the person turns push on. */
function browserPush(): ChatEnv['push'] {
	if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || typeof PushManager !== 'function' || typeof Notification !== 'function') return undefined;
	const text = (bytes: ArrayBuffer | null) => {
		if (!bytes) return '';
		let s = '';
		for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
		return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	};
	const info = (sub: PushSubscription) => {
		const key = sub.options?.applicationServerKey ?? null;
		return { endpoint: sub.endpoint, p256dh: text(sub.getKey('p256dh')), auth: text(sub.getKey('auth')), ...(key ? { key: text(key) } : {}) };
	};
	const registered = () => navigator.serviceWorker.getRegistration('./');
	return {
		supported: () => true,
		origin: location.origin,
		async current() {
			const sub = await (await registered())?.pushManager.getSubscription();
			return sub ? info(sub) : null;
		},
		async subscribe(key) {
			const registration = (await registered()) ?? (await navigator.serviceWorker.register('./sw.js', { scope: './' }));
			await navigator.serviceWorker.ready;
			// A copy with a plain ArrayBuffer behind it, as the push manager wants.
			return info(await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: new Uint8Array(key) }));
		},
		async unsubscribe() {
			await (await (await registered())?.pushManager.getSubscription())?.unsubscribe();
		},
		onMessage(listener) {
			const on = (event: MessageEvent) => listener(event.data);
			navigator.serviceWorker.addEventListener('message', on);
			return () => navigator.serviceWorker.removeEventListener('message', on);
		},
	};
}

export function browserEnv(appId: string): ChatEnv {
	const win = globalThis as typeof globalThis & Window;
	const language = () => globalThis.navigator?.language ?? 'en';
	return {
		prefs: store(() => globalThis.localStorage),
		session: store(() => globalThis.sessionStorage),
		kv: createStorage(appId),
		transcripts: resilientTranscripts(`genui-chat:${appId}`),
		fetch: (input, init) => globalThis.fetch(input, init),
		broadcast: (name) => (typeof BroadcastChannel === 'function' ? (new BroadcastChannel(name) as unknown as ReturnType<ChatEnv['broadcast']>) : null),
		onStorage(listener) {
			const handler = (e: StorageEvent) => listener(e.key);
			win.addEventListener?.('storage', handler);
			return () => win.removeEventListener?.('storage', handler);
		},
		location: {
			hash: () => globalThis.location?.hash ?? '',
			replaceHash(hash) {
				if (!globalThis.location || globalThis.location.hash === hash || (!hash && !globalThis.location.hash)) return;
				// Replaced, not pushed: the back button stays the person's.
				globalThis.history?.replaceState(globalThis.history.state, '', `${location.pathname}${location.search}${hash}`);
			},
		},
		onWindow(event, listener) {
			if (event === 'visible' || event === 'hidden') {
				const handler = () => (document.visibilityState === 'visible') === (event === 'visible') && listener();
				globalThis.document?.addEventListener('visibilitychange', handler);
				return () => globalThis.document?.removeEventListener('visibilitychange', handler);
			}
			win.addEventListener?.(event, listener);
			return () => win.removeEventListener?.(event, listener);
		},
		visible: () => (globalThis.document ? document.visibilityState === 'visible' : true),
		focused: () => (globalThis.document ? document.hasFocus() : true),
		now: () => Date.now(),
		setTimeout: (fn, ms) => setTimeout(fn, ms),
		clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
		setInterval: (fn, ms) => setInterval(fn, ms),
		clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
		frame(fn) {
			if (typeof requestAnimationFrame !== 'function') {
				const t = setTimeout(fn, 16);
				return () => clearTimeout(t);
			}
			const id = requestAnimationFrame(fn);
			return () => cancelAnimationFrame(id);
		},
		push: browserPush(),
		notifications: {
			permission: () => (typeof Notification === 'function' ? Notification.permission : 'unsupported'),
			async ask() {
				if (typeof Notification !== 'function') return 'unsupported';
				if (Notification.permission !== 'default') return Notification.permission;
				try {
					return await Notification.requestPermission();
				} catch {
					return 'denied';
				}
			},
			show(note) {
				if (typeof Notification !== 'function' || Notification.permission !== 'granted') return null;
				try {
					const n = new Notification(note.title, { body: note.body, tag: note.tag });
					// Keep a reference: a garbage-collected Notification fires no click.
					live.add(n);
					n.onclick = () => {
						note.onclick?.();
						n.close();
					};
					n.onclose = () => live.delete(n);
					return n;
				} catch {
					return null;
				}
			},
		},
		createSurfaces,
		readAttachment: (file) => readAttachment(file, browserCodec),
		shrinkImage: (source, maxSide, quality) => browserCodec.shrink(source, maxSide, quality),
		// The voice chunk comes with the first use of the microphone or the speaker.
		openMic: async (options) => (await loadVoiceKit()).openBrowserMic(options),
		callPlayer: async () => new (await loadVoiceKit()).PcmPlayer(),
		audio: lazyAudio(language),
		download(name, mime, data) {
			const url = URL.createObjectURL(typeof data === 'string' ? new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: mime }) : data);
			const a = document.createElement('a');
			a.href = url;
			a.download = name;
			a.rel = 'noopener';
			a.click();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		},
		openUrl: (url) => void window.open(url, '_blank', 'noopener,noreferrer'),
		device: {
			async info() {
				const nav = navigator as any;
				const battery = nav.getBattery ? await nav.getBattery().catch(() => null) : null;
				const out: Record<string, Json> = {
					userAgent: navigator.userAgent,
					platform: nav.userAgentData?.platform ?? navigator.platform,
					languages: [...navigator.languages],
					timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
					localTime: new Date().toString(),
					screen: { width: screen.width, height: screen.height, pixelRatio: devicePixelRatio },
					window: { width: innerWidth, height: innerHeight },
					colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
					online: navigator.onLine,
					hardwareConcurrency: navigator.hardwareConcurrency,
				};
				if (typeof nav.userAgentData?.mobile === 'boolean') out.mobile = nav.userAgentData.mobile;
				if (nav.connection) out.connection = { type: String(nav.connection.effectiveType ?? ''), downlinkMbps: Number(nav.connection.downlink ?? 0) };
				if (battery) out.battery = { level: battery.level, charging: battery.charging };
				return out;
			},
			async location(precise) {
				if (!navigator.geolocation) throw new Error('This browser has no location access.');
				const position = await new Promise<GeolocationPosition>((resolve, reject) =>
					navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: precise, timeout: 30_000 }),
				);
				const c = position.coords;
				return { latitude: c.latitude, longitude: c.longitude, accuracyMeters: c.accuracy, altitude: c.altitude, at: new Date(position.timestamp).toISOString() };
			},
			clipboardRead: () => navigator.clipboard.readText(),
			clipboardWrite: (text) => navigator.clipboard.writeText(text),
		},
		scan: { available: scannerAvailable, open: openScanner },
		language,
	};
}
