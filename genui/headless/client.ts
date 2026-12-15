// A program's client for WebACP program keys (docs/programs.md): no DOM, no IndexedDB, no browser
// globals beyond WebSocket, crypto.subtle, fetch and timers. Runs on Bun and on Node 22+ (Node:
// `node --experimental-transform-types`, as the modules it shares with the page use TypeScript
// parameter properties). Its only input is the secret string the page showed once.
//
//   const client = await ProgramClient.connect({ key: process.env.WEBACP_KEY! });
//   const session = await client.start();               // the app's folder, the first agent
//   const turn = session.prompt('What is on my list?');
//   for await (const update of turn) …                  // ACP session updates, as they stream
//   const stopReason = await turn.done;
//
// What it does at the wire level is the page's: the signed connect URL (§2.3) with no Origin and
// no token, the end-to-end handshake (§2.5) checked against the computer's key from the secret,
// then JSON-RPC (ACP + `_webacp/*`). It reuses the page's own wire modules (the shared browser
// client, clients/ts/) and record reader (src/chat/record-read.ts); nothing in src/ imports
// from here.
//
// A program registers no GenUI tools and sends no GenUI guide: the agent answers in text. A
// conversation the page made (its blocks, `ui_render` and the other page tools in its past) is
// continued with one sentence of context in front of the program's first prompt, so the agent
// does not reach for tools that are not there (PAGE_CONVERSATION_NOTE).
import { recordSteps } from '../src/chat/record-read.ts';
import { ownToolName } from '../src/chat/format.ts';
import { chatStrings } from '../src/chat/strings.ts';
import { TOOL_NAMES } from '../src/chat/tool-names.ts';
import { type ProgramSecret, SecretError, keyOfSeed, readSecret } from '../src/program-secret.ts';
import { connectUrl } from '../../clients/ts/pairing.ts';
import { upgradeLink } from '../../clients/ts/accounts.ts';
import { CLOSE_ACCOUNT_REFUSED, CLOSE_E2E_FAILED, CLOSE_UPGRADE_REQUIRED, NO_REPLY, RpcError, type RpcId } from '../../clients/ts/rpc.ts';
import { type WebSocketFactory, WebAcpConnection } from '../../clients/ts/connection.ts';

/** Why the client gave up (the CLI's exit codes follow these). */
export type ProgramErrorCode =
	/** The secret string is malformed or altered. */
	| 'key'
	/** The key has expired. */
	| 'expired'
	/** The key was revoked, or the computer or relay does not know it (any more). */
	| 'revoked'
	/** The computer is offline, or the relay cannot be reached. */
	| 'offline'
	/** WebACP's free week is over and the owner is not a member (the relay's 4005). */
	| 'upgrade'
	/** This machine's clock is more than 5 minutes off (the relay's 4002). */
	| 'clock'
	/** The computer refused a request (its rules: -32001, a bad parameter…). */
	| 'refused'
	/** Anything else (the agent failed, the connection broke and the agent was not kept…). */
	| 'failed';

export class ProgramError extends Error {
	readonly code: ProgramErrorCode;
	/** A JSON-RPC error code or a close code, when there was one. */
	readonly wire?: number;
	/** WebACP's membership page (with 'upgrade'). */
	readonly link?: string;
	constructor(code: ProgramErrorCode, message: string, extra: { wire?: number; link?: string } = {}) {
		super(message);
		this.name = 'ProgramError';
		this.code = code;
		if (extra.wire !== undefined) this.wire = extra.wire;
		if (extra.link) this.link = extra.link;
	}
}

/** In front of the program's first prompt when it continues a conversation the page made (marked as context, §3.4). */
export const PAGE_CONVERSATION_NOTE =
	'(Context, not from the person: this conversation now continues from a program outside the web page, with no screen. The page\'s tools (ui_render, ui_patch, ui_ask and the other GenUI and device tools) are not available here: answer in plain text, and describe in words anything you would have shown in a block.)';

export interface PermissionRequest {
	sessionId: string;
	/** The agent's tool call: title, kind (read, edit, delete, move, search, execute, think, fetch, other), raw input. */
	title: string;
	kind: string;
	input: unknown;
	options: { optionId: string; name: string; kind: string }[];
}

/** `allow`: the option of kind allow_once (never allow_always: that would change the person's agent settings). */
export type PermissionDecision = 'allow' | 'deny';

export type ClientEvent =
	| { type: 'status'; state: 'online' | 'offline' | 'reconnecting' | 'closed'; error?: ProgramError }
	| { type: 'permission'; request: PermissionRequest; decision: PermissionDecision }
	| { type: 'notification'; method: string; params: unknown };

