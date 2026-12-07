// The demo's state: pairing, the connection to the device, the current
// session and its transcript, history and the page tools. Components read
// it and call its methods; all protocol traffic goes through `WebAcp`
// (../webacp.ts), as docs/PROTOCOL.md describes.

import { WebAcp, RpcError, type DeviceStatus } from '../webacp.ts';
import {
	type Device,
	type Pairing,
	connectUrl,
	forgetPairing,
	installCommands,
	loadPairing,
	pairingStatus,
	presence,
	savePairing,
	startPairing
} from '../pairing.ts';
import { checkCode } from '../e2e.ts';

export type AgentInfo = { id: string; name: string; available: boolean; deniedModes: string[] };
export type Parked = { run: number; agent: string; sessions: string[]; parkedSeconds: number };
export type DeviceInfo = { device: string; name: string; version: string; agents: AgentInfo[]; roots: string[]; parked: Parked[] };
export type Mode = { id: string; name: string; description?: string };
export type PermissionOption = { optionId: string; name: string; kind: string };
export type PlanEntry = { content: string; status: string; priority?: string };

export type Item =
	| { kind: 'user'; id: number; text: string }
	| { kind: 'agent'; id: number; text: string }
	| { kind: 'thought'; id: number; text: string; started: number; ended?: number }
	| { kind: 'tool'; id: number; callId: string; title: string; status: string; toolKind?: string; content: any[]; rawInput?: unknown }
	| { kind: 'permission'; id: number; rpcId: number | string; callId?: string; title: string; options: PermissionOption[]; answer?: string }
	| { kind: 'plan'; id: number; entries: PlanEntry[] }
	| { kind: 'notice'; id: number; text: string; tone: 'info' | 'error' };

export type HistoryEntry = { sessionId: string; agent: string; agentName: string; cwd: string; title: string; updated: number };

const PUBLIC_RELAY = 'wss://relay.webacp.dev';
const APP_NAME = 'webacp demo';

const tools = [
	{
		name: 'get_page_note',
		description: 'Read the note the person has open in this web page.',
		inputSchema: { type: 'object', properties: {} }
	},
	{
		name: 'show_toast',
		description: 'Show a short message to the person in this web page.',
		inputSchema: {
			type: 'object',
			properties: { message: { type: 'string', description: 'At most one sentence.' } },
			required: ['message']
		}
	}
];

