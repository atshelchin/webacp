// ---- History (this page's own list, per device) ------------------------------------
// The conversation list: kept per device and shared by every tab
// (history-sync.ts), merged with the conversations the device recorded in
// the app's folder, titled by the first prompt, the agent or the person, and
// a recorded conversation shown from the device's record.

import type { Attachment } from '../files/files.ts';
import type { Chat } from './chat.svelte.ts';
import { dropTranscript } from './transcripts.ts';
import type { SyncState } from './history-sync.ts';
import type { HistoryEntry, Recorded } from './types.ts';
import { loadJson, message, nextId, recordFile, said } from './util.ts';

/** Text blocks the page adds to a prompt, not written by the person. */
const PAGE_NOTE = /^\((Voice conversation:|This continues an earlier conversation)/;

/** The title's claim as a total order: the person's own title beats an
 * agent's, which beats the first-prompt one; within a rank the newer wins,
 * then the text (a deterministic tiebreak). Taking the max keeps the
 * person's title whichever order two tabs merge in. */
const titleRank = (e: HistoryEntry) => (e.titleBy === 'user' ? 2 : e.titleBy === 'agent' ? 1 : 0);
function laterTitle(a: HistoryEntry, b: HistoryEntry): HistoryEntry {
	if (titleRank(a) !== titleRank(b)) return titleRank(a) > titleRank(b) ? a : b;
	if ((a.titleAt ?? 0) !== (b.titleAt ?? 0)) return (a.titleAt ?? 0) > (b.titleAt ?? 0) ? a : b;
	return a.title >= b.title ? a : b;
}
/** Two states of one conversation combine field by field: the other fields
 * take the newer state, the title takes the stronger claim. Commutative and
 * idempotent, so every tab converges on the person's title. */
export function resolveHistoryEntry(a: HistoryEntry, b: HistoryEntry): HistoryEntry {
	const newer = b.updated > a.updated || (b.updated === a.updated && JSON.stringify(b) > JSON.stringify(a)) ? b : a;
	const titled = laterTitle(a, b);
	return { ...newer, title: titled.title, titleBy: titled.titleBy, titleAt: titled.titleAt };
}
export const isUserTitle = (e: HistoryEntry) => e.titleBy === 'user';

export class Conversations {
	readonly chat: Chat;
	/** The session the current one went on from (its list entry moves to this one). */
	continued = '';

	constructor(chat: Chat) {
		this.chat = chat;
	}

	#forgottenKey() {
		return `webacp.forgotten.${this.chat.pairing?.current ?? ''}`;
	}

	#historyKey() {
		return `webacp.history.${this.chat.pairing?.current ?? ''}`;
	}

	loadHistory() {
		try {
			this.chat.history = JSON.parse(localStorage.getItem(this.#historyKey()) ?? '[]');
		} catch {
			this.chat.history = [];
		}
	}

	remember(text: string) {
		const chat = this.chat;
		if (!chat.sessionId) return;
		if (this.continued && !chat.history.some((h) => h.sessionId === chat.sessionId)) {
			const before = chat.history.find((h) => h.sessionId === this.continued);
			if (before) {
				chat.history = chat.history.filter((h) => h !== before);
				text = before.title;
				chat.history.unshift({ ...before, sessionId: chat.sessionId, agent: chat.agentId, agentName: chat.agentName, record: recordFile(chat.sessionId), segments: [...(before.segments ?? [before.sessionId]), chat.sessionId] });
			}
		}
		this.continued = '';
		const existing = chat.history.find((h) => h.sessionId === chat.sessionId);
		const now = Date.now();
		const entry: HistoryEntry = existing ?? {
			sessionId: chat.sessionId,
			agent: chat.agentId,
			agentName: chat.agentName,
			cwd: chat.cwd,
			title: text.replace(/\s+/g, ' ').slice(0, 60),
			updated: now,
			titleAt: now,
			// The device records sessions in the app's folder under this name.
			...(chat.inAppFolder ? { record: recordFile(chat.sessionId) } : {})
		};
		entry.updated = now;
		chat.history = this.#commitHistory([entry, ...chat.history.filter((h) => h.sessionId !== entry.sessionId)]).entries;
	}

	/** The one way out for changes to the list shared by every tab. */
	#commitHistory(entries: HistoryEntry[], forgotten: string[] = []): SyncState<HistoryEntry> {
		return this.chat.s.sync.publish(this.chat.pairing?.current ?? '', entries, forgotten);
	}

	forgetHistory(entry: HistoryEntry) {
		const chat = this.chat;
		if (chat.device) dropTranscript(chat.device.id, entry.sessionId);
		// The computer keeps its record; every tab's list stops showing it.
		const forgotten = entry.record ? [...loadJson<string[]>(this.#forgottenKey(), []), entry.sessionId] : [];
		chat.history = this.#commitHistory(chat.history.filter((h) => h.sessionId !== entry.sessionId), forgotten).entries;
	}

	/** Name the current conversation (the `set_conversation_title` tool).
	 * `locked`: the person named it, so this changes nothing. */
	setConversationTitle(title: string): 'set' | 'unchanged' | 'locked' | 'none' {
		const chat = this.chat;
		const id = chat.conversation;
		if (!id) return 'none';
		const entry = chat.history.find((h) => h.sessionId === id);
		if (entry?.titleBy === 'user') return 'locked';
		if (entry && entry.titleBy === 'agent' && entry.title === title) return 'unchanged';
		const now = Date.now();
		const next: HistoryEntry = entry
			? { ...($state.snapshot(entry) as HistoryEntry), title, titleBy: 'agent', titleAt: now }
			: { sessionId: id, agent: chat.agentId, agentName: chat.agentName, cwd: chat.cwd, title, updated: now, titleAt: now, titleBy: 'agent', ...(chat.inAppFolder ? { record: recordFile(id) } : {}) };
		chat.history = this.#commitHistory([next, ...chat.history.filter((h) => h.sessionId !== id)]).entries;
		// Another tab may have locked it at the same instant: the merge keeps
		// the person's title, so report what actually happened.
		return chat.history.find((h) => h.sessionId === id)?.titleBy === 'user' ? 'locked' : 'set';
	}

	/** The person renamed a conversation (`Sidebar`): their title is final. */
	renameConversation(sessionId: string, title: string) {
		const chat = this.chat;
		const text = title.replace(/\s+/g, ' ').trim().slice(0, 80);
		const entry = chat.history.find((h) => h.sessionId === sessionId);
		if (!entry || !text) return;
		if (entry.titleBy === 'user' && entry.title === text) return;
		const next: HistoryEntry = { ...($state.snapshot(entry) as HistoryEntry), title: text, titleBy: 'user', titleAt: Date.now() };
		chat.history = this.#commitHistory([next, ...chat.history.filter((h) => h.sessionId !== sessionId)]).entries;
	}

	/** Merge the conversations the device recorded in this app's folder into
	 * the list (they are there from any browser, any computer they moved to). */
	async loadRecorded() {
		const chat = this.chat;
		const folder = chat.info?.workspace;
		if (!folder || chat.status !== 'online') return;
		chat.loadLoop();
		let recorded: Recorded[];
		try {
			recorded = (await chat.conn!.request<{ conversations: Recorded[] }>('_webacp/conversations')).conversations;
		} catch {
			return;
		}
		const forgotten = new Set(loadJson<string[]>(this.#forgottenKey(), []));
		// One entry per conversation: its earlier sessions (other agents) leave the list.
		const earlier = new Set(recorded.flatMap((r) => (r.segments ?? []).map((s) => s.sessionId).filter((id) => id !== r.sessionId)));
		const history = chat.history.filter((h) => !earlier.has(h.sessionId));
		for (const r of recorded) {
			const segments = r.segments?.map((s) => s.sessionId) ?? [r.sessionId];
			const known = history.find((h) => h.sessionId === r.sessionId);
			if (known) {
				// The record's title is only a fallback: a name the agent or the
				// person set is kept.
				known.record = r.file;
				known.segments = segments;
				if (!known.titleBy && r.title) known.title = said(r.title);
				continue;
			}
			if (segments.some((id) => forgotten.has(id))) continue;
			const agent = r.agent ?? '';
			// Where it worked (devices from 0.3.13 on record every session), if still shared.
			const cwd = r.cwd && chat.info?.roots.some((root) => r.cwd!.startsWith(root)) ? r.cwd : folder;
			history.push({ sessionId: r.sessionId, agent, agentName: chat.info?.agents.find((a) => a.id === agent)?.name ?? agent, cwd, title: r.title || 'Conversation', updated: r.updated, record: r.file, segments });
		}
		history.sort((a, b) => b.updated - a.updated);
		chat.history = this.#commitHistory(history, [...forgotten]).entries;
	}

	/** Show a conversation from the device's record of it (another browser,
	 * another computer: this browser kept no copy). */
	async showRecord(sessionIds: string[], generation: number): Promise<boolean> {
		const chat = this.chat;
		const records: any[] = [];
		try {
			for (const sessionId of sessionIds) {
				for (let offset: number | null = 0; offset !== null; ) {
					const page: { entries: any[]; next: number | null } = await chat.conn!.request('_webacp/conversations/read', { sessionId, offset });
					records.push(...page.entries);
					offset = page.next;
				}
			}
		} catch (error) {
			if (generation === chat.generation) chat.notice(`Could not read this conversation from your computer: ${message(error)}`, 'error');
			return false;
		}
		if (generation !== chat.generation) return true;
		chat.items = [];
		chat.figures = 0;
		chat.replay = 'show'; // figures come back from their tool calls
		try {
			for (const { from, msg } of records) {
				if (from === 'page' && msg?.method === 'session/prompt') {
					const blocks: any[] = msg.params?.prompt ?? [];
					const text = blocks.filter((b) => b.type === 'text' && !PAGE_NOTE.test(b.text ?? '')).map((b) => b.text).join('\n\n');
					const files = blocks.filter((b) => b.type !== 'text').map((b) => ({ name: b.resource?.uri?.split('/').pop() ?? b.type, kind: (b.type === 'image' ? 'image' : 'text') as Attachment['kind'] }));
					chat.turns.closeThought();
					chat.items.push({ kind: 'user', id: nextId(), text, ...(files.length ? { attachments: files } : {}) });
				} else if (from === 'agent' && msg?.method === 'session/update') {
					const u = msg.params?.update ?? {};
					if (u.sessionUpdate !== 'current_mode_update' && u.sessionUpdate !== 'config_option_update') chat.turns.onUpdate(u);
				}
			}
			chat.turns.closeThought();
		} finally {
			chat.replay = null;
		}
		return true;
	}
}
