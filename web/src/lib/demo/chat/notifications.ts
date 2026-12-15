// System notifications in one place: asking (only from the person's click:
// browsers ignore it otherwise) and showing while the page may be in the
// background. The `notify` page tool and a conversation that waits for the
// person both come through here. Without a service worker a notification
// lives only as long as the page does; that is enough for a page in another
// tab, which keeps running.

const live = new Set<Notification>();

export const supported = () => typeof window !== 'undefined' && 'Notification' in window;

export const permission = (): NotificationPermission | 'unsupported' => (supported() ? Notification.permission : 'unsupported');

/** Ask the browser for permission. Call it from a click: Chrome and Firefox
 * ignore a request without a user gesture. */
export async function ask(): Promise<NotificationPermission | 'unsupported'> {
	if (!supported()) return 'unsupported';
	if (Notification.permission !== 'default') return Notification.permission;
	try {
		return await Notification.requestPermission();
	} catch {
		return 'denied';
	}
}

/** Show one without asking. Returns null when it cannot (not granted,
 * unsupported, or the browser refused to build it). */
export function show(note: { title: string; body?: string; tag?: string; onclick?: () => void }): Notification | null {
	if (!supported() || Notification.permission !== 'granted') return null;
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
}