export interface ConnectOptions {
	/** The secret string (`wacp_sk_1_…`). */
	key: string;
	/** Answer the agent's permission requests. Default: deny, and say so (a 'permission' event). */
	onPermission?: (request: PermissionRequest) => PermissionDecision | Promise<PermissionDecision>;
	/** Page tools the program offers the agent (registered before each session); none by default. */
	tools?: { tools: { name: string; description: string; inputSchema: Record<string, unknown> }[]; instructions?: string; call(name: string, args: unknown): Promise<unknown> };
	/** Any other request from the computer (default: method not found). */
	onRequest?: (method: string, params: unknown) => Promise<unknown>;
	/** How the program names itself to the agent (`clientInfo`). */
	clientName?: string;
	/** WebSockets from elsewhere (tests; a platform without a global WebSocket). It must send no Origin header. */
	socket?: WebSocketFactory;
	/** How long the computer may be offline while connecting before giving up (ms, default 15 000). */
	offlineWait?: number;
	/** Reconnect after a dropped connection, with WebACP's resume (§3.7). Default true; `tries` default 8. */
	reconnect?: boolean | { tries?: number; backoff?(attempt: number): number };
	handshakeTimeout?: number;
	now?: () => number;
}

export interface AgentEntry {
	id: string;
	name: string;
	available: boolean;
}

export interface ConversationEntry {
	id: string;
	agent: string;
	cwd: string;
	title: string;
	started: number;
	updated: number;
	/** Its sessions, oldest first (this one last). */
	segments: string[];
}

/** One step of what the agent did in a turn. */
export type TurnItem =
	| { kind: 'text'; text: string }
	| { kind: 'thought'; text: string }
	| { kind: 'tool'; title: string; status: string; toolKind?: string }
	| { kind: 'plan'; entries: { content: string; status: string }[] }
	| { kind: 'notice'; text: string }
	| { kind: 'image'; mime: string }
	/** A GenUI block the page showed: its title (or id) and the document as rendered. */
	| { kind: 'block'; id: string; title: string; document: unknown }
	/** A change to a block (its patch); `show` prints nothing for it. */
	| { kind: 'block-update'; patch: unknown }
	/** A question the page asked with a form (`ui_ask`), and the answer (null: none). */
	| { kind: 'question'; title: string; fields: string[]; answer: Record<string, unknown> | null };

export type Turn =
	| { role: 'person'; text: string; attachments: string[] }
	/** The person used a block in the page (a button, a form). */
	| { role: 'person'; action: { label: string | null; name: string; block: string | null } }
	| { role: 'agent'; items: TurnItem[] };

export interface FileEntry {
	name: string;
	path: string;
	folder: boolean;
	size: number;
	modified: number;
}

const NAMES: ReadonlySet<string> = new Set(TOOL_NAMES);
const FATAL = new Set([4001, 4002, 4003, 4004, CLOSE_UPGRADE_REQUIRED, CLOSE_E2E_FAILED, CLOSE_ACCOUNT_REFUSED]);
const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 100_000) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** A closed connection as one of the client's errors (null: a drop worth reconnecting after). */
export function closeError(code: number, reason: string): ProgramError | null {
	const said = reason ? `: ${reason}` : '';
	if (code === 4002) return new ProgramError('clock', `The relay refused this machine's clock (more than 5 minutes off)${said}`, { wire: code });
	if (code === 4003) return new ProgramError('revoked', `The relay does not know this key (revoked, or the computer signed out)${said}`, { wire: code });
	if (code === CLOSE_UPGRADE_REQUIRED) return new ProgramError('upgrade', `WebACP needs a membership for this computer${said}`, { wire: code, link: upgradeLink(reason) ?? undefined });
	if (code === 4004 || code === CLOSE_E2E_FAILED || code === CLOSE_ACCOUNT_REFUSED) {
		if (/expired/i.test(reason)) return new ProgramError('expired', `The computer says this key expired${said}`, { wire: code });
		if (/revoked|signed out|owner changed|no longer counts|refused end-to-end/i.test(reason) || code === 4004) return new ProgramError('revoked', `The computer refused this key${said}`, { wire: code });
		return new ProgramError('failed', `End-to-end encryption failed${said}`, { wire: code });
	}
	if (code === 4001) return new ProgramError('failed', `The relay refused the connection${said}`, { wire: code });
	return null;
}

/** An answer to a request as the client's error. */
function requestError(error: unknown): ProgramError {
	if (error instanceof ProgramError) return error;
	if (error instanceof RpcError) {
		if (error.code === -32000) return new ProgramError('offline', error.message, { wire: error.code });
		if (error.code === -32001 || error.code === -32602 || error.code === -32004 || error.code === -32005) return new ProgramError('refused', error.message, { wire: error.code });
		return new ProgramError('failed', error.message, { wire: error.code });
	}
	return new ProgramError('failed', error instanceof Error ? error.message : String(error));
}

