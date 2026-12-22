// ---- History (this page's own list, per device) ------------------------------------
// The conversation list: kept per device and shared by every tab
// (history-sync.ts), merged with the conversations the device recorded in
// the app's folder, titled by the first prompt, the agent or the person, and
// a recorded conversation shown from the device's record.

import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';
import type { Attachment } from '../files/files.ts';
import { catchUp } from './catch-up.ts';
import { dropTranscript } from './transcripts.ts';
import type { SyncState } from './history-sync.ts';
import type { HistoryEntry, Item, Recorded, SentAttachment } from './types.ts';
import { ChatPart, loadJson, message, nextId, recordFile, said } from './util.ts';

/** Text blocks the page adds to a prompt, not written by the person. */
const PAGE_NOTE = /^\((Voice conversation:|This continues an earlier conversation)/;

export { isUserTitle, resolveHistoryEntry } from '../../../../../clients/ts/history.ts';

export class Conversations extends ChatPart {
	/** The session the current one went on from (its list entry moves to this one). */
	continued = '';

	#forgottenKey() {
		return `webacp.forgotten.${this.chat.pairing?.current ?? ''}`;
	}

	loadHistory() {
		this.chat.history = this.chat.s.sync.read(this.chat.pairing?.current ?? '').entries;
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
		// Even a local-only session can still be present in another tab.
		chat.history = this.#commitHistory(chat.history, [...(entry.segments ?? []), entry.sessionId]).entries;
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
		const next: HistoryEntry = { ...($state.snapshot(entry) as HistoryEntry), title: text, titleBy: 'user', titleAt: Math.max(Date.now(), (entry.titleAt ?? 0) + 1) };
		chat.history = this.#commitHistory([next, ...chat.history.filter((h) => h.sessionId !== sessionId)]).entries;
	}

	/** Update which agent is bound to a conversation after an in-place handoff. */
	updateAgent(sessionId: string, agent: string, agentName: string) {
		const chat = this.chat;
		const entry = chat.history.find((h) => h.sessionId === sessionId);
		if (!entry || entry.agent === agent) return;
		const next: HistoryEntry = {
			...($state.snapshot(entry) as HistoryEntry),
			agent,
			agentName,
			updated: Math.max(Date.now(), (entry.updated ?? 0) + 1)
		};
		chat.history = this.#commitHistory([next, ...chat.history.filter((h) => h.sessionId !== sessionId)]).entries;
	}

	/** Merge the conversations the device recorded in this app's folder into
	 * the list (they are there from any browser, any computer they moved to). */
	async loadRecorded() {
		const chat = this.chat;
		const folder = chat.info?.workspace;
		const conn = chat.conn;
		const device = chat.pairing?.current;
		if (!folder || !conn || chat.status !== 'online') return;
		chat.loadLoop();
		let recorded: Recorded[];
		try {
			recorded = (await conn.request<{ conversations: Recorded[] }>('_webacp/conversations')).conversations;
		} catch {
			return;
		}
		if (conn !== chat.conn || device !== chat.pairing?.current || folder !== chat.info?.workspace) return;
		const forgotten = new Set(loadJson<string[]>(this.#forgottenKey(), []));
		const history = new Map(chat.history.map((e) => [e.sessionId, e]));
		for (const r of recorded) {
			const segments = r.segments?.map((s) => s.sessionId) ?? [r.sessionId];
			const known = history.get(r.sessionId);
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
			history.set(r.sessionId, { sessionId: r.sessionId, agent, agentName: chat.info?.agents.find((a) => a.id === agent)?.name ?? agent, cwd, title: r.title || 'Conversation', updated: r.updated, record: r.file, segments });
		}
		chat.history = this.#commitHistory([...history.values()]).entries;
	}

	/** Show a conversation from the device's record of it (another browser,
	 * another computer: this browser kept no copy). */
	async showRecord(sessionIds: string[], generation: number): Promise<boolean> {
		const chat = this.chat;
		const conn = chat.conn;
		if (!conn) return false;
		// A new prompt can arrive on this same connection mid-read.
		const { restored, items } = chat;
		const count = items.length;
		const current = () => generation === chat.generation && conn === chat.conn
			&& restored === chat.restored && items === chat.items && items.length === count;
		const pages: { entries: any[]; first: boolean }[] = [];
		try {
			for (const sessionId of sessionIds) {
				for (let offset: number | null = 0; offset !== null; ) {
					if (!current()) return true;
					const page: { entries: any[]; next: number | null } = await conn.request('_webacp/conversations/read', { sessionId, offset });
					if (page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= offset)) {
						throw new Error('Invalid conversation page offset');
					}
					if (!Array.isArray(page.entries)) throw new Error('Invalid conversation page');
					pages.push({ entries: page.entries, first: offset === 0 });
					offset = page.next;
				}
			}
		} catch (error) {
			if (!current()) return true;
			chat.notice(ui(get(lang)).notices.readConvError(message(error)), 'error');
			return false;
		}
		if (!current()) return true;
		chat.items = [];
		chat.figures = 0;
		chat.replay = 'show'; // figures come back from their tool calls
		try {
			for (const { entries, first } of pages) {
				if (first) chat.turns.startSegment();
				this.#draw(entries);
			}
			chat.turns.closeThought();
		} finally {
			chat.replay = null;
		}
		return true;
	}

	/** A record's entries as rows at the end of the conversation (`chat.replay` is set meanwhile). */
	#draw(entries: any[]) {
		const chat = this.chat;
		for (const { from, msg } of entries) {
			if (from === 'page' && msg?.method === 'session/prompt') {
				const blocks: any[] = msg.params?.prompt ?? [];
				const texts: string[] = [];
				const files: SentAttachment[] = [];
				for (const b of blocks) {
					if (b?.type === 'text' && typeof b.text === 'string') {
						const rawText = b.text as string;
						if (PAGE_NOTE.test(rawText)) continue;
						const savedMatch = /^\[Attached file ([^\n(]{1,300}) \(([^,\n]{1,120}), (\d+) bytes\), saved (?:on this computer )?at ([^\n\]]{1,1000})\]$/.exec(rawText);
						if (savedMatch) {
							files.push({ name: savedMatch[1]!, kind: 'other', mime: savedMatch[2]!, size: Number(savedMatch[3]), path: savedMatch[4]! });
							continue;
						}
						const textMatch = /^Attached file ([^\n]{1,300}):\n\n([\s\S]*)$/.exec(rawText);
						if (textMatch) {
							files.push({ name: textMatch[1]!, kind: 'text', text: textMatch[2]! });
							continue;
						}
						texts.push(rawText);
					} else if (b?.type === 'image') {
						const src = typeof b.data === 'string' && typeof b.mimeType === 'string' ? `data:${b.mimeType};base64,${b.data}` : undefined;
						files.push({ name: b.type, kind: 'image', ...(src ? { src } : {}) });
					} else if (b?.type === 'resource' && b.resource) {
						const uri = typeof b.resource.uri === 'string' ? b.resource.uri : '';
						let name = uri.split('/').pop() ?? 'file';
						try { name = decodeURIComponent(name); } catch { /* ignore */ }
						if (typeof b.resource.text === 'string') {
							files.push({ name, kind: 'text', mime: b.resource.mimeType, text: b.resource.text });
						} else {
							files.push({ name, kind: 'other', mime: b.resource.mimeType });
						}
					} else if (b?.type) {
						files.push({ name: b.type, kind: 'other' as Attachment['kind'] });
					}
				}
				const text = texts.join('\n\n');
				chat.turns.closeThought();
				chat.items.push({ kind: 'user', id: nextId(), text, ...(files.length ? { attachments: files } : {}) });
			} else if (from === 'agent' && msg?.method === 'session/update') {
				const u = msg.params?.update ?? {};
				if (u.sessionUpdate !== 'current_mode_update' && u.sessionUpdate !== 'config_option_update') chat.turns.onUpdate(u);
			}
		}
	}

	/** Bring the conversation on screen in line with the computer's record of `sessionId` (./catch-up.ts): its
	 * first `lines` lines (all of it: Infinity), then `after`, the updates that came since. Read from the end, only
	 * as far back as the last thing said here. False when nothing was changed: what was said is not in it. */
	async catchUp(sessionId: string, lines: number, after: () => any[], current: () => boolean): Promise<boolean> {
		const chat = this.chat;
		const conn = chat.conn;
		if (!conn) return false;
		let entries: any[] = [];
		for (let start = lines, step = 200; start > 0; step *= 4) {
			const end = start;
			start = Number.isFinite(end) ? Math.max(0, end - step) : 0;
			const part: any[] = [];
			for (let offset = start; offset < end; ) {
				const page: { entries: any[]; next: number | null } = await conn.request('_webacp/conversations/read', { sessionId, offset, ...(Number.isFinite(end) ? { limit: end - offset } : {}) });
				if (!current() || !Array.isArray(page.entries)) return false;
				part.push(...page.entries);
				if (page.next === null) break;
				if (!Number.isSafeInteger(page.next) || page.next <= offset) return false;
				offset = page.next;
			}
			entries = [...part, ...entries];
			const first = start ? entries.findIndex((e) => e?.from === 'page' && e.msg?.method === 'session/prompt') : 0;
			if (first < 0) continue;
			// From here in one go: nothing half drawn is ever on screen.
			const shown = chat.items;
			let record: Item[];
			chat.items = [];
			chat.replay = 'join';
			try {
				this.#draw(entries.slice(first));
				for (const update of after()) chat.turns.onUpdate(update);
				record = [...chat.items];
			} finally {
				chat.replay = null;
				chat.items = shown;
			}
			const rows = catchUp([...shown], record);
			if (!rows) continue;
			chat.turns.replaceRows(rows, record);
			return true;
		}
		return false;
	}
}
