// One conversation: its own WebACP connection, its own agent and session, its
// thread and its GenUI blocks. A port of the webacp demo's `Chat` (its
// per-conversation half; the shared half is the hub). Protocol sections (§)
// refer to webacp docs/PROTOCOL.md.
import { type StateDelta, applyDelta } from '../core/delta.ts';
import { WIDGET_TOPICS, guideTopics } from '../core/guides.ts';
import { type Json, type JsonObject, type UIEvent, isPlainObject } from '../core/protocol.ts';
import { batch, computed, effect, signal, type ReadonlySignal } from '../signal.ts';
import type { Surfaces } from '../core/surfaces.ts';
import type { TransportStatus } from '../core/transport.ts';
import { connectUrl, type Device, type Pairing } from '../../../clients/ts/pairing.ts';
import { type AccountGrant, upgradeLink } from '../../../clients/ts/accounts.ts';
import { CLOSE_ACCOUNT_REFUSED, CLOSE_E2E_FAILED, CLOSE_UPGRADE_REQUIRED, NO_REPLY, RpcError, type RpcId } from '../../../clients/ts/rpc.ts';
import { ASK_PREFIX, ASK_SKIP, ASK_SUBMIT, type AskSpec, answeredDocument, askDocument, askValues, readAsk } from './ask.ts';
import { bytesToBase64, dataOf, formatUploadedAttachmentPrompt, inferAttachmentMime, isLongPaste, MAX_BINARY_BYTES, MAX_KEPT_BINARY_BYTES, pastedText, type ExtractedDoc, type UploadExtractedInfo } from './attachments.ts';
import { formatEvent, ownToolName } from './format.ts';
import { titleFrom } from './history.ts';
import { readInfo, readModes, readOptions, readPlan } from './info.ts';
import { ContextUse, contextPolicy } from './context-use.ts';
import { instructionsNow, loadInstructions } from './instructions-load.ts';
import { STOPPED, eventLabel, outline, readPrompt, toolCallFields, toolUpdateFields, unfinished, voiceRow } from './record.ts';
import type { RecordStep } from './record-read.ts';
import type { WebAcpConnection } from '../../../clients/ts/connection.ts';
import { MAX_MESSAGE } from '../../../clients/ts/rpc.ts';
import { text as textResult, type ToolResult } from './results.ts';
import { type ChatStrings, fill } from './strings.ts';
import { Thread } from './thread.ts';
import { ALL_TOOLS, AUTO_ALLOWED, MIRRORED_TOOLS, type PageTool, type ToolHost, ToolRunner, parsed } from './tools.ts';
import { sanitizeItems, savedDocuments, snapshotItems, transcriptKey } from './transcripts.ts';
import type {
	AgentInfo,
	Attachment,
	BrowseList,
	ChatEnv,
	ConfigChoice,
	ConnectionStatus,
	ContextPolicy,
	ContextUsage,
	Conversation,
	DeviceInfo,
	DeviceItem,
	DeviceRequest,
	DeviceResponse,
	FolderList,
	FormItem,
	HistoryEntry,
	Indicator,
	Item,
	LoadState,
	Modes,
	Parked,
	PermissionItem,
	PermissionOption,
	Phase,
	PromptRecall,
	Queued,
	Recording,
	SavedTranscript,
	TerminalInfo,
	ToolItem,
	UiItem,
	UserItem,
	WaitingItem,
} from './types.ts';
import { atLeast, clip, isObject, message, newId, readJson, recordFile, str, writeJson, writeText } from './util.ts';
import { type CallStart, VoiceController } from './voice-controller.ts';
import type { HubImpl } from './hub.ts';

const ownNames = new Set(ALL_TOOLS.map((t) => t.name));
/** The WebACP connection (clients/ts/connection.ts): a chunk the build preloads beside the entry. */
const loadConnection = () => import('../../../clients/ts/connection.ts').then((m) => m.WebAcpConnection);
/** The record reader (./record-read.ts): a chunk, loaded when a whole record or replay is read. */
const readRecords = () => import('./record-read.ts');
import { SPOKEN_CHARS, VOICE_PREAMBLE, base64, interruptionNote, unbase64 } from './voice-base.ts';
import { computerVoice, readsAloudWith, streamsSpeech, voiceHearing } from './device-voice.ts';
import { optionFor, spokenAnswer } from './spoken.ts';

/** The WebACP release this page is written for: an older device that can update itself (0.1.2+) is
 * asked to, once per page load while idle (`_webacp/update` installs the newest release, §3.10). */
export const LATEST = '0.9.0';
export const SELF_UPDATE = '0.1.2';
/** The device keeps an unanswered permission request 5 minutes (§3.5). */
const PERMISSION_LIFE = 5 * 60_000;
const UPDATE_COMMANDS = { unix: 'curl -fsSL https://webacp.dev/install.sh | sh', windows: 'irm https://webacp.dev/install.ps1 | iex' };

/** A conversation on screen whose agent is not attached to this page. `busy`: a turn was
 * running when this tab's page went away (kept in the tab's pointer). */
type Restored = { sessionId: string; agent: string; cwd: string; record?: string; busy?: boolean; /** Go on in a session started without what is installed for the agent (§3.16). */ bare?: boolean };
type Message = Omit<Queued, 'id'> & { id: number };

// Type-only to keep the hub's implementation out of this module. Both sides
// use the same internal signatures, while views depend on Hub in types.ts.
export type HubContext = HubImpl;

/** One way to connect: the key that signs, the device, and for an owner's page the token and permission. */
export interface ConnectRoute {
	keys: Pick<Pairing, 'relay' | 'keys' | 'key'>;
	device: Device;
	token?: string;
	account?: { grant: AccountGrant | null; label: string; send: boolean; onAccepted(withGrant: boolean): void };
}

let warnedSurfaces = false;

export class ConversationImpl implements Conversation {
	readonly key = newId();
	readonly hub: HubContext;
	readonly thread: Thread;
	readonly items: ReadonlySignal<readonly Item[]>;

	readonly status = signal<ConnectionStatus>('closed');
	readonly encrypted = signal(false);
	readonly reconnecting = signal(false);
	readonly phase = signal<Phase>('idle');
	readonly warming = signal(false);
	readonly busy = signal(false);
	readonly sessionId = signal('');
	readonly agentId = signal('');
	readonly agentName = signal('');
	readonly cwd = signal('');
	readonly modes = signal<Modes | null>(null);
	readonly configOptions = signal<ConfigChoice[]>([]);
	readonly promptCaps = signal<{ image?: boolean; audio?: boolean; embeddedContext?: boolean }>({});
	readonly queued = signal<readonly Queued[]>([]);
	readonly draftAttachments = signal<Attachment[]>([]);
	/** A conversation shown after a reload (or from the list) whose agent is not running: the next message reopens it. */
	readonly restored = signal<Restored | null>(null);
	readonly loading = signal<LoadState | null>(null);
	readonly opened = signal(0);
	/** Taking the agent of the restored conversation back (its parked run, or session/load). */
	readonly reviving = signal(false);
	/** The browsers on this agent (a device with the unreleased `terminals` patch, §3.13). */
	readonly terminals = signal<TerminalInfo[]>([]);
	/** How full the agent's context is, and whether it can compact (./context-use.ts). */
	readonly contextUse: ContextUse;
	readonly usage: ReadonlySignal<ContextUsage | null>;
	readonly canTidy: ReadonlySignal<boolean>;
	readonly contextPolicy: ContextPolicy;
	readonly tidying = signal(false);
	/** Context blocks for the next session's first prompt (a hand-over from an earlier conversation). */
	#handover: string[] | null = null;

	readonly conversationId: ReadonlySignal<string>;
	readonly title: ReadonlySignal<string>;
	readonly agent: ReadonlySignal<AgentInfo | undefined>;
	readonly inAppFolder: ReadonlySignal<boolean>;
	readonly needsProject: ReadonlySignal<boolean>;
	readonly hasAppFolder: ReadonlySignal<boolean>;
	readonly live: ReadonlySignal<boolean>;
	readonly parked: ReadonlySignal<Parked | null>;
	readonly updating: ReadonlySignal<boolean>;
	readonly waitingItem: ReadonlySignal<WaitingItem | undefined>;
	readonly indicator: ReadonlySignal<Indicator>;
	readonly surfaces: Surfaces;
	readonly voice: VoiceController;
	readonly recall: PromptRecall;

	/** When the person last looked at or wrote in this conversation. */
	usedAt: number;
	/** Set while the hub opens a past conversation here: nothing to make ready. */
	opening = false;

	#conn: WebAcpConnection | null = null;
	#lifecycle: Promise<unknown> = Promise.resolve();
	/** Bumped by every switch of conversation: older switches give up. */
	#generation = 0;
	/** During `session/load`: hide the replay (the page has the transcript), or collect it to show (as a record). */
	#replay: 'hide' | 'show' | null = null;
	#replayed: unknown[] = [];
	#limitNoticeAt = 0;
	#retry = 0;
	#retryTimer: unknown;
	/** The session going on when the connection dropped: taken back on reconnect. */
	#lost = '';
	/** The prompt in flight when the connection dropped: its answer comes after the resume (§3.7). */
	#turnWaiter: { resolve(result: unknown): void; reject(error: Error): void; lost: boolean } | null = null;
	/** The recorded session the next one goes on from (`_meta.webacp.continues`, §3.11). */
	#continues = '';
	/** The next session starts without what is installed for the agent on the computer (`_meta.webacp.bare`, §3.16). */
	#bare = false;
	/** The session the current one went on from (its list entry moves to this one). */
	continued = '';
	/** The next prompt carries the guide (a new session). */
	#guideDue = false;
	/** The computer tells this session's agent the app's domain instructions (#register). */
	domainOnDevice = false;
	/** Cancelled before its prompt went out (still starting the session): the prompt is not sent. */
	#cancelledEarly = false;
	#pendingOptions = new Map<string, string>();
	/** Permission requests waiting: item id → how to answer. */
	// A continued session can start its tool numbering at the same ID.
	#toolRows = new Map<string, number>();
	#permissions = new Map<number, { id: RpcId; options: PermissionOption[]; kind: string }>();
	/** Page tool calls running: rpc id → how to close their card. */
	#calls = new Map<string, () => void>();
	#asks = new Map<string, { spec: AskSpec; itemId: number; resolve(values: Record<string, Json> | null): void }>();
	#devices = new Map<number, { request: DeviceRequest; resolve(result: ToolResult): void }>();
	#elements = new Map<string, HTMLElement>();
	/** Documents restored but no longer live (evicted): kept for the transcript. */
	#savedDocs = new Map<string, unknown>();
	#runner: ToolRunner;
	#saveTimer: unknown;
	#note: { close(): void } | null = null;
	#noteItem = 0;
	#stops: (() => void)[] = [];
	#retired = false;
	/** This browser's copy of the tab's conversation, being read (#reconcile waits for it). */
	#local: Promise<void> = Promise.resolve();
	/** Restored from this tab's own pointer: its run may be taken back once the computer answers. */
	#pendingRevive: { restored: Restored; busy: boolean; own: boolean } | null = null;
	/** Reads the conversation being opened again (after `loading.failed`). */
	#reload: (() => void) | null = null;
	/** `send()` calls waiting for the connection: settled when their message's turn is over (or it leaves the queue). */
	#sentLater = new Map<number, () => void>();
	#cancelOnResume = false;
	/** The voice conversation was interrupted mid-turn: the rest of that turn is not read aloud (docs/voice-interruption.md §4.2). */
	#voiceHush = false;
	/** For the agent with the next voice message: where its last spoken reply was cut off. */
	#voiceNote = '';

	// ---- Several browsers on one agent (§3.13) ----
	/** How this connection reached the computer (pairing or account). */
	#route: ConnectRoute | null = null;
	#connects = 0;
	/** An account connection closed with 4003/4004: reconnected once to tell a revocation from a passing close. */
	#recheck = false;
	/** This page's number on the agent. */
	#terminal = 0;
	/** The turn the agent works on, when the device said (`turn_started`, `_webacp/attach`). */
	#deviceTurn: { turn: number; mine: boolean } | null = null;
	/** This page's prompts the device has not answered yet. */
	#own = 0;
	/** Attaching: what the agent sends meanwhile waits until the record is drawn (§3.13 catch-up). */
	#catchUp: { buffer: (() => void)[] } | null = null;
	/** Drawing a record into the thread: blocks do not add items by themselves. */
	#rebuilding = false;
	/** This page's prompts in flight: request id → the items they put in the thread. */
	#sent = new Map<string, number[]>();
	/** This page's prompts waiting in the device's queue: queue id → their items (back in the thread when their turn starts). */
	#held = new Map<string, { request: string; items: Item[] }>();
	/** The device's queue as shown (stable numbers for its ids). */
	#remoteQueue: Queued[] = [];
	#queueIds = new Map<string, number>();
	/** Questions closed here because another browser took them: shown answered when `tools/called` says how. */
	#elsewhere = new Map<string, string>();
	#detachTries = 0;

	constructor(hub: HubContext, init: { agentId?: string; cwd?: string } = {}) {
		this.hub = hub;
		const env = hub.env;
		this.usedAt = env.now();
		this.thread = new Thread(() => env.now());
		this.thread.onChange = () => {
			this.#lastWrite = undefined;
			this.#scheduleSave();
		};
		this.items = this.thread.items;
		this.#runner = new ToolRunner(() => env.now());
		this.agentId.set(init.agentId ?? readText(env, hub.key('agent')) ?? hub.options.agent ?? '');
		this.contextUse = new ContextUse(this.sessionId);
		this.usage = this.contextUse.usage;
		this.canTidy = this.contextUse.canCompact;
		this.contextPolicy = contextPolicy(hub.options.context);
		if (init.cwd) this.cwd.set(init.cwd);

		this.conversationId = computed(() => this.sessionId.get() || this.restored.get()?.sessionId || '');
		this.title = computed(() => {
			const id = this.conversationId.get();
			return (id && hub.history.get().find((h) => h.sessionId === id)?.title) || '';
		});
		this.agent = computed(() => hub.info.get()?.agents.find((a) => a.id === this.agentId.get()));
		this.inAppFolder = computed(() => {
			const ws = hub.info.get()?.workspace;
			return !!ws && this.cwd.get() === ws;
		});
		this.needsProject = computed(() => !!hub.options.projectFolder && !!hub.info.get() && !this.cwd.get());
		this.hasAppFolder = computed(() => !!hub.info.get() && 'workspace' in hub.info.get()!);
		this.live = computed(() => this.phase.get() !== 'idle' || !!this.sessionId.get());
		// Offered while nothing is written here (a session made ready in the background does not count).
		this.parked = computed(() => {
			const idle = this.phase.get() === 'idle' || (this.warming.get() && !this.busy.get());
			return idle && hub.offerResume.get() && !this.items.get().length && !this.restored.get() ? (hub.info.get()?.parked[0] ?? null) : null;
		});
		this.updating = hub.updating;
		this.waitingItem = this.thread.waitingItem;
		this.indicator = computed<Indicator>(() => {
			if (!hub.hasDevice.get()) return 'unpaired';
			if (hub.updating.get()) return 'updating';
			const status = this.status.get();
			if (status === 'offline') return 'offline';
			if (status !== 'online') return this.reconnecting.get() ? 'reconnecting' : status === 'connecting' ? 'connecting' : 'closed';
			if (this.waitingItem.get()) return 'waiting';
			if (this.busy.get()) return 'working';
			if (this.reviving.get()) return 'resuming';
			if (this.phase.get() === 'starting' && !this.warming.get()) return 'starting';
			return 'ready';
		});

		this.surfaces = env.createSurfaces({
			mount: (id, title) => this.#mount(id, title),
			unmount: (id) => this.#unmount(id),
			transport: { start() {}, stop() {}, cancel: () => this.cancel(), send: (event) => this.#uiEvent(event) },
			capabilities: hub.options.capabilities,
			allowedOrigins: hub.options.allowedOrigins,
			// `chat.widgets: false`: sandboxed widgets never run (a notice shows instead).
			widgets: hub.options.widgets,
			api: (req) => this.callAppApi(req),
			confirm: hub.options.confirm,
			onToast: (text, tone) => hub.toast(text, tone),
			onError: (m) => (hub.options.onUiError ? hub.options.onUiError(this, m) : hub.toast(m, 'error')),
			speak: (text, lang, ended) => this.speakText(text, lang, ended),
			onChange: () => this.#scheduleSave(),
		});
		if (hub.account.set) this.surfaces.setRuntimeState('account', hub.account.value);

		this.voice = new VoiceController(this);
		this.recall = promptRecall(() => hub.prompts.peek());

		// The status the GenUI blocks see ($busy, pending dispatches).
		this.#stops.push(effect(() => this.surfaces.setStatus(this.#transportStatus())));
		// A card waiting for the person while they are elsewhere: a system
		// notification after a short grace (clicking the address bar or
		// Alt-Tabbing should not ring).
		this.#stops.push(
			effect(() => {
				const item = this.waitingItem.get();
				const away = hub.current.get() !== this || !hub.visible.get() || !hub.focused.get();
				if (!item || !hub.notifyOn.get() || !away) return this.#closeNote();
				if (this.#noteItem === item.id) return;
				const timer = env.setTimeout(() => {
					const still = this.waitingItem.peek();
					const gone = hub.current.peek() !== this || !hub.visible.peek() || !hub.focused.peek();
					if (still?.id === item.id && hub.notifyOn.peek() && gone) this.#showNote(item);
				}, hub.timing.notifyGrace);
				return () => env.clearTimeout(timer);
			}),
		);
		const now = () => this.status.peek() === 'closed' && this.reconnecting.peek() && this.reconnect();
		this.#stops.push(env.onWindow('online', now), env.onWindow('visible', now));
	}

	get s() {
		return this.hub.s;
	}
	get env() {
		return this.hub.env;
	}
	get connection() {
		return this.#conn;
	}

	/** The computer voices the person chose, by language, as `voices` for a reading or a call. */
	#voices(): { voices?: Record<string, string> } {
		const chosen = this.hub.computerVoices.peek();
		return Object.keys(chosen).length ? { voices: chosen } : {};
	}

	/** A sample sentence in one of the computer's voices (Settings' "listen"): a WAV clip, or null. */
	async sampleVoice(lang: string, voice: string, text: string): Promise<{ mimeType: string; data: string } | null> {
		if (!this.#conn || this.status.peek() !== 'online') return null;
		return this.#deviceSay(this.#conn, text, lang, voice);
	}

	/** `_webacp/info` asked again (after the computer installed a speech language). */
	async refreshInfo(): Promise<void> {
		if (this.#conn && this.status.peek() === 'online') await this.#loadInfo(this.#conn);
	}

	#transportStatus(): TransportStatus {
		if (!this.hub.hasDevice.get()) return 'unpaired';
		const status = this.status.get();
		if (status === 'offline') return 'offline';
		if (status === 'closed') return this.reconnecting.get() ? 'connecting' : 'closed';
		if (status === 'connecting') return 'connecting';
		if (this.busy.get()) return 'busy';
		return this.phase.get() === 'starting' ? 'starting' : 'ready';
	}

	#sleep(ms: number) {
		return new Promise<void>((resolve) => this.env.setTimeout(resolve, ms));
	}