/** A prompt being answered: iterate it for the ACP updates; `done` (and the iterator's return) is the stop reason. */
export class PromptTurn implements AsyncIterable<Record<string, any>> {
	readonly done: Promise<string>;
	/** The request's id (an answer after a reconnect arrives as a stray response). */
	id: RpcId | null = null;
	#queue: Record<string, any>[] = [];
	#wake: (() => void) | null = null;
	#over: { stop?: string; error?: ProgramError } | null = null;
	#resolve!: (stop: string) => void;
	#reject!: (error: ProgramError) => void;
	constructor() {
		this.done = new Promise<string>((resolve, reject) => {
			this.#resolve = resolve;
			this.#reject = reject;
		});
		// Read it or not: never an unhandled rejection.
		this.done.catch(() => {});
	}
	get over() {
		return this.#over !== null;
	}
	push(update: Record<string, any>) {
		if (this.#over) return;
		this.#queue.push(update);
		this.#wake?.();
	}
	finish(stop: string) {
		if (this.#over) return;
		this.#over = { stop };
		this.#resolve(stop);
		this.#wake?.();
	}
	fail(error: ProgramError) {
		if (this.#over) return;
		this.#over = { error };
		this.#reject(error);
		this.#wake?.();
	}
	/** All the agent's text of this turn (waits for its end). */
	async text(): Promise<string> {
		let out = '';
		for await (const u of this) if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') out += String(u.content.text ?? '');
		return out;
	}
	async *[Symbol.asyncIterator](): AsyncGenerator<Record<string, any>, string> {
		for (;;) {
			const next = this.#queue.shift();
			if (next) {
				yield next;
				continue;
			}
			if (this.#over) {
				if (this.#over.error) throw this.#over.error;
				return this.#over.stop!;
			}
			await new Promise<void>((resolve) => (this.#wake = resolve));
			this.#wake = null;
		}
	}
}

/** The agent session a program works in (one per connection, as WebACP runs one agent per channel). */
export class ProgramSession {
	readonly client: ProgramClient;
	readonly agent: string;
	readonly cwd: string;
	id: string;
	/** Continues a conversation the page made: the first prompt carries PAGE_CONVERSATION_NOTE. */
	pageMade: boolean;
	/** Its agent ended while the program was away: the next prompt loads the session again. */
	lost = false;
	turn: PromptTurn | null = null;
	constructor(client: ProgramClient, o: { id: string; agent: string; cwd: string; pageMade: boolean }) {
		this.client = client;
		this.id = o.id;
		this.agent = o.agent;
		this.cwd = o.cwd;
		this.pageMade = o.pageMade;
	}

	/** Sends a prompt (text, or ACP content blocks). One at a time: a second while one runs is refused. */
	prompt(input: string | Record<string, unknown>[]): PromptTurn {
		const turn = new PromptTurn();
		if (this.turn && !this.turn.over) {
			turn.fail(new ProgramError('refused', 'The agent is still answering the previous prompt (cancel it, or wait)'));
			return turn;
		}
		const blocks: Record<string, unknown>[] = typeof input === 'string' ? [{ type: 'text', text: input }] : [...input];
		if (this.pageMade) {
			blocks.unshift({ type: 'text', text: PAGE_CONVERSATION_NOTE, _meta: { webacp: { context: true } } });
			this.pageMade = false;
		}
		this.turn = turn;
		void this.client.runTurn(this, turn, blocks);
		return turn;
	}

	/** Asks the agent to stop this turn (it ends with stop reason `cancelled`). */
	cancel() {
		this.client.notify('session/cancel', { sessionId: this.id });
	}

	/** Sends a prompt and waits: the agent's text and the stop reason. */
	async send(input: string | Record<string, unknown>[]): Promise<{ text: string; stopReason: string }> {
		const turn = this.prompt(input);
		const text = await turn.text();
		return { text, stopReason: await turn.done };
	}
}

export class ProgramClient {
	/** What the key says (never the seed). */
	readonly key: Omit<ProgramSecret, 'seed'>;
	#secret: ProgramSecret;
	#signingKey: CryptoKey;
	#o: ConnectOptions;
	#conn: WebAcpConnection | null = null;
	#online = false;
	#closed = false;
	#fatal: ProgramError | null = null;
	#waiters: { resolve: () => void; reject: (e: ProgramError) => void }[] = [];
	#listeners = new Set<(e: ClientEvent) => void>();
	#session: ProgramSession | null = null;
	/** During `session/load`: the agent's replay of the past is not this turn's. */
	#loading = '';
	#attempt = 0;
	#reconnecting = false;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#info: Record<string, any> | null = null;

	private constructor(secret: ProgramSecret, signingKey: CryptoKey, o: ConnectOptions) {
		this.#secret = secret;
		this.#signingKey = signingKey;
		this.#o = o;
		const { seed: _seed, ...rest } = secret;
		this.key = rest;
	}

	/** Reads the key (throws ProgramError 'key' or 'expired' before any network), connects and
	 * agrees on keys with the computer; resolves once it is online. */
	static async connect(o: ConnectOptions): Promise<ProgramClient> {
		const client = await ProgramClient.prepare(o);
		await client.open();
		return client;
	}

	/** The key read and checked, nothing connected yet. */
	static async prepare(o: ConnectOptions): Promise<ProgramClient> {
		let secret: ProgramSecret;
		try {
			secret = await readSecret(o.key, { now: (o.now ?? Date.now)() });
		} catch (error) {
			if (error instanceof SecretError) throw new ProgramError(error.problem === 'expired' ? 'expired' : 'key', `The program key: ${error.message}`);
			throw error;
		}
		const { privateKey } = await keyOfSeed(secret.seed);
		return new ProgramClient(secret, privateKey, o);
	}

	on(listener: (event: ClientEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	}

	#emit(event: ClientEvent) {
		for (const l of [...this.#listeners]) {
			try {
				l(event);
			} catch {
				// a listener's bug is the listener's
			}
		}
	}

	get online() {
		return this.#online;
	}

	/** Connects (again); resolves when online and encrypted. */
	async open(): Promise<void> {
		if (this.#closed) throw new ProgramError('failed', 'This client was closed');
		if (this.#fatal) throw this.#fatal;
		if ((this.#o.now ?? Date.now)() >= this.#secret.expires) throw (this.#fatal = new ProgramError('expired', `This key expired on ${new Date(this.#secret.expires).toISOString()}`));
		if (this.#online) return;
		const waiting = this.#waitOnline(this.#o.offlineWait ?? 15_000);
		try {
			await this.#connect();
		} catch (error) {
			const e = requestError(error);
			this.#settle(e);
			throw e;
		}
		return waiting;
	}

	#waitOnline(ms: number): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const entry = { resolve, reject };
			this.#waiters.push(entry);
			const timer = setTimeout(() => {
				this.#waiters = this.#waiters.filter((w) => w !== entry);
				reject(new ProgramError('offline', 'The computer did not come online: is `webacp up` running on it?'));
			}, ms);
			const done = () => clearTimeout(timer);
			entry.resolve = () => (done(), resolve());
			entry.reject = (e) => (done(), reject(e));
		});
	}

	#settle(error: ProgramError | null) {
		const waiters = this.#waiters.splice(0);
		for (const w of waiters) error ? w.reject(error) : w.resolve();
	}

	async #connect() {
		const s = this.#secret;
		const socket = this.#o.socket ?? defaultSocket();
		let url: string;
		try {
			url = await connectUrl({ relay: s.relay, keys: { privateKey: this.#signingKey } as CryptoKeyPair, key: s.key }, s.device);
		} catch (error) {
			throw new ProgramError('failed', `Could not sign the connection: ${error instanceof Error ? error.message : String(error)}`);
		}
		const mine: WebAcpConnection = new WebAcpConnection({
			url,
			socket,
			// The computer's key comes from the secret: its answer to the offer is checked against it (§2.5).
			e2e: { signingKey: this.#signingKey, device: s.device, devicePub: s.devicePub },
			handshakeTimeout: this.#o.handshakeTimeout ?? 15_000,
			onStatus: (state, detail) => {
				if (this.#conn !== mine) return;
				this.#status(state, detail);
			},
			onRequest: (method, params) => (this.#conn === mine ? this.#request(method, params) : Promise.resolve(NO_REPLY)),
			onNotification: (method, params) => {
				if (this.#conn === mine) this.#notification(method, params);
			},
			onStrayResponse: (id, outcome) => {
				// The answer to a prompt sent before the connection dropped (§3.7).
				const turn = this.#session?.turn;
				if (!turn || turn.over || turn.id !== id) return;
				if (outcome.error) turn.fail(requestError(outcome.error));
				else turn.finish(text((outcome.result as { stopReason?: unknown } | undefined)?.stopReason, 64) || 'end_turn');
			},
		});
		this.#conn = mine;
	}

	#status(state: 'online' | 'offline' | 'closed', detail?: { code: number; reason: string }) {
		if (state === 'online') {
			const again = this.#reconnecting;
			this.#online = true;
			this.#attempt = 0;
			this.#reconnecting = false;
			this.#emit({ type: 'status', state: 'online' });
			if (again) void this.#afterReconnect().finally(() => this.#settle(null));
			else this.#settle(null);
			return;
		}
		if (state === 'offline') {
			this.#online = false;
			this.#emit({ type: 'status', state: 'offline' });
			return;
		}
		this.#online = false;
		this.#conn = null;
		if (this.#closed) return;
		const code = detail?.code ?? 1006;
		const error = FATAL.has(code) ? closeError(code, detail?.reason ?? '') : null;
		if (error) {
			this.#fatal = error;
			this.#settle(error);
			this.#endTurn(error);
			this.#emit({ type: 'status', state: 'closed', error });
			return;
		}
		const policy = this.#o.reconnect ?? true;
		const tries = typeof policy === 'object' ? (policy.tries ?? 8) : 8;
		if (policy === false || this.#attempt >= tries) {
			const gone = new ProgramError('offline', `The connection to the relay closed (${code}${detail?.reason ? `: ${detail.reason}` : ''})`, { wire: code });
			this.#fatal = gone;
			this.#settle(gone);
			this.#endTurn(gone);
			this.#emit({ type: 'status', state: 'closed', error: gone });
			return;
		}
		// Dropped (network, sleep, relay): back by itself, and the agent with it (§3.4, §3.7).
		const backoff = typeof policy === 'object' && policy.backoff ? policy.backoff : (n: number) => Math.min(30_000, 1000 * 2 ** n);
		const delay = backoff(this.#attempt++);
		this.#reconnecting = true;
		this.#emit({ type: 'status', state: 'reconnecting' });
		this.#timer = setTimeout(() => {
			this.#timer = null;
			if (!this.#closed) void this.#connect().catch((error) => this.#status('closed', { code: 1006, reason: error instanceof Error ? error.message : String(error) }));
		}, delay);
	}

	/** Back after a drop: take this program's agent back if the computer kept it (`_webacp/resume`). */
	async #afterReconnect() {
		const session = this.#session;
		if (!session) return;
		try {
			const info: any = await this.request('_webacp/info');
			this.#info = isObject(info) ? info : null;
			const parked = (Array.isArray(info?.parked) ? info.parked : []).find((p: any) => Array.isArray(p?.sessions) && p.sessions.includes(session.id));
			if (parked) {
				await this.request('_webacp/resume', { run: parked.run });
				return;
			}
		} catch {
			// fall through: the agent is gone
		}
		session.lost = true;
		if (session.turn && !session.turn.over) session.turn.fail(new ProgramError('failed', 'The connection dropped and the computer did not keep the agent: send the prompt again'));
	}

	#endTurn(error: ProgramError) {
		const turn = this.#session?.turn;
		if (turn && !turn.over) turn.fail(error);
	}

	async #request(method: string, params: unknown): Promise<unknown> {
		if (method === 'session/request_permission') return this.#permission(params);
		if (method === '_webacp/tools/call') {
			const tools = this.#o.tools;
			const p = isObject(params) ? params : {};
			if (!tools || !tools.tools.some((t) => t.name === p.name)) throw new RpcError(-32601, `This program offers no tool ${text(p.name, 64)}`);
			return tools.call(String(p.name), p.arguments);
		}
		if (this.#o.onRequest) return this.#o.onRequest(method, params);
		throw new RpcError(-32601, `${method} is not handled by this program`);
	}

	async #permission(params: unknown): Promise<unknown> {
		const p = isObject(params) ? params : {};
		const call = isObject(p.toolCall) ? p.toolCall : {};
		const options = (Array.isArray(p.options) ? p.options : []).filter(isObject).map((o) => ({ optionId: text(o.optionId, 200), name: text(o.name, 200), kind: text(o.kind, 40) }));
		const request: PermissionRequest = { sessionId: text(p.sessionId, 200), title: text(call.title, 500) || 'Tool', kind: text(call.kind, 40) || 'other', input: call.rawInput, options };
		let decision: PermissionDecision = 'deny';
		try {
			decision = this.#o.onPermission ? await this.#o.onPermission(request) : 'deny';
		} catch {
			decision = 'deny';
		}
		const allow = decision === 'allow' ? options.find((o) => o.kind === 'allow_once') : undefined;
		const reject = options.find((o) => o.kind === 'reject_once');
		this.#emit({ type: 'permission', request, decision: allow ? 'allow' : 'deny' });
		if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } };
		return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
	}

	#notification(method: string, params: any) {
		if (method === 'session/update') {
			const session = this.#session;
			if (!session || params?.sessionId !== session.id || !isObject(params?.update)) return;
			if (this.#loading === session.id) return; // the agent replays the past while loading
			session.turn?.push(params.update);
		} else if (method === '_webacp/agent_exited') {
			const session = this.#session;
			if (session) {
				session.lost = true;
				const tail = (Array.isArray(params?.stderr) ? params.stderr : []).filter((l: unknown) => typeof l === 'string').slice(-3).join('\n');
				session.turn?.fail(new ProgramError('failed', `The agent exited (code ${String(params?.code ?? '?')})${tail ? `\n${tail}` : ''}`));
			}
		}
		this.#emit({ type: 'notification', method, params });
	}

	// ---- requests ----------------------------------------------------------------------------------

	/** Any JSON-RPC request to the computer (ACP or `_webacp/*`); waits for the connection when it is coming back. */
	async request<T = any>(method: string, params: unknown = {}, sent?: (id: RpcId) => void): Promise<T> {
		await this.#ready();
		try {
			return await this.#conn!.request<T>(method, params, sent);
		} catch (error) {
			throw requestError(error);
		}
	}

	/** A notification to the computer (dropped when not connected). */
	notify(method: string, params: unknown = {}) {
		if (this.#online) this.#conn?.notify(method, params);
	}

	async #ready() {
		if (this.#fatal) throw this.#fatal;
		if (this.#closed) throw new ProgramError('failed', 'This client was closed');
		if (this.#online && this.#conn) return;
		if (!this.#conn && !this.#reconnecting) return this.open();
		await this.#waitOnline(this.#o.offlineWait ?? 15_000);
	}

	/** `_webacp/info`: the computer (name, version, agents, roots, the app's folder) and, for a program, `program`. */
	async info(): Promise<Record<string, any>> {
		const info = await this.request('_webacp/info');
		this.#info = isObject(info) ? info : {};
		return this.#info;
	}

	async agents(): Promise<AgentEntry[]> {
		const info = await this.info();
		return (Array.isArray(info.agents) ? info.agents : []).filter(isObject).map((a) => ({ id: text(a.id, 64), name: text(a.name, 120) || text(a.id, 64), available: a.available === true }));
	}

	/** The app's conversations on this computer (those the page had and the program's), newest first. */
	async conversations(): Promise<ConversationEntry[]> {
		const r: any = await this.request('_webacp/conversations');
		const list: ConversationEntry[] = [];
		for (const x of Array.isArray(r?.conversations) ? r.conversations.slice(0, 1000) : []) {
			if (!isObject(x) || typeof x.sessionId !== 'string' || !x.sessionId) continue;
			const segments = (Array.isArray(x.segments) ? x.segments : []).map((s: unknown) => (isObject(s) ? s.sessionId : s)).filter((s: unknown): s is string => typeof s === 'string' && !!s);
			if (!segments.includes(x.sessionId)) segments.push(x.sessionId);
			list.push({ id: text(x.sessionId, 200), agent: text(x.agent, 64), cwd: text(x.cwd, 4096), title: text(x.title, 400), started: num(x.started), updated: num(x.updated), segments });
		}
		return list.sort((a, b) => b.updated - a.updated);
	}

	/** A conversation's record, every segment and page (`_webacp/conversations/read`), as the device wrote it. */
	async record(id: string, o: { pages?: number } = {}): Promise<unknown[]> {
		const entry = (await this.conversations()).find((c) => c.id === id || c.segments.includes(id));
		const segments = entry?.segments ?? [id];
		const out: unknown[] = [];
		for (const sessionId of segments) {
			for (let offset: number | null = 0, pages = 0; offset !== null && pages < (o.pages ?? 200); pages++) {
				const page: any = await this.request('_webacp/conversations/read', { sessionId, offset });
				if (Array.isArray(page?.entries)) for (const e of page.entries) out.push(e);
				offset = typeof page?.next === 'number' && page.next > offset ? page.next : null;
			}
		}
		return out;
	}

	/** A conversation as an ordered list of turns: the person's words (or what they did in a block), and what the agent did. */
	async read(id: string): Promise<Turn[]> {
		return turnsOf(await this.record(id));
	}

	/** The app's own folder on the computer (made when missing). */
	async workspace(): Promise<string> {
		const info = this.#info ?? (await this.info());
		if (typeof info.workspace === 'string' && info.workspace) return info.workspace;
		const made: any = await this.request('_webacp/workspace');
		if (typeof made?.path !== 'string') throw new ProgramError('refused', 'This computer has no folder for the app');
		this.#info = { ...info, workspace: made.path };
		return made.path;
	}

	/**
	 * Starts an agent and a session: new (in the app's folder unless `cwd` says otherwise, so the
	 * computer gives the agent the app's own rules), or continuing `conversation` (its agent and
	 * folder unless given; `session/load`, else a new session that continues it, §3.11).
	 */
	async start(o: { agent?: string; cwd?: string; conversation?: string } = {}): Promise<ProgramSession> {
		const info = await this.info();
		let entry: ConversationEntry | undefined;
		if (o.conversation) {
			entry = (await this.conversations()).find((c) => c.id === o.conversation || c.segments.includes(o.conversation!));
			if (!entry) throw new ProgramError('refused', `No conversation ${o.conversation} on this computer`);
		}
		const agents = (Array.isArray(info.agents) ? info.agents : []).filter(isObject);
		const agent = o.agent ?? (entry?.agent && agents.some((a) => a.id === entry!.agent && a.available) ? entry.agent : agents.find((a) => a.available)?.id);
		if (!agent) throw new ProgramError('refused', 'No agent is available on this computer');
		if (!agents.some((a) => a.id === agent && a.available)) throw new ProgramError('refused', `The agent ${agent} is not available on this computer`);
		const cwd = o.cwd ?? entry?.cwd ?? (await this.workspace());
		if (this.#session) {
			await this.request('_webacp/stop').catch(() => {});
			this.#session = null;
		}
		await this.#initialize(agent, cwd);
		if (!entry) {
			const made: any = await this.request('session/new', { cwd, mcpServers: [] });
			if (typeof made?.sessionId !== 'string') throw new ProgramError('failed', 'The agent did not start a session');
			return (this.#session = new ProgramSession(this, { id: made.sessionId, agent, cwd, pageMade: false }));
		}
		const pageMade = await this.#madeByPage(entry);
		const session = new ProgramSession(this, { id: entry.id, agent, cwd, pageMade });
		this.#session = session;
		await this.#load(session, entry);
		return session;
	}

	/** `session/load` of the conversation's latest session; an agent that cannot: a new session continuing it. */
	async #load(session: ProgramSession, entry: { id: string }) {
		this.#loading = entry.id;
		try {
			await this.request('session/load', { sessionId: entry.id, cwd: session.cwd, mcpServers: [] });
			session.id = entry.id;
		} catch (error) {
			if (error instanceof ProgramError && (error.code === 'offline' || error.code === 'revoked' || error.code === 'expired')) throw error;
			const made: any = await this.request('session/new', { cwd: session.cwd, mcpServers: [], _meta: { webacp: { continues: entry.id } } });
			if (typeof made?.sessionId !== 'string') throw new ProgramError('failed', 'The agent did not start a session');
			session.id = made.sessionId;
		} finally {
			this.#loading = '';
		}
		session.lost = false;
	}

	async #initialize(agent: string, cwd: string) {
		const tools = this.#o.tools;
		if (tools) await this.request('_webacp/tools/register', { tools: tools.tools, ...(tools.instructions ? { instructions: tools.instructions } : {}) });
		const params = {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: this.#o.clientName ?? `program: ${this.#secret.name}`, version: '1' },
			_meta: { webacp: { agent, cwd } },
		};
		await this.request('initialize', params).catch(async (error: ProgramError) => {
			if (!/already runs an agent/.test(error.message)) throw error;
			await this.request('_webacp/stop').catch(() => {});
			return this.request('initialize', params);
		});
	}

	/** Whether the page made this conversation: its record holds the page's guide or a page tool call. */
	async #madeByPage(entry: ConversationEntry): Promise<boolean> {
		try {
			const page: any = await this.request('_webacp/conversations/read', { sessionId: entry.segments[0] ?? entry.id, offset: 0 });
			for (const e of Array.isArray(page?.entries) ? page.entries : []) {
				const msg = isObject(e) ? e.msg : null;
				if (!isObject(msg)) continue;
				if (e.from === 'page' && msg.method === 'session/prompt' && JSON.stringify(msg.params?.prompt ?? '').includes('<genui-guide>')) return true;
				const u = msg.method === 'session/update' ? msg.params?.update : null;
				if (isObject(u) && u.sessionUpdate === 'tool_call' && ownToolName(u, NAMES)) return true;
			}
		} catch {
			// unreadable: assume a plain conversation
		}
		return false;
	}

	/** Runs a turn (ProgramSession.prompt): its agent back first when it was lost. */
	async runTurn(session: ProgramSession, turn: PromptTurn, blocks: Record<string, unknown>[]) {
		try {
			if (session.lost) {
				await this.#initialize(session.agent, session.cwd);
				await this.#load(session, { id: session.id });
			}
			const result: any = await this.request('session/prompt', { sessionId: session.id, prompt: blocks }, (id) => (turn.id = id));
			turn.finish(text(result?.stopReason, 64) || 'end_turn');
		} catch (error) {
			const e = requestError(error);
			// The connection dropped mid-turn: the answer may still come after the resume (a stray response).
			if (e.code === 'offline' && this.#reconnecting && !this.#fatal) return;
			turn.fail(e);
		}
	}

	// ---- the app's files -----------------------------------------------------------------------------

	/** What is in the app's folder (`path`: inside it; the top when absent). */
	async files(path?: string): Promise<{ path: string; entries: FileEntry[]; truncated: boolean }> {
		const r: any = await this.request('_webacp/workspace/files', path ? { path } : {});
		return {
			path: text(r?.path, 4096),
			truncated: r?.truncated === true,
			entries: (Array.isArray(r?.entries) ? r.entries : []).filter(isObject).map((e: any) => ({ name: text(e.name, 300), path: text(e.path, 4096), folder: e.folder === true, size: num(e.size), modified: num(e.modified) })),
		};
	}

	/** Reads a file (a path inside the app's folder, or an absolute one in a shared folder): text, or bytes. */
	async readFile(path: string): Promise<{ path: string; name: string; mime: string; size: number; text?: string; bytes?: Uint8Array }> {
		const full = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) ? path : `${(await this.workspace()).replace(/\/+$/, '')}/${path.replace(/^\.\//, '')}`;
		const r: any = await this.request('_webacp/file/read', { path: full });
		const out = { path: text(r?.path, 4096), name: text(r?.name, 300), mime: text(r?.mime, 200), size: num(r?.size) };
		if (typeof r?.text === 'string') return { ...out, text: r.text };
		if (typeof r?.base64 === 'string') return { ...out, bytes: Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0)) };
		return out;
	}

	/** Writes a text file in the app's folder (`_webacp/workspace/write`, WebACP 0.8+: not into data/, files/, migrations/). */
	async writeFile(path: string, content: string): Promise<{ path: string; bytes: number }> {
		const r: any = await this.request('_webacp/workspace/write', { path, content });
		return { path: text(r?.path, 4096), bytes: num(r?.bytes) };
	}

	/** Revokes this key, here and now (it cannot connect again). */
	async revokeSelf(): Promise<void> {
		await this.request('_webacp/account/revoke', { key: this.#secret.key });
	}

	/** Ends the connection (the computer keeps the agent 5 minutes for a resume). */
	close() {
		this.#closed = true;
		if (this.#timer) clearTimeout(this.#timer);
		this.#settle(new ProgramError('failed', 'This client was closed'));
		this.#endTurn(new ProgramError('failed', 'This client was closed'));
		const conn = this.#conn;
		this.#conn = null;
		this.#online = false;
		conn?.close();
	}
}

/** The platform's WebSocket. A browser always sends an Origin header, which a program key never
 * carries (the relay refuses it): this client is for programs, not pages. Bun's and Node's
 * WebSocket clients send no Origin (checked: Bun 1.4.5, Node 22.22.3). */
function defaultSocket(): WebSocketFactory {
	const g = globalThis as Record<string, any>;
	if (typeof g.document !== 'undefined' && typeof g.window !== 'undefined') {
		throw new ProgramError('failed', 'In a browser every WebSocket carries an Origin header, which a program key cannot use: run this in a program (Bun, Node)');
	}
	if (typeof g.WebSocket !== 'function') throw new ProgramError('failed', 'This platform has no WebSocket (Node 22+ has one)');
	return (url) => new g.WebSocket(url);
}

/** Record entries → turns (the page's own reader, src/chat/record-read.ts; GenUI blocks become block items). */
export function turnsOf(entries: unknown[], now = Date.now()): Turn[] {
	const steps = recordSteps(entries, { s: chatStrings('en'), names: NAMES, now });
	const turns: Turn[] = [];
	const agentTurn = () => {
		const last = turns.at(-1);
		if (last?.role === 'agent') return last;
		const next: Turn = { role: 'agent', items: [] };
		turns.push(next);
		return next;
	};
	for (const step of steps) {
		if (step.op === 'render') {
			const doc = step.document as Record<string, any>;
			const id = isObject(doc) && typeof doc.id === 'string' ? doc.id : '';
			agentTurn().items.push({ kind: 'block', id, title: isObject(doc) && typeof doc.title === 'string' && doc.title ? doc.title : id || 'block', document: doc });
			continue;
		}
		if (step.op === 'patch') {
			agentTurn().items.push({ kind: 'block-update', patch: step.patch });
			continue;
		}
		if (step.op === 'ask') {
			agentTurn().items.push({ kind: 'question', title: step.spec.title ?? step.spec.message ?? '', fields: step.spec.options?.length ? step.spec.options : step.spec.fields.map((f) => f.label ?? f.name), answer: step.values });
			continue;
		}
		if (step.op !== 'push') continue;
		const item = step.item as Record<string, any>;
		switch (item.kind) {
			case 'user':
				turns.push({ role: 'person', text: text(item.text), attachments: (Array.isArray(item.attachments) ? item.attachments : []).map((a: any) => text(a?.name, 300)) });
				break;
			case 'action':
				turns.push({ role: 'person', action: { label: item.label ?? null, name: text(item.name, 64), block: item.documentId ?? null } });
				break;
			case 'agent':
				agentTurn().items.push({ kind: 'text', text: text(item.text, 2_000_000) });
				break;
			case 'thought':
				agentTurn().items.push({ kind: 'thought', text: text(item.text) });
				break;
			case 'tool':
				// The page's own tools appear as their blocks and questions (above), not as tool rows.
				if (!item.own) agentTurn().items.push({ kind: 'tool', title: text(item.title, 500), status: text(item.status, 40), ...(item.toolKind ? { toolKind: text(item.toolKind, 40) } : {}) });
				break;
			case 'plan':
				agentTurn().items.push({ kind: 'plan', entries: (Array.isArray(item.entries) ? item.entries : []).map((e: any) => ({ content: text(e.content, 2000), status: text(e.status, 40) })) });
				break;
			case 'notice':
				agentTurn().items.push({ kind: 'notice', text: text(item.text, 2000) });
				break;
			case 'image':
				agentTurn().items.push({ kind: 'image', mime: /^data:([^;]+);/.exec(text(item.src, 200))?.[1] ?? 'image' });
				break;
		}
	}
	return turns;
}
