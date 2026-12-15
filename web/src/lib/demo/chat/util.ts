// Small helpers the chat's parts share: item ids, versions, titles, errors,
// and reading what this browser kept.

import type { Chat } from './chat.svelte.ts';

/** Every part operates on the same reactive conversation. */
export abstract class ChatPart {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}
}

let nextItemId = 1;
/** A new id for a transcript item, a queued message or a toast (one counter for the page). */
export const nextId = () => nextItemId++;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

export { atLeast, message } from '../../../../../clients/ts/util.ts';
export { recordFile } from '../../../../../clients/ts/history.ts';

/** A conversation title without the notes webacp and the page put around what was said (records of older webacp
 * kept them): "(Voice conversation: …)", "[Voice message, transcribed on this computer] …". */
export function said(title: string): string {
	const t = title.trim();
	if (/^\[The person sent a voice message/.test(t)) return 'Voice message';
	const words = t.replace(/^\[Voice message, transcribed on this computer\]\s*/, '').replace(/^\([^)]*\)\s*/, '');
	return words.trim() || (t.startsWith('(') ? 'Voice conversation' : t);
}

type Store = 'localStorage' | 'sessionStorage';

export function loadJson<T>(key: string, fallback: T, store: Store = 'localStorage'): T {
	try {
		const value = JSON.parse(globalThis[store].getItem(key) ?? 'null');
		if (fallback !== null && (typeof value !== typeof fallback || Array.isArray(value) !== Array.isArray(fallback))) return fallback;
		return value ?? fallback;
	} catch {
		return fallback;
	}
}

// An unavailable or full browser cache must not interrupt a live turn.
// Only for recoverable UI state, never credentials or authorization.
export function saveJson(key: string, value: unknown, store: Store = 'localStorage') {
	try {
		const json = JSON.stringify(value);
		const storage = globalThis[store];
		if (storage.getItem(key) !== json) storage.setItem(key, json);
	} catch {
		console.warn('Could not save chat preferences or history in this browser.');
	}
}