	// ---- One agent change at a time --------------------------------------------
	// Starting, reopening, resuming and stopping the channel's agent run one
	// after another (a channel holds one agent, §2.3).
	#exclusive<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#lifecycle.then(work, work);
		this.#lifecycle = run.catch(() => {});
		return run;
	}

	/** Free the channel: end its agent (not kept for a resume, §3.4). */
	async #stopAgent() {
		this.#idleAgent = null;
		if (this.status.peek() !== 'online' || !this.#conn) return;
		try {
			await this.#conn.request('_webacp/stop');
		} catch (error) {
			// A device without `_webacp/stop`: a fresh channel, keeping the view.
			if (error instanceof RpcError && error.code === -32601) await this.connect(true);
		}
	}

	// ---- Thread ---------------------------------------------------------------
	/** No project yet, and said so: a toast, so the empty page (with its button to choose one) stays. */
	projectMissing() {
		const missing = this.needsProject.peek();
		if (missing) this.hub.toast(this.s.chooseProjectFirst);
		return missing;
	}

	notice(text: string, tone: 'info' | 'error' = 'info') {
		// Said again with nothing in between (each refused reconnect, each reload): once is enough.
		const last = this.thread.list.at(-1);
		if (last?.kind === 'notice' && last.text === text) return;
		this.thread.push({ kind: 'notice', text, tone });
	}

	askContext(method: string, params: Record<string, unknown>): Promise<any> {
		const conn = this.#conn;
		if (!conn || this.status.peek() !== 'online' || !/^_webacp\/context(\/|$)/.test(method)) return Promise.reject(new Error(this.s.deviceOffline));
		return conn.request(method, params);
	}

	textOf(itemId: number): string {
		const item = this.thread.byId(itemId);
		if (!item) return '';
		if (item.kind === 'user' || item.kind === 'agent' || item.kind === 'file') return item.text;
		if (item.kind === 'action') return item.label ?? item.name;
		return '';
	}

	// ---- GenUI blocks -------------------------------------------------------------
	uiElement(documentId: string) {
		return this.#elements.get(documentId);
	}

	#mount(id: string, title?: string): HTMLElement {
		let el = this.#elements.get(id);
		if (!el) {
			el = this.hub.options.mountUi ? this.hub.options.mountUi(this, id, title) : defaultBlock();
			this.#elements.set(id, el);
		}
		if (this.#rebuilding) return el;
		const known = this.thread.list.some((i) => (i.kind === 'ui' || i.kind === 'form') && i.documentId === id);
		if (!known && !this.#replayHidden()) this.thread.push({ kind: 'ui', documentId: id, ...(title ? { title } : {}) });
		else if (known) {
			const item = this.thread.find('ui', (i) => i.documentId === id);
			if (item?.closed) this.thread.update<UiItem>(item.id, () => ({ closed: false }));
		}
		return el;
	}

	#unmount(id: string) {
		const snap = this.surfaces.snapshotOf(id);
		if (snap?.document) this.#savedDocs.set(id, snap.document);
		const item = !this.#rebuilding && this.thread.find('ui', (i) => i.documentId === id);
		if (item && !item.closed) this.thread.update<UiItem>(item.id, () => ({ closed: true }));
		this.hub.options.unmountUi?.(this, id);
	}

	#replayHidden() {
		return this.#replay === 'hide';
	}

	/** An event from a block: `ui_ask` answers stay in the page; the rest go to the agent like messages. */
	#uiEvent(event: UIEvent): boolean {
		const doc = event.document;
		if (doc?.startsWith(ASK_PREFIX)) {
			const ask = this.#asks.get(doc);
			if (ask && (event.name === ASK_SUBMIT || event.name === ASK_SKIP)) this.#answerAsk(doc, event.name === ASK_SUBMIT ? askValues(ask.spec, event.state, event.payload) : null);
			return false;
		}
		if (!this.hub.hasDevice.peek()) return false;
		this.usedAt = this.env.now();
		const label = eventLabel(event.label);
		const message: Message = { id: newId(), text: label ?? event.name, attachments: [], event };
		if ((this.busy.peek() && !this.#deviceQueues()) || this.status.peek() !== 'online') {
			this.#setLocalQueue([...this.#localQueue(), message]);
			return true;
		}
		this.warming.set(false);
		void this.#turn([message]);
		return true;
	}

	/** The agent may not draw over a `ui_ask` block. */
	#guardDocument(id: unknown): string | null {
		return typeof id === 'string' && id.startsWith(ASK_PREFIX) ? `ids starting with "${ASK_PREFIX}" belong to ui_ask questions; use another id` : null;
	}

	// ---- Keeping conversations ------------------------------------------------------
	#scheduleSave() {
		if (this.#retired) return;
		// Debounced, but never put off for long: a conversation that never pauses (a long reply,
		// several browsers taking turns) is still kept, so a reload finds it.
		const now = this.env.now();
		if (this.#saveTimer !== undefined && now - this.#saveSince > this.hub.timing.save * 4) return;
		if (this.#saveTimer === undefined) this.#saveSince = now;
		this.env.clearTimeout(this.#saveTimer);
		this.#saveTimer = this.env.setTimeout(() => {
			this.#saveTimer = undefined;
			void this.#save();
		}, this.hub.timing.save);
	}

	#saveSince = 0;

	/** Saves now (also called by the hub before a page unload). */
	async flush() {
		this.env.clearTimeout(this.#saveTimer);
		this.#saveTimer = undefined;
		await this.#save();
	}

	#lastWrite?: { key: string; items: readonly Item[]; blocks: (UiItem | FormItem)[]; state: string; put: Promise<void> };

	async #save() {
		// Pairing may already have selected the next computer when this channel flushes.
		const device = this.#route?.device.id ?? this.hub.deviceNow()?.id;
		const sessionId = this.sessionId.peek();
		const items = this.thread.list;
		if (!device || !sessionId || !items.length || this.#replay) return;
		const key = transcriptKey(device, sessionId);
		// The thread is immutable. A form edit, however, can precede its debounced
		// change notification, so recheck document state even on an idle page.
		const previous = this.#lastWrite;
		const same = previous?.key === key && previous.items === items;
		const blocks = same ? previous.blocks : items.filter((i) => i.kind === 'ui' || i.kind === 'form');
		const documents: unknown[] = [];
		for (const item of blocks) {
			const ask = item.kind === 'form' ? this.#asks.get(item.documentId) : undefined;
			// A question still waiting cannot be answered after a reload: kept as skipped.
			if (ask) documents.push(answeredDocument(item.documentId, (this.surfaces.snapshotOf(item.documentId)?.revision ?? 1) + 1, ask.spec, null, this.s));
			else {
				const doc = this.surfaces.snapshotOf(item.documentId)?.document ?? this.#savedDocs.get(item.documentId);
				if (doc) documents.push(doc);
			}
		}
		const state = documents.length ? JSON.stringify(documents) : '';
		let put = previous?.put;
		if (!same || previous.state !== state) {
			const saved: SavedTranscript = { v: 1, items: snapshotItems(items), documents, saved: this.env.now() };
			put = this.env.transcripts.put(key, saved, 'items').catch(() => {
				if (this.#lastWrite?.put === put) this.#lastWrite = undefined;
			});
			this.#lastWrite = { key, items, blocks, state, put };
		}
		const current: Restored = { sessionId, agent: this.agentId.peek(), cwd: this.cwd.peek(), record: this.hub.history.peek().find((h) => h.sessionId === sessionId)?.record };
		if (!current.record) delete current.record;
		if (this.busy.peek()) current.busy = true;
		if (!this.sessionId.peek() && this.restored.peek()?.bare) current.bare = true;
		// This tab's pointer, restored on refresh; the global key is only a
		// fallback for a brand-new tab that has no pointer of its own.
		writeJson(this.env.session, this.hub.key(`current.${device}`), current);
		writeJson(this.env.prefs, this.hub.key(`last.${device}`), current);
		await put;
	}

	/** A kept transcript, with what can no longer be answered closed. */
	async #transcript(sessionId: string, keepWaiting = false): Promise<{ items: Item[]; documents: unknown[] } | null> {
		const generation = this.#generation;
		const device = this.hub.deviceNow()?.id;
		const kept = device ? await this.env.transcripts.get(transcriptKey(device, sessionId)).catch(() => undefined) : undefined;
		if (!kept || !Array.isArray(kept.items) || !kept.items.length) return null;
		// Bound synchronous work, not the transcript. Saving a truncated copy
		// after the next prompt would permanently lose the most recent turns.
		const items: Item[] = [];
		const batchSize = 5000;
		for (let start = 0; start < kept.items.length; start += batchSize) {
			if (start) await this.#sleep(0);
			if (generation !== this.#generation || this.#retired) {
				releaseAudio(items);
				return null;
			}
			const rows = kept.items.length <= batchSize ? kept.items : kept.items.slice(start, start + batchSize);
			items.push(...sanitizeItems(rows, this.s, blobUrl, keepWaiting));
		}
		return items.length ? { items, documents: savedDocuments(kept) } : null;
	}

	/** Shows kept items and their blocks (the blocks validated again). */
	#show(items: Item[], documents: unknown[]) {
		this.#dropFiles();
		this.#asks.clear();
		this.#elsewhere.clear();
		this.surfaces.clear();
		this.#savedDocs.clear();
		this.#indexTools(items);
		this.thread.set(items);
		if (documents.length) this.surfaces.restore(documents);
	}

	/** After a reload: this tab's conversation as this browser kept it, shown at once (no
	 * connection needed); its agent is taken back once the computer answers (#reconcile):
	 * its own parked run, else `session/load`. Only with this tab's own pointer
	 * (sessionStorage, per tab): the parked pool belongs to the pairing key, shared with
	 * every tab, so a new tab that falls back on the global pointer never claims a run (it
	 * could be another tab's, §3.7); it reopens when written in. `target`: the conversation
	 * the address names, when this browser lists it (opened instead, from here). */
	restoreLocal(target?: HistoryEntry): Promise<void> {
		this.#local = this.#restoreLocal(target);
		return this.#local;
	}

	async #restoreLocal(target?: HistoryEntry) {
		if (this.thread.list.length || this.phase.peek() !== 'idle' || this.sessionId.peek() || !this.hub.claimRestore()) return;
		const device = this.hub.deviceNow()?.id ?? '';
		const pointer = this.hub.key(`current.${device}`);
		const isRestored = (v: unknown) => isObject(v) && typeof v.sessionId === 'string';
		const current = readJson<Restored | null>(this.env.session, pointer, null, isRestored);
		const own = !!current?.sessionId;
		const last = own ? current : readJson<Restored | null>(this.env.prefs, this.hub.key(`last.${device}`), null, isRestored);
		if (target && target.sessionId !== last?.sessionId) {
			this.hub.takeOpenTarget();
			void this.openEntry(target);
			return;
		}
		if (!last?.sessionId) return;
		if (!own) writeJson(this.env.session, pointer, last);
		const generation = this.#generation;
		this.loading.set({ from: 'browser', read: 0 });
		try {
			const kept = await this.#transcript(last.sessionId, own);
			if (!kept) return;
			if (generation !== this.#generation || this.thread.list.length || this.restored.peek() || this.#retired) return releaseAudio(kept.items);
			const agent = str(last.agent, 64);
			const restored: Restored = { sessionId: last.sessionId, agent, cwd: str(last.cwd, 4096), ...(typeof last.record === 'string' ? { record: last.record } : {}), ...(last.bare === true ? { bare: true } : {}) };
			this.#show(kept.items, kept.documents);
			batch(() => {
				// Checked against the computer's agents when it answers (#loadInfo).
				if (agent) this.agentId.set(agent);
				if (restored.cwd) this.cwd.set(restored.cwd);
				this.agentName.set(this.hub.history.peek().find((h) => h.sessionId === restored.sessionId)?.agentName || agent);
				this.hub.offerResume.set(false);
				this.restored.set(restored);
			});
			if (own) {
				this.#pendingRevive = { restored, busy: last.busy === true, own: true };
				// The header says so from the start (after "Connecting…"), not "Online" in between.
				this.reviving.set(true);
			} else {
				// Another tab's or an earlier one's: only a device with the unreleased `terminals` patch lets this tab join its agent (attach, §3.13).
				this.#pendingRevive = { restored, busy: false, own: false };
				this.#closeWaiting();
			}
		} finally {
			if (generation === this.#generation) this.loading.set(null);
		}
	}

	/** The computer answered (`_webacp/info`): the conversation this browser showed gets its
	 * agent's name, and this tab's own run is taken back behind it (#revive). What is on
	 * screen stays as it is: the same items, nothing shown again. */
	async #reconcile(loaded: DeviceInfo) {
		await this.#local;
		const pending = this.#pendingRevive;
		this.#pendingRevive = null;
		const restored = this.restored.peek();
		const name = restored && loaded.agents.find((a) => a.id === restored.agent)?.name;
		if (name && !this.sessionId.peek()) this.agentName.set(name);
		if (restored && pending?.restored === restored && (pending.own || loaded.features.includes('terminals'))) void this.#revive(restored, { claim: pending.own, busy: pending.busy });
		else if (pending) this.reviving.set(false);
	}

	/** Take the agent of the conversation on screen back, in the background: its parked
	 * run when there is one (the same process, as if nothing happened; buffered output
	 * follows), else `session/load` with the replay hidden. The person can write at once:
	 * a message waits for this (one agent change at a time). `claim`: the run may be
	 * resumed (this tab's own session, or one no conversation of this page holds). */
	async #revive(restored: Restored, o: { claim: boolean; busy?: boolean }) {
		const generation = this.#generation;
		this.warming.set(true);
		this.reviving.set(true);
		try {
			await this.#exclusive(async () => {
				if (generation !== this.#generation || this.restored.peek() !== restored || this.phase.peek() !== 'idle' || this.#retired) return;
				await this.waitOnline().catch(() => {});
				if (this.status.peek() !== 'online') return;
				const info = this.hub.info.peek();
				if (info?.features.includes('terminals')) {
					// A device with the unreleased `terminals` patch: join the agent that holds it, whichever page started it (§3.13);
					// the thread comes from its record, what this browser showed stays where it is equal.
					if ((await this.#attach(restored)) === 'attached') return;
				} else {
					// Another tab mid-reload may want the same run (a window of about a second):
					// the device gives it to the first to ask; the other one reopens below.
					const parked = o.claim ? info?.parked.find((p) => p.sessions.includes(restored.sessionId) && !this.hub.holds(restored.sessionId, this)) : undefined;
					if (parked && (await this.#resumeRun(parked, { busy: o.busy, waiting: true }))) return;
				}
				this.#closeWaiting();
				const usable = info?.agents.some((a) => a.id === restored.agent && a.available);
				if (!usable || restored.agent !== this.agentId.peek()) return;
				this.hub.makeRoom(this);
				if (await this.#reopen(restored, 'hide', true)) {
					if (this.restored.peek() === restored) this.restored.set(null);
				}
			});
		} finally {
			batch(() => {
				this.warming.set(false);
				this.reviving.set(false);
			});
		}
	}

	/** Permission cards kept open across the reload, once their agent is not coming back. */
	#closeWaiting() {
		this.thread.replaceWhere((i) => i.kind === 'permission' && !i.answer && !this.#permissions.has(i.id) ? { ...i, answer: this.s.noAnswerReload } : undefined);
	}

	/** Reopen a kept conversation whose agent ended (`session/load`, §3.7). */
	async #reopen(restored: Restored, replay: 'hide' | 'show' = 'hide', quiet = false): Promise<boolean> {
		this.phase.set('starting');
		this.#replay = replay;
		this.#replayed = [];
		if (replay === 'show') void readRecords().catch(() => {}); // on its way while the agent loads
		try {
			await this.waitOnline();
			const init = await this.#initialize(restored.agent, restored.cwd);
			if (!init?.agentCapabilities?.loadSession) {
				// Started, and able only to begin anew: a new session goes on this agent, not a second one.
				this.#idleAgent = { conn: this.#conn!, agent: restored.agent, cwd: restored.cwd };
				throw new Error('cannot reopen sessions');
			}
			const loaded = await this.#conn!.request('session/load', { sessionId: restored.sessionId, cwd: restored.cwd, mcpServers: [] });
			// The agent's replay goes through the same reading as a device record.
			if (replay === 'show') this.#rebuild(await this.#steps([(await readRecords()).replayEntries(this.#replayed, this.env.now())]));
			batch(() => {
				this.sessionId.set(restored.sessionId);
				this.modes.set(readModes(loaded));
				this.#takeOptions(loaded?.configOptions);
				this.phase.set('ready');
			});
			this.#guideDue = false;
			return true;
		} catch {
			this.phase.set('idle');
			// A recorded conversation goes on in a new session that reads the record.
			if (!restored.record && !quiet) this.notice(replay === 'show' ? this.s.reopenShowFailed : this.s.reopenFailed, 'info');
			return false;
		} finally {
			this.#replay = null;
			this.#replayed = [];
			this.thread.closeThought();
			this.#scheduleSave();
		}
	}

	// ---- Folders --------------------------------------------------------------------
	#online(): WebAcpConnection {
		if (!this.#conn || this.status.peek() !== 'online') throw new Error(this.s.notConnected);
		return this.#conn;
	}

	async listFolders(path?: string | null): Promise<FolderList> {
		const r = await this.#online().request('_webacp/folders', path ? { path } : {});
		return {
			path: typeof r?.path === 'string' ? r.path : null,
			parent: typeof r?.parent === 'string' ? r.parent : null,
			folders: (Array.isArray(r?.folders) ? r.folders : []).filter((f: any) => isObject(f) && typeof f.path === 'string').map((f: any) => ({ name: str(f.name, 300), path: f.path })),
			...(r?.truncated === true ? { truncated: true } : {}),
			...(typeof r?.home === 'string' ? { home: r.home } : {}),
		};
	}

	async browse(path?: string | null): Promise<BrowseList> {
		if (this.hub.info.peek()?.lockRoots) throw new Error(this.s.lockRoots);
		const r = await this.#online().request('_webacp/browse', path ? { path } : {});
		return {
			path: typeof r?.path === 'string' ? r.path : null,
			parent: typeof r?.parent === 'string' ? r.parent : null,
			...(typeof r?.shared === 'boolean' ? { shared: r.shared } : {}),
			...(r?.truncated === true ? { truncated: true } : {}),
			folders: (Array.isArray(r?.folders) ? r.folders : [])
				.filter((f: any) => isObject(f) && typeof f.path === 'string')
				.map((f: any) => ({ name: str(f.name, 300), path: f.path, shared: f.shared === true, ...(typeof f.kind === 'string' ? { kind: f.kind } : {}) })),
		};
	}

	async createFolder(parent: string, name: string): Promise<string> {
		const made = await this.#online().request('_webacp/folders/create', { parent, name });
		if (typeof made?.path !== 'string') throw new Error('The computer did not make the folder.');
		return made.path;
	}

	async addRoot(path: string): Promise<string> {
		if (this.hub.info.peek()?.lockRoots) throw new Error(this.s.lockRoots);
		const result = await this.#online().request('_webacp/roots/add', { path });
		this.#setRoots(result?.roots);
		return typeof result?.added === 'string' ? result.added : path;
	}

	async removeRoot(path: string) {
		if (this.hub.info.peek()?.lockRoots) throw new Error(this.s.lockRoots);
		const result = await this.#online().request('_webacp/roots/remove', { path });
		this.#setRoots(result?.roots);
	}

	#setRoots(roots: unknown) {
		const info = this.hub.info.peek();
		if (info && Array.isArray(roots)) this.hub.info.set({ ...info, roots: roots.filter((r): r is string => typeof r === 'string') });
	}

	/** This page's own folder on the computer (§3.11), made on first use. */
	async useAppFolder() {
		const made = await this.#online().request('_webacp/workspace');
		if (typeof made?.path !== 'string') throw new Error('The computer has no folder for this app.');
		const info = this.hub.info.peek();
		if (info) this.hub.info.set({ ...info, workspace: made.path });
		await this.useFolder(made.path);
		void this.hub.loadRecorded(this);
	}

	/** Work in `path`: a new conversation when one is going on elsewhere. */
	async useFolder(path: string) {
		if (path === this.cwd.peek()) return;
		writeText(this.env.prefs, this.hub.key(`cwd.${this.hub.deviceNow()?.id ?? ''}`), path);
		// A conversation going on keeps its folder: the new folder is a new one.
		if (this.thread.list.length || this.restored.peek()) {
			await this.hub.newConversation({ cwd: path });
			return;
		}
		await this.#unprepare();
		this.cwd.set(path);
		this.prepare();
	}

	// ---- Made ready before the person writes ----------------------------------------
	/** Start the agent and open its session now, in the background, so the first
	 * message goes out at once (only for the conversation on screen, still empty).
	 * Failures stay quiet: sending tries again and says why. */
	prepare() {
		if (this.opening || this.#retired || !this.hub.isCurrent(this) || this.phase.peek() !== 'idle' || this.thread.list.length || this.restored.peek()) return;
		if (this.status.peek() !== 'online' || !this.agentId.peek() || !this.cwd.peek() || this.hub.updating.peek() || !this.agent.peek()?.available) return;
		this.hub.makeRoom(this);
		this.warming.set(true);
		this.#exclusive(() => this.#startSession()).catch((error: unknown) => {
			this.warming.set(false);
			// The device's agent limit is global to the computer: another tab may
			// hold the last slot. Say so instead of failing quietly.
			if (this.env.now() - this.#limitNoticeAt > 10_000) {
				this.#limitNoticeAt = this.env.now();
				this.notice(message(error), 'info');
			}
		});
	}

	/** Undo `prepare` (the agent or the folder changed before anything was written). */
	async #unprepare() {
		this.warming.set(false);
		if (this.thread.list.length || (this.phase.peek() === 'idle' && !this.sessionId.peek())) return;
		await this.#exclusive(async () => {
			await this.#stopAgent();
			batch(() => {
				this.phase.set('idle');
				this.sessionId.set('');
				this.modes.set(null);
			});
		});
	}

	/** Wait until this conversation's connection is up (or say why not). */
	async waitOnline() {
		for (let i = 0; i < this.hub.timing.onlineTries && this.status.peek() !== 'online'; i++) {
			if (this.status.peek() === 'closed' && !this.reconnecting.peek()) throw new Error(this.s.notConnected);
			await this.#sleep(this.hub.timing.onlineStep);
		}
		if (this.status.peek() !== 'online') throw new Error(this.s.deviceOffline);
	}

	/** End this conversation's agent and its connection (it leaves the page's live
	 * conversations; its transcript stays kept). */
	async retire() {
		if (this.#retired) return;
		this.#retired = true;
		this.#idleAgent = null;
		this.warming.set(false);
		this.voice.stop();
		await this.flush().catch(() => {});
		try {
			if (this.live.peek() && this.status.peek() === 'online') await this.#conn?.request('_webacp/stop');
		} catch {
			// gone already
		}
		this.#dispose();
	}

	get retired() {
		return this.#retired;
	}

	/** The page goes away (or the hub stops): connection, timers and blocks close; the agent stays parked for a resume (§3.7). */
	dispose() {
		if (this.#retired) return;
		this.#retired = true;
		this.voice.stop();
		void this.flush().catch(() => {});
		this.#dispose();
	}

	#dispose() {
		this.#generation++;
		this.#clearQueue();
		this.#close();
		this.env.clearTimeout(this.#retryTimer);
		for (const stop of this.#stops) stop();
		this.#stops = [];
		this.#closeNote();
		this.#settle([...this.#sentLater.keys()]);
		this.surfaces.destroy();
		this.#dropFiles();
	}

	#close() {
		const conn = this.#conn;
		this.#conn = null; // first: its `closed` report is then ignored
		conn?.close();
	}

	// ---- Notifications ----------------------------------------------------------------
	#showNote(item: WaitingItem) {
		const s = this.s;
		const body =
			item.kind === 'permission'
				? item.title
				: item.kind === 'form'
					? (item.title ?? s.waitsForAnswer)
					: item.request.action === 'camera'
						? s.wantsCamera
						: item.request.action === 'files'
							? s.wantsFiles
							: item.request.action === 'scan'
								? s.wantsScan
								: s.wantsLink;
		this.#closeNote();
		const id = this.conversationId.peek();
		const note = this.env.notifications.show({
			title: this.title.peek() || s.conversation,
			body,
			tag: `genui:${id || this.key}`,
			onclick: () => {
				try {
					globalThis.focus?.();
				} catch {
					// not allowed here
				}
				if (id) this.hub.reveal(id);
				note?.close();
			},
		});
		if (note) {
			this.#note = note;
			this.#noteItem = item.id;
		}
	}

	#closeNote() {
		this.#note?.close();
		this.#note = null;
		this.#noteItem = 0;
	}

	// ---- Device and voice -------------------------------------------------------------
	/** Whether the device saves voice messages for agents that do not take audio. */
	get takesVoice(): boolean {
		return !!this.promptCaps.peek().audio || atLeast(this.hub.info.peek()?.version, '0.1.1');
	}

	/** Bring the device up to `min` for `why`: it updates itself when it can (from
	 * 0.1.2 on, §3.10); an older one gets a card with the command, once. */
	async ensureDevice(min: string, why: string): Promise<boolean> {
		const info = this.hub.info.peek();
		if (!info || atLeast(info.version, min)) return true;
		if (!atLeast(info.version, SELF_UPDATE)) {
			if (!this.thread.find('update')) this.thread.push({ kind: 'update', device: info.name, version: info.version, why, commands: UPDATE_COMMANDS });
			return false;
		}
		return this.selfUpdate(min);
	}

	/** `quiet`: a background attempt; a failure is only logged. */
	async selfUpdate(min: string, quiet = false): Promise<boolean> {
		const before = this.hub.info.peek()?.version;
		this.hub.updating.set(true);
		try {
			const result = await this.#online().request('_webacp/update');
			if (!result?.updated) return atLeast(before, min);
			// The device restarts into the new version; wait for it to come back.
			for (let i = 0; i < this.hub.timing.updateTries; i++) {
				await this.#sleep(this.hub.timing.updateStep);
				const info = this.hub.info.peek();
				if (this.status.peek() === 'online' && info && info.version !== before) return atLeast(info.version, min);
			}
			return false;
		} catch (error) {
			if (!quiet) this.notice(fill(this.s.updateFailed, { device: this.hub.info.peek()?.name ?? 'your computer', error: message(error) }), 'error');
			return false;
		} finally {
			this.hub.updating.set(false);
		}
	}

	/**
	 * The browser's voice, or the computer's when it has one and the person chose it (or, on 0.10+
	 * with speech installed, did not choose: device-voice.ts readsAloudWith).
	 */
	tuneSpeaker() {
		const conn = this.#conn;
		const info = this.hub.info.peek();
		const engine = computerVoice(info);
		const computer = !!engine && !!conn && readsAloudWith(info, this.hub.voiceOut.peek(), this.hub.voiceOutChosen.peek()) === 'computer';
		if (computer && streamsSpeech(info)) {
			this.hub.speaker.synth = (text, lang) => this.#deviceSay(conn!, text, lang);
			return;
		}
		this.hub.speaker.synth =
			computer
				? async (text) => {
						try {
							return await conn.request('_webacp/speak', { text });
						} catch (error) {
							// -32002 "no longer reads aloud" (updated to 0.7+ meanwhile): this browser's voice from now on, quietly.
							if (!(error instanceof RpcError) || error.code !== -32002 || error.message === 'The agent exited') throw error;
							const info = this.hub.info.peek();
							if (info?.speech?.engine) this.hub.info.set({ ...info, speech: { engine: null } });
							this.hub.speaker.synth = null;
							return null;
						}
					}
				: null;
	}

	/** Sentences the computer is saying (`_webacp/speech/say`, 0.10+), by stream: their pieces so far. */
	#saying = new Map<string, { pieces: Uint8Array[]; rate: number; done: (clip: { mimeType: string; data: string } | null, error?: unknown) => void }>();
	#sayCount = 0;

	/**
	 * One sentence in the computer's voice (0.10+): said as a stream of its own, its 16-bit PCM
	 * pieces gathered by `seq` and handed back as one WAV clip when the computer is done, so the
	 * speaker plays, pauses, replays and follows it word by word as any clip. In a language not
	 * installed there: asked again without one (its default voice says it). Failing: the speaker
	 * says that sentence with this browser's voice.
	 */
	#deviceSay(conn: WebAcpConnection, text: string, lang?: string, voice?: string): Promise<{ mimeType: string; data: string } | null> {
		const stream = `say-${++this.#sayCount}`;
		return new Promise((resolve, reject) => {
			const timer = this.env.setTimeout(() => finish(null, new Error('The computer took too long to read a sentence aloud')), 30_000 + text.length * 200);
			const finish = (clip: { mimeType: string; data: string } | null, error?: unknown) => {
				if (!this.#saying.delete(stream)) return;
				this.env.clearTimeout(timer);
				if (error) reject(error);
				else resolve(clip);
			};
			this.#saying.set(stream, { pieces: [], rate: 24_000, done: finish });
			const ask = (withLang: boolean): Promise<unknown> =>
				conn.request('_webacp/speech/say', { stream, text, more: false, ...(withLang && lang ? { lang } : {}), ...(voice ? { voice } : this.#voices()) }).catch((error: unknown): Promise<unknown> | void => {
					if (withLang && lang && error instanceof RpcError && error.code === -32002 && error.message !== 'The agent exited') return ask(false);
					finish(null, error);
				});
			void ask(true);
		});
	}

	/** `_webacp/speech/audio` / `done` / `error` of a sentence `#deviceSay` asked for. */
	#sayNote(method: string, p: any) {
		const s = this.#saying.get(p.stream);
		if (!s) return;
		if (method === '_webacp/speech/audio') {
			if (typeof p.data !== 'string' || !Number.isInteger(p.seq) || p.seq < 0 || p.seq > 10_000) return;
			s.pieces[p.seq] = unbase64(p.data);
			if (Number(p.rate) > 0) s.rate = Number(p.rate);
		} else if (method === '_webacp/speech/error') s.done(null, new Error(typeof p.message === 'string' ? clip(p.message, 300) : 'The computer could not read it aloud'));
		else s.done(s.pieces.some((x) => x?.length) ? { mimeType: 'audio/wav', data: base64(pcmWav(s.pieces, s.rate)) } : null);
	}

	/** Who turns this conversation's voice messages into words (./device-voice.ts). */
	get hearing(): 'agent' | 'device' | 'files' {
		return voiceHearing(this.hub.info.peek(), !!this.promptCaps.peek().audio);
	}

	/** A turn is over: a voice message still without words gets none from the device (it saved it
	 * for the agent, or its transcription failed): it is shown as the agent's to transcribe. */
	#voiceUnheard() {
		this.thread.replaceWhere((i) => i.kind === 'user' && i.audio && !i.text && !i.heard ? { ...i, heard: 'agent' } : undefined);
	}

	/** Read one reply aloud (again: stop). Call from a tap. */
	readAloud(itemId: number) {
		// The voice chunk not here yet: audio is unlocked now, in the tap, and the reply read when it comes.
		if (!this.hub.speechLoaded()) {
			this.hub.speaker.unlock();
			void this.hub.speech().then(
				() => this.readAloud(itemId),
				(error) => this.notice(fill(this.s.voiceLoadFailed, { error: message(error) }), 'error'),
			);
			return;
		}
		const item = this.thread.byId(itemId);
		const same = this.hub.speakingId.peek() === itemId;
		this.hub.readAlong.stop();
		if (same || item?.kind !== 'agent') return;
		this.hub.speaker.unlock();
		this.tuneSpeaker();
		// Its view feeds the sentences it shows (read-along); a reply still streaming keeps growing.
		const streaming = this.busy.peek() && this.thread.list.at(-1)?.id === itemId;
		this.hub.readAlong.start(itemId, item.text, !streaming);
	}

	/** A block's `speak` action (RuntimeOptions.speak; call from a tap): read at once in the page,
	 * no agent, nothing in the thread. The speaker that reads replies, in the person's voice and
	 * speed, without a highlight; it stops whatever was read. `ended` runs once. */
	speakText(text: string, lang: string | undefined, ended: () => void): () => void {
		const hub = this.hub;
		let stop: (() => void) | null = null;
		let over = false;
		const end = () => {
			if (over) return;
			over = true;
			ended();
		};
		const go = async () => {
			if (over) return;
			this.tuneSpeaker();
			const out = hub.speaker.out;
			if (!hub.speaker.synth && out.canSpeak && !(await out.canSpeak())) return hub.toast(this.s.noVoice, 'error'), end();
			if (!over) stop = hub.readAlong.say(text, lang, end);
		};
		// In the tap: audio unlocked (iOS), and what is read now stops at once.
		hub.speaker.unlock();
		hub.readAlong.stop();
		(hub.speechLoaded() ? go() : hub.speech().then(go)).catch((error) => (hub.toast(fill(this.s.voiceLoadFailed, { error: message(error) }), 'error'), end()));
		return () => {
			stop?.();
			end();
		};
	}

	/** The voice conversation is on in this conversation. */
	get voiceMode() {
		const phase = this.voice.conversation.peek()?.phase;
		return this.hub.voiceActive.peek() === this && !!phase && phase !== 'starting' && phase !== 'error';
	}

	/**
	 * The person took the floor in the voice conversation (talking over the agent,
	 * or a tap): the voice stops for the rest of this turn, the turn is stopped, and
	 * the next voice message tells the agent what the person heard of it
	 * (docs/voice-interruption.md §4.2). `continued`: they went on with what they
	 * were saying (their turn had been ended too early, R9).
	 */
	voiceInterrupted(continued = false) {
		const reading = this.hub.speaker.busy;
		const heard = reading ? this.hub.readAlong.heard() : '';
		const busy = this.busy.peek();
		this.hub.readAlong.stop();
		if (!reading && !busy) return;
		// A second interruption before the person's words went out (nothing more was read) keeps the first note.
		if (reading || !this.#voiceNote) this.#voiceNote = interruptionNote(heard, continued);
		if (busy) {
			this.#voiceHush = true;
			this.cancel();
		}
	}

	/** Voice conversation starts: what waits is allowed (nobody taps cards mid-conversation), the device warms its speech. */
	onVoiceMode(on: boolean) {
		this.hub.speaker.stop();
		this.#voiceHush = false;
		this.#voiceNote = '';
		if (!on) return;
		this.hub.speaker.unlock();
		this.tuneSpeaker();
		// The voice chunk not here yet (a voice conversation normally waited for it): the reply so far is read once it is.
		if (!this.hub.speechLoaded()) void this.hub.speech().then(() => this.voiceMode && this.#speakStream(!this.busy.peek()), () => {});
		// Only a device that transcribes (0.1.4 to 0.6) has a model to warm; 0.7+ answers {warming: false} (§3.8).
		if (this.status.peek() === 'online' && voiceHearing(this.hub.info.peek(), false) === 'device') this.#conn?.request('_webacp/speech/warm', { lang: this.env.language() }).catch(() => {});
	}

	/** A denied or cancelled microphone request must never answer a pending card. */
	voiceReady() {
		if (!this.voiceMode) return;
		for (const item of this.thread.list) if (item.kind === 'permission' && !item.answer) this.#allowForVoice(item);
	}

	/** The device transcribed the latest voice message: its words show under the bubble and name the conversation. */
	#voiceTranscript(params: any) {
		const text = typeof params?.text === 'string' ? params.text.trim() : '';
		const item = this.thread.findLast('user', (i) => !!i.audio && !i.text);
		if (!item || !text) return;
		const segs = Array.isArray(params?.segments) ? params.segments.filter(isObject).slice(0, 500) : [];
		this.thread.update<UserItem>(item.id, () => ({
			text: str(text, 100_000),
			...(segs.length
				? { segments: segs.map((s: any) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, speaker: Number(s.speaker) || 0, text: str(s.text, 10_000), main: !!s.main })) }
				: {}),
		}));
		const entry = this.hub.history.peek().find((h) => h.sessionId === this.sessionId.peek());
		const now = this.env.now();
		if (entry && !entry.titleBy && entry.title === this.s.voiceMessage) this.hub.commitHistory([{ ...entry, title: titleFrom(text), titleAt: now, updated: Math.max(entry.updated, now) }]);
	}

	/** In a voice conversation: speak the reply as it streams (its gist). */
	#speakStream(final = false) {
		// The interrupted turn's ending: the next one is read aloud again.
		if (this.#voiceHush) {
			if (final) this.#voiceHush = false;
			return;
		}
		// In a call the computer reads the reply aloud.
		if (!this.voiceMode || !this.hub.isCurrent(this) || this.voice.onDevice) return;
		const last = this.thread.list.at(-1);
		if (last?.kind !== 'agent') {
			if (final) this.hub.readAlong.stream(0, '', true);
			return;
		}
		this.hub.readAlong.stream(last.id, last.text, final, SPOKEN_CHARS);
	}

	/** Re-ask the device which agents it has (the person may just have installed one). */
	async refreshAgents() {
		if (!this.#conn || this.status.peek() !== 'online') return;
		try {
			this.hub.info.set(readInfo(await this.#conn.request('_webacp/info')));
		} catch {
			// offline: keep what we have
		}
	}

	// ---- Staying connected -------------------------------------------------------------
	/** Reconnect after a dropped connection: soon, then less often (≤ 30 s, §3.4). */
	#scheduleReconnect() {
		this.env.clearTimeout(this.#retryTimer);
		const wait = this.hub.timing.backoff(this.#retry++);
		this.reconnecting.set(true);
		this.#retryTimer = this.env.setTimeout(() => this.reconnect(), wait);
	}

	/** Reconnect now, keeping the conversation (the device kept its agent). */
	reconnect(force = false) {
		this.env.clearTimeout(this.#retryTimer);
		if (this.#retired || !this.hub.deviceNow() || this.status.peek() === 'online' || (this.status.peek() === 'connecting' && !force)) return;
		void this.connect(true);
	}

	#resetSession() {
		batch(() => {
			this.phase.set('idle');
			this.sessionId.set('');
			this.modes.set(null);
			this.busy.set(false);
			this.encrypted.set(false);
		});
		this.#dropCards();
		this.#show([], []);
	}

	/** A fresh channel to the current device (one channel runs one agent). `keep`: after a drop, keep the conversation for a resume. */
	async connect(keep = false) {
		if (this.#retired) return;
		this.#close();
		if (keep) {
			if (this.sessionId.peek()) this.#lost = this.sessionId.peek();
			batch(() => {
				this.phase.set('idle');
				this.sessionId.set('');
				this.encrypted.set(false);
				if (!this.#turnWaiter?.lost) this.busy.set(false);
			});
		} else {
			this.#lost = '';
			this.#failLostTurn();
			this.#resetSession();
		}
		const attempt = ++this.#connects;
		if (!this.hub.deviceNow()) {
			this.status.set('closed');
			return;
		}
		this.status.set('connecting');
		let url: string;
		let route: ConnectRoute | null;
		let Connection: typeof WebAcpConnection;
		try {
			// Its pairing first; else as the computer's owner (§2.8).
			route = await this.hub.connectRoute();
			if (!route) {
				if (attempt === this.#connects) this.status.set('closed');
				return;
			}
			// The connection's code is a chunk (preloaded with the page): fetched beside the URL.
			[url, Connection] = await Promise.all([connectUrl(route.keys, route.device.id, route.token), loadConnection()]);
		} catch (error) {
			this.status.set('closed');
			this.notice(message(error), 'error');
			return;
		}
		const target = route.device;
		if (attempt !== this.#connects || this.#retired || this.hub.deviceNow()?.id !== target.id) return;
		this.#close();
		this.#route = route;
		// Every connection encrypts (webacp §2.5); an owner's page shows its permission in the encryption offer.
		if (!target.pub) {
			this.status.set('closed');
			this.notice(fill(this.hub.s.needsKey, { device: target.name ?? target.id }), 'error');
			return;
		}
		const e2e = { signingKey: route.keys.keys.privateKey, device: target.id, devicePub: target.pub, ...(route.account ? { account: route.account } : {}) };
		const mine: WebAcpConnection = new Connection({
			url,
			e2e,
			socket: this.env.socket,
			handshakeTimeout: this.hub.timing.handshake,
			onStatus: (next, detail) => {
				if (this.#conn !== mine) return;
				this.#onStatus(mine, target, next, detail);
			},
			onRequest: (method, params, id) => {
				if (this.#conn !== mine) return Promise.resolve(NO_REPLY);
				const handle = () => {
					if (method === 'session/request_permission') return Promise.resolve(this.#permission(params, id));
					if (method === '_webacp/tools/call') return this.#toolCall(params, id);
					return Promise.reject(new RpcError(-32601, `${method} is not handled by this page`));
				};
				// Attaching: after the record (§3.13).
				const catchUp = this.#catchUp;
				if (catchUp) return new Promise((resolve, reject) => catchUp.buffer.push(() => void handle().then(resolve, reject)));
				return handle();
			},
			onNotification: (method, params) => {
				if (this.#conn !== mine) return;
				const catchUp = this.#catchUp;
				if (catchUp && method !== '_webacp/conversations/changed') catchUp.buffer.push(() => this.#notification(method, params));
				else this.#notification(method, params);
			},
			onStrayResponse: (_id, outcome) => {
				// The answer to a prompt sent before the connection dropped (§3.7).
				if (this.#conn === mine && this.#turnWaiter?.lost && isObject(outcome.result) && 'stopReason' in outcome.result) {
					const waiter = this.#turnWaiter;
					this.#turnWaiter = null;
					waiter.resolve(outcome.result);
				}
			},
		});
		this.#conn = mine;
	}

	#onStatus(mine: WebAcpConnection, target: Device, next: 'online' | 'offline' | 'closed', detail?: { code: number; reason: string }) {
		batch(() => {
			this.status.set(next);
			this.encrypted.set(mine.encrypted);
		});
		if (next === 'online') {
			this.hub.setPresence(target.id, true);
			this.#retry = 0;
			this.#recheck = false;
			this.reconnecting.set(false);
			// Again after a device restart: it may be a newer version. Then a call cut by the drop starts again.
			void Promise.resolve(this.#loadInfo(mine)).then(() => this.voice.reconnected(), () => {});
			return;
		}
		this.voice.disconnected();
		if (next !== 'closed') return;
		this.#conn = null;
		const code = detail?.code ?? 1006;
		const reason = detail?.reason ?? '';
		const account = this.#route?.account;
		const fatal = code === 4001 || code === 4002 || code === 4003 || code === 4004 || code === CLOSE_E2E_FAILED || code === CLOSE_ACCOUNT_REFUSED || code === CLOSE_UPGRADE_REQUIRED;
		batch(() => {
			this.phase.set('idle');
			if (!this.#turnWaiter?.lost) this.busy.set(false);
			this.terminals.set([]);
			// A retry that ends in a refusal is not reconnecting any more (the ones still tried say so again below).
			if (fatal) this.reconnecting.set(false);
		});
		this.#deviceTurn = null;
		if (account && (code === 4003 || code === 4004 || code === CLOSE_ACCOUNT_REFUSED)) {
			// An owner's page let go: once more, to tell "revoked" from a passing close (the relay
			// lets everyone in again after a "revoke before"; a revoked key is refused at the door).
			if (code !== CLOSE_ACCOUNT_REFUSED && !this.#recheck) {
				this.#recheck = true;
				if (this.sessionId.peek()) this.#lost = this.sessionId.peek();
				this.sessionId.set('');
				this.#scheduleReconnect();
				return;
			}
			this.#failLostTurn();
			this.#dropCards();
			const outcome = this.hub.accountRefused(reason || 'refused', !!account.grant);
			if (outcome === 'other') this.notice(reason || `The connection was closed (${code}).`, 'error');
			return;
		}
		if (account && code === 4001 && /sub3/i.test(reason)) {
			// The relay refused the token itself ("…not valid or has expired: sign in again", "…belongs to
			// another website"): a fresh sign-in is the fix, not a retry.
			this.#failLostTurn();
			this.#dropCards();
			if (this.hub.accountRefused(reason, false) === 'other') this.notice(reason, 'error');
			return;
		}
		if (code === CLOSE_UPGRADE_REQUIRED) {
			this.#failLostTurn();
			this.#dropCards();
			// The whole reason comes in `_webacp/closed` (the close frame's copy may be cut, and the link with it).
			const signIn = /^upgrade_required:\s*sign_in:/.test(reason);
			this.hub.upgradeRequired(upgradeLink(reason), signIn);
			this.notice(signIn ? this.s.computerWeekOver : this.s.upgradeRequired, 'info');
			return;
		}
		if (code === 4003) {
			// This device no longer knows this page: drop it.
			this.#failLostTurn();
			this.#resetSession();
			void this.hub.revoked(target.id, detail?.reason ?? '');
		} else if (fatal) {
			this.#failLostTurn();
			this.#dropCards();
			this.notice(code === 4002 ? "The relay refused this computer's clock: it must be within 5 minutes of the right time." : detail?.reason || `The connection was closed (${code}).`, 'error');
		} else if (code !== 1000) {
			// Dropped (network, sleep, relay): back by itself, and the agent with it.
			if (this.sessionId.peek()) this.#lost = this.sessionId.peek();
			this.sessionId.set('');
			this.#scheduleReconnect();
		}
	}

	#notification(method: string, params: any) {
		try {
			switch (method) {
				case 'session/update': {
					const sid = this.sessionId.peek();
					if (typeof params?.sessionId === 'string' && sid && params.sessionId !== sid && !this.#replay) return;
					if (isObject(params?.update)) this.#onUpdate(params.update);
					return;
				}
				case '_webacp/permission_expired':
					return this.#expirePermission(params?.id);
				case '_webacp/tools/cancel':
					this.hub.log(this.s.cancelledByAgent, String(params?.id ?? ''));
					return this.#calls.get(String(params?.id))?.();
				case '_webacp/voice/transcript':
					return this.#voiceTranscript(params);
				// A voice call (webacp docs/notes/voice-call.md).
				case '_webacp/voice/heard':
					// Dictation: the words go to the message box, not to the agent.
					if (params?.dictated === true) return this.voice.callNote(method, params);
					// "可以" / "no" while the agent waits for a permission: that answers it, the words do not go on.
					if (this.#answeredAloud(params)) return this.voice.callNote(method, {});
					if (params?.queued !== true) this.#callHeard(params);
					return this.voice.callNote(method, params);
				case '_webacp/speech/progress':
					return this.hub.speechProgress(params);
				case '_webacp/voice/turn_ended':
					return this.#callTurnEnded(params);
				case '_webacp/voice/hearing':
				case '_webacp/voice/partial':
				case '_webacp/voice/barge':
				case '_webacp/voice/error':
				case '_webacp/voice/ended':
				case '_webacp/speech/audio':
				case '_webacp/speech/done':
				case '_webacp/speech/error':
					// A sentence read aloud (`say-…`), or the call's voice (`call-…`).
					if (typeof params?.stream === 'string' && params.stream.startsWith('say-')) return this.#sayNote(method, params);
					return this.voice.callNote(method, params);
				// Several browsers on one agent (§3.13).
				case '_webacp/turn_started':
					return this.#turnStarted(params);
				case '_webacp/turn_ended':
					return this.#turnOver(params);
				case '_webacp/queue':
					return this.#deviceQueue(params?.items);
				case '_webacp/answered':
					return this.#answered(params);
				case '_webacp/tools/called':
					return this.#toolCalled(params);
				case '_webacp/terminals':
					return this.#setTerminals(params?.terminals);
				case '_webacp/detached':
					return this.#detached();
				case '_webacp/conversations/changed':
					return this.hub.conversationsChanged(this);
				// Scheduled tasks (the unreleased `tasks-push` patch): put, removed, started or ended.
				case '_webacp/tasks/changed':
					return this.hub.tasksChanged(params);
				case '_webacp/agent_exited': {
					this.#idleAgent = null;
					this.#deviceTurn = null;
					this.#callTurn = null;
					this.#own = 0;
					this.#held.clear();
					this.#deviceQueue([]);
					batch(() => {
						this.phase.set('idle');
						this.sessionId.set('');
						this.busy.set(false);
						this.terminals.set([]);
					});
					this.#dropCards();
					const agent = typeof params?.agent === 'string' ? clip(params.agent, 60) : this.agentName.peek() || 'The agent';
					const code = typeof params?.code === 'number' ? params.code : '?';
					const tail = (Array.isArray(params?.stderr) ? params.stderr : [])
						.filter((l: unknown) => typeof l === 'string')
						.slice(-3)
						.map((l: string) => clip(l, 300))
						.join('\n');
					this.notice(`${fill(this.s.exited, { agent, code })}${tail ? `\n${tail}` : ''}`, 'error');
					return;
				}
				// Everything else (auth/status_update with account details, §8, new
				// notification types) is ignored and never passed on.
			}
		} catch {
			// a malformed notification must never wedge the connection
		}
	}

	async #loadInfo(conn: WebAcpConnection) {
		try {
			const loaded = readInfo(await conn.request('_webacp/info'));
			if (this.#conn !== conn) return;
			this.hub.info.set(loaded);
			// webacp restarted on the computer (an update, a reboot): the agent is gone.
			if (this.phase.peek() === 'ready' && !loaded.running) {
				batch(() => {
					this.phase.set('idle');
					this.sessionId.set('');
					this.busy.set(false);
				});
				this.#dropCards();
			}
			// Back after a dropped connection: take the agent back, as if nothing happened.
			if (this.#lost && this.phase.peek() === 'idle') {
				const lost = this.#lost;
				this.#lost = '';
				// Only a run holding this tab's own session: never another tab's (§3.7).
				const parked = loaded.parked.find((p) => p.sessions.includes(lost));
				if (loaded.features.includes('terminals')) {
					// A device with the unreleased `terminals` patch: back on the agent as a terminal, the thread drawn again from its record (§3.13).
					const restored: Restored = { sessionId: lost, agent: this.agentId.peek(), cwd: this.cwd.peek() };
					const generation = this.#generation;
					const outcome = await this.#exclusive(() => (this.phase.peek() === 'idle' ? this.#attach(restored) : Promise.resolve('attached' as const)));
					if (outcome === 'failed' && (this.#conn !== conn || this.status.peek() !== 'online')) {
						// Gone again before it was done: the agent is still there, the next connection takes it back.
						if (generation === this.#generation && !this.sessionId.peek()) this.#lost = lost;
						return;
					}
					if (outcome !== 'attached') {
						this.#failLostTurn();
						if (this.thread.list.length) this.notice(fill(this.s.endedMeanwhile, { device: loaded.name }), 'info');
					}
				} else if (parked) await this.resume(parked, true);
				else {
					this.#failLostTurn();
					if (this.thread.list.length) this.notice(fill(this.s.endedMeanwhile, { device: loaded.name }), 'info');
				}
			} else this.#failLostTurn();
			await this.#reconcile(loaded);
			// An older device that can update itself: now, while nothing runs.
			const id = this.hub.deviceNow()?.id ?? '';
			if (!atLeast(loaded.version, LATEST) && atLeast(loaded.version, SELF_UPDATE) && this.phase.peek() === 'idle' && !this.hub.updateTried.has(id)) {
				this.hub.updateTried.add(id);
				void this.selfUpdate(LATEST, true);
			}
			if (!loaded.agents.some((a) => a.id === this.agentId.peek() && a.available)) {
				const preferred = loaded.agents.find((a) => a.id === this.hub.options.agent && a.available);
				this.agentId.set(preferred?.id ?? loaded.agents.find((a) => a.available)?.id ?? '');
			}
			if (this.phase.peek() === 'idle') this.#cachedOptions();
			const kept = readText(this.env, this.hub.key(`cwd.${id}`));
			const inProject = !!this.hub.options.projectFolder;
			// Nothing chosen yet on this device: work in the app's own folder, where
			// what the person asks to keep belongs (0.2+ devices). An app about the person's
			// project has that folder too (the computer keeps its conversations there), but does not work in it.
			if (!this.cwd.peek() && !kept && 'workspace' in loaded) {
				try {
					const made = await conn.request('_webacp/workspace');
					if (typeof made?.path === 'string') {
						loaded.workspace = made.path;
						this.hub.info.set({ ...loaded });
						if (!inProject) this.cwd.set(made.path);
					}
				} catch {
					// An app that cannot have a folder: the shared folders below.
				}
			}
			const usable = (path: string) => loaded.roots.some((r) => path.startsWith(r)) || (!!loaded.workspace && path.startsWith(loaded.workspace));
			if (!this.cwd.peek() && kept && usable(kept)) this.cwd.set(kept);
			if (!this.cwd.peek() || !usable(this.cwd.peek())) {
				const found = inProject ? await this.#sharedProject(conn, loaded.roots) : (loaded.roots[0] ?? loaded.workspace ?? '');
				// (The person may have chosen one meanwhile.)
				if (!this.cwd.peek() || !usable(this.cwd.peek())) this.cwd.set(found);
			}
			if (loaded.workspace) {
				// The address names a conversation: wait for the device's list first.
				if (this.hub.hasOpenTarget()) await this.hub.loadRecorded(this);
				else void this.hub.loadRecorded(this);
			} else this.hub.listed.set(true); // no app folder: the computer keeps no list
			if (this.hub.hasOpenTarget() && this.hub.isCurrent(this)) await this.#openFromUrl();
			else this.prepare();
			// What was written before the computer answered goes out now; a conversation that
			// could not be read while it was away is read now.
			this.#flushQueue();
			if (this.loading.peek()?.failed) this.retryLoad();
		} catch (error) {
			if (this.#conn === conn) this.notice(message(error), 'error');
		}
	}

	/** The one shared folder, when it is a project itself (webacp was set up in it): nothing to choose.
	 * Otherwise '': the person says which. */
	async #sharedProject(conn: WebAcpConnection, roots: string[]): Promise<string> {
		if (roots.length !== 1) return '';
		try {
			const r = await conn.request('_webacp/folders', { path: roots[0], hidden: true });
			return Array.isArray(r?.folders) && r.folders.some((f: any) => f?.name === '.git') ? roots[0]! : '';
		} catch {
			return '';
		}
	}

	/** Open the conversation the address names (`#c=…`). */
	async #openFromUrl() {
		const target = this.hub.takeOpenTarget();
		if (!target) return;
		const entry = this.hub.history.peek().find((h) => h.sessionId === target);
		if (entry) {
			await this.hub.openHistory(entry);
			return;
		}
		this.notice(this.s.notOnDevice, 'info');
		this.env.location.replaceHash('');
		this.prepare();
	}

	// ---- Sessions --------------------------------------------------------------------
	/** The page tools and instructions for a session in `cwd`, right before it is set up on this
	 * channel. The app's domain instructions are given to the computer first (§3.11); when it holds
	 * them and the session works in the app's folder, the device tells them to the agent, and the
	 * page leaves them out here and in the first prompt's guide. */
	async #register(conn: WebAcpConnection, cwd: string) {
		await (await this.#registering(conn, cwd)).reply;
	}

	/** `#register`, back once the request is out: what is sent next on the channel is handled after
	 * it (the device takes a channel's messages in order; tools registered late still reach its run),
	 * so starting or taking back the agent does not wait a round trip for this answer. */
	async #registering(conn: WebAcpConnection, cwd: string): Promise<{ reply: Promise<unknown> }> {
		const held = await this.hub.deviceRules(conn);
		this.domainOnDevice = held && !!cwd && cwd === this.hub.info.peek()?.workspace;
		const reply = conn.request('_webacp/tools/register', await this.hub.registration(!this.domainOnDevice));
		reply.catch(() => {}); // awaited by the caller; never unhandled meanwhile
		return { reply };
	}

	/** Start the agent on this channel: page tools, `initialize` (§3.2, §3.3). */
	async #initialize(agentId: string, cwd = this.cwd.peek()) {
		const conn = this.#online();
		const { reply: registered } = await this.#registering(conn, cwd);
		const params = {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: this.hub.options.appName, version: this.hub.options.appVersion ?? '0.0.0' },
			// The folder it will work in: its process starts there (0.3.3+).
			_meta: { webacp: { agent: agentId, ...(this.cwd.peek() ? { cwd: this.cwd.peek() } : {}), ...(this.#label() ? { label: this.#label() } : {}) } },
		};
		const init = await conn.request('initialize', params).catch(async (error) => {
			// An agent left on the channel (a start that overlapped): end it, once.
			if (!/already runs an agent/.test(message(error))) throw error;
			await conn.request('_webacp/stop').catch(() => {});
			return conn.request('initialize', params);
		});
		await registered;
		const caps = isObject(init?.agentCapabilities?.promptCapabilities) ? init.agentCapabilities.promptCapabilities : {};
		batch(() => {
			this.agentName.set(this.hub.info.peek()?.agents.find((a) => a.id === agentId)?.name ?? (typeof init?.agentInfo?.title === 'string' ? str(init.agentInfo.title, 120) : agentId));
			this.promptCaps.set({ image: caps.image === true, audio: caps.audio === true, embeddedContext: caps.embeddedContext === true });
		});
		return init;
	}

	/** An agent this channel started that holds no session yet (a reopen it could not do). */
	#idleAgent: { conn: WebAcpConnection; agent: string; cwd: string } | null = null;

	async #startSession() {
		this.phase.set('starting');
		try {
			await this.waitOnline();
			const agentId = this.agentId.peek();
			const cwd = this.cwd.peek();
			const idle = this.#idleAgent;
			this.#idleAgent = null;
			if (!idle || idle.conn !== this.#conn || idle.conn.closed || idle.agent !== agentId || idle.cwd !== cwd) await this.#initialize(agentId, cwd);
			const chosen = this.hub.choices(agentId);
			const configOptions = Object.entries(chosen).map(([configId, value]) => ({ configId, value }));
			const continues = this.#continues;
			const bare = this.#bare;
			const session = await this.#conn!.request('session/new', {
				cwd,
				mcpServers: [],
				...(configOptions.length ? { configOptions } : {}),
				...(continues || bare ? { _meta: { webacp: { ...(continues ? { continues } : {}), ...(bare ? { bare: true } : {}) } } } : {}),
			});
			if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('The agent gave no session id.');
			batch(() => {
				this.#toolRows.clear();
				this.sessionId.set(session.sessionId);
				this.modes.set(readModes(session));
				this.#takeOptions(session.configOptions);
			});
			this.continued = continues;
			this.#continues = '';
			this.#bare = false;
			this.#guideDue = true;
			// An agent that ignores setup options: set them now.
			for (const option of this.configOptions.peek()) {
				const want = chosen[option.id];
				if (want && want !== option.currentValue && option.options.some((o) => o.value === want)) await this.setOption(option.id, want);
			}
			this.phase.set('ready');
			writeText(this.env.prefs, this.hub.key('agent'), agentId);
			this.hub.rememberFolder(this.cwd.peek());
		} catch (error) {
			this.phase.set('idle');
			throw error;
		}
	}

	// ---- Composer ------------------------------------------------------------------------
	async addFiles(files: ArrayLike<File>) {
		for (const file of Array.from(files)) {
			try {
				const read = await this.env.readAttachment(file);
				this.draftAttachments.set([...this.draftAttachments.peek(), read]);
			} catch (error) {
				this.hub.toast(message(error), 'error');
			}
		}
	}

	addPastedText(text: string): boolean {
		if (!isLongPaste(text)) return false;
		this.draftAttachments.set([...this.draftAttachments.peek(), pastedText(text)]);
		return true;
	}

	removeAttachment(id: number) {
		this.draftAttachments.set(this.draftAttachments.peek().filter((a) => a.id !== id));
	}

	/** Send a message, starting a session first if there is none. While the agent
	 * is busy it waits in `queued` and goes out when the turn ends (§3.4). */
	async send(text: string, options: { attachments?: Attachment[]; recording?: Recording } = {}) {
		text = text.trim();
		const attachments = options.attachments ?? this.draftAttachments.peek();
		const recording = options.recording;
		if (!text && !attachments.length && !recording) return;
		if (this.projectMissing()) return;
		// The person has moved on from comparing the check code with their terminal.
		this.hub.dismissCheckNotice();
		if (!options.attachments) this.draftAttachments.set([]);
		if (text) this.hub.rememberPrompt(text);
		this.recall.reset();
		this.usedAt = this.env.now();
		// Written before the computer answered (right after a reload, while it reconnects):
		// it waits in the queue too, and goes out once the connection is up (#loadInfo).
		// With several browsers on the agent the device keeps the queue (§3.13): sent now, it waits there.
		if ((this.busy.peek() && !this.#deviceQueues()) || this.status.peek() !== 'online') {
			const id = newId();
			this.#setLocalQueue([...this.#localQueue(), { id, text, attachments, ...(recording ? { recording } : {}) }]);
			if (this.busy.peek()) return;
			return new Promise<void>((resolve) => this.#sentLater.set(id, resolve));
		}
		// Made ready in the background and maybe not done yet: the turn waits for
		// that start (one agent change at a time) and sends at once.
		this.warming.set(false);
		await this.#turn([{ id: 0, text, attachments, ...(recording ? { recording } : {}) }]);
	}

	/** The agent and a session for the next prompt: the restored conversation reopened (or gone on from), else a new one. */
	#ensureSession(): Promise<void> {
		// (Its promise itself, not an async wrapper's: a turn takes as many steps to start as it did inline.)
		return this.#exclusive(async () => {
			const restored = this.restored.peek();
			if (this.phase.peek() === 'idle' && restored) {
				this.restored.set(null);
				// A recorded conversation with another agent chosen, or that its agent
				// cannot reopen (another computer…): a new session goes on from it,
				// and the device hands it the conversation so far (§3.11).
				// (Or one to go on bare: that is a new session too.)
				const reopened = restored.record && (restored.agent !== this.agentId.peek() || restored.bare) ? false : await this.#reopen(restored);
				if (!reopened && restored.record) {
					this.#continues = restored.sessionId;
					this.#bare = !!restored.bare;
				}
			}
			if (this.phase.peek() === 'idle') {
				this.hub.makeRoom(this);
				await this.#startSession();
			}
		});
	}

	/**
	 * What a session's first prompt carries after the person's words: a hand-over and the
	 * guide; null when not due. The guide is due only after #initialize, which awaited the
	 * tools' registration, which loaded the instructions; should they still be missing, the
	 * next prompt carries it.
	 */
	#guideBlocks(): any[] | null {
		if (!this.#guideDue) return null;
		const guiding = instructionsNow();
		if (!guiding) return null;
		this.#guideDue = false;
		const blocks: any[] = [];
		const handover = this.#handover;
		this.#handover = null;
		if (handover) blocks.push(...handover.map(contextBlock));
		// `chat.widgets: false`: the sandbox's component and topics are not offered.
		const off = this.hub.options.widgets === false;
		blocks.push(contextBlock(guiding.firstPromptGuide(off ? this.surfaces.host.guide() : this.hub.guide(), guideTopicsSafe(off ? WIDGET_TOPICS : undefined), this.domainOnDevice ? '' : this.hub.domainText())));
		return blocks;
	}

	// ---- A voice call on the computer (webacp docs/notes/voice-call.md) ----------------------

	/** The computer takes voice calls: the page sends its microphone, the computer listens and answers aloud. */
	get callsOnDevice(): boolean {
		const speech = this.hub.info.peek()?.speech;
		return this.status.peek() === 'online' && !!speech?.call && !!speech.languages?.length;
	}

	/** A turn the computer sent for the call (its prompt id), under way. */
	#callTurn: string | null = null;

	/**
	 * Starts (or retunes) the call in this conversation's session, made first if need be;
	 * the guide, when due, goes with the first turn.
	 */
	async startCall(settings: { pause: number; endOn: 'pause' | 'tap'; dictate?: boolean; bargeIn?: 'wake' | 'tap'; wakeWord?: string }, call?: CallStart) {
		await this.#ensureSession();
		if (call?.ended) return;
		const conn = this.#conn;
		const sessionId = this.sessionId.peek();
		if (!conn || !sessionId) throw new Error(this.s.notConnected);
		if (call) call.requested = true;
		try {
			await conn.request('_webacp/voice/call', { sessionId, ...settings, ...this.#voices() });
		} catch (error) {
			// The agent went away under us (webacp restarted or updated on the computer): reopen the
			// same session and call again, once (as a prompt does).
			if (!/No agent is running/.test(message(error)) || call?.ended) throw error;
			const restored = { sessionId, agent: this.agentId.peek(), cwd: this.cwd.peek() };
			batch(() => {
				this.phase.set('idle');
				this.sessionId.set('');
			});
			await this.#exclusive(async () => {
				await this.#reopen(restored);
				if (this.phase.peek() === 'idle') await this.#startSession();
			});
			if (call?.ended) return;
			const again = this.sessionId.peek();
			if (!again || !this.#conn) throw error;
			await this.#conn.request('_webacp/voice/call', { sessionId: again, ...settings, ...this.#voices() });
		}
		if (call?.ended || settings.dictate) return;
		const guide = this.#guideBlocks();
		if (guide) await conn.request('_webacp/voice/next', { prompt: guide });
	}

	/** A call's message to the computer (the microphone's audio, a tap, mute, hanging up). */
	callNotify(method: string, params: unknown = {}) {
		if (this.status.peek() === 'online') this.#conn?.notify(method, params);
	}

	/** The computer heard the person (a call's turn): their words, then the agent's reply. */
	#callHeard(p: any) {
		const text = typeof p?.text === 'string' ? str(p.text.trim(), 100_000) : '';
		if (!text || typeof p.turn !== 'string') return;
		this.hub.dismissCheckNotice();
		this.usedAt = this.env.now();
		batch(() => {
			this.thread.closeThought();
			this.thread.push({ kind: 'user', text });
			this.#callTurn = p.turn;
			this.busy.set(true);
			this.hub.offerResume.set(false);
		});
		this.#remember(text);
	}

	/** Words heard in a call while a permission waits: a short yes / always / no answers it with the card's own option. */
	#answeredAloud(p: any): boolean {
		const item = this.waitingItem.peek();
		if (item?.kind !== 'permission' || typeof p?.text !== 'string' || this.voice.conversation.peek()?.phase === 'muted') return false;
		const said = spokenAnswer(p.text);
		// Never a lasting permission by voice ("always" needs a tap), and never the agent's own words
		// coming back from the speaker (it just asked "可以吗？").
		if (!said || said === 'always' || this.#agentJustSaid(p.text)) return false;
		const option = optionFor(said, item.options);
		if (!option) return false;
		this.answerPermission(item.id, option.optionId);
		// The words wait behind the agent's turn on the computer: they are dropped there (only a device that can).
		if (this.hub.info.peek()?.features.includes('voice-unqueue')) this.#conn?.request('_webacp/voice/unqueue', {}).catch(() => {});
		return true;
	}

	/** `text` (a few words) is in what the agent wrote last: its voice heard back, not the person. */
	#agentJustSaid(text: string): boolean {
		const flat = (x: string) => x.toLowerCase().replace(/[\s,.!?;:，。！？、；：~…"“”‘’'-]+/g, '');
		const words = flat(text);
		if (!words) return false;
		const items = this.thread.items.peek();
		for (let i = items.length - 1; i >= 0; i--) {
			const item = items[i]!;
			if (item.kind === 'agent') return flat(item.text.slice(-300)).includes(words);
			if (item.kind === 'user') return false;
		}
		return false;
	}

	/** The call's turn is over (its answer stays on the computer). */
	#callTurnEnded(p: any) {
		if (typeof p?.turn !== 'string' || p.turn !== this.#callTurn) return;
		this.#callTurn = null;
		// Stopped by talking over it: no notice, the person did it.
		if (typeof p.stopReason === 'string' && p.stopReason !== 'cancelled') this.#stopNotice({ stopReason: p.stopReason });
		else if (isObject(p.error) && typeof p.error.message === 'string') this.notice(clip(p.error.message, 2000), 'error');
		this.thread.closeThought();
		this.#settleTools();
		this.busy.set(false);
		this.#scheduleSave();
		void this.#afterTurn();
	}

	/** One prompt turn for one or more messages (several when they queued up). */
	async #turn(messages: Message[]) {
		const start = this.thread.list.length;
		const pushedUserIds = new Map<Message, number>();
		batch(() => {
			for (const m of messages) {
				if (m.event) {
					this.thread.push({ kind: 'action', label: eventLabel(m.event.label), name: m.event.name, documentId: m.event.document });
					continue;
				}
				// Sent by the page (tidying up, asking for a hand-over): a quiet line, not the person's words.
				if (m.note !== undefined) {
					this.thread.push({ kind: 'notice', text: m.note, tone: 'info' });
					continue;
				}
				const pushedItem = this.thread.push({
					kind: 'user',
					text: m.text,
					...(m.attachments.length
						? {
								attachments: m.attachments.map((a) => ({
									name: a.name,
									kind: a.kind,
									mime: a.mime,
									size: a.size,
									...(a.dataUrl ? { src: a.dataUrl } : {}),
									...(a.pasted ? { pasted: a.text ?? '' } : {}),
									...(!a.pasted && a.kind === 'text' && a.text !== undefined ? { text: a.text } : {}),
									...(a.blobUrl ? { url: a.blobUrl } : {}),
									...(a.base64 && a.size <= MAX_KEPT_BINARY_BYTES ? { data: a.base64 } : {}),
								})),
							}
						: {}),
					// Kept with the conversation (short ones), so it plays after a reload.
					...(m.recording
						? { audio: { url: m.recording.url, seconds: m.recording.seconds, ...(m.recording.data.length < 2_000_000 ? { data: m.recording.data, mime: m.recording.mime } : {}) } }
						: {}),
					// No words will come from the computer (WebACP 0.7+, or an agent that takes audio): never "transcribing".
					...(m.recording && this.hearing !== 'device' ? { heard: 'agent' as const } : {}),
				});
				pushedUserIds.set(m, pushedItem.id);
			}
			this.busy.set(true);
			this.hub.offerResume.set(false);
		});
		// What this turn put in the thread (held back while the device's queue keeps it, §3.13).
		const pushed = this.thread.list.slice(start).map((i) => i.id);
		this.hub.readAlong.stream(0, '', true);
		this.#cancelledEarly = false;
		let removed = false;
		try {
			// A voice message for a device too old to pass it on: update it first.
			if (messages.some((m) => m.recording) && !this.takesVoice && !(await this.ensureDevice('0.1.1', this.s.voiceMessage))) return;
			// webacp being updated on the computer (it restarts): wait for it.
			for (let i = 0; i < 300 && this.hub.updating.peek(); i++) await this.#sleep(200);
			await this.#ensureSession();
			const hasBinary = messages.some((m) => m.attachments.some((a) => a.kind === 'other' && Boolean(a.base64)));
			const uploaded = hasBinary ? await this.#prepareBinaryAttachments(messages, pushedUserIds) : undefined;
			const first = messages[0]!;
			if (first.note === undefined) this.#remember(first.event ? (eventLabel(first.event.label) ?? first.event.name) : first.text || (first.recording ? this.s.voiceMessage : first.attachments.map((a) => a.name).join(', ')));
			// A session's first prompt: the person's words first and the guide last, because
			// the device names the conversation after the first text block (and a record is
			// read back from it); a UI event first gets its label in a line of its own.
			// Blocks the page adds are marked as its context (§3.4): the device does not
			// title, remember or hand over the conversation by them; older devices pass them on as they are.
			let built = false;
			const build = () => {
				built = true;
				// A slash command goes alone: adapters only recognise one in the prompt's first block.
				if (first.slash) return [{ type: 'text', text: first.text }];
				const blocks: any[] = [];
				const guide = this.#guideDue;
				for (const [i, m] of messages.entries()) {
					if (m.event) {
						if (guide && i === 0) blocks.push({ type: 'text', text: eventLabel(m.event.label) ?? m.event.name });
						// Not marked: what the person did and entered is theirs (memory and hand-over keep it).
						blocks.push({ type: 'text', text: formatEvent(m.event) });
					} else if (m.context) blocks.push(contextBlock(m.text));
					else blocks.push(...this.#prompt(m.text, m.attachments, m.recording, uploaded));
				}
				blocks.push(...(this.#guideBlocks() ?? []));
				this.contextUse.count(blocks.reduce((n, b) => n + (typeof b.text === 'string' ? b.text.length : 0), 0));
				return blocks;
			};
			let result: any;
			try {
				// Stopped before anything went out: nothing to send (a cancel the device
				// got before the prompt would be lost).
				result = this.#cancelledEarly ? { stopReason: 'cancelled' } : await this.#prompting(build(), pushed);
			} catch (error) {
				// The agent went away under us (webacp restarted or updated on the
				// computer): reopen the same session and send it again, once.
				if (!/No agent is running/.test(message(error))) throw error;
				const restored = { sessionId: this.sessionId.peek(), agent: this.agentId.peek(), cwd: this.cwd.peek() };
				batch(() => {
					this.phase.set('idle');
					this.sessionId.set('');
				});
				await this.#exclusive(async () => {
					await this.#reopen(restored);
					if (this.phase.peek() === 'idle') await this.#startSession();
				});
				result = await this.#prompting(build(), pushed);
			}
			// The agent has these events now (not when the device's queue dropped the prompt): the
			// next event of the same block carries only what changed since.
			if (built && !removedFromQueue(result)) for (const m of messages) if (m.event) this.surfaces.delivered(m.event);
			// Taken out of the device's queue (by any browser): it never ran, nothing to say.
			if (removedFromQueue(result)) {
				this.#dropHeld(pushed);
				removed = true;
			} else this.#stopNotice(result);
		} catch (error) {
			// A dropped connection is not the person's problem: it reconnects and
			// takes the agent back, with what it wrote meanwhile.
			// The agent's exit has its own notice (with its last words).
			const exited = error instanceof RpcError && error.code === -32002 && error.message === 'The agent exited';
			if (!exited && !(error as { silent?: boolean }).silent && !(this.reconnecting.peek() && /Connection closed/.test(message(error)))) this.notice(message(error), 'error');
		} finally {
			this.#turnEnded(removed);
		}
		await this.#afterTurn();
		this.#settle(messages.map((m) => m.id));
		this.#autoTidy();
	}

	// ---- Context use: tidying up, or going on in a fresh conversation ----------------------------
	/** Nothing runs, waits or is queued: a page-made turn may go now. */
	#quiet() {
		return !this.busy.peek() && !this.waitingItem.peek() && !this.queued.peek().length && this.status.peek() === 'online' && !!this.sessionId.peek() && !this.#retired;
	}

	async tidy(note = this.s.tidying) {
		if (!this.canTidy.peek() || this.tidying.peek() || !this.#quiet()) return;
		this.tidying.set(true);
		const before = this.usage.peek();
		try {
			await this.#turn([{ id: 0, text: '/compact', attachments: [], slash: true, note }]);
			const after = this.usage.peek();
			const pct = (f: number) => `${Math.round(f * 100)} %`;
			if (before && after && !after.estimated && after.used < before.used) this.notice(fill(this.s.tidied, { before: pct(before.fraction), after: pct(after.fraction) }), 'info');
		} finally {
			this.tidying.set(false);
		}
	}

	/** Set by an automatic tidy-up; cleared once the usage is below `tidyAt` again (never twice in a row). */
	#autoTidied = false;

	/** `chat.context.tidyAt`: at the end of a turn that left the context above it (reported, not estimated). */
	#autoTidy() {
		const at = this.contextPolicy.tidyAt;
		const usage = this.usage.peek();
		if (at === null || !usage || usage.estimated) return;
		if (usage.fraction < at) {
			this.#autoTidied = false;
			return;
		}
		if (this.#autoTidied || !this.canTidy.peek() || !this.#quiet()) return;
		this.#autoTidied = true;
		void this.tidy(fill(this.s.tidyingAuto, { percent: `${Math.round(usage.fraction * 100)} %` }));
	}

	/** A hand-over into a new conversation. Not `_meta.webacp.continues` (§3.11): that puts the
	 * whole earlier conversation before the new session's first prompt, the opposite of saving
	 * context. The agent writes what lasts to the app folder and a short summary; the new
	 * session's first prompt carries the summary and the block in use, as context. */
	async continueFresh() {
		if (this.tidying.peek() || !this.#quiet()) return;
		this.tidying.set(true);
		try {
			const { HANDOVER_REQUEST, currentDocumentBlock, handoverBlock, readHandover } = await loadInstructions();
			const from = this.thread.list.length;
			await this.#turn([{ id: 0, text: HANDOVER_REQUEST, attachments: [], context: true, note: this.s.handoverAsking }]);
			const reply = this.thread.list
				.slice(from)
				.map((i) => (i.kind === 'agent' ? i.text : ''))
				.join('\n');
			const summary = readHandover(reply);
			if (!summary) return this.notice(this.s.handoverFailed, 'error');
			const snap = this.surfaces.host.snapshot();
			const doc = isObject(snap.document) && typeof snap.document.id === 'string' && !snap.document.id.startsWith(ASK_PREFIX) ? snap.document : null;
			const title = this.title.peek() || this.s.conversation;
			const next = (await this.hub.newConversation({ agentId: this.agentId.peek(), cwd: this.cwd.peek() })) as ConversationImpl;
			if (next === this) return;
			next.#handover = [handoverBlock(summary, title), ...(doc ? [currentDocumentBlock(doc)] : [])];
			next.notice(fill(this.s.continuedFrom, { title }), 'info');
			// The block the person was using, as it is now; its agent learns of it with the first prompt.
			if (doc) next.surfaces.host.applyDocument(doc);
			this.notice(this.s.continuedIn, 'info');
		} finally {
			this.tidying.set(false);
		}
	}

	/** The `send()` calls of these queued messages are done. */
	#settle(ids: readonly number[]) {
		for (const id of ids) {
			this.#sentLater.get(id)?.();
			this.#sentLater.delete(id);
		}
	}

	#clearQueue(id?: number) {
		const keep: Queued[] = [];
		for (const q of this.#localQueue()) {
			if (id !== undefined && q.id !== id) keep.push(q);
			else {
				if (q.recording) URL.revokeObjectURL(q.recording.url);
				this.#settle([q.id]);
			}
		}
		this.#setLocalQueue(keep);
	}

	/** Messages waiting in this page (for the connection, or a turn on an older device). */
	#localQueue(): Queued[] {
		return this.queued.peek().filter((q) => !q.remote);
	}

	/**
	 * The waiting messages one turn takes: as many as fit in one message to the
	 * computer (a few minutes of voice each are megabytes: several together would
	 * not go, MAX_MESSAGE); the rest wait for the next turn.
	 */
	#takeQueue(): Queued[] {
		const list = this.#localQueue();
		let size = 0;
		let n = 0;
		for (const q of list) {
			const own = queuedSize(q);
			if (n && size + own > PROMPT_BUDGET) break;
			size += own;
			n++;
		}
		this.#setLocalQueue(list.slice(n));
		return list.slice(0, n);
	}

	#setLocalQueue(list: Queued[]) {
		this.queued.set([...list, ...this.#remoteQueue]);
	}

	#stopNotice(result: unknown) {
		const reason = isObject(result) ? result.stopReason : undefined;
		if (reason === 'cancelled') this.notice(this.s.stopped, 'info');
		else if (reason !== 'end_turn') this.notice(fill(this.s.stoppedBecause, { reason: clip(String(reason ?? '?'), 80) }), 'info');
	}

	/** `removed`: a prompt taken out of the device's queue: no turn of this page ended. */
	#turnEnded(removed = false) {
		// With several browsers another turn may be running already (or this page's prompt never ran).
		if (!removed && !(this.#terminalsOn() && this.#deviceTurn && !this.#deviceTurn.mine)) {
			this.thread.closeThought();
			this.#settleTools();
			this.#speakStream(true);
			this.#voiceUnheard();
		}
		if (this.#terminalsOn()) this.#syncBusy();
		else this.busy.set(false);
		this.#scheduleSave();
	}

	/** Messages that waited for the connection go out now, once (not while a turn runs:
	 * the turn's end sends them). */
	#flushQueue() {
		if (this.#retired || (this.busy.peek() && !this.#deviceQueues()) || this.status.peek() !== 'online' || !this.#localQueue().length) return;
		const next = this.#takeQueue();
		this.warming.set(false);
		void this.#turn(next);
	}

	async #afterTurn() {
		if (this.#retired) return;
		if (this.inAppFolder.peek()) void this.hub.loadLoop(this);
		if (this.#pendingOptions.size && this.phase.peek() === 'ready') await this.#applyPendingOptions();
		if (this.#localQueue().length && this.status.peek() === 'online') await this.#turn(this.#takeQueue());
	}

	/** A turn that was running when this tab's page went away, taken back with its run:
	 * busy until its answer comes (a response to the previous page's request, §3.7). */
	#adoptTurn(): { cancel(): void } {
		this.busy.set(true);
		const result = new Promise<unknown>((resolve, reject) => {
			this.#turnWaiter = { resolve, reject, lost: true };
		});
		let dropped = false;
		void result.then(
			(r) => {
				if (dropped) return;
				this.#stopNotice(r);
				this.#turnEnded();
				void this.#afterTurn();
			},
			() => {
				if (dropped) return;
				this.#turnEnded();
			},
		);
		return {
			cancel: () => {
				dropped = true;
				if (this.#turnWaiter?.lost) this.#turnWaiter = null;
				this.busy.set(false);
			},
		};
	}

	/** `session/prompt`; its answer may come after a dropped connection was resumed (§3.7). */
	#prompting(prompt: unknown[], pushed: number[] = []): Promise<unknown> {
		const conn = this.#conn;
		if (!conn || this.status.peek() !== 'online') return Promise.reject(new Error(this.s.notConnected));
		let request = '';
		const done = () => {
			this.#own = Math.max(0, this.#own - 1);
			this.#sent.delete(request);
			// Its answer comes before the next turn starts: this page's turn is over.
			if (this.#deviceTurn?.mine) this.#deviceTurn = null;
		};
		return new Promise((resolve, reject) => {
			const waiter = { resolve, reject, lost: false };
			this.#turnWaiter = waiter;
			this.#own++;
			conn.request('session/prompt', { sessionId: this.sessionId.peek(), prompt }, (id) => {
				request = String(id);
				this.#sent.set(request, pushed);
			}).then(
				(result) => {
					done();
					if (this.#turnWaiter === waiter) this.#turnWaiter = null;
					resolve(result);
				},
				(error) => {
					done();
					// Dropped mid-turn and coming back: wait for the resumed agent's answer.
					if (this.#turnWaiter === waiter && conn.closed && this.reconnecting.peek()) {
						waiter.lost = true;
						this.busy.set(true);
						return;
					}
					if (this.#turnWaiter === waiter) this.#turnWaiter = null;
					reject(error);
				},
			);
		});
	}

	/** The lost turn cannot come back (no parked run, a fatal close): it ends quietly. */
	#failLostTurn() {
		const waiter = this.#turnWaiter;
		if (!waiter?.lost) return;
		this.#turnWaiter = null;
		waiter.reject(Object.assign(new Error('the turn was lost'), { silent: true }));
	}

	async #prepareBinaryAttachments(messages: Message[], pushedUserIds: Map<Message, number>) {
		const conn = this.#conn;
		const results = new Map<Attachment, { savedPath?: string; workspaceB64Path?: string; extracted?: UploadExtractedInfo; error?: string }>();
		if (!conn) return results;
		for (const m of messages) {
			const userId = pushedUserIds.get(m);
			for (const [ai, a] of m.attachments.entries()) {
				if (a.kind !== 'other' || !a.base64) continue;
				try {
					const saved = (await conn.request('_webacp/file/upload', { name: a.name, mime: a.mime, base64: a.base64 })) as { path: string; extracted?: UploadExtractedInfo };
					results.set(a, { savedPath: saved.path, extracted: saved.extracted });
					if (userId !== undefined) {
						this.thread.update<UserItem>(userId, (item) => {
							if (!item.attachments?.[ai]) return null;
							const attachments = item.attachments.slice();
							attachments[ai] = { ...attachments[ai]!, path: saved.path };
							return { attachments };
						});
					}
				} catch (error) {
					const code = (error as { code?: unknown })?.code;
					const unsupported = code === -32601 || /Unknown webacp method|Method not found/i.test(message(error));
					if (unsupported && a.base64.length <= 200_000) {
						try {
							const ws = (await conn.request('_webacp/workspace', {}).catch(() => null)) as { path?: string } | null;
							const clean = a.name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'attachment.bin';
							const rel = `uploads/${Date.now()}-${clean}.b64`;
							await conn.request('_webacp/workspace/write', { path: rel, content: a.base64 });
							results.set(a, { workspaceB64Path: ws?.path ? `${ws.path}/${rel}` : rel });
							continue;
						} catch {
							// Fall through to embedded resource / fallback note.
						}
					}
					if (!unsupported) results.set(a, { error: message(error) });
				}
			}
		}
		return results;
	}

	/** The prompt's content blocks, as far as the agent takes them (§3.4). */
	#prompt(
		text: string,
		attachments: Attachment[],
		recording?: Recording,
		uploaded?: Map<Attachment, { savedPath?: string; workspaceB64Path?: string; extracted?: UploadExtractedInfo; error?: string }>,
	) {
		const caps = this.promptCaps.peek();
		const blocks: any[] = [];
		// The device transcribes a recording for an agent that does not take audio (§3.8).
		if (recording) blocks.push({ type: 'audio', mimeType: recording.mime, data: recording.data });
		if (text) blocks.push({ type: 'text', text });
		// After the person's words: the device names a conversation after its first text.
		if (recording && this.voiceMode) {
			blocks.push(contextBlock(VOICE_PREAMBLE));
			if (this.#voiceNote) blocks.push(contextBlock(this.#voiceNote));
			this.#voiceNote = '';
		}
		for (const a of attachments) {
			if (a.pasted) blocks.push({ type: 'text', text: a.text ?? '' }); // part of the message itself
			else if (a.kind === 'image' && a.dataUrl && caps.image) blocks.push({ type: 'image', mimeType: a.mime, data: dataOf(a.dataUrl) });
			else if (a.kind === 'image') blocks.push({ type: 'text', text: `(The person attached the image ${a.name}, but ${this.agentName.peek() || 'this agent'} does not take images.)` });
			else if (a.kind === 'text' && caps.embeddedContext)
				blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: a.mime || 'text/plain', text: a.text ?? '' } });
			else if (a.kind === 'text') blocks.push({ type: 'text', text: `Attached file ${a.name}:\n\n${a.text ?? ''}` });
			else {
				const info = uploaded?.get(a);
				const mime = a.mime || 'application/octet-stream';
				if (info?.savedPath) {
					blocks.push({ type: 'text', text: formatUploadedAttachmentPrompt(a.name, mime, a.size, info.savedPath, info.extracted) });
				} else if (info?.workspaceB64Path) {
					blocks.push({
						type: 'text',
						text: `[Attached file ${a.name} (${mime}, ${a.size} bytes), saved as base64 at ${info.workspaceB64Path}; decode with base64 -d to read it]`,
					});
					if (caps.embeddedContext && a.base64) {
						blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: mime, blob: a.base64 } });
					}
				} else if (a.base64 && caps.embeddedContext) {
					blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: mime, blob: a.base64 } });
				} else if (!a.base64 && a.size > MAX_BINARY_BYTES) {
					blocks.push({
						type: 'text',
						text: `(Attached ${a.name}: ${mime}, ${a.size} bytes — exceeds the ${Math.round(MAX_BINARY_BYTES / 1024 / 1024)} MB browser upload limit; place it in the workspace folder to read directly.)`,
					});
				} else if (info?.error) {
					blocks.push({ type: 'text', text: `(Attached ${a.name}: ${mime}, ${a.size} bytes — could not save to this computer: ${info.error})` });
				} else {
					blocks.push({ type: 'text', text: `(Attached ${a.name}: ${a.mime || 'unknown type'}, ${a.size} bytes, not readable as text or image.)` });
				}
			}
		}
		return blocks;
	}

	/** Send a waiting message now: stop the agent's turn; the queue follows at once. */
	sendNow(queuedId: number) {
		const remote = this.#remoteQueue.find((q) => q.id === queuedId)?.remote;
		if (remote) {
			// The device runs it next and stops the current turn (§3.13).
			this.#conn?.request('_webacp/queue/send_now', { id: remote }).catch(() => {});
			return;
		}
		const list = this.#localQueue();
		const at = list.findIndex((q) => q.id === queuedId);
		if (at < 0) return;
		if (at > 0) list.unshift(...list.splice(at, 1));
		this.#setLocalQueue(list);
		// Waiting for the connection, not for a turn: nothing to stop.
		if (!this.busy.peek()) return this.#flushQueue();
		this.cancel();
	}

	unqueue(queuedId: number) {
		const remote = this.#remoteQueue.find((q) => q.id === queuedId)?.remote;
		if (remote) {
			// Its sender's prompt is answered "removed" (never ran); every browser's queue updates.
			this.#conn?.request('_webacp/queue/remove', { id: remote }).catch(() => {});
			return;
		}
		this.#clearQueue(queuedId);
	}

	cancel() {
		if (this.busy.peek() && !this.#turnWaiter) this.#cancelledEarly = true;
		const sid = this.sessionId.peek();
		// Naming the turn: a Stop that arrives after it ended does not stop the next one (§3.13).
		const turn = this.#deviceTurn?.turn;
		if (sid && this.status.peek() === 'online') this.#conn?.notify('session/cancel', { sessionId: sid, ...(turn !== undefined ? { _meta: { webacp: { turn } } } : {}) });
		// Stopped while its run is being taken back (right after a reload): told once it is.
		else if (this.#turnWaiter?.lost && this.phase.peek() === 'starting') this.#cancelOnResume = true;
		this.#dropPermissions(true);
		// Its answer went with the old connection.
		const waiter = this.#turnWaiter;
		if (waiter?.lost) {
			this.#turnWaiter = null;
			waiter.resolve({ stopReason: 'cancelled' });
		}
	}

	/** Empty this conversation in place: its agent ends (not kept for a resume); the channel takes a new one. */
	async reset() {
		this.voice.stop();
		this.#generation++;
		this.#clearQueue();
		this.restored.set(null);
		this.loading.set(null);
		this.#reload = null;
		this.#pendingRevive = null;
		this.reviving.set(false);
		this.#continues = '';
		this.#bare = false;
		const device = this.hub.deviceNow()?.id ?? '';
		writeText(this.env.session, this.hub.key(`current.${device}`), null);
		writeText(this.env.prefs, this.hub.key(`last.${device}`), null);
		this.hub.speaker.stop();
		if (this.busy.peek()) this.cancel();
		this.hub.offerResume.set(false);
		const running = this.phase.peek() !== 'idle' || !!this.sessionId.peek();
		// The screen changes at once; the agent is ended behind it.
		this.#dropCards();
		batch(() => {
			this.#show([], []);
			this.sessionId.set('');
			this.modes.set(null);
			this.busy.set(false);
			this.phase.set('idle');
		});
		this.#cachedOptions();
		if (running) await this.#exclusive(() => this.#stopAgent());
		this.prepare();
	}

	// ---- Pickers ------------------------------------------------------------------------------
	/** Whether this conversation can go on in a session started without what is installed for its agent. */
	get canGoBare(): boolean {
		const going = this.sessionId.peek() || this.restored.peek()?.sessionId;
		return !!going && this.thread.list.length > 0 && !!this.hub.info.peek()?.agents.find((a) => a.id === this.agentId.peek())?.bare;
	}

	/** Go on with this conversation in a new session of the same agent, started without what is
	 * installed for it on the computer (instruction files, skills, plugins, hooks, MCP servers;
	 * §3.16): same screen, and the device hands the new session everything so far, with the next
	 * message. Nothing on the computer is changed. */
	async continueBare(): Promise<boolean> {
		const going = this.sessionId.peek() || this.restored.peek()?.sessionId;
		if (!going || !this.canGoBare) return false;
		if (this.busy.peek()) this.cancel();
		const record = this.hub.history.peek().find((h) => h.sessionId === going)?.record ?? recordFile(going);
		const running = this.phase.peek() !== 'idle';
		batch(() => {
			this.restored.set({ sessionId: going, agent: this.restored.peek()?.agent ?? this.agentId.peek(), cwd: this.cwd.peek(), record, bare: true });
			this.sessionId.set('');
			this.modes.set(null);
			this.phase.set('idle');
		});
		this.notice(fill(this.s.nowBare, { agent: this.agent.peek()?.name ?? this.agentId.peek() }), 'info');
		if (running) await this.#exclusive(() => this.#stopAgent());
		return true;
	}

	async setAgent(id: string) {
		if (id === this.agentId.peek()) return;
		const previous = this.agentId.peek();
		this.agentId.set(id);
		writeText(this.env.prefs, this.hub.key('agent'), id);
		// In the app's folder the conversation goes on with the other agent: same
		// screen, and the device hands it everything so far (§3.11).
		const going = this.sessionId.peek() || this.restored.peek()?.sessionId;
		if (this.inAppFolder.peek() && going && this.thread.list.length) {
			if (this.busy.peek()) this.cancel();
			const record = this.hub.history.peek().find((h) => h.sessionId === going)?.record ?? recordFile(going);
			const running = this.phase.peek() !== 'idle';
			batch(() => {
				this.restored.set({ sessionId: going, agent: this.restored.peek()?.agent ?? previous, cwd: this.cwd.peek(), record });
				this.sessionId.set('');
				this.modes.set(null);
				this.phase.set('idle');
			});
			this.notice(fill(this.s.nowWith, { agent: this.agent.peek()?.name ?? id }), 'info');
			this.#cachedOptions();
			if (running) await this.#exclusive(() => this.#stopAgent());
			return;
		}
		// Nothing written yet (maybe made ready for the old agent): change in place;
		// otherwise the other agent starts a new conversation.
		if (!this.thread.list.length && !this.restored.peek()) {
			await this.#unprepare();
			this.#cachedOptions();
			this.prepare();
			return;
		}
		await this.hub.newConversation({ agentId: id });
		this.agentId.set(previous); // this conversation keeps its own agent
	}

	/** The agent's config option selects, kept for the next session too. */
	#takeOptions(options: unknown) {
		const read = readOptions(options);
		if (!read) return;
		this.configOptions.set(read);
		this.hub.cacheOptions(this.agentId.peek(), read);
	}

	/** Before a session: the selects seen last time for this agent, with the person's choices. */
	#cachedOptions() {
		const agentId = this.agentId.peek();
		const chosen = this.hub.choices(agentId);
		this.configOptions.set(this.hub.cachedOptions(agentId).map((o) => ({ ...o, currentValue: chosen[o.id] ?? o.currentValue })));
	}

	/** Choose a model, an effort…: now if a session runs, and for the next ones. */
	async setOption(configId: string, value: string) {
		const agentId = this.agentId.peek();
		this.hub.choose(agentId, configId, value);
		const options = this.configOptions.peek();
		const option = options.find((o) => o.id === configId);
		const previous = option?.currentValue;
		if (option) this.configOptions.set(options.map((o) => (o.id === configId ? { ...o, currentValue: value } : o)));
		if (!this.sessionId.peek() || this.phase.peek() !== 'ready') return;
		// During a reply: for the next message (applied when the turn ends).
		if (this.busy.peek()) {
			this.#pendingOptions.set(configId, value);
			return;
		}
		try {
			const result = await this.#online().request('session/set_config_option', { sessionId: this.sessionId.peek(), configId, value });
			this.#takeOptions(result?.configOptions);
		} catch (error) {
			if (option && previous !== undefined) this.configOptions.set(this.configOptions.peek().map((o) => (o.id === configId ? { ...o, currentValue: previous } : o)));
			this.notice(message(error), 'error');
		}
	}

	async #applyPendingOptions() {
		const pending = [...this.#pendingOptions];
		this.#pendingOptions.clear();
		for (const [configId, value] of pending) await this.setOption(configId, value);
	}

	async setMode(id: string) {
		const modes = this.modes.peek();
		if (!modes || id === modes.current || this.agent.peek()?.deniedModes.includes(id)) return;
		const previous = modes.current;
		this.modes.set({ ...modes, current: id });
		try {
			await this.#online().request('session/set_mode', { sessionId: this.sessionId.peek(), modeId: id });
		} catch (error) {
			const now = this.modes.peek();
			if (now) this.modes.set({ ...now, current: previous });
			this.notice(message(error), 'error');
		}
	}

	// ---- Opening past conversations ------------------------------------------------------------
	/** Show `entry` here (this conversation is empty or being replaced): the kept
	 * copy at once; else the device's record; else the agent's replay. Its agent
	 * is reopened when the person writes. */
	async openEntry(entry: HistoryEntry) {
		if (entry.sessionId === this.conversationId.peek()) return;
		this.voice.stop();
		await this.#unprepare();
		const generation = ++this.#generation;
		if (this.busy.peek()) this.cancel();
		this.hub.offerResume.set(false);
		this.#reload = null;
		this.#pendingRevive = null;
		this.reviving.set(false);
		// Never a blank pane in between: the thread shows its loading state until there is content.
		this.loading.set({ from: 'browser', read: 0 });
		const kept = await this.#transcript(entry.sessionId);
		if (generation !== this.#generation) return releaseAudio(kept?.items); // another click came first
		const running = this.phase.peek() !== 'idle' || !!this.sessionId.peek();
		this.#clearQueue();
		this.hub.speaker.stop();
		this.#dropCards();
		this.#continues = '';
		this.#bare = false;
		const info = this.hub.info.peek();
		// A conversation from another computer may name an agent this one lacks.
		const usable = info?.agents.some((a) => a.id === entry.agent && a.available) ?? true;
		const agentId = usable ? entry.agent : (info?.agents.find((a) => a.available)?.id ?? entry.agent);
		const restored: Restored = { sessionId: entry.sessionId, agent: entry.agent, cwd: entry.cwd, ...(entry.record ? { record: entry.record } : {}) };
		batch(() => {
			this.#show(kept?.items ?? [], kept?.documents ?? []);
			this.agentId.set(agentId);
			this.agentName.set(info?.agents.find((a) => a.id === agentId)?.name ?? entry.agentName);
			this.cwd.set(entry.cwd);
			this.sessionId.set('');
			this.modes.set(null);
			this.busy.set(false);
			this.phase.set('idle');
			this.restored.set(restored);
		});
		const device = this.hub.deviceNow()?.id;
		if (device) {
			writeJson(this.env.session, this.hub.key(`current.${device}`), restored);
			writeJson(this.env.prefs, this.hub.key(`last.${device}`), restored);
		}
		if (running) void this.#exclusive(() => this.#stopAgent());
		if (kept) {
			this.loading.set(null);
			// Its agent comes back behind the conversation on screen: its parked run if this
			// page left one, else session/load; the others in the list wait until opened.
			void this.#revive(restored, { claim: true });
		} else await this.#openRecord(entry, restored, generation);
	}

	/** Recorded on the computer: shown from the record, no agent needed to read it; with no
	 * record, from the agent's replay. Not now (offline, an error): `loading.failed`, and
	 * `retryLoad()` (or the connection coming back) reads it again. */
	async #openRecord(entry: HistoryEntry, restored: Restored, generation: number) {
		this.#reload = null;
		// A device with the unreleased `terminals` patch, with the agent still running: joining it draws the record once (§3.13).
		if (this.#terminalsOn() && this.status.peek() === 'online' && entry.segments?.length !== 0) {
			this.loading.set({ from: 'computer', read: 0 });
			const outcome = await this.#exclusive(() =>
				generation === this.#generation && this.phase.peek() === 'idle' && this.restored.peek() === restored ? this.#attach(restored, entry.segments) : Promise.resolve('none' as const),
			);
			if (generation !== this.#generation) return;
			if (outcome === 'attached') {
				this.loading.set(null);
				return;
			}
		}
		const shown = entry.record ? await this.#showRecord(entry.segments ?? [entry.sessionId], generation) : 'missing';
		if (generation !== this.#generation) return;
		if (shown === 'failed') {
			this.#reload = () => void this.#openRecord(entry, restored, generation);
			return;
		}
		if (shown === 'missing') {
			await this.#exclusive(async () => {
				if (generation !== this.#generation || this.restored.peek() !== restored) return;
				this.restored.set(null);
				await this.#reopen(restored, 'show');
			});
			if (generation === this.#generation) this.loading.set(null);
			return;
		}
		void this.#revive(restored, { claim: true });
	}

	retryLoad() {
		const again = this.#reload;
		if (!again || !this.loading.peek()?.failed) return;
		this.#reload = null;
		if (this.status.peek() !== 'online' && this.status.peek() !== 'connecting') this.reconnect();
		again();
	}

	/** Take back the agent this page left running. `quiet`: after a dropped connection, keeping the thread. */
	async resume(parked: Parked, quiet = false): Promise<void> {
		// A session made ready for the empty screen gives way (one agent per channel).
		if (!quiet && this.warming.peek() && !this.thread.list.length) await this.#unprepare();
		return this.#exclusive(() => this.#resume(parked, quiet));
	}

	async #resume(parked: Parked, quiet: boolean) {
		if (this.phase.peek() !== 'idle') return;
		if (!quiet) {
			const generation = this.#generation;
			const kept = await this.#transcript(parked.sessions.at(-1) ?? '');
			if (generation !== this.#generation || this.#retired) return releaseAudio(kept?.items);
			this.#show(kept?.items ?? [], kept?.documents ?? []);
			if (kept) quiet = true;
		}
		try {
			await this.#resumeRun(parked, { throws: true });
			if (!quiet) this.notice(fill(this.s.pickedUp, { agent: this.agentName.peek() }), 'info');
		} catch (error) {
			this.#failLostTurn();
			this.notice(message(error), 'error');
		}
	}

	/** `_webacp/resume`: the run this page left goes on here, with its session and what it
	 * said meanwhile. `busy`: its turn was running (shown busy until its answer); `waiting`:
	 * permission cards kept open across a reload are answerable again. False when it failed
	 * (gone meanwhile, or another tab took it first), unless `throws`. */
	async #resumeRun(parked: Parked, o: { busy?: boolean; waiting?: boolean; throws?: boolean }): Promise<boolean> {
		if (this.phase.peek() !== 'idle') return false;
		this.phase.set('starting');
		// Before asking: the buffered answer to the running turn may come right after the reply.
		const adopted = o.busy ? this.#adoptTurn() : null;
		try {
			const conn = this.#online();
			const { reply: registered } = await this.#registering(conn, this.cwd.peek());
			// The same label as on attach: the other browsers on that agent name this one by it (§3.13).
			const resumed = await conn.request('_webacp/resume', { run: parked.run, ...(this.#label() ? { label: this.#label() } : {}) });
			await registered;
			const sessions = Array.isArray(resumed?.run?.sessions) ? resumed.run.sessions.filter((s: unknown) => typeof s === 'string') : parked.sessions;
			const caps = isObject(resumed?.initialize?.agentCapabilities?.promptCapabilities) ? resumed.initialize.agentCapabilities.promptCapabilities : {};
			batch(() => {
				this.sessionId.set(sessions.at(-1) ?? '');
				this.agentId.set(parked.agent);
				this.agentName.set(this.hub.info.peek()?.agents.find((a) => a.id === parked.agent)?.name ?? (typeof resumed?.initialize?.agentInfo?.title === 'string' ? str(resumed.initialize.agentInfo.title, 120) : parked.agent));
				this.promptCaps.set({ image: caps.image === true, audio: caps.audio === true, embeddedContext: caps.embeddedContext === true });
				this.modes.set(null);
				this.phase.set('ready');
				this.restored.set(null);
			});
			this.#guideDue = false;
			if (this.#cancelOnResume) {
				this.#cancelOnResume = false;
				if (this.sessionId.peek()) conn.notify('session/cancel', { sessionId: this.sessionId.peek() });
			}
			if (o.waiting) {
				// The device still holds these requests (5 minutes, §3.5): answered on this connection.
				for (const item of this.thread.list) {
					if (item.kind !== 'permission' || item.answer || !item.rpcId) continue;
					this.#permissions.set(item.id, { id: /^-?\d{1,15}$/.test(item.rpcId) ? Number(item.rpcId) : item.rpcId, options: item.options, kind: '' });
				}
			}
			const info = this.hub.info.peek();
			if (info) this.hub.info.set({ ...info, parked: info.parked.filter((p) => p.run !== parked.run) });
			this.hub.offerResume.set(false);
			return true;
		} catch (error) {
			adopted?.cancel();
			this.#cancelOnResume = false;
			this.phase.set('idle');
			if (o.throws) throw error;
			return false;
		}
	}

	// ---- Several browsers on one agent (§3.13) -------------------------------------------------
	// The unreleased `terminals` patch lets any page of this app join a running agent: the agent's output reaches every
	// browser, the device keeps one queue, the first answer to a request counts. Older devices: none
	// of this runs (`#terminalsOn()` is false) and the page behaves as before.

	#terminalsOn(): boolean {
		return !!this.hub.info.peek()?.features.includes('terminals');
	}

	/** The device queues what is sent while a turn runs, and shows it to every browser. */
	#deviceQueues(): boolean {
		return this.#terminalsOn() && this.phase.peek() === 'ready' && !!this.sessionId.peek();
	}

	/** How this browser names itself to the others ("Chrome on macOS"). */
	#label(): string {
		return this.hub.options.account?.label ?? this.hub.options.label ?? '';
	}

	#syncBusy() {
		this.busy.set(this.#own > 0 || this.#deviceTurn !== null);
	}

	/** `_webacp/attach`: join the agent that holds `restored` (whichever page of this app started it),
	 * then draw the thread as §3.13 says: the record's first `lines` lines, then every message that came
	 * after the answer, in order (they wait meanwhile). 'none': no agent holds it (session/load is the way). */
	async #attach(restored: Restored, segments?: string[]): Promise<'attached' | 'none' | 'failed'> {
		if (this.phase.peek() !== 'idle') return 'failed';
		const conn = this.#conn;
		if (!conn || this.status.peek() !== 'online') return 'failed';
		const catchUp = { buffer: [] as (() => void)[] };
		let answer: any;
		this.phase.set('starting');
		try {
			// This page's tools first: the device routes calls by what each browser registered.
			await this.#register(conn, restored.cwd);
			this.#catchUp = catchUp;
			for (let tries = 0; ; tries++) {
				try {
					answer = await conn.request('_webacp/attach', { sessionId: restored.sessionId, ...(this.#label() ? { label: this.#label() } : {}) });
					break;
				} catch (error) {
					// Being loaded into the agent (it replays it): a moment later.
					if (error instanceof RpcError && error.code === -32001 && /load/i.test(error.message) && tries < 6) {
						await this.#sleep(400);
						continue;
					}
					throw error;
				}
			}
		} catch (error) {
			if (this.#catchUp === catchUp) this.#catchUp = null;
			this.phase.set('idle');
			// -32004: an end-to-end encrypted page has been on that agent and this connection is not encrypted
			// (the patch never steps encryption down): as if no agent held it, this page loads its own.
			return error instanceof RpcError && (error.code === -32002 || error.code === -32601 || error.code === -32004) ? 'none' : 'failed';
		}
		try {
			if (isObject(answer?.record)) {
				void readRecords().catch(() => {}); // on its way while the record is read
				const sessionId = typeof answer.record.sessionId === 'string' ? answer.record.sessionId : restored.sessionId;
				const lines = typeof answer.record.lines === 'number' && answer.record.lines >= 0 ? answer.record.lines : 0;
				try {
					const records: unknown[][] = [];
					for (const id of segments ?? []) if (id !== sessionId) records.push(await this.#readRecord(conn, id, Infinity));
					records.push(await this.#readRecord(conn, sessionId, lines));
					this.#rebuild(await this.#steps(records, true, !!answer.turn), true);
				} catch {
					// Not readable now: what is shown stays, and the rest comes live.
				}
			}
			const run = isObject(answer?.run) ? answer.run : {};
			const agent = typeof run.agent === 'string' && run.agent ? str(run.agent, 64) : restored.agent;
			const caps = isObject(answer?.initialize?.agentCapabilities?.promptCapabilities) ? answer.initialize.agentCapabilities.promptCapabilities : {};
			this.#terminal = typeof answer?.terminal === 'number' ? answer.terminal : 0;
			// What this page had in flight on a dropped connection is the device's now (the record, the notices).
			this.#forgetOwn();
			this.#deviceTurn = isObject(answer?.turn) && typeof answer.turn.turn === 'number' ? { turn: answer.turn.turn, mine: false } : null;
			batch(() => {
				this.sessionId.set(restored.sessionId);
				this.agentId.set(agent);
				this.agentName.set(this.hub.info.peek()?.agents.find((a) => a.id === agent)?.name ?? (typeof answer?.initialize?.agentInfo?.title === 'string' ? str(answer.initialize.agentInfo.title, 120) : agent));
				this.promptCaps.set({ image: caps.image === true, audio: caps.audio === true, embeddedContext: caps.embeddedContext === true });
				if (isObject(answer?.session)) {
					this.modes.set(readModes(answer.session));
					this.#takeOptions(answer.session.configOptions);
				}
				if (restored.cwd) this.cwd.set(restored.cwd);
				this.restored.set(null);
				this.phase.set('ready');
				this.#setTerminals(answer?.terminals);
				this.#syncBusy();
			});
			this.#guideDue = false;
			this.#detachTries = 0;
			this.hub.offerResume.set(false);
			this.#deviceQueue(answer?.queue);
			const info = this.hub.info.peek();
			if (info && typeof run.run === 'number') this.hub.info.set({ ...info, parked: info.parked.filter((p) => p.run !== run.run) });
		} finally {
			if (this.#catchUp === catchUp) this.#catchUp = null;
			for (const next of catchUp.buffer) {
				try {
					next();
				} catch {
					// one bad message must not lose the rest
				}
			}
			// Cards kept from before whose request is no longer open: they cannot be answered.
			this.#closeWaiting();
			this.#scheduleSave();
		}
		return 'attached';
	}

	/** Read at most the first `lines` entries. A history click reports progress and
	 * can be superseded by another click. Live catch-up reads a fixed snapshot. */
	async #readRecord(conn: WebAcpConnection, sessionId: string, lines: number, generation?: number) {
		const into: unknown[] = [];
		const before = this.loading.peek()?.read ?? 0;
		let offset = 0;
		for (let pages = 0; offset < lines && pages < 100; pages++) {
			const page: any = await conn.request('_webacp/conversations/read', { sessionId, offset, ...(Number.isFinite(lines) ? { limit: lines - offset } : {}) });
			if (generation !== undefined && generation !== this.#generation) return [];
			const entries = Array.isArray(page?.entries) ? page.entries : [];
			const count = Math.min(entries.length, lines - offset, 20_000);
			for (let i = 0; i < count; i++) into.push(entries[i]);
			if (generation !== undefined) this.loading.set({ from: 'computer', read: before + into.length });
			else if (!count || page?.next < offset + count) break;
			if (typeof page?.next !== 'number' || !(page.next > offset)) break;
			offset = page.next;
		}
		return into;
	}

	/** The thread drawn again from a record in one change: items equal to what is shown keep their
	 * identity (nothing flickers), and what only this browser had (permission cards, notices…) stays
	 * where it was; blocks are brought to the record's revision in place. */
	#rebuild({ steps, tools }: { steps: RecordStep[]; tools: number }, live = false) {
		if (!live) this.#show([], []);
		const old = this.thread.list;
		const next: Item[] = [];
		const docs = new Set<string>();
		const forms = old.filter((i): i is FormItem => i.kind === 'form');
		let form = 0;
		const replay = this.#replay;
		this.#replay = null;
		this.#rebuilding = true;
		try {
			for (const step of steps) {
				try {
					if (step.op === 'push') next.push({ ...step.item, id: newId() } as Item);
					else if (step.op === 'render') {
						if (this.#guardDocument(isObject(step.document) ? step.document.id : undefined)) continue;
						const r = this.surfaces.host.applyDocument(step.document);
						if (r.ok && r.document && !docs.has(r.document)) {
							docs.add(r.document);
							const title = isObject(step.document) && typeof step.document.title === 'string' ? step.document.title : undefined;
							next.push({ kind: 'ui', id: newId(), documentId: r.document, ...(title ? { title } : {}) });
						}
					} else if (step.op === 'patch') {
						if (!this.#guardDocument(isObject(step.patch) ? step.patch.document : undefined)) this.surfaces.host.applyPatch(step.patch);
					} else if (step.op === 'state') this.#restoreState(step.document, step.state);
					else if (step.op === 'ask') {
						// The same question keeps its block when this browser showed it already.
						const reuse = forms[form] && (forms[form].title ?? null) === (step.spec.title ?? null) ? forms[form++] : undefined;
						const documentId = reuse?.documentId ?? `${ASK_PREFIX}${newId()}`;
						docs.add(documentId);
						const note = step.open ? this.s.askWaiting : undefined;
						if (step.open) this.#elsewhere.set(JSON.stringify(step.spec), documentId);
						const item: Item = { kind: 'form', id: newId(), documentId, ...(step.spec.title ? { title: step.spec.title } : {}), values: step.values };
						next.push(item);
						const same = reuse && !step.open && JSON.stringify(reuse.values ?? null) === JSON.stringify(step.values) && this.surfaces.snapshotOf(documentId);
						if (!same) this.surfaces.host.applyDocument(answeredDocument(documentId, (this.surfaces.snapshotOf(documentId)?.revision ?? 1) + 1, step.spec, step.values, this.s, note));
					}
				} catch {
					// one bad step must not lose the rest of the conversation
				}
			}
		} finally {
			this.#rebuilding = false;
			this.#replay = replay;
		}
		const merged = old.length ? mergeKept(old, next) : next;
		if (docs.size || live) {
			const mounted = new Set(this.surfaces.ids());
			for (const id of mounted) if (!docs.has(id) && !this.#asks.has(id)) this.surfaces.remove(id);
			// Mount and eviction callbacks ran before the new list existed. An evicted
			// block can have been rendered again later in this very record.
			for (const [index, item] of merged.entries()) {
				if (item.kind === 'ui') {
					const closed = !mounted.has(item.documentId);
					if (!!item.closed !== closed) merged[index] = { ...item, closed };
				}
			}
		}
		this.#indexTools(merged, tools);
		this.thread.set(merged);
	}

	/** This page's prompts from before (a dropped connection): their answers went with the old connection. */
	#forgetOwn() {
		this.#failLostTurn();
		this.#own = 0;
		this.#sent.clear();
		this.#held.clear();
	}

	/** `_webacp/turn_started`: a turn begins. Another browser's message shows as the person's (it is). */
	#turnStarted(p: any) {
		if (typeof p?.turn !== 'number') return;
		const sid = this.sessionId.peek();
		if (typeof p.sessionId === 'string' && sid && p.sessionId !== sid) return;
		const mine = p.mine === true;
		this.#deviceTurn = { turn: p.turn, mine };
		// The interrupted turn is over (its end may not have been this page's to see).
		this.#voiceHush = false;
		if (mine) {
			// This page's prompt that waited in the device's queue: in the thread again now that it runs.
			const held = typeof p.queued === 'string' ? this.#held.get(p.queued) : undefined;
			if (held) {
				this.#held.delete(p.queued);
				this.thread.closeThought();
				this.thread.set([...this.thread.list, ...held.items.filter((i) => !this.thread.byId(i.id))]);
			}
		} else this.#showPrompt(p.prompt, p.from);
		this.#syncBusy();
	}

	/** Another browser's prompt, as a record shows it: the person's words and UI actions (injected blocks stripped). */
	#showPrompt(prompt: unknown, from: unknown) {
		// Who sent it, quietly, only while several browsers are on the agent.
		const label = isObject(from) && typeof from.label === 'string' ? str(from.label, 80) : '';
		const by = this.terminals.peek().length > 1 ? label || this.s.anotherBrowser : undefined;
		this.thread.closeThought();
		let first = '';
		for (const part of readPrompt(prompt)) {
			if (part.kind === 'action') {
				this.thread.push({ kind: 'action', label: part.event.label, name: part.event.name, documentId: part.event.document, ...(by ? { from: by } : {}) });
				// What they had entered when they used the block (submitted values come back with the agent's patches too).
				if (part.event.document) this.#restoreSent(part.event.document, part.event.state, part.event.delta);
				first ||= part.event.label ?? part.event.name;
			} else {
				this.thread.push({ kind: 'user', text: part.text, ...(part.attachments.length ? { attachments: part.attachments } : {}), ...voiceRow(part), ...(by ? { from: by } : {}) });
				if (part.state) this.#restoreSent(part.state.document, part.state.state, part.state.delta);
				first ||= part.text || (part.voice ? this.s.voiceMessage : part.attachments.map((a) => a.name).join(', '));
			}
		}
		if (first) this.#remember(first);
		this.hub.readAlong.stream(0, '', true);
	}

	/** A block's state as another browser sent it: whole, or what changed since the agent last saw it. */
	#restoreSent(documentId: string, state: JsonObject | undefined, delta: StateDelta | undefined) {
		const current = this.surfaces.snapshotOf(documentId)?.state;
		const whole = state ?? (delta && isPlainObject(current) ? applyDelta(current as JsonObject, delta) : undefined);
		if (whole) this.#restoreState(documentId, whole);
	}

	/** `_webacp/turn_ended`: this page's own ends with its answer; another browser's ends here. */
	#turnOver(p: any) {
		if (typeof p?.turn !== 'number') return;
		if (this.#deviceTurn?.turn === p.turn) this.#deviceTurn = null;
		const sid = this.sessionId.peek();
		if (p.mine === true || (typeof p.sessionId === 'string' && sid && p.sessionId !== sid)) return this.#syncBusy();
		if (typeof p.stopReason === 'string') this.#stopNotice({ stopReason: p.stopReason });
		// The agent answered that browser's prompt with an error: shown as this browser shows its own.
		else if (isObject(p.error)) this.notice(typeof p.error.message === 'string' && p.error.message ? clip(p.error.message, 2000) : `Error ${String(p.error.code ?? '')}`.trim(), 'error');
		this.thread.closeThought();
		this.#settleTools();
		this.#speakStream(true);
		this.#syncBusy();
		this.#scheduleSave();
		if (!this.busy.peek()) void this.#afterTurn();
	}

	/** `_webacp/queue`: the device's queue, from every browser, in order. */
	#deviceQueue(items: unknown) {
		const list = (Array.isArray(items) ? items : []).filter((q): q is Record<string, any> => isObject(q) && typeof q.id === 'string').slice(0, 64);
		for (const q of list) if (q.mine === true && (typeof q.request === 'number' || typeof q.request === 'string')) this.#hold(String(q.request), q.id);
		const kept = new Map(this.#remoteQueue.map((q) => [q.remote!, q]));
		this.#remoteQueue = list.map((q) => {
			let id = this.#queueIds.get(q.id);
			if (id === undefined) this.#queueIds.set(q.id, (id = newId()));
			const held = q.mine === true ? this.#held.get(q.id) : undefined;
			const label = isObject(q.from) && typeof q.from.label === 'string' ? str(q.from.label, 80) : '';
			const next: Queued = { id, text: held ? heldText(held.items, this.s) : promptPreview(q.prompt, this.s), attachments: [], remote: q.id, ...(q.mine === true ? {} : { from: label || this.s.anotherBrowser }) };
			// The same entry keeps its object: the view leaves its row (and the pointer on it) alone.
			const before = kept.get(q.id);
			return before && JSON.stringify(before) === JSON.stringify(next) ? before : next;
		});
		for (const k of [...this.#queueIds.keys()]) if (!list.some((q) => q.id === k)) this.#queueIds.delete(k);
		this.queued.set([...this.#localQueue(), ...this.#remoteQueue]);
	}

	/** This page's prompt the device queued: out of the thread until its turn starts. */
	#hold(request: string, queueId: string) {
		if (this.#held.has(queueId)) return;
		const ids = this.#sent.get(request);
		if (!ids) return;
		const items = this.thread.list.filter((i) => ids.includes(i.id));
		this.#held.set(queueId, { request, items });
		if (items.length) this.thread.set(rejoin(this.thread.list, ids));
	}

	/** A prompt taken out of the device's queue: its items do not come back. */
	#dropHeld(pushed: number[]) {
		for (const [k, v] of this.#held) if (v.items.some((i) => pushed.includes(i.id))) this.#held.delete(k);
		if (pushed.some((id) => this.thread.byId(id))) this.thread.set(rejoin(this.thread.list, pushed));
	}

	/** `_webacp/answered`: another browser answered a request (the first answer counts); `from` null: the device cancelled it. */
	#answered(p: any) {
		const id = p?.id;
		if (typeof id !== 'string' && typeof id !== 'number') return;
		for (const [itemId, pending] of [...this.#permissions]) {
			if (String(pending.id) !== String(id)) continue;
			this.#permissions.delete(itemId);
			const outcome = isObject(p.result) && isObject(p.result.outcome) ? p.result.outcome : null;
			const chosen = outcome?.outcome === 'selected' ? pending.options.find((o) => o.optionId === outcome.optionId)?.name : undefined;
			const label = isObject(p.from) && typeof p.from.label === 'string' ? str(p.from.label, 80) : '';
			const answer = isObject(p.from) ? fill(this.s.answeredOn, { answer: chosen ?? this.s.cancelled, device: label || this.s.anotherBrowser }) : this.s.cancelled;
			this.thread.update<PermissionItem>(itemId, (i) => (i.answer ? null : { answer }));
		}
	}

	/** `_webacp/tools/called`: another browser ran a page tool; what it changed on screen is done here
	 * too, through the same validation (only results that worked: a refusal changed nothing there). */
	#toolCalled(p: any) {
		const name = typeof p?.name === 'string' ? p.name : '';
		if (!MIRRORED_TOOLS.has(name)) return;
		const result = p.result;
		if (!isObject(result) || result.isError === true || (isObject(result.structuredContent) && result.structuredContent.ok === false)) return;
		const args = parsed(p.arguments);
		if (!isObject(args)) return;
		if (name === 'ui_render') {
			const doc = parsed(args.document);
			this.thread.closeThought();
			if (!this.#guardDocument(isObject(doc) ? doc.id : undefined)) this.surfaces.host.applyDocument(doc);
		} else if (name === 'ui_patch') {
			const patch = 'patch' in args ? parsed(args.patch) : args;
			if (!this.#guardDocument(isObject(patch) ? patch.document : undefined)) this.surfaces.host.applyPatch(patch);
		} else if (name === 'ui_ask') {
			const spec = readAsk(args);
			if (typeof spec === 'string') return;
			const values = isObject(result.structuredContent) ? (result.structuredContent as Record<string, Json>) : null;
			const label = isObject(p.from) && typeof p.from.label === 'string' ? str(p.from.label, 80) : '';
			this.#askAnswered(spec, values, fill(this.s.answeredOnShort, { device: label || this.s.anotherBrowser }));
		}
	}

	/** A question answered in another browser: closed here with their answer (or shown answered). */
	#askAnswered(spec: AskSpec, values: Record<string, Json> | null, note: string) {
		const key = JSON.stringify(spec);
		const open = [...this.#asks].find(([, a]) => JSON.stringify(a.spec) === key);
		if (open) return this.#answerAsk(open[0], values, note);
		const closed = this.#elsewhere.get(key);
		if (closed) {
			this.#elsewhere.delete(key);
			const item = this.thread.list.find((i) => i.kind === 'form' && i.documentId === closed);
			if (item) this.thread.update<FormItem>(item.id, () => ({ values }));
			this.surfaces.host.applyDocument(answeredDocument(closed, (this.surfaces.snapshotOf(closed)?.revision ?? 1) + 1, spec, values, this.s, note));
			return;
		}
		this.thread.closeThought();
		const documentId = `${ASK_PREFIX}${newId()}`;
		this.thread.push({ kind: 'form', documentId, ...(spec.title ? { title: spec.title } : {}), values });
		this.surfaces.host.applyDocument(answeredDocument(documentId, 2, spec, values, this.s, note));
	}

	/** A question taken by another browser (`tools/cancel` while several are on the agent): closed, its answer to come. */
	#closeAsk(documentId: string) {
		const ask = this.#asks.get(documentId);
		if (!ask) return;
		this.#asks.delete(documentId);
		this.#elsewhere.set(JSON.stringify(ask.spec), documentId);
		this.thread.update<FormItem>(ask.itemId, () => ({ values: null }));
		this.surfaces.host.applyDocument(answeredDocument(documentId, (this.surfaces.snapshotOf(documentId)?.revision ?? 1) + 1, ask.spec, null, this.s, this.s.askClosed));
		ask.resolve(null);
	}

	#setTerminals(list: unknown) {
		const items = (Array.isArray(list) ? list : []).filter((t): t is Record<string, any> => isObject(t)).slice(0, 16);
		const mine = this.#terminal;
		const label = this.#label();
		let marked = false;
		const next = items.map((t) => {
			// The device numbers terminals; a page that started or resumed the agent is not told its number: its label then.
			const me = mine ? t.terminal === mine : !marked && str(t.label, 80) === label;
			if (me) marked = true;
			return { label: str(t.label, 80), me };
		});
		this.terminals.set(next);
	}

	/** `_webacp/detached`: this page fell behind and the device let it go; the others go on. It joins again, a little later each time. */
	#detached() {
		const restored: Restored = { sessionId: this.sessionId.peek(), agent: this.agentId.peek(), cwd: this.cwd.peek() };
		if (!restored.sessionId) return;
		this.#forgetOwn();
		this.#deviceTurn = null;
		this.#deviceQueue([]);
		this.#dropCards();
		batch(() => {
			this.phase.set('idle');
			this.sessionId.set('');
			this.busy.set(false);
			this.terminals.set([]);
		});
		this.#reattach(restored);
	}

	#reattach(restored: Restored) {
		const tries = ++this.#detachTries;
		if (tries > 5) {
			this.restored.set(restored);
			this.notice(this.s.detachedFailed, 'error');
			return;
		}
		this.env.setTimeout(() => {
			if (this.#retired || this.phase.peek() !== 'idle' || this.sessionId.peek() || this.restored.peek()) return;
			void this.#exclusive(async () => {
				if (this.phase.peek() !== 'idle') return;
				const outcome = await this.#attach(restored);
				if (outcome === 'none') this.restored.set(restored); // it ended meanwhile: the next message reopens it
				else if (outcome === 'failed') this.#reattach(restored);
			});
		}, this.hub.timing.backoff(tries - 1));
	}

	// ---- From the agent -------------------------------------------------------------------------
	#indexTools(rows: readonly Item[], count = Infinity) {
		this.#toolRows.clear();
		for (let i = rows.length - 1; count && i >= 0; i--) {
			const row = rows[i]!;
			if (row.kind !== 'tool') continue;
			if (!this.#toolRows.has(row.callId)) this.#toolRows.set(row.callId, row.id);
			count--;
		}
	}

	#onUpdate(u: Record<string, any>) {
		// The session's state, not its history: taken during a replay too (a device sends the
		// latest of each to a page that attaches, §3.13).
		if (u.sessionUpdate === 'usage_update') return this.contextUse.report(u);
		if (u.sessionUpdate === 'available_commands_update') return this.contextUse.commands(u.availableCommands);
		if (this.#replay === 'show' && u.sessionUpdate !== 'current_mode_update' && u.sessionUpdate !== 'config_option_update') {
			if (this.#replayed.length < 50_000) this.#replayed.push(u);
			return;
		}
		if (this.#replay === 'hide') return;
		const content = isObject(u.content) ? u.content : undefined;
		const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
		this.contextUse.count(() => text.length + (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update' ? jsonSize(u.rawInput) + jsonSize(u.rawOutput) + jsonSize(u.content) : 0));
		if (content?.type === 'image' && (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'user_message_chunk')) {
			if (typeof content.mimeType !== 'string' || !/^image\/(png|jpeg|gif|webp)$/.test(content.mimeType) || typeof content.data !== 'string' || !/^[A-Za-z0-9+/=\s]*$/.test(content.data)) return;
			this.thread.closeThought();
			this.thread.push({ kind: 'image', src: `data:${content.mimeType};base64,${content.data.replace(/\s+/g, '')}`, from: u.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent' });
			return;
		}
		switch (u.sessionUpdate) {
			case 'user_message_chunk': // only in a replay (session/load), read as a record
				return;
			case 'agent_message_chunk':
				this.thread.append('agent', text);
				this.#speakStream();
				return;
			case 'agent_thought_chunk':
				return this.thread.append('thought', text);
			case 'tool_call': {
				if (typeof u.toolCallId !== 'string') return;
				this.thread.closeThought();
				const existing = this.#toolRows.get(u.toolCallId);
				const fields = toolCallFields(u, ownNames);
				if (existing !== undefined) this.thread.update<ToolItem>(existing, () => fields);
				else this.#toolRows.set(u.toolCallId, this.thread.push({ kind: 'tool', callId: u.toolCallId, ...fields }).id);
				return;
			}
			case 'tool_call_update': {
				if (typeof u.toolCallId !== 'string') return;
				const id = this.#toolRows.get(u.toolCallId);
				if (id !== undefined) this.thread.update<ToolItem>(id, (i) => toolUpdateFields(u, i, ownNames));
				return;
			}
			case 'plan': {
				this.thread.closeThought();
				const entries = readPlan(u.entries);
				const last = this.thread.list.at(-1);
				if (last?.kind === 'plan') this.thread.update(last.id, () => ({ entries }));
				else this.thread.push({ kind: 'plan', entries });
				return;
			}
			case 'current_mode_update': {
				const modes = this.modes.peek();
				if (modes && typeof u.currentModeId === 'string') this.modes.set({ ...modes, current: u.currentModeId });
				return;
			}
			case 'config_option_update':
				return this.#takeOptions(u.configOptions);
		}
	}

	/** Calls left running when a turn ends (an agent that never reported their end): stopped. */
	#settleTools() {
		this.thread.replaceWhere((i) => i.kind === 'tool' && unfinished(i.status) ? { ...i, status: STOPPED } : undefined);
		// A permission request belongs to its turn: once the turn is over nobody waits for the answer.
		// (Claude Code, cancelled mid-request by a person talking in a call, drops its own request and
		// ends the turn; the card would wait 5 minutes.) Answered `cancelled`: a late answer is ignored.
		this.#dropPermissions(true);
	}

	// ---- Permission requests (answered in the page, §3.5) -----------------------------------
	#permission(params: any, rpcId: RpcId): unknown {
		const options: PermissionOption[] = [];
		for (const o of Array.isArray(params?.options) ? params.options : []) {
			if (!isObject(o) || typeof o.optionId !== 'string' || typeof o.kind !== 'string') continue;
			// An answer carries only the ID. It must select exactly one option,
			// even when one of its meanings falls outside the visible ten.
			if (options.some((seen) => seen.optionId === o.optionId)) return { outcome: { outcome: 'cancelled' } };
			if (options.length < 10) options.push({ optionId: o.optionId, name: typeof o.name === 'string' ? clip(o.name, 120) : o.optionId, kind: o.kind });
		}
		const call = isObject(params?.toolCall) ? params.toolCall : undefined;
		// The page's own harmless tools only draw in the page the person is looking
		// at: allowed once, here. Never "always" on the person's behalf (§3.5).
		const own = ownToolName(call, AUTO_ALLOWED);
		const once = options.find((o) => o.kind === 'allow_once');
		if (own && once && this.hub.enabled(own)) return { outcome: { outcome: 'selected', optionId: once.optionId } };
		if (!options.length) return { outcome: { outcome: 'cancelled' } };
		// A card kept across a reload, for the same request still open on the agent (§3.13 catch-up): answerable again.
		const kept = this.thread.findLast('permission', (i) => !i.answer && i.rpcId === String(rpcId) && !this.#permissions.has(i.id));
		if (!kept) this.thread.closeThought();
		const callId = typeof call?.toolCallId === 'string' ? call.toolCallId : undefined;
		const rawInput = call?.rawInput;
		const detail = rawInput === undefined ? undefined : clip(typeof rawInput === 'string' ? rawInput : (safeJson(rawInput) ?? ''), 2000);
		const toolId = callId && this.#toolRows.get(callId);
		const tool = toolId && this.thread.byId(toolId);
		const title = typeof call?.title === 'string' && call.title.trim() ? clip(call.title.trim(), 200) : tool && tool.kind === 'tool' ? tool.title : this.s.agentWantsToAct;
		const kind = typeof call?.kind === 'string' ? call.kind : '';
		// A restored card may predate this request. Refresh the options AND
		// their description before showing it or making a voice decision.
		const fields = { callId, title, detail, options };
		const item = kept ? this.thread.update<PermissionItem>(kept.id, () => fields)! :
			this.thread.push({ kind: 'permission', rpcId: String(rpcId), ...fields, expiresAt: this.env.now() + PERMISSION_LIFE });
		this.#permissions.set(item.id, { id: rpcId, options, kind });
		// In a voice conversation, only read-only actions are allowed automatically while unmuted;
		// commands, edits, deletes, moves and fetches still wait for explicit approval.
		if (this.voiceMode) this.#allowForVoice(item as PermissionItem);
		return NO_REPLY;
	}

	/** A voice conversation answers "allow once" for safe read-only actions while unmuted
	 * (never "always", never while muted, and never for commands/edits/deletes/fetches). */
	#allowForVoice(item: PermissionItem) {
		const pending = this.#permissions.get(item.id);
		if (item.answer || !pending) return;
		if (this.voice.conversation.peek()?.phase === 'muted') return;
		if (!['read', 'search', 'think'].includes(pending.kind)) return;
		const option = pending.options.find((o) => o.kind === 'allow_once');
		if (!option) return;
		this.answerPermission(item.id, option.optionId);
		const answer = fill(this.s.allowedForVoice, { option: option.name });
		this.thread.update<PermissionItem>(item.id, () => ({ answer }));
		this.hub.log(this.s.logPermission, `${item.title}: ${answer}`);
	}

	answerPermission(itemId: number, optionId: string | null) {
		const pending = this.#permissions.get(itemId);
		const item = this.thread.byId(itemId);
		if (!pending || item?.kind !== 'permission' || item.answer) return;
		this.#permissions.delete(itemId);
		const picked = optionId !== null && pending.options.some((o) => o.optionId === optionId);
		// The current connection: after a resume the agent still waits for it (§3.7).
		this.#conn?.respond(pending.id, { outcome: picked ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
		this.thread.update<PermissionItem>(itemId, () => ({ answer: picked ? (pending.options.find((o) => o.optionId === optionId)?.name ?? optionId!) : this.s.cancelled }));
	}

	#expirePermission(id: unknown) {
		if (typeof id !== 'string' && typeof id !== 'number') return;
		for (const [itemId, pending] of this.#permissions) {
			if (String(pending.id) !== String(id)) continue;
			// The device answered `cancelled` already: only the card closes.
			this.#permissions.delete(itemId);
			this.thread.update<PermissionItem>(itemId, () => ({ answer: this.s.expired }));
		}
	}

	/** ACP: on cancel, every open permission request is answered `cancelled`. `reply`: tell the agent. */
	#dropPermissions(reply: boolean) {
		for (const [itemId] of [...this.#permissions]) {
			if (reply) this.answerPermission(itemId, null);
			else {
				this.#permissions.delete(itemId);
				this.thread.update<PermissionItem>(itemId, (i) => (i.answer ? null : { answer: this.s.cancelled }));
			}
		}
	}

	/** The agent is gone: nothing waiting can be answered any more. */
	#dropCards() {
		this.#dropPermissions(false);
		for (const cancel of [...this.#calls.values()]) cancel();
		this.#calls.clear();
	}

	// ---- Page tools ---------------------------------------------------------------------------------
	async #toolCall(params: any, rpcId: RpcId): Promise<ToolResult> {
		const name = params?.name;
		const tool: PageTool | undefined = typeof name === 'string' ? ALL_TOOLS.find((t) => t.name === name) : undefined;
		if (!tool || !this.hub.enabled(tool.name)) throw new RpcError(-32601, `This page does not offer ${clip(String(name), 60)}`);
		this.hub.log(tool.name, summarize(params?.arguments));
		this.thread.closeThought();
		return this.#runner.run(tool, params?.arguments, this.#toolHost(String(rpcId)));
	}

	#toolHost(call: string): ToolHost {
		const surfaces = this.surfaces;
		return {
			s: this.s,
			env: this.env,
			widgets: this.hub.options.widgets,
			applyDocument: (doc) => {
				const refused = this.#guardDocument(isObject(doc) ? doc.id : undefined);
				return refused ? { ok: false, errors: [refused] } : surfaces.host.applyDocument(doc);
			},
			applyPatch: (patch) => {
				const refused = this.#guardDocument(isObject(patch) ? patch.document : undefined);
				return refused ? { ok: false, errors: [refused] } : surfaces.host.applyPatch(patch);
			},
			snapshot: (id) => surfaces.host.snapshot(id),
			ask: (spec) => this.#ask(spec, call),
			toast: (text) => this.hub.toast(text),
			setConversationTitle: (title) => this.setConversationTitle(title),
			deviceAction: (request) => this.#deviceAction(request, call),
			tasks: () => this.hub.tasks(),
			computer: this.hub.device.peek()?.label ?? this.s.thisComputer,
		};
	}

	setConversationTitle(title: string) {
		const id = this.conversationId.peek();
		if (!id) return 'none' as const;
		const now = this.env.now();
		return this.hub.setConversationTitle(
			id,
			() => ({ sessionId: id, agent: this.agentId.peek(), agentName: this.agentName.peek(), cwd: this.cwd.peek(), title, updated: now, ...(this.inAppFolder.peek() ? { record: recordFile(id) } : {}) }),
			title,
		);
	}

	#ask(spec: AskSpec, call: string): Promise<Record<string, Json> | null> {
		const documentId = `${ASK_PREFIX}${newId()}`;
		const item = this.thread.push({ kind: 'form', documentId, ...(spec.title ? { title: spec.title } : {}) });
		return new Promise((resolve, reject) => {
			this.#asks.set(documentId, { spec, itemId: item.id, resolve });
			const result = this.surfaces.host.applyDocument(askDocument(documentId, spec, this.s));
			if (!result.ok) {
				this.#asks.delete(documentId);
				this.thread.set(this.thread.list.filter((i) => i.id !== item.id));
				reject(new Error(`the question could not be shown: ${(result.errors ?? []).slice(0, 5).join('; ')}`));
				return;
			}
			// Several browsers on the agent: the question was taken in another one (its answer follows, `tools/called`).
			this.#calls.set(call, () => (this.terminals.peek().length > 1 ? this.#closeAsk(documentId) : this.#answerAsk(documentId, null)));
		}).finally(() => this.#calls.delete(call)) as Promise<Record<string, Json> | null>;
	}

	#answerAsk(documentId: string, values: Record<string, Json> | null, note?: string) {
		const ask = this.#asks.get(documentId);
		if (!ask) return;
		this.#asks.delete(documentId);
		this.thread.update<FormItem>(ask.itemId, () => ({ values }));
		const revision = (this.surfaces.snapshotOf(documentId)?.revision ?? 1) + 1;
		this.surfaces.host.applyDocument(answeredDocument(documentId, revision, ask.spec, values, this.s, note));
		ask.resolve(values);
	}

	#deviceAction(request: DeviceRequest, call: string): Promise<ToolResult> {
		const item = this.thread.push({ kind: 'device', request });
		return new Promise<ToolResult>((resolve) => {
			this.#devices.set(item.id, { request, resolve });
			this.#calls.set(call, () => this.#finishDevice(item.id, this.s.cancelledByAgent, textResult('Cancelled.', true)));
		}).finally(() => this.#calls.delete(call));
	}

	async answerDevice(itemId: number, response: DeviceResponse) {
		const pending = this.#devices.get(itemId);
		if (!pending) return;
		let done: { outcome: string; result: ToolResult };
		try {
			const { deviceResult } = await import('./device-result.ts');
			const uploadFile = async (file: File) => {
				if (!this.#conn || file.size > MAX_BINARY_BYTES) return null;
				try {
					const base64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
					return (await this.#conn.request('_webacp/file/upload', {
						name: file.name,
						mime: inferAttachmentMime(file.name, file.type),
						base64,
					})) as { path: string; mime: string; size: number };
				} catch {
					return null;
				}
			};
			done = await deviceResult(pending.request, response, { env: this.env, s: this.s, uploadFile });
		} catch (error) {
			done = { outcome: `${this.s.declined}: ${clip(message(error), 120)}`, result: textResult(`It did not work: ${message(error)}`, true) };
		}
		this.#finishDevice(itemId, done.outcome, done.result);
	}

	#finishDevice(itemId: number, outcome: string, result: ToolResult) {
		const pending = this.#devices.get(itemId);
		if (!pending) return;
		this.#devices.delete(itemId);
		this.thread.update<DeviceItem>(itemId, () => ({ outcome }));
		pending.resolve(result);
	}

	/** Reads of a file in parts under way: item id → stop it (./file-open.ts). */
	#transfers = new Map<number, () => void>();
	/** `blob:` URLs of files opened here, revoked when the conversation ends. */
	#urls = new Set<string>();

	/** Open a file the agent named (§3.12; ./file-open.ts, a chunk). */
	openFile(path: string) {
		const conn = this.#conn;
		if (!conn || this.status.peek() !== 'online') {
			this.notice(this.s.fileOffline, 'info');
			this.opened.set(this.opened.peek() + 1);
			return;
		}
		const host = { s: this.s, env: this.env, thread: this.thread, notice: (text: string, tone: 'info' | 'error') => this.notice(text, tone), version: this.hub.info.peek()?.version, transfers: this.#transfers, urls: this.#urls };
		import('./file-open.ts').then((m) => m.openFile(host, (method, params) => conn.request(method, params), path)).catch((error) => this.notice(message(error), 'error')).finally(() => this.opened.set(this.opened.peek() + 1));
	}

	/** Extract Markdown / spreadsheet tables / slides from a PDF or Office document (`_webacp/file/extract`). */
	extractDocument(params: { path?: string; base64?: string; name?: string; pages?: string; sheet?: string; rows?: string; maxChars?: number }): Promise<ExtractedDoc> {
		const conn = this.#conn;
		if (!conn || this.status.peek() !== 'online') return Promise.reject(new Error(this.s.fileOffline));
		return conn.request('_webacp/file/extract', params) as Promise<ExtractedDoc>;
	}

	/** Call a zero-dependency Bun TypeScript endpoint in this app's `api/` folder (`_webacp/api`). */
	callAppApi(req: { path: string; method?: string; query?: Record<string, string>; headers?: Record<string, string>; body?: unknown }): Promise<{ status: number; ok: boolean; headers: Record<string, string>; body: unknown }> {
		const conn = this.#conn;
		if (!conn || this.status.peek() !== 'online') return Promise.reject(new Error(this.s.fileOffline));
		return conn.request('_webacp/api', req) as Promise<{ status: number; ok: boolean; headers: Record<string, string>; body: unknown }>;
	}

	cancelTransfer(itemId: number) {
		this.#transfers.get(itemId)?.();
	}

	#dropFiles() {
		for (const stop of this.#transfers.values()) stop();
		releaseAudio(this.thread.list);
		for (const url of this.#urls) URL.revokeObjectURL(url);
		this.#urls.clear();
	}

	// ---- Showing a device record -----------------------------------------------------------------
	/** Show a conversation from the device's record (another browser, another
	 * computer: this browser kept no copy, §3.11). Waits for the connection (a click
	 * right after the page loads comes before it is up). 'missing': the device cannot
	 * read it (the agent's replay is the only way left); 'failed': not now (said). */
	async #showRecord(sessionIds: string[], generation: number): Promise<'shown' | 'missing' | 'failed'> {
		const records: unknown[][] = [];
		this.loading.set({ from: 'computer', read: 0 });
		void readRecords().catch(() => {}); // on its way while the record is read
		try {
			// The relay says the computer is away: say so now (it is read when it is back).
			if (this.status.peek() === 'offline') throw new Error(this.s.deviceOffline);
			await this.waitOnline();
			if (generation !== this.#generation) return 'shown';
			const conn = this.#online();
			for (const sessionId of sessionIds) {
				records.push(await this.#readRecord(conn, sessionId, Infinity, generation));
				if (generation !== this.#generation) return 'shown';
			}
		} catch (error) {
			if (generation !== this.#generation) return 'shown';
			if (error instanceof RpcError) return 'missing';
			const offline = this.status.peek() !== 'online';
			this.loading.set({ from: 'computer', read: this.loading.peek()?.read ?? 0, failed: offline ? 'offline' : 'error', error: message(error) });
			return 'failed';
		}
		const steps = await this.#steps(records);
		if (generation !== this.#generation) return 'shown';
		this.#rebuild(steps);
		this.loading.set(null);
		return 'shown';
	}

	async #steps(records: unknown[][], live = false, running = false) {
		const { recordSteps } = await readRecords();
		// Documents survive a continuation, tool IDs belong to just one session.
		const known = new Map<string, JsonObject>();
		const options = { s: this.s, names: ownNames, now: this.env.now() };
		let tools = 0;
		const read = (entries: unknown[], i: number) => {
			if (i + 1 < records.length) return recordSteps(entries, { ...options, staleAfter: -Infinity }, known);
			const steps = recordSteps(entries, { ...options, live, ...(running ? { staleAfter: Infinity } : {}) }, known);
			for (const step of steps) if (step.op === 'push' && step.item.kind === 'tool') tools++;
			return steps;
		};
		const steps = records.length === 1 ? read(records[0]!, 0) : records.flatMap(read);
		return { steps, tools };
	}

	/** What the person had entered in a block when they used it: its state then, on
	 * top of the block now (only where the block still has that value; same revision). */
	#restoreState(documentId: string, state: JsonObject) {
		if (documentId.startsWith(ASK_PREFIX)) return;
		const snap = this.surfaces.snapshotOf(documentId);
		if (!snap || !isPlainObject(snap.document) || !isPlainObject(snap.state)) return;
		const merged = mergeExisting(snap.state as JsonObject, state);
		if (merged === snap.state) return;
		const result = this.surfaces.host.applyDocument({ ...snap.document, state: merged });
		if (!result.ok) this.surfaces.host.applyDocument(snap.document);
	}

	// ---- History ------------------------------------------------------------------------------------
	/** The list entry for this conversation: made on its first message, moved to the top on every one. */
	#remember(text: string) {
		const sessionId = this.sessionId.peek();
		if (!sessionId) return;
		let history = this.hub.history.peek();
		let title = text;
		const extra: HistoryEntry[] = [];
		if (this.continued && !history.some((h) => h.sessionId === sessionId)) {
			const before = history.find((h) => h.sessionId === this.continued);
			if (before) {
				title = before.title;
				extra.push({
					...before,
					sessionId,
					agent: this.agentId.peek(),
					agentName: this.agentName.peek(),
					record: recordFile(sessionId),
					segments: [...(before.segments ?? [before.sessionId]), sessionId],
				});
				history = [...extra, ...history];
			}
		}
		this.continued = '';
		const now = this.env.now();
		const existing = history.find((h) => h.sessionId === sessionId);
		const entry: HistoryEntry = existing
			? { ...existing, updated: now }
			: {
					sessionId,
					agent: this.agentId.peek(),
					agentName: this.agentName.peek(),
					cwd: this.cwd.peek(),
					title: titleFrom(title),
					updated: now,
					titleAt: now,
					// The device records sessions in the app's folder under this name.
					...(this.inAppFolder.peek() ? { record: recordFile(sessionId) } : {}),
				};
		this.hub.commitHistory([entry]);
	}
}

/** `list` without the items `ids`; a reply (or thought) the agent went on streaming after them,
 * split in two by their bubble, is one item again (the first keeps its identity). */
function rejoin(list: readonly Item[], ids: readonly number[]): Item[] {
	const out: Item[] = [];
	let cut = false;
	for (const item of list) {
		if (ids.includes(item.id)) {
			cut = true;
			continue;
		}
		const prev = out.at(-1);
		if (cut && prev && prev.kind === item.kind && (item.kind === 'agent' || item.kind === 'thought')) {
			const joined = { ...prev, text: (prev as { text: string }).text + (item as { text: string }).text } as Item;
			if (joined.kind === 'thought' && item.kind === 'thought') joined.ended = item.ended;
			out[out.length - 1] = joined;
		} else out.push(item);
		cut = false;
	}
	return out;
}

/** The answer to a prompt taken out of the device's queue: it never ran (§3.13). */
function removedFromQueue(result: unknown): boolean {
	return isObject(result) && result.stopReason === 'cancelled' && isObject(result._meta) && isObject(result._meta.webacp) && result._meta.webacp.removed === true;
}

/** Records never hold these: kept from this browser's copy where they were when a record is drawn again. */
const LOCAL_ONLY: ReadonlySet<string> = new Set(['permission', 'device', 'update', 'file', 'transfer', 'notice']);

/** `next` (from a record) with the objects of `old` wherever an item is the same (outline), and
 * `old`'s local-only items kept in place: the thread changes only where it differs. */
function mergeKept(old: readonly Item[], next: Item[]): Item[] {
	const key = (i: Item) => JSON.stringify(i.kind === 'tool' ? { ...i, id: undefined } : outline([i]));
	const keys = old.map(key);
	const out: Item[] = [];
	let j = 0;
	for (const item of next) {
		const k = key(item);
		let found = -1;
		for (let t = j; t < Math.min(old.length, j + 12); t++) {
			if (keys[t] === k) {
				found = t;
				break;
			}
		}
		if (found < 0) {
			out.push(item);
			continue;
		}
		for (let t = j; t < found; t++) if (LOCAL_ONLY.has(old[t]!.kind)) out.push(old[t]!);
		out.push(old[found]!);
		j = found + 1;
	}
	for (let t = j; t < old.length; t++) if (LOCAL_ONLY.has(old[t]!.kind)) out.push(old[t]!);
	return out;
}

/** A queued prompt's words for the queue row (the device sends a preview: no picture or sound bytes). */
function promptPreview(prompt: unknown, s: ChatStrings): string {
	for (const part of readPrompt(prompt)) {
		if (part.kind === 'action') return part.event.label ?? part.event.name;
		if (part.text) return clip(part.text, 300);
		if (part.voice) return s.voiceMessage;
		if (part.attachments.length) return part.attachments.map((a) => a.name).join(', ');
	}
	return '';
}

function heldText(items: Item[], s: ChatStrings): string {
	for (const i of items) {
		if (i.kind === 'action') return i.label ?? i.name;
		if (i.kind === 'user') return i.text || (i.audio ? s.voiceMessage : (i.attachments ?? []).map((a) => a.name).join(', '));
	}
	return '';
}

function readText(env: ChatEnv, key: string): string | null {
	try {
		return env.prefs.getItem(key);
	} catch {
		return null;
	}
}

function defaultBlock(): HTMLElement {
	if (typeof document === 'undefined') {
		if (!warnedSurfaces) console.warn('[chat] no DOM: give HubOptions.mountUi or env.createSurfaces');
		warnedSurfaces = true;
		return {} as HTMLElement;
	}
	const el = document.createElement('div');
	el.className = 'chat-ui';
	return el;
}

function releaseAudio(items: readonly Item[] = []) {
	for (const item of items) if (item.kind === 'user' && item.audio?.url) URL.revokeObjectURL(item.audio.url);
}

function blobUrl(data: string, mime: string): string | null {
	try {
		if (typeof URL.createObjectURL !== 'function') return null;
		return URL.createObjectURL(new Blob([unbase64(data)], { type: mime }));
	} catch {
		return null;
	}
}

function safeJson(v: unknown): string | undefined {
	try {
		return JSON.stringify(v, null, 2);
	} catch {
		return undefined;
	}
}

function summarize(args: unknown) {
	const text = safeJson(args ?? {}) ?? '';
	return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** `incoming` over `current` where `current` has the key (recursively), else `current` as is. */
function mergeExisting(current: JsonObject, incoming: JsonObject, depth = 0): JsonObject {
	let out = current;
	for (const [key, value] of Object.entries(incoming)) {
		if (key.startsWith('$') || !Object.hasOwn(current, key)) continue;
		const now = current[key];
		const next = depth < 20 && isPlainObject(now) && isPlainObject(value) ? mergeExisting(now as JsonObject, value as JsonObject, depth + 1) : (value as Json);
		if (next === now) continue;
		if (out === current) out = { ...current };
		out[key] = next;
	}
	return out;
}

/** A prompt block the page adds: marked as the app's context (§3.4). */
/** What one turn may carry (characters of its JSON), under MAX_MESSAGE with room for the rest of the prompt. */
export const PROMPT_BUDGET = Math.floor(MAX_MESSAGE * 0.8);

/** About how much a waiting message adds to a prompt (characters). */
function queuedSize(q: Queued): number {
	let size = q.text.length + (q.recording?.data.length ?? 0);
	for (const a of q.attachments) size += (a.dataUrl?.length ?? 0) + (a.text?.length ?? 0);
	return size;
}

function contextBlock(text: string) {
	return { type: 'text', text, _meta: { webacp: { context: true } } };
}

function jsonSize(value: unknown): number {
	if (value === undefined || value === null) return 0;
	try {
		return JSON.stringify(value)?.length ?? 0;
	} catch {
		return 0;
	}
}

function guideTopicsSafe(hide?: ReadonlySet<string>) {
	try {
		return guideTopics(hide);
	} catch {
		return [];
	}
}

/** ↑ / ↓ through earlier prompts; the unsent draft comes back at the end. */
export function promptRecall(prompts: () => string[]): PromptRecall {
	let index = -1;
	let saved = '';
	return {
		get index() {
			return index;
		},
		step(direction, draft) {
			const list = prompts();
			if (!list.length) return null;
			if (index === -1 && direction > 0) return null;
			let next = index === -1 ? list.length - 1 : index + direction;
			if (next < 0) return null;
			if (next >= list.length) next = -1;
			if (index === -1) saved = draft;
			index = next;
			return next === -1 ? saved : list[next]!;
		},
		escape() {
			if (index === -1) return null;
			index = -1;
			return saved;
		},
		reset() {
			index = -1;
			saved = '';
		},
	};
}

/** 16-bit mono PCM pieces (in order; gaps skipped) as one WAV file. */
function pcmWav(pieces: (Uint8Array | undefined)[], rate: number): Uint8Array {
	const size = pieces.reduce((n, p) => n + (p ? p.length - (p.length % 2) : 0), 0);
	const out = new Uint8Array(44 + size);
	const v = new DataView(out.buffer);
	const ascii = (at: number, text: string) => [...text].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
	ascii(0, 'RIFF');
	v.setUint32(4, 36 + size, true);
	ascii(8, 'WAVEfmt ');
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, rate, true);
	v.setUint32(28, rate * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	ascii(36, 'data');
	v.setUint32(40, size, true);
	let at = 44;
	for (const p of pieces) {
		if (!p) continue;
		const n = p.length - (p.length % 2);
		out.set(p.subarray(0, n), at);
		at += n;
	}
	return out;
}
