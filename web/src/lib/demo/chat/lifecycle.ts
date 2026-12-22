// A conversation's agent, from start to end: made ready before the person
// writes, started (`initialize`, `session/new`), reopened (`session/load`),
// taken back (`_webacp/attach`, `_webacp/resume`), switched to another agent or conversation,
// and stopped. One change at a time.

import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';
import { RpcError, type RpcId } from '../../../../../clients/ts/rpc.ts';
import type { HistoryEntry, Parked, Restored } from './types.ts';
import { ChatPart, message, recordFile, saveJson, sleep } from './util.ts';

/** What a held message is, as far as completing the conversation needs to know: an update of a session, or a
 * request for the person. */
type Held = { update?: any; session?: string; permission?: { id: RpcId; callId?: string } };
type Waiting = Held & { run: () => void };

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
		const agentId = chat.agentId || restored.agent;
		const gen = chat.generation;
		chat.phase = 'starting';
		chat.replay = replay;
		try {
			await chat.connection.waitOnline();
			if (chat.generation !== gen || chat.agentId !== agentId) return false;
			const init = await this.#initialize(agentId);
			if (chat.generation !== gen || chat.agentId !== agentId) {
				await this.stopAgent();
				return false;
			}
			if (!init.agentCapabilities?.loadSession) throw new Error('cannot reopen sessions');
			const loaded = await chat.conn!.request('session/load', { sessionId: restored.sessionId, cwd: restored.cwd, mcpServers: [] });
			if (chat.generation !== gen || chat.agentId !== agentId) {
				await this.stopAgent();
				return false;
			}
			chat.sessionId = restored.sessionId;
			chat.config.takeSession(loaded, agentId, false);
			chat.phase = 'ready';
			await chat.config.restoreSessionChoices(agentId);
			return true;
		} catch {
			if (chat.generation === gen && chat.phase === 'starting') chat.phase = 'idle';
			// A recorded conversation goes on in a new session that reads the record.
			if (!restored.record && chat.generation === gen) {
				chat.notice(replay === 'show' ? ui(get(lang)).notices.reopenFailedShow : ui(get(lang)).notices.reopenFailedNew, 'info');
			}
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

	/** Undo `prepare` (the agent or the folder changed before anything was written). */
	async unprepare() {
		const chat = this.chat;
		chat.warming = false;
		if (chat.items.length || (chat.phase === 'idle' && !chat.sessionId)) return;
		await this.exclusive(async () => {
			await this.stopAgent();
			chat.phase = 'idle';
			chat.sessionId = '';
			chat.modes = null;
			chat.modesForAgent = '';
			chat.configOptions = [];
			chat.optionsForAgent = '';
			chat.promptCaps = {};
			chat.config.clearPending();
		});
	}

	resetSession() {
		const chat = this.chat;
		chat.phase = 'idle';
		chat.sessionId = '';
		chat.modes = null;
		chat.modesForAgent = '';
		chat.configOptions = [];
		chat.optionsForAgent = '';
		chat.promptCaps = {};
		chat.config.clearPending();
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
		if (chat.agentId === agentId) {
			chat.agentName = chat.info?.agents.find((a) => a.id === agentId)?.name ?? init.agentInfo?.title ?? agentId;
			chat.promptCaps = init.agentCapabilities?.promptCapabilities ?? {};
		}
		return init;
	}

	async startSession() {
		const chat = this.chat;
		const agentId = chat.agentId;
		const gen = chat.generation;
		chat.phase = 'starting';
		try {
			await chat.connection.waitOnline();
			if (chat.agentId !== agentId || chat.generation !== gen) {
				chat.phase = 'idle';
				return;
			}
			await this.#initialize(agentId);
			if (chat.agentId !== agentId || chat.generation !== gen) {
				await this.stopAgent();
				chat.phase = 'idle';
				return;
			}
			const chosen = chat.s.choices[agentId] ?? {};
			const configOptions = Object.entries(chosen)
				.filter(([configId]) => !configId.startsWith('__'))
				.map(([configId, value]) => ({ configId, value }));
			const continues = chat.continues;
			const bare = chat.bare;
			const session = await chat.conn!.request('session/new', {
				cwd: chat.cwd,
				mcpServers: [],
				...(configOptions.length ? { configOptions } : {}),
				...(continues || bare ? { _meta: { webacp: { ...(continues ? { continues } : {}), ...(bare ? { bare: true } : {}) } } } : {})
			});
			if (chat.agentId !== agentId || chat.generation !== gen) {
				await this.stopAgent();
				chat.phase = 'idle';
				return;
			}
			chat.sessionId = session.sessionId;
			chat.turns.startSegment();
			chat.conversations.continued = continues;
			chat.continues = '';
			chat.bare = false;
			chat.config.takeSession(session, agentId, true);
			chat.phase = 'ready';
			await chat.config.restoreSessionChoices(agentId);
			if (chat.agentId === agentId && chat.generation === gen) {
				localStorage.setItem('webacp.agent', agentId);
				chat.files.rememberFolder(chat.cwd);
			}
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
		chat.bare = false;
		sessionStorage.removeItem(`webacp.current.${chat.device?.id ?? ''}`);
		localStorage.removeItem(`webacp.last.${chat.device?.id ?? ''}`);
		if (chat.callActive) void chat.speech.endDeviceCall();
		if (chat.busy) chat.cancel();
		else chat.speech.stopReply();
		chat.offerResume = false;
		const running = chat.phase !== 'idle' || !!chat.sessionId;
		// The screen changes at once; the agent is ended behind it.
		chat.permissions.drop();
		chat.items = [];
		chat.sessionId = '';
		chat.modes = null;
		chat.modesForAgent = '';
		chat.configOptions = [];
		chat.optionsForAgent = '';
		chat.promptCaps = {};
		chat.config.clearPending();
		chat.busy = false;
		chat.phase = 'idle';
		chat.config.cachedOptions();
		if (running) await this.exclusive(() => this.stopAgent());
		this.prepare();
	}

	/** Whether this conversation can go on in a session started without what
	 * is installed for the agent on the computer. */
	get canGoBare(): boolean {
		const chat = this.chat;
		return !!(chat.sessionId || chat.restored?.sessionId) && chat.items.length > 0 && !!chat.info?.agents.find((a) => a.id === chat.agentId)?.bare;
	}

	/** Go on with this conversation in a new session of the same agent, started
	 * without what is installed for it on the computer (instruction files,
	 * skills, plugins, hooks, MCP servers): for a person who found something
	 * in the context they do not want there. Same screen; the device hands the
	 * new session everything so far, with the next message. */
	async continueBare(): Promise<boolean> {
		const chat = this.chat;
		const going = chat.sessionId || chat.restored?.sessionId;
		if (!going || !this.canGoBare) return false;
		if (chat.callActive) void chat.speech.endDeviceCall();
		if (chat.busy) chat.cancel();
		chat.generation++;
		const record = chat.history.find((h) => h.sessionId === going)?.record ?? recordFile(going);
		const restored: Restored = { sessionId: going, agent: chat.restored?.agent ?? chat.agentId, cwd: chat.cwd, record, bare: true };
		chat.restored = restored;
		if (chat.device) {
			saveJson(`webacp.current.${chat.device.id}`, restored, 'sessionStorage');
			saveJson(`webacp.last.${chat.device.id}`, restored);
		}
		const running = chat.phase !== 'idle' || !!chat.sessionId;
		chat.sessionId = '';
		chat.phase = 'idle';
		chat.notice(ui(get(lang)).notices.nowBare(chat.agentName), 'info');
		if (running) await this.exclusive(() => this.stopAgent());
		return true;
	}

	async setAgent(id: string) {
		const chat = this.chat;
		if (id === chat.agentId) return;
		const previous = chat.agentId;
		// In the app's folder the conversation goes on with the other agent:
		// same screen, and the device hands it everything so far.
		const going = chat.sessionId || chat.restored?.sessionId;
		if (chat.inAppFolder && going && chat.items.length) {
			if (chat.callActive) void chat.speech.endDeviceCall();
			if (chat.busy) chat.cancel();
			chat.generation++;
			chat.agentId = id;
			localStorage.setItem('webacp.agent', id);
			const record = chat.history.find((h) => h.sessionId === going)?.record ?? recordFile(going);
			const restored: Restored = { sessionId: going, agent: chat.restored?.agent ?? previous, targetAgent: id, cwd: chat.cwd, record };
			chat.restored = restored;
			if (chat.device) {
				saveJson(`webacp.current.${chat.device.id}`, restored, 'sessionStorage');
				saveJson(`webacp.last.${chat.device.id}`, restored);
			}
			chat.conversations.updateAgent(going, id, chat.agentName);
			const running = chat.phase !== 'idle' || !!chat.sessionId;
			chat.sessionId = '';
			chat.phase = 'idle';
			chat.notice(ui(get(lang)).notices.nowWith(chat.agentName), 'info');
			chat.config.cachedOptions();
			if (running) await this.exclusive(() => this.stopAgent());
			return;
		}
		// Nothing written yet (maybe made ready for the old agent): change in
		// place; otherwise the other agent starts a new conversation.
		if (!chat.items.length && !chat.restored) {
			if (chat.callActive) void chat.speech.endDeviceCall();
			chat.agentId = id;
			localStorage.setItem('webacp.agent', id);
			chat.config.cachedOptions();
			await this.unprepare();
			if (chat.agentId !== id) return;
			chat.config.cachedOptions();
			this.prepare();
			return;
		}
		localStorage.setItem('webacp.agent', id);
		await chat.hub.newChat({ agentId: id });
	}

	/** Show `entry` in this conversation (empty, or being replaced). */
	async openEntry(entry: HistoryEntry) {
		const chat = this.chat;
		if (entry.sessionId === chat.conversation) return;
		if (chat.callActive) void chat.speech.endDeviceCall();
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
		chat.bare = false;
		// A conversation from another computer may name an agent this one lacks.
		const usable = chat.info?.agents.some((a) => a.id === entry.agent && a.available) ?? true;
		chat.agentId = usable ? entry.agent : (chat.info?.agents.find((a) => a.available)?.id ?? entry.agent);
		chat.agentName = chat.info?.agents.find((a) => a.id === chat.agentId)?.name ?? (chat.agentId === entry.agent ? entry.agentName : chat.agentId);
		chat.cwd = entry.cwd;
		chat.sessionId = '';
		chat.config.cachedOptions();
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

	/** What the agent sent since `rejoin` asked for it: waits until the conversation is complete up to there. */
	#held: Waiting[] | null = null;

	/** Takes `run` to do later while a conversation is being completed; false: do it now. */
	hold(run: () => void, what: Held = {}): boolean {
		this.#held?.push({ ...what, run });
		return !!this.#held;
	}

	/** Back on the agent of `sessionId` after a dropped connection, on a computer that lets a page join a running
	 * agent (§3.13), and the conversation completed from its record. (`_webacp/resume` gives only what was said
	 * after the page left: what was on its way when the network went is missing.) `gone`: no agent holds it any
	 * more; `dropped`: the connection went again; `failed`: said why. */
	rejoin(sessionId: string, label: string): Promise<'joined' | 'gone' | 'dropped' | 'failed'> {
		return this.exclusive(async () => {
			const chat = this.chat;
			const conn = chat.conn;
			const generation = chat.generation;
			const current = () => !!conn && chat.conn === conn && !conn.closed && chat.generation === generation;
			if (!current() || chat.status !== 'online') return 'dropped';
			if (chat.phase !== 'idle') return 'joined'; // the person went on meanwhile
			chat.phase = 'starting';
			const held: Waiting[] = (this.#held = []);
			try {
				await conn!.request('_webacp/tools/register', await chat.pageTools.registration());
				const answer = await this.#attach(sessionId, label);
				// What it is just saying and still asks follows the answer at once: all of it first.
				const following = Number(answer?.following) || 0;
				for (const end = Date.now() + 5000; current() && held.length < following && Date.now() < end; ) await sleep(5);
				let taken = 0;
				const updates = () => {
					const end = held.findIndex((h) => h.update === undefined);
					taken = end < 0 ? held.length : end;
					return held.slice(0, taken).flatMap((h) => (!h.session || h.session === sessionId ? [h.update] : []));
				};
				const lines = answer?.record?.lines;
				const complete = Number.isSafeInteger(lines) && lines > 0
					// Not readable now: what is on screen stays, and the rest comes as it is said.
					&& (await chat.conversations.catchUp(answer.record.sessionId ?? sessionId, lines, updates, current).catch(() => false));
				if (!current()) return 'dropped';
				if (complete) held.splice(0, taken);
				else if (following) {
					// What the agent is just saying comes whole once more: in place of the part of it that is here.
					const said = updates().find((u) => u?.content?.type === 'text' && /^agent_(message|thought)_chunk$/.test(u.sessionUpdate));
					const last = chat.items.at(-1);
					if (said && last?.kind === (said.sessionUpdate === 'agent_message_chunk' ? 'agent' : 'thought') && said.content.text.startsWith(last.text)) last.text = '';
				}
				// A request nobody answered comes again: its card from before takes no answer any more.
				const again = held.flatMap((h) => h.permission ?? []);
				if (again.length) chat.items = chat.items.filter((i) => i.kind !== 'permission' || !again.some((p) => p.id === i.rpcId && p.callId === i.callId));
				chat.sessionId = sessionId;
				chat.agentName = chat.agent?.name ?? answer?.initialize?.agentInfo?.title ?? chat.agentName;
				chat.promptCaps = answer?.initialize?.agentCapabilities?.promptCapabilities ?? {};
				chat.config.takeSession(answer?.session, chat.agentId, false);
				if (chat.info) chat.info.parked = chat.info.parked?.filter((p) => !p.sessions.includes(sessionId)) ?? [];
				chat.offerResume = false;
				chat.phase = 'ready';
				chat.turns.joined(answer?.turn?.turn);
				this.#held = null;
				for (const { run } of held) run();
				if (!chat.busy) void chat.turns.settled();
				chat.keeping.scheduleSave();
				return 'joined';
			} catch (error) {
				if (!current()) return 'dropped';
				const gone = error instanceof RpcError && error.code === -32002;
				// The agent ended, but what it had said is in the record.
				if (gone) await chat.conversations.catchUp(sessionId, Infinity, () => [], current).catch(() => false);
				else chat.notice(message(error), 'error');
				if (current()) chat.phase = 'idle';
				return gone ? 'gone' : 'failed';
			} finally {
				if (this.#held === held) this.#held = null;
			}
		});
	}

	async #attach(sessionId: string, label: string): Promise<any> {
		for (let tries = 0; ; tries++) {
			try {
				return await this.chat.conn!.request('_webacp/attach', { sessionId, label });
			} catch (error) {
				// The session is just being loaded into the agent: a moment later.
				if (!(error instanceof RpcError && error.code === -32001 && /load/i.test(error.message)) || tries >= 6) throw error;
				await sleep(400);
			}
		}
	}

	/** Take back the agent this page left running (`_webacp/resume`). `quiet`:
	 * after a dropped connection, keeping the transcript. */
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
			chat.config.cachedOptions();
			chat.phase = 'ready';
			if (chat.info) chat.info.parked = [];
			if (!quiet) chat.notice(ui(get(lang)).notices.pickedUp(chat.agentName), 'info');
			chat.offerResume = false;
		} catch (error) {
			chat.phase = 'idle';
			chat.notice(message(error), 'error');
		}
	}
}
