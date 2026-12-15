// A conversation waiting for the person (a permission, a form, a device
// action) while they are elsewhere: a system notification (notifications.ts),
// closed when they come back or answer.

import type { Chat } from './chat.svelte.ts';
import { ask as askNotification, show as showNote } from './notifications.ts';
import type { WaitingItem } from './types.ts';

export class Reminders {
	readonly chat: Chat;
	/** The notification shown for a waiting card, and that card's item id. */
	#note: Notification | null = null;
	#noteItem = 0;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	/** In the conversation's effect root (its constructor). */
	watch() {
		const chat = this.chat;
		// A conversation waiting for the person while they are elsewhere: a
		// system notification, after a short grace (clicking the address bar
		// or Alt-Tabbing should not ring).
		$effect(() => {
			const item = chat.waitingItem;
			const on = chat.s.notifyOn;
			const away = chat.hub.current !== chat || !chat.s.visible || !chat.s.focused;
			if (!item || !on || !away) {
				this.close();
				return;
			}
			if (this.#noteItem === item.id) return;
			const id = item.id;
			const timer = setTimeout(() => {
				if (chat.waitingItem?.id === id && chat.s.notifyOn && (chat.hub.current !== chat || !chat.s.visible || !chat.s.focused)) this.#show(item);
			}, 1200);
			return () => clearTimeout(timer);
		});
	}

	/** Show a system notification for a waiting card (the page is elsewhere). */
	#show(item: WaitingItem) {
		const chat = this.chat;
		const body =
			item.kind === 'permission'
				? item.title
				: item.kind === 'form'
					? (item.spec.title ?? 'A question waits for your answer')
					: item.request.action === 'camera'
						? 'Wants to use your camera'
						: item.request.action === 'files'
							? 'Asks you to choose files'
							: 'Wants to open a link';
		this.close();
		const note = showNote({ title: chat.title, body, tag: `webacp:${chat.conversation}`, onclick: () => { window.focus(); chat.hub.reveal(chat.conversation); note?.close(); } });
		if (note) {
			this.#note = note;
			this.#noteItem = item.id;
		}
	}

	close() {
		this.#note?.close();
		this.#note = null;
		this.#noteItem = 0;
	}

	/** Ask for notification permission (from a click in the sidebar) and turn
	 * on the "a conversation needs you" reminders. */
	async enableNotifications() {
		const p = await askNotification();
		if (p === 'granted') {
			this.chat.s.notifyOn = true;
			localStorage.setItem('webacp.notify', 'on');
			this.chat.toast('Notifications are on: you will hear about a conversation that needs you while you are elsewhere.');
		} else if (p === 'denied') {
			this.chat.toast('Notifications are blocked in this browser. The list still shows a yellow dot when a conversation waits.');
		} else {
			this.chat.toast('This browser cannot show notifications. The list shows a yellow dot instead.');
		}
	}
}
