// A conversation's channel to the device: connecting (signed, end to end),
// what comes over it routed to the parts, coming back by itself after a
// drop, and what the device says of itself once online (`_webacp/info`):
// its agents, folders, version (it updates itself), the coaching it gets.

import { browserLabel, upgradeLink as upgradeUrl } from '../../../../../clients/ts/accounts.ts';
import { connectUrl } from '../../../../../clients/ts/pairing.ts';
import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';
import { WebAcp, REFUSED } from '../../webacp.ts';
import { RpcError } from '../../../../../clients/ts/rpc.ts';
import { usable } from '../../account.ts';
import { relayFor } from '../../pairing.ts';
import { connectionReader } from '../../files/link.ts';
import type { DeviceInfo } from './types.ts';
import { ChatPart, atLeast, message, nextId, sleep } from './util.ts';

/** The device version this page knows (a device updates itself from 0.1.2 on). */
const LATEST = '0.3.6';
/** Since when a device can update itself when a page asks (`_webacp/update`). */
const SELF_UPDATE = '0.1.2';
/** Computers this page has sent its coaching to (`_webacp/workspace/setup`). */
const coached = new Set<string>();
/** What the running agent says and does: in order with the conversation, so held while that is being completed. */
const OF_THE_AGENT = new Set(['session/update', '_webacp/answered', '_webacp/permission_expired', '_webacp/tools/cancel', '_webacp/turn_ended', '_webacp/agent_exited']);

export class Connection extends ChatPart {
	/** A conversation named in the address (`#c=…`), opened once the device's
	 * list is here. */
	openTarget = '';

	// ---- Staying connected ---------------------------------------------------
	readonly #events = new AbortController();
	#attempt = 0;
	#reader?: ReturnType<typeof connectionReader>;
	#retry = 0;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;

