// The page's service worker (/app/sw.js, scope /app/): it exists for one thing, showing what the
// person's computer pushed while the page was closed (src/chat/push.ts subscribes; the computer
// encrypts to this browser and sends). No fetch handler: it caches nothing and changes no
// request. A click opens the conversation, in a window that is open already or a new one.
import { type PushNote, notificationFor, openUrl } from './push-message.ts';

interface WindowClientLike {
	url: string;
	focus(): Promise<unknown>;
	postMessage(message: unknown): void;
}
interface Worker {
	registration: { scope: string; showNotification(title: string, options: { body: string; tag: string; data: unknown }): Promise<void> };
	clients: { claim(): Promise<void>; matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<WindowClientLike[]>; openWindow(url: string): Promise<unknown> };
	navigator: { language: string };
	skipWaiting(): Promise<void>;
	addEventListener(type: string, listener: (event: any) => void): void;
}
const sw = self as unknown as Worker;

sw.addEventListener('install', (event) => event.waitUntil(sw.skipWaiting()));
sw.addEventListener('activate', (event) => event.waitUntil(sw.clients.claim()));

sw.addEventListener('push', (event) => {
	let payload: unknown = null;
	try {
		payload = event.data?.json();
	} catch {
		// Not JSON: the generic notification below.
	}
	const note = notificationFor(payload, sw.navigator.language);
	event.waitUntil(sw.registration.showNotification(note.title, { body: note.body, tag: note.tag, data: note.data }));
});

sw.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const data = event.notification.data as PushNote['data'] | undefined;
	event.waitUntil(
		(async () => {
			const windows = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
			const open = windows.find((w) => w.url.startsWith(sw.registration.scope));
			if (!open) return void (await sw.clients.openWindow(openUrl(sw.registration.scope, data)));
			await open.focus().catch(() => {});
			open.postMessage({ type: 'genui:push', ...data });
		})(),
	);
});
