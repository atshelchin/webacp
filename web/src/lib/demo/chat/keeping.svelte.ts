// ---- Keeping conversations ----------------------------------------------
// A conversation kept in this browser as the page showed it (transcripts.ts),
// saved as it changes, read back when it is opened again, and this tab's
// conversation brought back after a reload.

import type { Chat } from './chat.svelte.ts';
import { loadTranscript, saveTranscript } from './transcripts.ts';
import type { DeviceInfo, Item, Restored } from './types.ts';
import { loadJson, loadSessionJson, nextId } from './util.ts';

export class Keeping {
	readonly chat: Chat;
	#saveTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	/** In the conversation's effect root (its constructor). */
	watch() {
		// Keep the conversation in this browser as it changes (a reload brings it back).
		$effect(() => {
			const last = this.chat.items.at(-1) as any;
			void [this.chat.items.length, last?.text?.length, last?.status, last?.answer, last?.values, last?.outcome];
			this.scheduleSave();
		});
	}

	#disposed = false;

	flush() {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#saveTimer !== undefined) {
			clearTimeout(this.#saveTimer);
			this.#save();
		}
	}

	scheduleSave() {
		if (this.#disposed) return;
		clearTimeout(this.#saveTimer);
		this.#saveTimer = setTimeout(() => {
			this.#saveTimer = undefined;
			this.#save();
		}, 600);
	}

	#save() {
		const chat = this.chat;
		const device = chat.device?.id;
		if (!device || !chat.sessionId || !chat.items.length || chat.replay) return;
		saveTranscript(device, chat.sessionId, { items: $state.snapshot(chat.items) as unknown[], figures: chat.figures, saved: Date.now() });
		// A background conversation may finish later. Never let it take over this tab's pointer.
		if (chat.hub.current !== chat) return;
		const current = { sessionId: chat.sessionId, agent: chat.agentId, cwd: chat.cwd, record: chat.history.find((h) => h.sessionId === chat.sessionId)?.record };
		// This tab's pointer, restored on refresh; the global key is only a
		// fallback for a brand-new tab that has no pointer of its own.
		try {
			const json = JSON.stringify(current);
			sessionStorage.setItem(`webacp.current.${device}`, json);
			localStorage.setItem(`webacp.last.${device}`, json);
		} catch (error) {
			// A full storage quota must not prevent closing the socket on navigation.
			console.warn('Could not remember the current conversation', error);
		}
	}

	/** A kept transcript, with what can no longer be answered closed. */
	async transcript(sessionId: string): Promise<{ items: Item[]; figures: number } | null> {
		const device = this.chat.device?.id;
		const kept = device ? await loadTranscript(device, sessionId) : undefined;
		if (!kept?.items?.length) return null;
		const items = (kept.items as any[]).map((item) => {
			const copy = { ...item, id: nextId() };
			delete copy.rpcId;
			if (copy.kind === 'permission' && !copy.answer) copy.answer = 'No answer (the page was reloaded)';
			if (copy.kind === 'form' && copy.values === undefined) copy.values = null;
			if (copy.kind === 'device' && !copy.outcome) copy.outcome = 'expired';
			if (copy.kind === 'user' && copy.audio?.data) {
				const bytes = Uint8Array.from(atob(copy.audio.data), (c) => c.charCodeAt(0));
				copy.audio = { ...copy.audio, url: URL.createObjectURL(new Blob([bytes], { type: copy.audio.mime ?? 'audio/wav' })) };
			}
			return copy as Item;
		});
		return { items, figures: kept.figures ?? 0 };
	}

	/** After a reload: this tab's conversation, as it was. Its agent is not
	 * taken back: the parked pool belongs to the pairing key, shared with
	 * every other tab, so resuming by sessionId here could steal another
	 * tab's agent. The next message reopens the session (or reads the
	 * device's record) and starts a new agent. */
	async restoreLast(loaded: DeviceInfo) {
		const chat = this.chat;
		if (chat.s.restoreTried || chat.items.length || chat.phase !== 'idle' || chat.sessionId) return;
		chat.s.restoreTried = true;
		const device = chat.device?.id ?? '';
		const pointer = `webacp.current.${device}`;
		const current = loadSessionJson<Restored | null>(pointer, null);
		const last = current?.sessionId ? current : loadJson<Restored | null>(`webacp.last.${device}`, null);
		if (!last?.sessionId) return;
		if (!current?.sessionId) sessionStorage.setItem(pointer, JSON.stringify(last));
		const conn = chat.conn;
		const kept = await this.transcript(last.sessionId);
		if (!kept || chat.items.length || chat.conn !== conn || chat.device?.id !== device) return;
		chat.items = kept.items;
		chat.figures = kept.figures;
		if (loaded.agents.some((a) => a.id === last.agent && a.available)) chat.agentId = last.agent;
		if (last.cwd) chat.cwd = last.cwd;
		chat.agentName = loaded.agents.find((a) => a.id === last.agent)?.name ?? last.agent;
		chat.offerResume = false;
		chat.restored = last;
	}
}
