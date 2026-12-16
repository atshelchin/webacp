// A conversation's agent, from start to end: made ready before the person
// writes, started (`initialize`, `session/new`), reopened (`session/load`),
// taken back (`_webacp/resume`), switched to another agent or conversation,
// and stopped. One change at a time.

import { RpcError } from '../../../../../clients/ts/rpc.ts';
import { readModes } from './config.svelte.ts';
import type { HistoryEntry, Parked, Restored } from './types.ts';
import { ChatPart, message, recordFile, saveJson } from './util.ts';

export class Lifecycle extends ChatPart {
	// ---- One agent change at a time ----------------------------------------------
	// Starting, reopening, resuming and stopping the channel's agent run one
	// after another (a channel holds one agent; two starts at once is
	// "This channel already runs an agent").
	#lifecycle: Promise<unknown> = Promise.resolve();
	/** Throttle the "agent limit" notice: every tab tries to prepare. */
	#limitNoticeAt = 0;

	exclusive<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#lifecycle.then(work, work);
		this.#lifecycle = run.catch(() => {});
		return run;
	}

	/** Free the channel: end its agent (not kept for a resume). */
	async stopAgent() {
		if (this.chat.status !== 'online' || !this.chat.conn) return;
		try {
			await this.chat.conn.request('_webacp/stop');
		} catch (error) {
			// A device without `_webacp/stop`: a fresh channel, keeping the view.
			if (error instanceof RpcError && error.code === -32601) await this.chat.connect(true);
		}
	}

	/** Reopen a kept conversation whose agent ended, for the next message. */
	async reopen(restored: Restored, replay: 'hide' | 'show' = 'hide'): Promise<boolean> {
		const chat = this.chat;
		chat.phase = 'starting';
		chat.replay = replay;
		try {
			await chat.connection.waitOnline();
			const init = await this.#initialize(restored.agent);
			if (!init.agentCapabilities?.loadSession) throw new Error('cannot reopen sessions');
			const loaded = await chat.conn!.request('session/load', { sessionId: restored.sessionId, cwd: restored.cwd, mcpServers: [] });
			chat.sessionId = restored.sessionId;
			chat.modes = readModes(loaded);
			chat.config.takeOptions(loaded?.configOptions);
			chat.phase = 'ready';
			return true;
		} catch {
			chat.phase = 'idle';
			// A recorded conversation goes on in a new session that reads the record.
			if (!restored.record) chat.notice(replay === 'show' ? 'This conversation could not be reopened on your computer.' : 'The earlier session could not be reopened: this message starts a new one.', 'info');
			return false;
		} finally {
			chat.replay = null;
			chat.keeping.scheduleSave();
		}
	}

	// ---- Made ready before the person writes ---------------------------------------
	/** Start the agent and open its session now, in the background, so the
	 * first message goes out at once (only for the conversation on screen,
	 * still empty). Failures stay quiet: sending tries again and says why. */
	prepare() {
		const chat = this.chat;
		if (chat.opening || chat.hub.current !== chat || chat.phase !== 'idle' || chat.items.length || chat.restored) return;
		if (chat.status !== 'online' || !chat.agentId || !chat.cwd || chat.updating || !chat.agent?.available) return;
		chat.hub.makeRoom(chat);
		chat.warming = true;
		this.exclusive(() => this.startSession()).catch((error: unknown) => {
			chat.warming = false;
			// The device's agent limit is global to the computer: another tab
			// may hold the last slot. Say so instead of failing quietly.
			if (Date.now() - this.#limitNoticeAt > 10_000) {
				this.#limitNoticeAt = Date.now();
				chat.notice(message(error), 'info');
			}
		});
	}

	/** Undo \`prepare\` (the agent or the folder changed before anything was written). */
	async unprepare() {
		const chat = this.chat;
		chat.warming = false;
		if (chat.items.length || (chat.phase === 'idle' && !chat.sessionId)) return;
		await this.exclusive(async () => {
			await this.stopAgent();
			chat.phase = 'idle';
			chat.sessionId = '';
			chat.modes = null;
		});
	}

	resetSession() {
		const chat = this.chat;
		chat.phase = 'idle';
		chat.sessionId = '';
		chat.modes = null;
		chat.busy = false;
		chat.items = [];
		chat.encrypted = false;
	}

	// ---- Sessions --------------------------------------------------------------
	/** Start the agent on this channel: page tools, `initialize`. */
	async #initialize(agentId: string) {
		const chat = this.chat;
		const conn = chat.conn!;
		await conn.request('_webacp/tools/register', await chat.pageTools.registration());
		const params = {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: 'webacp-demo', version: '0.3.6' },
			// The folder it will work in: its process starts there (0.3.3+).
			_meta: { webacp: { agent: agentId, ...(chat.cwd ? { cwd: chat.cwd } : {}) } }
		};
		const init = await conn.request('initialize', params).catch(async (error) => {
			// An agent left on the channel (a start that overlapped): end it, once.
			if (!/already runs an agent/.test(message(error))) throw error;
			await conn.request('_webacp/stop').catch(() => {});
			return conn.request('initialize', params);
		});
		chat.agentName = chat.info?.agents.find((a) => a.id === agentId)?.name ?? init.agentInfo?.title ?? agentId;
		chat.promptCaps = init.agentCapabilities?.promptCapabilities ?? {};
		return init;
	}

	async startSession() {
		const chat = this.chat;
		chat.phase = 'starting';
		try {
			await chat.connection.waitOnline();
			await this.#initialize(chat.agentId);
			const chosen = chat.s.choices[chat.agentId] ?? {};
			const configOptions = Object.entries(chosen).map(([configId, value]) => ({ configId, value }));
			const continues = chat.continues;
			const session = await chat.conn!.request('session/new', {
				cwd: chat.cwd,
				mcpServers: [],
				...(configOptions.length ? { configOptions } : {}),
				...(continues ? { _meta: { webacp: { continues } } } : {})
			});
			chat.sessionId = session.sessionId;
			chat.turns.startSegment();
			chat.conversations.continued = continues;
			chat.continues = '';
			chat.modes = readModes(session);
			chat.config.takeOptions(session.configOptions);
			// An agent that ignores setup options: set them now.
			for (const option of chat.configOptions) {
				const want = chosen[option.id];
				if (want && want !== option.currentValue && option.options.some((o) => o.value === want)) await chat.setOption(option.id, want);
			}
			chat.phase = 'ready';
			localStorage.setItem('webacp.agent', chat.agentId);
			chat.files.rememberFolder(chat.cwd);
		} catch (error) {
			chat.phase = 'idle';
			throw error;
		}
	}

	/** Empty this conversation in place: its agent is ended (not kept for a
	 * resume); the channel stays and takes a new agent. */
	async reset() {
		const chat = this.chat;
		chat.generation++;
		chat.queued = [];
		chat.figures = 0;
		chat.restored = null;
		chat.continues = '';
		sessionStorage.removeItem(`webacp.current.${chat.device?.id ?? ''}`);
		localStorage.removeItem(`webacp.last.${chat.device?.id ?? ''}`);
		if (chat.busy) chat.cancel();
		else chat.speech.stopReply();
		chat.offerResume = false;
		const running = chat.phase !== 'idle' || !!chat.sessionId;
		// The screen changes at once; the agent is ended behind it.
		chat.permissions.drop();
		chat.items = [];
		chat.sessionId = '';
		chat.modes = null;
		chat.busy = false;
		chat.phase = 'idle';
		chat.config.cachedOptions();
		if (running) await this.exclusive(() => this.stopAgent());
		this.prepare();
	}

	async setAgent(id: string) {
		const chat = this.chat;
		if (id === chat.agentId) return;
		const previous = chat.agentId;
		chat.agentId = id;
		localStorage.setItem('webacp.agent', id);
		// In the app's folder the conversation goes on with the other agent:
		// same screen, and the device hands it everything so far.
		const going = chat.sessionId || chat.restored?.sessionId;
		if (chat.inAppFolder && going && chat.items.length) {
			if (chat.busy) chat.cancel();
			const record = chat.history.find((h) => h.sessionId === going)?.record ?? recordFile(going);
			chat.restored = { sessionId: going, agent: chat.restored?.agent ?? previous, cwd: chat.cwd, record };
			const running = chat.phase !== 'idle';
			chat.sessionId = '';
			chat.modes = null;
			chat.phase = 'idle';
			chat.notice(`Now with ${chat.agent?.name ?? id}.`, 'info');
			chat.config.cachedOptions();
			if (running) await this.exclusive(() => this.stopAgent());
			return;
		}
		// Nothing written yet (maybe made ready for the old agent): change in
		// place; otherwise the other agent starts a new conversation.
		if (!chat.items.length && !chat.restored) {
			await this.unprepare();
			chat.config.cachedOptions();
			this.prepare();
			return;
		}
		await chat.hub.newChat({ agentId: id });
		chat.agentId = previous; // this conversation keeps its own agent
	}

	/** Show \`entry\` in this conversation (empty, or being replaced). */
	async openEntry(entry: HistoryEntry) {
		const chat = this.chat;
		if (entry.sessionId === chat.conversation) return;
		await this.unprepare();
		const generation = ++chat.generation;
		if (chat.busy) chat.cancel();
		else chat.speech.stopReply();
		chat.offerResume = false;
		const kept = await chat.keeping.transcript(entry.sessionId);
		if (generation !== chat.generation) return; // another click came first
		const running = chat.phase !== 'idle' || !!chat.sessionId;
		chat.queued = [];
		chat.permissions.drop();
		chat.items = kept?.items ?? [];
		chat.figures = kept?.figures ?? 0;
		chat.continues = '';
		// A conversation from another computer may name an agent this one lacks.
		const usable = chat.info?.agents.some((a) => a.id === entry.agent && a.available) ?? true;
		chat.agentId = usable ? entry.agent : (chat.info?.agents.find((a) => a.available)?.id ?? entry.agent);
		chat.agentName = chat.info?.agents.find((a) => a.id === chat.agentId)?.name ?? entry.agentName;
		chat.cwd = entry.cwd;
		chat.sessionId = '';
		chat.modes = null;
		chat.busy = false;
		chat.phase = 'idle';
		const restored: Restored = { sessionId: entry.sessionId, agent: entry.agent, cwd: entry.cwd, record: entry.record };
		chat.restored = restored;
		// $state wraps the object. Compare the proxy we installed with the one still on screen.
		const pending = chat.restored;
		if (chat.device) {
			saveJson(`webacp.current.${chat.device.id}`, restored, 'sessionStorage');
			saveJson(`webacp.last.${chat.device.id}`, restored);
		}
		if (running) this.exclusive(() => this.stopAgent());
		if (kept) return;
		// Recorded on the computer: shown from the record, no agent needed.
		if (entry.record && (await chat.conversations.showRecord(entry.segments ?? [entry.sessionId], generation))) return;
		await this.exclusive(async () => {
			if (generation !== chat.generation || chat.restored !== pending) return;
			chat.restored = null;
			await this.reopen(restored, 'show');
		});
	}

	/** Take back the agent this page left running (after a reload). */
	/** Take back the agent this page left running. `quiet`: after a dropped
	 * connection, keeping the transcript. */
	resume(parked: Parked, quiet = false) {
		return this.exclusive(() => this.#resume(parked, quiet));
	}

	async #resume(parked: Parked, quiet: boolean) {
		const chat = this.chat;
		if (chat.phase !== 'idle') return;
		chat.phase = 'starting';
		if (!quiet) {
			const kept = await chat.keeping.transcript(parked.sessions.at(-1) ?? '');
			chat.items = kept?.items ?? [];
			if (kept) {
				chat.figures = kept.figures;
				quiet = true;
			}
		}
		try {
			await chat.conn!.request('_webacp/tools/register', await chat.pageTools.registration());
			const resumed = await chat.conn!.request('_webacp/resume', { run: parked.run });
			chat.sessionId = resumed.run.sessions.at(-1);
			chat.agentId = parked.agent;
			chat.agentName = chat.info?.agents.find((a) => a.id === parked.agent)?.name ?? resumed.initialize?.agentInfo?.title ?? parked.agent;
			chat.promptCaps = resumed.initialize?.agentCapabilities?.promptCapabilities ?? {};
			chat.modes = null;
			chat.phase = 'ready';
			if (chat.info) chat.info.parked = [];
			if (!quiet) chat.notice(`Picked up ${chat.agentName} where you left it. What it wrote meanwhile follows.`, 'info');
			chat.offerResume = false;
		} catch (error) {
			chat.phase = 'idle';
			chat.notice(message(error), 'error');
		}
	}
}