	/** Reconnect after a dropped connection: soon, then less often (≤ 30 s). */
	#scheduleReconnect() {
		clearTimeout(this.#retryTimer);
		const wait = Math.min(30_000, 1000 * 2 ** this.#retry++);
		this.chat.reconnecting = true;
		this.#retryTimer = setTimeout(() => this.reconnect(), wait);
	}

	/** Reconnect now, keeping the conversation (the device kept its agent). */
	reconnect() {
		clearTimeout(this.#retryTimer);
		if (!this.chat.device || this.chat.status === 'online' || this.chat.status === 'connecting') return;
		this.connect(true);
	}

	watchNetwork() {
		const now = () => this.chat.status === 'closed' && this.chat.reconnecting && this.reconnect();
		const { signal } = this.#events;
		// Back on this page while WebACP's membership is missing (perhaps just bought in sub3's tab): ask the
		// relay now, and go on with the computer once it lets the owner in.
		let asking = false; // focus and visibilitychange come together: one question
		const paid = async () => {
			if (!this.chat.upgrade || asking) return;
			asking = true;
			try {
				await this.chat.refreshAccount();
				if (this.chat.upgrade && this.chat.accountState?.allowed) await this.chat.retryAfterUpgrade();
			} finally {
				asking = false;
			}
		};
		window.addEventListener('online', now, { signal });
		window.addEventListener('focus', () => void paid(), { signal });
		document.addEventListener(
			'visibilitychange',
			() => {
				if (document.visibilityState !== 'visible') return;
				now();
				void paid();
			},
			{ signal }
		);
	}

	disconnect() {
		this.#attempt++;
		clearTimeout(this.#retryTimer);
		this.chat.reconnecting = false;
		this.chat.conn?.close();
		this.chat.conn = null;
		this.chat.status = 'closed';
		this.chat.manage.resetTerminals();
		const page = window as typeof window & { webacpFiles?: ReturnType<typeof connectionReader> };
		if (this.#reader && page.webacpFiles === this.#reader) delete page.webacpFiles;
		this.#reader = undefined;
	}

	dispose() {
		this.#events.abort();
		this.disconnect();
	}

	/** A fresh channel to the current device (one channel runs one agent). */
	async connect(keep = false) {
		const chat = this.chat;
		if (this.#events.signal.aborted) return;
		const reconnecting = keep && chat.reconnecting;
		this.disconnect();
		const attempt = this.#attempt;
		chat.reconnecting = reconnecting;
		if (keep) {
			if (chat.sessionId) chat.lost = chat.sessionId;
			chat.phase = 'idle';
			chat.sessionId = '';
			chat.busy = false;
			chat.encrypted = false;
		} else {
			chat.lifecycle.resetSession();
		}
		const target = chat.device;
		if (!chat.pairing || !target) return;
		const current = chat.computers.snapshot();
		// A computer found through the wallet sign-in: the relay wants the sign-in's
		// token, the computer the owner's signed permission (with the encryption offer).
		const account = target.via === 'account' ? chat.account : null;
		if (target.via === 'account' && !usable(account, current.key)) {
			chat.accountNote = 'Sign in with your wallet again to reach this computer.';
			chat.status = 'closed';
			return;
		}
		if (!target.pub) {
			// Paired before pages kept the computer's key: nothing could be encrypted, which every computer requires.
			chat.status = 'closed';
			chat.pairNote = `${target.name ?? target.id} was paired before this page kept its key. Pair it again.`;
			chat.pairState = 'ended';
			chat.computers.dropDevice(target.id);
			return;
		}
		const devicePub = target.pub;
		const grant = account ? { grant: account.grant, label: browserLabel() } : {};
		const url = await connectUrl(relayFor(current, target), target.id, account?.token);
		// A device switch or navigation can finish while WebCrypto is signing.
		if (attempt !== this.#attempt || target.id !== chat.device?.id || current.key !== chat.pairing?.key) return;
		const mine: WebAcp = new WebAcp({
			// Through the device's own relay when a join link named one (computers.svelte.ts join).
			url,
			// End to end, as every computer requires.
			e2e: { signingKey: current.keys.privateKey, device: target.id, devicePub, ...grant },
			onStatus: (next, detail) => {
				if (chat.conn !== mine) return;
				chat.status = next;
				chat.encrypted = mine.encrypted;
				if (next === 'online') {
					chat.online[target.id] = true;
					this.#retry = 0;
					chat.reconnecting = false;
				}
				if (next === 'online') this.#loadInfo(mine); // again after a device restart: it may be a newer version
				if (next === 'closed') {
					const working = chat.busy;
					chat.phase = 'idle';
					chat.busy = false;
					chat.permissions.suspend();
					const reason = detail?.reason ?? '';
					// Dropped (network, sleep, relay): it comes back by itself, with what waits for an answer.
					const back = detail?.code !== 1000 && detail?.code !== 4003 && !reason.startsWith('upgrade_required')
						&& !(target.via === 'account' && (detail?.code === 4001 || detail?.code === REFUSED));
					if (back) chat.cut ||= working;
					else chat.lifecycle.lose();
					if (reason.startsWith('upgrade_required')) {
						// The free week is over: say where to become a member; no retrying meanwhile.
						chat.upgradeSignIn = reason.startsWith('upgrade_required: sign_in:');
						chat.upgrade = upgradeUrl(reason) || chat.accountState?.upgrade || 'https://sub3.dev';
						return;
					}
					if (target.via === 'account' && (detail?.code === 4003 || detail?.code === 4001 || detail?.code === REFUSED)) {
						// The relay or the computer would not take this sign-in: say why, keep the list.
						chat.accountNote = `${target.name ?? target.id}: ${reason}`;
						return;
					}
					if (detail?.code === 4003) {
						// This device no longer knows this page: drop it.
						chat.pairNote = `${target.name ?? target.id}: ${detail.reason}`;
						chat.pairState = 'ended';
						chat.computers.dropDevice(target.id);
					} else if (back) this.#scheduleReconnect();
				}
			},
			onRequest: (method, params, id) => {
				if (chat.conn !== mine) return Promise.reject(new RpcError(-32000, 'Connection closed'));
				const permission = method === 'session/request_permission';
				if (!permission && method !== '_webacp/tools/call') return Promise.reject(new RpcError(-32601, `${method} is not handled by this page`));
				return new Promise((resolve, reject) => {
					const run = () => void (permission ? chat.permissions.request(params, id) : chat.pageTools.run(params.name, params.arguments, id)).then(resolve, reject);
					if (!chat.lifecycle.hold(run)) run();
				});
			},
			onNotification: (method, params) => {
				if (chat.conn !== mine) return;
				const run = () => this.#notified(method, params);
				const held = OF_THE_AGENT.has(method) && chat.lifecycle.hold(run, method === 'session/update' ? { update: params?.update, session: params?.sessionId } : {});
				if (!held) run();
			}
		});
		chat.conn = mine;
		// The file viewer, when it is inside this page, reads through this connection (lib/files/link.ts).
		this.#reader = connectionReader(target.id, (method, params) => mine.request(method, params));
		(window as any).webacpFiles = this.#reader;
	}

	#notified(method: string, params: any) {
		const chat = this.chat;
		if (method === 'session/update') {
			if (chat.phase === 'idle') return;
			if (params?.sessionId && chat.sessionId && params.sessionId !== chat.sessionId) return;
			chat.turns.onUpdate(params.update);
		} else if (method === '_webacp/answered') chat.permissions.expire(params.id, params.from ? 'Answered on another page' : 'Cancelled');
		else if (method === '_webacp/permission_expired') chat.permissions.expire(params.id);
		else if (method === '_webacp/tools/cancel') chat.pageTools.cancelCall(params.id);
		else if (method === '_webacp/speech/progress') chat.speechInstalls = { ...chat.speechInstalls, ...chat.speech.installsFrom([{ done: params.done ?? 0, total: params.total ?? 0, lang: params.lang ?? '' }]) };
		else if (method.startsWith('_webacp/speech/')) chat.speech.notify(method, params);
		else if (method.startsWith('_webacp/voice/')) chat.speech.onVoiceEvent(method, params);
		else if (method === '_webacp/manage/terminal/output') chat.manage.onTerminalOutput(params?.term, params?.data);
		else if (method === '_webacp/manage/terminal/exit') chat.manage.onTerminalExit(params?.term, params?.code ?? null);
		else if (method === '_webacp/turn_ended') chat.turns.turnEnded(params);
		else if (method === '_webacp/agent_exited') {
			chat.phase = 'idle';
			chat.turns.joined(null); // no turn is going on
			chat.permissions.close();
			const tail = (params.stderr ?? []).slice(-3).join('\n');
			chat.notice(`${params.agent} exited (code ${params.code ?? '?'})${tail ? `\n${tail}` : ''}`, 'error');
		}
	}

	async waitOnline() {
		for (let i = 0; i < 300 && this.chat.status !== 'online'; i++) {
			if (this.chat.status === 'closed') throw new Error('Not connected to the device');
			await sleep(50);
		}
		if (this.chat.status !== 'online') throw new Error('The device is offline: run `webacp up` on it');
	}

	async #loadInfo(conn: WebAcp) {
		const chat = this.chat;
		const current = () => chat.conn === conn && chat.status === 'online';
		try {
			const id = chat.device?.id ?? '';
			// Fetch the optional guides alongside the device info. A missing
			// chunk must not block folder selection or opening a saved chat.
			const guides = coached.has(id) ? null : import('../coach/coach.ts').catch((error) => {
				console.warn('Could not load the workspace guides', error);
				return null;
			});
			const loaded = await conn.request<DeviceInfo>('_webacp/info');
			if (!current()) return;
			chat.info = loaded;
			if (loaded.manage) void chat.manage.loadManage();
			// webacp restarted on the computer (an update, a reboot): the agent is gone.
			if (chat.phase === 'ready' && !(loaded as any).running) {
				chat.phase = 'idle';
				chat.sessionId = '';
				chat.busy = false;
				chat.permissions.close();
			}
			// Back after a dropped connection: take the agent back, as if nothing happened.
			const { lost } = chat;
			if (lost && chat.phase !== 'idle') chat.lifecycle.lose();
			else if (lost) {
				const parked = loaded.parked?.find((p) => p.sessions.includes(lost));
				const ended = () => {
					chat.lifecycle.lose();
					if (chat.items.length) chat.notice(ui(get(lang)).notices.agentEndedMeanwhile(loaded.name), 'info');
				};
				/** What was written meanwhile goes now, or when the agent is done. */
				const goOn = () => void (chat.busy || !chat.queued.length || chat.turns.settled());
				// Joined again (0.11 on), the conversation is completed from the computer's record; an older
				// computer gives only what the agent said after the page was gone.
				if (loaded.features?.includes('terminals')) {
					const { generation } = chat;
					void chat.lifecycle.rejoin(lost, browserLabel()).then((outcome) => {
						// Dropped again before it was done: the next connection takes it back.
						if (chat.generation !== generation || outcome === 'dropped') return;
						if (outcome === 'gone') ended();
						else chat.lifecycle.lose();
						goOn();
					});
				} else if (parked) void chat.resume(parked, true).then(() => {
					if (!current()) return;
					chat.lifecycle.lose();
					goOn();
				});
				else {
					ended();
					goOn();
				}
			}
			if (!this.openTarget) {
				await chat.keeping.restoreLast(loaded);
				if (!current()) return;
			}
			// A computer getting speech (by itself after an update, or for another page): show how far it is.
			chat.speech.watchSpeech();
			// An older device that can update itself: now, while nothing runs.
			if (!atLeast(loaded.version, LATEST) && atLeast(loaded.version, SELF_UPDATE) && chat.phase === 'idle' && !chat.s.updateTried.has(id)) {
				chat.s.updateTried.add(id);
				this.#selfUpdate(LATEST, true);
			}
			if (!loaded.agents.some((a) => a.id === chat.agentId && a.available)) chat.agentId = loaded.agents.find((a) => a.available)?.id ?? '';
			if (chat.phase === 'idle') chat.config.cachedOptions();
			// The coaching this demo brings to its folder (coach/coach.ts), before a session starts there: once per
			// computer and page load. Older devices have it built in.
			const setup = await guides;
			if (!current()) return;
			if (setup && atLeast(loaded.version, setup.SETUP_VERSION) && !coached.has(id)) {
				coached.add(id);
				await conn.request('_webacp/workspace/setup', setup.COACH_SETUP).catch(() => coached.delete(id));
				if (!current()) return;
			}
			const kept = localStorage.getItem(`webacp.cwd.${chat.device?.id ?? ''}`);
			// Nothing chosen yet on this device: work in the app's own folder,
			// where what the person asks to keep belongs (0.2+ devices).
			if (!chat.cwd && !kept && 'workspace' in loaded) {
				try {
					const made = await conn.request<{ path: string }>('_webacp/workspace');
					if (!current()) return;
					loaded.workspace = made.path;
					chat.cwd = made.path;
				} catch {
					// An app that cannot have a folder: the shared folders below.
				}
			}
			if (!current()) return;
			const usable = (path: string) => loaded.roots.some((r) => path.startsWith(r)) || (!!loaded.workspace && path.startsWith(loaded.workspace));
			if (!chat.cwd && kept && usable(kept)) chat.cwd = kept;
			if (!chat.cwd || !usable(chat.cwd)) chat.cwd = loaded.roots[0] ?? '';
			if (loaded.workspace) {
				// The address names a conversation: wait for the device's list
				// before looking for it there.
				if (this.openTarget) await chat.conversations.loadRecorded();
				else chat.conversations.loadRecorded();
			}
			if (!current()) return;
			if (this.openTarget) await this.#openFromUrl();
			else chat.prepare();
		} catch (error) {
			if (current()) chat.notice(message(error), 'error');
		}
	}

	/** Open the conversation the address names (`#c=…`). */
	async #openFromUrl() {
		const target = this.openTarget;
		this.openTarget = '';
		if (!target) return;
		const entry = this.chat.history.find((h) => h.sessionId === target);
		if (entry) {
			await this.chat.hub.openHistory(entry);
			return;
		}
		this.chat.notice(ui(get(lang)).thread.notSynced, 'info');
		this.chat.prepare();
	}

	/** Re-ask the device which agents it has (the person may just have
	 * installed one). Only the list; no session or update side effects. */
	async refreshAgents() {
		if (!this.chat.conn || this.chat.status !== 'online') return;
		try {
			this.chat.info = await this.chat.conn.request<DeviceInfo>('_webacp/info');
		} catch {
			// offline: keep what we have
		}
	}

	/** Bring the device up to `min` for `why`: it updates itself when it can
	 * (from 0.1.2 on); an older one gets a card with the command, once. */
	async ensureDevice(min: string, why: string): Promise<boolean> {
		const info = this.chat.info;
		if (!info || atLeast(info.version, min)) return true;
		if (!atLeast(info.version, SELF_UPDATE)) {
			if (!this.chat.items.some((i) => i.kind === 'update')) this.chat.items.push({ kind: 'update', id: nextId(), device: info.name, version: info.version, why });
			return false;
		}
		return this.#selfUpdate(min);
	}

	/** `quiet`: a background attempt; a failure is only logged. */
	async #selfUpdate(min: string, quiet = false): Promise<boolean> {
		const chat = this.chat;
		const before = chat.info?.version;
		chat.updating = true;
		try {
			const result = await chat.conn!.request('_webacp/update');
			if (!result.updated) return atLeast(before, min);
			// The device restarts into the new version; wait for it to come back.
			for (let i = 0; i < 240 && !this.#events.signal.aborted; i++) {
				await sleep(250);
				if (chat.status === 'online' && chat.info && chat.info.version !== before) return atLeast(chat.info.version, min);
			}
			return false;
		} catch (error) {
			if (quiet) console.info('webacp did not update:', message(error));
			else chat.notice(`Could not update webacp on ${chat.info?.name ?? 'your computer'}: ${message(error)}`, 'error');
			return false;
		} finally {
			chat.updating = false;
		}
	}
}
