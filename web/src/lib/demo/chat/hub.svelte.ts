import { Chat } from './chat.svelte.ts';
import { Shared } from './shared.svelte.ts';
import type { HistoryEntry } from './types.ts';

/** The page's conversations. Each one is a \`Chat\` with its own connection
 * and agent, so several run at once: a new conversation, or another one
 * opened from the list, leaves the others working in the background. The
 * device runs a few agents at once (\`limits.agents\`, 4 by default): past
 * that, the conversation least recently used, and not at work, ends its
 * agent (its transcript stays kept; writing in it again reopens it). */
export class Hub {
	readonly s = new Shared();
	chats = $state<Chat[]>([]);
	current = $state() as Chat;

	constructor() {
		const first = new Chat(this);
		this.chats = [first];
		this.current = first;
		setInterval(() => this.current.refreshPresence(), 20_000);
	}

	init() {
		return this.current.init();
	}

	/** How a conversation in the list is doing on this page, if it is live
	 * here: waiting for the person (a permission or a form), at work, or
	 * kept with its agent. */
	liveOf(sessionId: string): 'waiting' | 'busy' | 'live' | null {
		const chat = this.chats.find((c) => c.conversation === sessionId);
		if (!chat || chat === this.current) return null;
		if (chat.waitingItem) return 'waiting';
		if (chat.busy) return 'busy';
		return chat.live ? 'live' : null;
	}

	#show(chat: Chat) {
		this.current = chat;
		chat.usedAt = Date.now();
		chat.prepare();
	}

	/** A notification was clicked: bring its conversation forward here. */
	reveal(sessionId: string): boolean {
		const chat = this.chats.find((c) => c.conversation === sessionId);
		if (chat) {
			this.#show(chat);
			return true;
		}
		const entry = this.s.history.find((h) => h.sessionId === sessionId);
		if (entry) {
			void this.openHistory(entry);
			return true;
		}
		return false;
	}

	/** A new, empty conversation (the current one goes on in the background). */
	async newChat(opts: { agentId?: string; cwd?: string } = {}) {
		const cur = this.current;
		this.s.offerResume = false;
		if (!cur.items.length && !cur.restoredSession) {
			if (opts.agentId && opts.agentId !== cur.agentId) await cur.setAgent(opts.agentId);
			if (opts.cwd && opts.cwd !== cur.cwd) await cur.useFolder(opts.cwd);
			cur.prepare();
			return cur;
		}
		sessionStorage.removeItem(`webacp.current.${cur.device?.id ?? ''}`);
		localStorage.removeItem(`webacp.last.${cur.device?.id ?? ''}`);
		const next = new Chat(this);
		next.agentId = opts.agentId ?? cur.agentId;
		next.cwd = opts.cwd ?? cur.cwd;
		this.chats = [...this.chats, next];
		this.#show(next);
		await next.connect(); // online → its device info → made ready
		return next;
	}

	/** Show a conversation from the list: the live one if it runs here, else
	 * it is opened in the empty conversation or a new one. */
	async openHistory(entry: HistoryEntry) {
		const live = this.chats.find((c) => c.conversation === entry.sessionId);
		if (live) {
			this.#show(live);
			return;
		}
		const cur = this.current;
		if (!cur.items.length && !cur.restoredSession) {
			await cur.openEntry(entry);
			return;
		}
		const next = new Chat(this);
		next.agentId = entry.agent;
		next.cwd = entry.cwd;
		next.opening = true;
		this.chats = [...this.chats, next];
		this.current = next;
		try {
			await next.connect();
			await next.waitOnline().catch(() => {});
			await next.openEntry(entry);
		} finally {
			next.opening = false;
		}
	}

	/** Before \`keep\` starts an agent: end the agent of the conversation used
	 * least recently (not at work, not on screen) while the device is full. */
	makeRoom(keep: Chat) {
		const max = (this.s.info as any)?.limits?.agents ?? 4;
		if (!max) return; // the device has no limit (0): nothing to make room for
		let live = this.chats.filter((c) => c !== keep && c.live);
		while (live.length >= max) {
			const idle = live.filter((c) => !c.busy && c !== this.current).sort((a, b) => a.usedAt - b.usedAt);
			const victim = idle[0];
			if (!victim) break;
			victim.retire();
			this.chats = this.chats.filter((c) => c !== victim);
			live = live.filter((c) => c !== victim);
		}
	}

	async #dropOthers() {
		const others = this.chats.filter((c) => c !== this.current);
		this.chats = [this.current];
		await Promise.all(others.map((c) => c.retire()));
	}

	async selectDevice(id: string) {
		await this.#dropOthers();
		await this.current.useDevice(id);
	}

	async forgetDevice() {
		await this.#dropOthers();
		await this.current.dropCurrentDevice();
	}
}
