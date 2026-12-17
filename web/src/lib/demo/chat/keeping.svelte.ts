// ---- Keeping conversations ----------------------------------------------
// A conversation kept in this browser as the page showed it (transcripts.ts),
// saved as it changes, read back when it is opened again, and this tab's
// conversation brought back after a reload.

import { base64ToBytes, safeBlobMime } from '../files/files.ts';
import { loadTranscript, saveTranscript } from './transcripts.ts';
import type { DeviceInfo, Item, Restored } from './types.ts';
import { ChatPart, loadJson, nextId, saveJson } from './util.ts';

/** The answer kept for a permission request still open when the page went away. */
export const RELOADED = 'webacp:reloaded';
/** What earlier versions kept instead. */
const LEGACY_RELOADED = 'No answer (the page was reloaded)';

export class Keeping extends ChatPart {
	#saveTimer: ReturnType<typeof setTimeout> | undefined;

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
		saveJson(`webacp.current.${device}`, current, 'sessionStorage');
		saveJson(`webacp.last.${device}`, current);
	}

	/** A kept transcript, with what can no longer be answered closed. */
	async transcript(sessionId: string): Promise<{ items: Item[]; figures: number } | null> {
		const device = this.chat.device?.id;
		const kept = device ? await loadTranscript(device, sessionId) : undefined;
		if (!kept?.items?.length) return null;
		const items = (kept.items as any[]).map((item) => {
			const copy = { ...item, id: nextId() };
			delete copy.rpcId;
			// Not answered before the page went: closed here, shown as such (not as a choice anyone made); a request
			// the agent still waits on comes again as a live card, which takes its place (Thread.svelte).
			if (copy.kind === 'permission' && (!copy.answer || copy.answer === LEGACY_RELOADED)) copy.answer = RELOADED;
			if (copy.kind === 'form' && copy.values === undefined) copy.values = null;
			if (copy.kind === 'device' && !copy.outcome) copy.outcome = 'expired';
			if (copy.kind === 'user' && copy.audio?.data) {
				const bytes = Uint8Array.from(atob(copy.audio.data), (c) => c.charCodeAt(0));
				copy.audio = { ...copy.audio, url: URL.createObjectURL(new Blob([bytes], { type: copy.audio.mime ?? 'audio/wav' })) };
			}
			if (copy.kind === 'user' && Array.isArray(copy.attachments)) {
				copy.attachments = copy.attachments.map((att: any) => {
					const nextAtt = { ...att };
					delete nextAtt.url;
					if (typeof nextAtt.data === 'string' && nextAtt.data && typeof URL?.createObjectURL === 'function') {
						try {
							const bytes = base64ToBytes(nextAtt.data);
							nextAtt.url = URL.createObjectURL(new Blob([bytes], { type: safeBlobMime(nextAtt.mime ?? '', nextAtt.name ?? '') }));
						} catch {
							// Ignore malformed base64 in stale stored item.
						}
					}
					return nextAtt;
				});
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
		const current = loadJson<Restored | null>(pointer, null, 'sessionStorage');
		const last = current?.sessionId ? current : loadJson<Restored | null>(`webacp.last.${device}`, null);
		if (!last?.sessionId) return;
		if (!current?.sessionId) saveJson(pointer, last, 'sessionStorage');
		const conn = chat.conn;
		const kept = await this.transcript(last.sessionId);
		if (!kept || chat.items.length || chat.conn !== conn || chat.device?.id !== device) return;
		chat.items = kept.items;
		chat.figures = kept.figures;
		const wantAgent = last.targetAgent || last.agent;
		if (loaded.agents.some((a) => a.id === wantAgent && a.available)) chat.agentId = wantAgent;
		else if (loaded.agents.length && !loaded.agents.some((a) => a.id === chat.agentId && a.available)) {
			chat.agentId = loaded.agents.find((a) => a.available)?.id ?? wantAgent;
		}
		if (last.cwd) chat.cwd = last.cwd;
		chat.agentName = loaded.agents.find((a) => a.id === chat.agentId)?.name ?? chat.agentId;
		chat.offerResume = false;
		chat.restored = last;
		chat.config.cachedOptions();
	}
}