let nextItemId = 1;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Chat {
	// ---- Connection ------------------------------------------------------
	relay = $state(localStorage.getItem('webacp.relay') ?? (import.meta.env.DEV ? 'ws://127.0.0.1:8787' : PUBLIC_RELAY));
	status = $state<DeviceStatus>('closed');
	encrypted = $state(false);
	#conn: WebAcp | null = null;

	// ---- Pairing ---------------------------------------------------------
	pairing = $state<Pairing | null>(null);
	online = $state<Record<string, boolean | undefined>>({});
	pairState = $state<'idle' | 'starting' | 'waiting' | 'ended'>('idle');
	pairCode = $state('');
	pairNote = $state('');
	adding = $state(false);
	checkNotice = $state('');
	#pairRun = 0;

	// ---- Device and session ----------------------------------------------
	info = $state<DeviceInfo | null>(null);
	agentId = $state(localStorage.getItem('webacp.agent') ?? '');
	cwd = $state('');
	phase = $state<'idle' | 'starting' | 'ready'>('idle');
	sessionId = $state('');
	agentName = $state('');
	modes = $state<{ current: string; available: Mode[] } | null>(null);
	items = $state<Item[]>([]);
	busy = $state(false);
	history = $state<HistoryEntry[]>([]);

	// ---- Page tools --------------------------------------------------------
	note = $state('Launch moved to March 3.\nOwner: Lin. Budget: 12k.');
	toolLog = $state<{ name: string; detail: string; at: string }[]>([]);
	toasts = $state<{ id: number; text: string }[]>([]);

	constructor() {
		setInterval(() => this.refreshPresence(), 20_000);
	}

	get device(): Device | undefined {
		return this.pairing?.devices.find((d) => d.id === this.pairing?.current);
	}
	get commands() {
		return this.pairCode ? installCommands(this.relay, this.pairCode) : null;
	}
	get agent(): AgentInfo | undefined {
		return this.info?.agents.find((a) => a.id === this.agentId);
	}
	get waitingPermissions() {
		return this.items.filter((i): i is Extract<Item, { kind: 'permission' }> => i.kind === 'permission' && !i.answer);
	}
	#snapshot = () => $state.snapshot(this.pairing) as Pairing;

	deviceLabel(d: Device) {
		const name = d.name ?? d.id.slice(0, 8);
		const twins = this.pairing?.devices.filter((o) => (o.name ?? o.id.slice(0, 8)) === name).length ?? 0;
		return twins > 1 ? `${name} · ${d.id.slice(0, 4)}` : name;
	}

	// ---- Wiring --------------------------------------------------------------
	/** Load this relay's pairing; connect if a device approved it. */
	async init() {
		localStorage.setItem('webacp.relay', this.relay);
		this.#conn?.close();
		this.#conn = null;
		this.status = 'closed';
		this.pairCode = '';
		this.pairState = 'idle';
		this.adding = false;
		this.pairing = (await loadPairing(this.relay)) ?? null;
		if (this.pairing && !this.pairing.current) this.pairing.current = this.pairing.devices[0]?.id;
		this.#loadHistory();
		if (this.device) await this.connect();
		this.refreshPresence();
	}

	async refreshPresence() {
		if (!this.pairing) return;
		const current = this.#snapshot();
		for (const d of current.devices) this.online[d.id] = await presence(current, d.id);
	}

	async beginPairing(adding = false) {
		const run = ++this.#pairRun;
		this.adding = adding;
		this.pairState = 'starting';
		this.pairNote = '';
		try {
			// The same key pairs every device of this page.
			const started = await startPairing(this.relay, APP_NAME, this.pairing ? this.#snapshot() : undefined);
			if (run !== this.#pairRun) return;
			this.pairCode = started.code;
			this.pairState = 'waiting';
			while (run === this.#pairRun) {
				await sleep(2000);
				if (run !== this.#pairRun) return;
				const answer = await pairingStatus(started.pairing, started.code);
				if (answer.status === 'pending') continue;
				this.pairCode = '';
				if (answer.status === 'approved') {
					const added: Device = { id: answer.device, name: answer.deviceName, pub: answer.devicePub };
					const devices = started.pairing.devices.filter((d) => d.id !== added.id).concat(added);
					this.pairing = { ...started.pairing, devices, current: added.id };
					await savePairing(this.#snapshot());
					this.pairState = 'idle';
					this.adding = false;
					this.items = [];
					this.checkNotice = added.pub
						? `Paired with ${added.name ?? added.id}. Check code ${await checkCode(started.pairing.key, added.pub)}: your terminal shows the same six digits.`
						: `Paired with ${added.name ?? added.id}.`;
					this.#loadHistory();
					await this.connect();
					this.refreshPresence();
				} else {
					this.pairState = 'ended';
					this.pairNote = answer.status === 'rejected' ? 'The pairing was declined on the computer.' : 'The code expired. Try again.';
				}
				return;
			}
		} catch (error) {
			if (run === this.#pairRun) {
				this.pairState = 'ended';
				this.pairNote = message(error);
			}
		}
	}

	cancelPairing() {
		this.#pairRun++;
		this.adding = false;
		this.pairCode = '';
		this.pairState = 'idle';
	}

	/** Drop the current device from this page (pair it again to come back). */
	async forgetDevice() {
		this.#pairRun++;
		this.#conn?.close();
		this.#conn = null;
		this.#resetSession();
		this.status = 'closed';
		await this.#dropDevice(this.pairing?.current);
	}

	async #dropDevice(id: string | undefined) {
		if (!this.pairing) return;
		this.pairing.devices = this.pairing.devices.filter((d) => d.id !== id);
		if (this.pairing.devices.length === 0) {
			await forgetPairing(this.relay);
			this.pairing = null;
			return;
		}
		this.pairing.current = this.pairing.devices[0].id;
		await savePairing(this.#snapshot());
		this.#loadHistory();
		await this.connect();
	}

	async selectDevice(id: string) {
		if (!this.pairing || id === this.pairing.current) return;
		this.pairing.current = id;
		await savePairing(this.#snapshot());
		this.#loadHistory();
		await this.connect();
	}

	#resetSession() {
		this.info = null;
		this.phase = 'idle';
		this.sessionId = '';
		this.modes = null;
		this.busy = false;
		this.items = [];
		this.encrypted = false;
	}

	/** A fresh channel to the current device (one channel runs one agent). */
	async connect() {
		this.#conn?.close();
		this.#resetSession();
		const target = this.device;
		if (!this.pairing || !target) return;
		const current = this.#snapshot();
		const mine: WebAcp = new WebAcp({
			url: await connectUrl(current, target.id),
			// End to end whenever the page knows the device's key.
			e2e: target.pub ? { signingKey: current.keys.privateKey, device: target.id, devicePub: target.pub } : undefined,
			onStatus: (next, detail) => {
				if (this.#conn !== mine) return;
				this.status = next;
				this.encrypted = mine.encrypted;
				if (next === 'online') this.online[target.id] = true;
				if (next === 'online' && !this.info) this.#loadInfo();
				if (next === 'closed') {
					this.phase = 'idle';
					this.busy = false;
					this.#dropPermissions();
					if (detail?.code === 4003) {
						// This device no longer knows this page: drop it.
						this.#resetSession();
						this.pairNote = `${target.name ?? target.id}: ${detail.reason}`;
						this.pairState = 'ended';
						this.#dropDevice(target.id);
					} else if (detail && detail.code !== 1000 && detail.code !== 1005) {
						this.notice(`Disconnected (${detail.code}${detail.reason ? `: ${detail.reason}` : ''})`, 'error');
					}
				}
			},
			onRequest: (method, params, id) => {
				if (method === 'session/request_permission') return this.#permission(params, id);
				if (method === '_webacp/tools/call') return this.#runTool(params.name, params.arguments);
				return Promise.reject(new RpcError(-32601, `${method} is not handled by this page`));
			},
			onNotification: (method, params) => {
				if (this.#conn !== mine) return;
				if (method === 'session/update') this.#onUpdate(params.update);
				else if (method === '_webacp/permission_expired') this.#expirePermission(params.id);
				else if (method === '_webacp/tools/cancel') this.#log('cancelled by the agent', params.id);
				else if (method === '_webacp/agent_exited') {
					this.phase = 'idle';
					this.busy = false;
					this.#dropPermissions();
					const tail = (params.stderr ?? []).slice(-3).join('\n');
					this.notice(`${params.agent} exited (code ${params.code ?? '?'})${tail ? `\n${tail}` : ''}`, 'error');
				}
			}
		});
		this.#conn = mine;
	}

	async #waitOnline() {
		for (let i = 0; i < 300 && this.status !== 'online'; i++) {
			if (this.status === 'closed') throw new Error('Not connected to the device');
			await sleep(50);
		}
		if (this.status !== 'online') throw new Error('The device is offline: run `webacp up` on it');
	}

	async #loadInfo() {
		try {
			const loaded = await this.#conn!.request<DeviceInfo>('_webacp/info');
			this.info = loaded;
			if (!loaded.agents.some((a) => a.id === this.agentId && a.available)) this.agentId = loaded.agents.find((a) => a.available)?.id ?? '';
			if (!this.cwd || !loaded.roots.some((r) => this.cwd.startsWith(r))) this.cwd = loaded.roots[0] ?? '';
		} catch (error) {
			this.notice(message(error), 'error');
		}
	}

	// ---- Sessions --------------------------------------------------------------
	/** Start the agent on this channel: page tools, `initialize`. */
	async #initialize(agentId: string) {
		const conn = this.#conn!;
		await conn.request('_webacp/tools/register', { tools });
		const init = await conn.request('initialize', {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: 'webacp-demo', version: '0.1.0' },
			_meta: { webacp: { agent: agentId } }
		});
		this.agentName = init.agentInfo?.title ?? this.info?.agents.find((a) => a.id === agentId)?.name ?? agentId;
		return init;
	}

	async #startSession() {
		this.phase = 'starting';
		try {
			await this.#waitOnline();
			await this.#initialize(this.agentId);
			const session = await this.#conn!.request('session/new', { cwd: this.cwd, mcpServers: [] });
			this.sessionId = session.sessionId;
			this.modes = readModes(session);
			this.phase = 'ready';
			localStorage.setItem('webacp.agent', this.agentId);
		} catch (error) {
			this.phase = 'idle';
			throw error;
		}
	}

	/** Send a message, starting a session first if there is none. */
	async send(text: string) {
		text = text.trim();
		if (!text || this.busy || this.phase === 'starting') return;
		this.items.push({ kind: 'user', id: nextItemId++, text });
		this.busy = true;
		try {
			// No session yet, or its agent exited (the channel takes a new one).
			if (this.phase === 'idle') await this.#startSession();
			this.#remember(text);
			const result = await this.#conn!.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] });
			if (result.stopReason === 'cancelled') this.notice('Stopped.', 'info');
			else if (result.stopReason !== 'end_turn') this.notice(`Stopped: ${result.stopReason}`, 'info');
		} catch (error) {
			this.notice(message(error), 'error');
		} finally {
			this.#closeThought();
			this.busy = false;
		}
	}

	cancel() {
		if (this.sessionId) this.#conn?.notify('session/cancel', { sessionId: this.sessionId });
		this.#dropPermissions();
	}

	/** A new conversation: a fresh agent on a fresh channel. */
	async newChat() {
		if (this.busy) this.cancel();
		if (this.phase !== 'idle' || this.items.length) await this.connect();
	}

	async setAgent(id: string) {
		if (id === this.agentId) return;
		this.agentId = id;
		localStorage.setItem('webacp.agent', id);
		if (this.phase !== 'idle') await this.newChat();
	}

	async setMode(id: string) {
		if (!this.modes || id === this.modes.current) return;
		const previous = this.modes.current;
		this.modes.current = id;
		try {
			await this.#conn!.request('session/set_mode', { sessionId: this.sessionId, modeId: id });
		} catch (error) {
			this.modes.current = previous;
			this.notice(message(error), 'error');
		}
	}

	/** Reopen a past conversation: the agent replays it (`session/load`). */
	async openHistory(entry: HistoryEntry) {
		if (this.busy) this.cancel();
		await this.connect();
		this.phase = 'starting';
		this.agentId = entry.agent;
		this.cwd = entry.cwd;
		try {
			await this.#waitOnline();
			const init = await this.#initialize(entry.agent);
			if (!init.agentCapabilities?.loadSession) throw new Error(`${this.agentName} cannot reopen past sessions`);
			const loaded = await this.#conn!.request('session/load', { sessionId: entry.sessionId, cwd: entry.cwd, mcpServers: [] });
			this.#closeThought();
			this.sessionId = entry.sessionId;
			this.modes = readModes(loaded);
			this.phase = 'ready';
		} catch (error) {
			this.phase = 'idle';
			this.notice(message(error), 'error');
		}
	}

	/** Take back the agent this page left running (after a reload). */
	async resume(parked: Parked) {
		if (this.phase !== 'idle') return;
		this.phase = 'starting';
		this.items = [];
		try {
			await this.#conn!.request('_webacp/tools/register', { tools });
			const resumed = await this.#conn!.request('_webacp/resume', { run: parked.run });
			this.sessionId = resumed.run.sessions.at(-1);
			this.agentId = parked.agent;
			this.agentName = resumed.initialize?.agentInfo?.title ?? this.info?.agents.find((a) => a.id === parked.agent)?.name ?? parked.agent;
			this.modes = null;
			this.phase = 'ready';
			if (this.info) this.info.parked = [];
			this.notice(`Picked up ${this.agentName} where you left it. What it wrote meanwhile follows.`, 'info');
		} catch (error) {
			this.phase = 'idle';
			this.notice(message(error), 'error');
		}
	}

	// ---- Transcript --------------------------------------------------------------
	notice(text: string, tone: 'info' | 'error') {
		this.items.push({ kind: 'notice', id: nextItemId++, text, tone });
	}

	#onUpdate(u: any) {
		const text = u.content?.type === 'text' ? u.content.text : '';
		switch (u.sessionUpdate) {
			case 'user_message_chunk': // a replay (session/load)
				return this.#append('user', text);
			case 'agent_message_chunk':
				return this.#append('agent', text);
			case 'agent_thought_chunk':
				return this.#append('thought', text);
			case 'tool_call': {
				this.#closeThought();
				const existing = this.#tool(u.toolCallId);
				const fields = { title: u.title ?? 'Tool', status: u.status ?? 'pending', toolKind: u.kind, content: u.content ?? [], rawInput: u.rawInput };
				if (existing) Object.assign(existing, fields);
				else this.items.push({ kind: 'tool', id: nextItemId++, callId: u.toolCallId, ...fields });
				return;
			}
			case 'tool_call_update': {
				const item = this.#tool(u.toolCallId);
				if (!item) return;
				if (u.title) item.title = u.title;
				if (u.status) item.status = u.status;
				if (u.kind) item.toolKind = u.kind;
				if (u.content) item.content = u.content;
				if (u.rawInput) item.rawInput = u.rawInput;
				return;
			}
			case 'plan': {
				this.#closeThought();
				const plan = this.items.findLast((i) => i.kind === 'plan');
				if (plan?.kind === 'plan' && this.items.at(-1) === plan) plan.entries = u.entries;
				else this.items.push({ kind: 'plan', id: nextItemId++, entries: u.entries });
				return;
			}
			case 'current_mode_update':
				if (this.modes) this.modes.current = u.currentModeId;
				return;
		}
	}

	#tool(callId: string) {
		return this.items.findLast((i): i is Extract<Item, { kind: 'tool' }> => i.kind === 'tool' && i.callId === callId);
	}

	#append(kind: 'user' | 'agent' | 'thought', text: string) {
		if (!text) return;
		const last = this.items.at(-1);
		if (last?.kind === kind) {
			last.text += text;
			return;
		}
		this.#closeThought();
		this.items.push(kind === 'thought' ? { kind, id: nextItemId++, text, started: Date.now() } : { kind, id: nextItemId++, text });
	}

	#closeThought() {
		const last = this.items.findLast((i) => i.kind === 'thought');
		if (last?.kind === 'thought' && !last.ended) last.ended = Date.now();
	}

	// ---- Permission requests (answered in the page) ----------------------------
	#answers = new Map<number | string, (result: unknown) => void>();

	#permission(params: any, rpcId: number | string) {
		this.#closeThought();
		return new Promise((resolve) => {
			this.#answers.set(rpcId, resolve);
			this.items.push({
				kind: 'permission',
				id: nextItemId++,
				rpcId,
				callId: params.toolCall?.toolCallId,
				title: params.toolCall?.title ?? this.#tool(params.toolCall?.toolCallId)?.title ?? 'The agent wants to act',
				options: params.options
			});
		});
	}

	answer(item: Extract<Item, { kind: 'permission' }>, optionId: string | null) {
		const resolve = this.#answers.get(item.rpcId);
		this.#answers.delete(item.rpcId);
		resolve?.({ outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
		item.answer = optionId ? (item.options.find((o) => o.optionId === optionId)?.name ?? optionId) : 'Cancelled';
	}

	#expirePermission(rpcId: number | string) {
		this.#answers.delete(rpcId);
		const item = this.items.find((i) => i.kind === 'permission' && i.rpcId === rpcId);
		if (item?.kind === 'permission') item.answer = 'No answer in 5 minutes: cancelled';
	}

	/** ACP: on cancel, every open permission request is answered `cancelled`. */
	#dropPermissions() {
		for (const item of this.waitingPermissions) this.answer(item, null);
	}

	// ---- Page tools ------------------------------------------------------------------
	#log(name: string, detail: string) {
		this.toolLog.unshift({ name, detail, at: new Date().toLocaleTimeString() });
	}

	async #runTool(name: string, args: any) {
		this.#log(name, JSON.stringify(args ?? {}));
		if (name === 'get_page_note') return { content: [{ type: 'text', text: this.note }] };
		if (name === 'show_toast') {
			const id = nextItemId++;
			this.toasts.push({ id, text: String(args?.message ?? '') });
			setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), 6000);
			return { content: [{ type: 'text', text: 'Shown.' }] };
		}
		throw new RpcError(-32601, `No tool ${name}`);
	}

	// ---- History (this page's own list, per device) ------------------------------------
	#historyKey() {
		return `webacp.history.${this.pairing?.current ?? ''}`;
	}

	#loadHistory() {
		try {
			this.history = JSON.parse(localStorage.getItem(this.#historyKey()) ?? '[]');
		} catch {
			this.history = [];
		}
	}

	#remember(text: string) {
		if (!this.sessionId) return;
		const existing = this.history.find((h) => h.sessionId === this.sessionId);
		const entry: HistoryEntry = existing ?? {
			sessionId: this.sessionId,
			agent: this.agentId,
			agentName: this.agentName,
			cwd: this.cwd,
			title: text.replace(/\s+/g, ' ').slice(0, 60),
			updated: 0
		};
		entry.updated = Date.now();
		this.history = [entry, ...this.history.filter((h) => h.sessionId !== entry.sessionId)].slice(0, 50);
		localStorage.setItem(this.#historyKey(), JSON.stringify(this.history));
	}

	forgetHistory(entry: HistoryEntry) {
		this.history = this.history.filter((h) => h.sessionId !== entry.sessionId);
		localStorage.setItem(this.#historyKey(), JSON.stringify(this.history));
	}
}

function readModes(session: any) {
	if (session?.modes) return { current: session.modes.currentModeId, available: session.modes.availableModes };
	const option = session?.configOptions?.find((o: any) => o.id === 'mode');
	if (option) return { current: option.currentValue, available: option.options.map((o: any) => ({ id: o.value, name: o.name })) };
	return null;
}
