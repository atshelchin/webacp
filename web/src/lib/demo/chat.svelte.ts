// The demo's state: pairing, the connection to the device, the current
// session and its transcript, history and the page tools. Components read
// it and call its methods; all protocol traffic goes through `WebAcp`
// (../webacp.ts), as docs/PROTOCOL.md describes.

import { WebAcp, REFUSED, type DeviceStatus } from '../webacp.ts';
import { RpcError } from '../../../../clients/ts/rpc.ts';
import { browserLabel, upgradeLink as upgradeUrl, type WebAcpAccount as AccountState } from '../../../../clients/ts/accounts.ts';
import { checkCode } from '../../../../clients/ts/keys.ts';
import { connectUrl, newPairing } from '../../../../clients/ts/pairing.ts';
import { installCommands } from '../../../../clients/ts/install.ts';
import { accountDevices, forgetAccount, loadAccount, revokeAtRelay, saveAccount, signIn, SignInExpired, usable, type Account } from '../account.ts';
import { COACH_SETUP, SETUP_VERSION } from './coach.ts';
import { answered, goalOf, isOpen, proposalOf, sortProposals, type Goal, type Proposal } from './loop.ts';
import { forgetPairing, loadPairing, pairingStatus, presence, savePairing, startPairing, type Device, type Pairing } from '../pairing.ts';
import { Notes } from './notes.svelte.ts';
import { INSTRUCTIONS, TOOLS, type DeviceAction, type FormSpec, type Host, type ToolResult } from './tools.ts';
import { dataOf, type Attachment } from './files.ts';
import { DeviceVoice, Sentences, Speaker, type Recording } from './voice.ts';
import { dropTranscript, loadTranscript, saveTranscript } from './transcripts.ts';
import { HistorySync, type SyncState } from './history-sync.ts';
import { ask as askNotification, show as showNote } from './notifications.ts';
import { placedIn } from './blocks.ts';
import { connectionReader, fileLink, kindOf } from '../files/link.ts';
import { withoutLine } from './markdown.ts';

export type AgentInfo = { id: string; name: string; available: boolean; deniedModes: string[]; /** The launch command (may be npx or a path): fallback copy for install hints. */ command?: string };
export type Parked = { run: number; agent: string; sessions: string[]; parkedSeconds: number };
/** The computer getting speech: bytes so far and in all, and for which languages. */
export type SpeechInstall = { done: number; total: number; lang: string };

/** `_webacp/speech/info` (webacp PROTOCOL.md §3.8). */
export type SpeechInfo = {
	installed: string[];
	default: string | null;
	computer: string;
	computerLanguages?: string[];
	languages: Record<string, { name: string; installed: boolean; download: number; voice: string; recognizer: string; voices: { id: string; name: string; gender?: string; model: string }[] }>;
};

export type DeviceInfo = {
	device: string;
	name: string;
	version: string;
	agents: AgentInfo[];
	roots: string[];
	parked: Parked[];
	/** The computer's speech: since 0.10 (DESIGN.md §18) `engine` "webacp-speech" and the languages installed. */
	speech?: { engine: string | null; languages?: string[] };
	/** Since 0.1.2: pages may not add shared folders. */
	lockRoots?: boolean;
	/** Since 0.2.0: this page's own folder on the computer, once made
	 * (`_webacp/workspace`); null before. Absent: the device has none. */
	workspace?: string | null;
};
/** A conversation the device recorded in the app's folder (`_webacp/conversations`). */
type Recorded = { sessionId: string; agent?: string; cwd?: string; title: string; started: number; updated: number; file: string; segments?: { sessionId: string; agent?: string; file?: string }[] };
/** Text blocks the page adds to a prompt, not written by the person. */
const PAGE_NOTE = /^\((Voice conversation:|This continues an earlier conversation)/;
/** The device version this page knows (a device updates itself from 0.1.2 on). */
const LATEST = '0.3.6';
/** Since when a device can update itself when a page asks (`_webacp/update`). */
const SELF_UPDATE = '0.1.2';
/** Computers this page has sent its coaching to (`_webacp/workspace/setup`). */
const coached = new Set<string>();

export const atLeast = (version: string | undefined, min: string) => {
	const parts = (v: string) => v.split('.').map((n) => parseInt(n, 10) || 0);
	const [a, b] = [parts(version ?? '0'), parts(min)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return true;
};
export type FolderList = { path: string | null; parent: string | null; folders: { name: string; path: string }[]; truncated?: boolean; home?: string };
/** A message written while the agent was busy, sent when its turn ends. */
export type Queued = { id: number; text: string; attachments: Attachment[]; recording?: Recording; heard?: string };
export type Mode = { id: string; name: string; description?: string };
export type PermissionOption = { optionId: string; name: string; kind: string };
export type PlanEntry = { content: string; status: string; priority?: string };
/** A select from the agent's session config options (model, effort, …). */
export type ConfigChoice = { id: string; name: string; category?: string; currentValue: string; options: { value: string; name: string; description?: string }[] };
/** The config option categories shown as composer chips (the mode has its own). */
const CHIP_CATEGORIES = ['model', 'thought_level'];

export type Item =
	| { kind: 'user'; id: number; text: string; attachments?: { name: string; kind: Attachment['kind']; src?: string; pasted?: string }[]; audio?: { url: string; seconds: number; data?: string; mime?: string }; segments?: { start: number; end: number; speaker: number; text: string; main: boolean }[] }
	/** `lang`: the language it was read aloud in by itself (a voice reply), for reading it again the same way. */
	| { kind: 'agent'; id: number; text: string; lang?: string }
	| { kind: 'thought'; id: number; text: string; started: number; ended?: number }
	| { kind: 'tool'; id: number; callId: string; title: string; status: string; toolKind?: string; content: any[]; rawInput?: unknown }
	| { kind: 'permission'; id: number; rpcId: number | string; callId?: string; title: string; options: PermissionOption[]; answer?: string }
	| { kind: 'plan'; id: number; entries: PlanEntry[] }
	| { kind: 'notice'; id: number; text: string; tone: 'info' | 'error' }
	| { kind: 'form'; id: number; rpcId?: number | string; spec: FormSpec; values?: Record<string, unknown> | null }
	| { kind: 'widget'; id: number; title: string; html: string; figure?: string }
	| { kind: 'graph'; id: number; spec: import('./GraphCard.svelte').GraphSpec; figure?: string }
	| { kind: 'chart'; id: number; spec: import('./ChartCard.svelte').ChartSpec; figure?: string }
	| { kind: 'device'; id: number; rpcId?: number | string; request: DeviceAction; outcome?: string }
	| { kind: 'image'; id: number; src: string; from: 'agent' | 'user' }
	/** A text file the agent named, opened by the person: shown as a card. */
	| { kind: 'file'; id: number; name: string; mime: string; size: number; text: string; link?: string }
	/** Any other file the agent named (audio, video, a PDF, a large file): the file viewer (/f/) in the conversation. */
	| { kind: 'viewer'; id: number; link: string; name: string; mime: string; size: number }
	/** A device too old to update itself: the one command that updates it. */
	| { kind: 'update'; id: number; device: string; version: string; why: string };

/** `record`: the file the device keeps this conversation in, in the app's
 * folder (its sessions only). */
export type { Goal, Proposal } from './loop.ts';
export type HistoryEntry = {
	sessionId: string;
	agent: string;
	agentName: string;
	cwd: string;
	title: string;
	updated: number;
	record?: string;
	segments?: string[];
	/** Who set the title: absent = the first prompt / device record; `agent` =
	 * the set_conversation_title tool; `user` = the person renamed it, and no
	 * automatic source may overwrite it. */
	titleBy?: 'agent' | 'user';
	/** When the title was set (ms); only orders titles of the same `titleBy`. */
	titleAt?: number;
};
type Restored = { sessionId: string; agent: string; cwd: string; record?: string };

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
function resolveHistoryEntry(a: HistoryEntry, b: HistoryEntry): HistoryEntry {
	const newer = b.updated > a.updated || (b.updated === a.updated && JSON.stringify(b) > JSON.stringify(a)) ? b : a;
	const titled = laterTitle(a, b);
	return { ...newer, title: titled.title, titleBy: titled.titleBy, titleAt: titled.titleAt };
}
const isUserTitle = (e: HistoryEntry) => e.titleBy === 'user';

const PUBLIC_RELAY = 'wss://relay.webacp.dev';
const APP_NAME = 'webacp demo';


let nextItemId = 1;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/** A browser a computer let in through the wallet sign-in (`_webacp/account`). */
export interface Grant {
	key: string;
	origin: string;
	label: string;
	issued: number;
	expires: number;
	firstUsed: number;
	lastUsed: number;
	this: boolean;
}
/** A conversation title without the notes webacp and the page put around what was said (records of older webacp
 * kept them): "(Voice conversation: …)", "[Voice message, transcribed on this computer] …". */
export function said(title: string): string {
	const t = title.trim();
	if (/^\[The person sent a voice message/.test(t)) return 'Voice message';
	const words = t.replace(/^\[Voice message, transcribed on this computer\]\s*/, '').replace(/^\([^)]*\)\s*/, '');
	return words.trim() || (t.startsWith('(') ? 'Voice conversation' : t);
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Chat implements Host {
	// ---- Shared by the page's conversations (`Shared`) ----------------------
	get relay(): string { return this.s.relay; }
	set relay(value: string) { this.s.relay = value; }
	get pairing(): Pairing | null { return this.s.pairing; }
	set pairing(value: Pairing | null) { this.s.pairing = value; }
	get online(): Record<string, boolean | undefined> { return this.s.online; }
	set online(value: Record<string, boolean | undefined>) { this.s.online = value; }
	get pairState(): 'idle' | 'starting' | 'waiting' | 'ended' { return this.s.pairState; }
	set pairState(value: 'idle' | 'starting' | 'waiting' | 'ended') { this.s.pairState = value; }
	get pairCode(): string { return this.s.pairCode; }
	set pairCode(value: string) { this.s.pairCode = value; }
	get pairNote(): string { return this.s.pairNote; }
	get account(): Account | null { return this.s.account; }
	set account(value: Account | null) { this.s.account = value; }
	get accountState(): AccountState | null { return this.s.accountState; }
	set accountState(value: AccountState | null) { this.s.accountState = value; }
	get accountNote(): string { return this.s.accountNote; }
	set accountNote(value: string) { this.s.accountNote = value; }
	/** Where to become a member, when the free week is over (else empty). */
	get upgrade(): string { return this.s.upgrade; }
	set upgrade(value: string) { this.s.upgrade = value; }
	get signingIn(): boolean { return this.s.signingIn; }
	set signingIn(value: boolean) { this.s.signingIn = value; }
	set pairNote(value: string) { this.s.pairNote = value; }
	get adding(): boolean { return this.s.adding; }
	set adding(value: boolean) { this.s.adding = value; }
	get checkNotice(): string { return this.s.checkNotice; }
	set checkNotice(value: string) { this.s.checkNotice = value; }
	get joining(): boolean { return this.s.joining; }
	set joining(value: boolean) { this.s.joining = value; }
	get info(): DeviceInfo | null { return this.s.info; }
	set info(value: DeviceInfo | null) { this.s.info = value; }
	/** The computer getting speech, by language. */
	get speechInstalls() { return this.s.speechInstalls; }
	set speechInstalls(value: Record<string, SpeechInstall>) { this.s.speechInstalls = value; }
	get offerResume(): boolean { return this.s.offerResume; }
	set offerResume(value: boolean) { this.s.offerResume = value; }
	get history(): HistoryEntry[] { return this.s.history; }
	set history(value: HistoryEntry[]) { this.s.history = value; }
	get goals(): Goal[] { return this.s.goals; }
	set goals(value: Goal[]) { this.s.goals = value; }
	get proposals(): Proposal[] { return this.s.proposals; }
	set proposals(value: Proposal[]) { this.s.proposals = value; }
	get toolLog(): { name: string; detail: string; at: string }[] { return this.s.toolLog; }
	set toolLog(value: { name: string; detail: string; at: string }[]) { this.s.toolLog = value; }
	get toasts(): { id: number; text: string }[] { return this.s.toasts; }
	set toasts(value: { id: number; text: string }[]) { this.s.toasts = value; }
	get prompts(): string[] { return this.s.prompts; }
	set prompts(value: string[]) { this.s.prompts = value; }
	get recentFolders(): string[] { return this.s.recentFolders; }
	set recentFolders(value: string[]) { this.s.recentFolders = value; }
	get voiceMode(): boolean { return this.s.voiceMode; }
	set voiceMode(value: boolean) { this.s.voiceMode = value; }
	get speakingId(): number { return this.s.speakingId; }
	set speakingId(value: number) { this.s.speakingId = value; }
	get speaking(): boolean { return this.s.speaking; }
	set speaking(value: boolean) { this.s.speaking = value; }
	get updating(): boolean { return this.s.updating; }
	set updating(value: boolean) { this.s.updating = value; }
	get enabled(): Record<string, boolean> { return this.s.enabled; }
	set enabled(value: Record<string, boolean>) { this.s.enabled = value; }
	get notes() { return this.s.notes; }
	get speaker() { return this.s.speaker; }
	get #pairRun() { return this.s.pairRun; }
	set #pairRun(value: number) { this.s.pairRun = value; }
	get #choices() { return this.s.choices; }
	get #updateTried() { return this.s.updateTried; }
	get #restoreTried() { return this.s.restoreTried; }
	set #restoreTried(value: boolean) { this.s.restoreTried = value; }

	// ---- Connection (this conversation's own) --------------------------------
	status = $state<DeviceStatus>('closed');
	encrypted = $state(false);
	#conn: WebAcp | null = null;

	// ---- Agent and session ------------------------------------------------
	agentId = $state(localStorage.getItem('webacp.agent') ?? '');
	cwd = $state('');
	phase = $state<'idle' | 'starting' | 'ready'>('idle');
	sessionId = $state('');
	agentName = $state('');
	modes = $state<{ current: string; available: Mode[] } | null>(null);
	/** The session's model / effort selects; before a session, the ones seen
	 * last time for this agent, with the person's choices. */
	configOptions = $state<ConfigChoice[]>([]);
	/** What the agent takes in a prompt (`promptCapabilities`). */
	promptCaps = $state<{ image?: boolean; audio?: boolean; embeddedContext?: boolean }>({});
	items = $state<Item[]>([]);
	busy = $state(false);
	/** Messages waiting for the agent to finish its turn. */
	queued = $state<Queued[]>([]);
	/** The agent and its session are being made ready before the person
	 * writes (`prepare`): nothing to show for it. */
	warming = $state(false);
	#sentences = new Sentences();
	/** Characters already spoken in this reply (a voice conversation reads the
	 * gist, about half a minute; the rest is in the chat). */
	#spokenChars = 0;
	/** This turn answers a voice message: its reply is read aloud as it streams. */
	#voiceTurn = false;
	/** The language of the last voice message, as the computer heard it ('' when it did not say). */
	#heardLang = '';
	/** The computer's voice for this conversation's connection (when it has speech). */
	#voice: DeviceVoice | null = null;
	/** The reply being read by the computer: its item and how much of it was sent. */
	#streamed = { id: 0, sent: 0, done: false };
	/** The request a page tool is running for (cards keep it, to be cancelled). */
	#call: number | string | undefined;

	/** The page's conversations, and what they share. */
	readonly hub: Hub;
	readonly s: Shared;
	#stopEffects: () => void;
	/** When the person last looked at or wrote in this conversation. */
	usedAt = Date.now();

	constructor(hub: Hub) {
		this.hub = hub;
		this.s = hub.s;
		this.#watchNetwork();
		// Keep the conversation in this browser as it changes (a reload brings it back).
		this.#stopEffects = $effect.root(() => {
			$effect(() => {
				const last = this.items.at(-1) as any;
				void [this.items.length, last?.text?.length, last?.status, last?.answer, last?.values, last?.outcome];
				this.#scheduleSave();
			});
			// The address bar names the conversation on screen, so a copied link
			// opens it. Replaced, not pushed: the back button stays the person's.
			$effect(() => {
				if (this.hub.current !== this) return;
				const id = this.conversation;
				const hash = id ? `#c=${encodeURIComponent(id)}` : '';
				if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
			});
			// A conversation waiting for the person while they are elsewhere: a
			// system notification, after a short grace (clicking the address bar
			// or Alt-Tabbing should not ring).
			$effect(() => {
				const item = this.waitingItem;
				const on = this.s.notifyOn;
				const away = this.hub.current !== this || !this.s.visible || !this.s.focused;
				if (!item || !on || !away) {
					this.#closeNote();
					return;
				}
				if (this.#noteItem === item.id) return;
				const id = item.id;
				const timer = setTimeout(() => {
					if (this.waitingItem?.id === id && this.s.notifyOn && (this.hub.current !== this || !this.s.visible || !this.s.focused)) this.#showNote(item);
				}, 1200);
				return () => clearTimeout(timer);
			});
		});
	}

	// ---- Keeping conversations ----------------------------------------------
	#saveTimer: ReturnType<typeof setTimeout> | undefined;
	/** A conversation shown after a reload whose agent has ended: the next
	 * message reopens it (`session/load`) with the replay hidden. */
	#restored = $state<Restored | null>(null);
	/** The recorded session the next one goes on from: the device hands the
	 * new agent the whole conversation so far (`_meta.webacp.continues`). */
	#continues = '';
	/** A conversation named in the address (`#c=…`), opened once the device's
	 * list is here. */
	#openTarget = '';
	/** The notification shown for a waiting card, and that card's item id. */
	#note: Notification | null = null;
	#noteItem = 0;

	/** The conversation on screen (its agent may not be running yet). */
	get conversation(): string {
		return this.sessionId || this.#restored?.sessionId || '';
	}

	// ---- One agent change at a time ----------------------------------------------
	// Starting, reopening, resuming and stopping the channel's agent run one
	// after another (a channel holds one agent; two starts at once is
	// "This channel already runs an agent").
	#lifecycle: Promise<unknown> = Promise.resolve();
	/** Bumped by every switch of conversation: older switches give up. */
	#generation = 0;

	#exclusive<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#lifecycle.then(work, work);
		this.#lifecycle = run.catch(() => {});
		return run;
	}

	/** Free the channel: end its agent (not kept for a resume). */
	async #stopAgent() {
		if (this.status !== 'online' || !this.#conn) return;
		try {
			await this.#conn.request('_webacp/stop');
		} catch (error) {
			// A device without `_webacp/stop`: a fresh channel, keeping the view.
			if (error instanceof RpcError && error.code === -32601) await this.connect(true);
		}
	}
	/** During `session/load`: hide the replay (the page has the transcript),
	 * or show it and rebuild the figures from the tool calls. */
	#replay: 'hide' | 'show' | null = null;
	/** Throttle the "agent limit" notice: every tab tries to prepare. */
	#limitNoticeAt = 0;

	#scheduleSave() {
		clearTimeout(this.#saveTimer);
		this.#saveTimer = setTimeout(() => this.#save(), 600);
	}

	#save() {
		const device = this.device?.id;
		if (!device || !this.sessionId || !this.items.length || this.#replay) return;
		saveTranscript(device, this.sessionId, { items: $state.snapshot(this.items) as unknown[], figures: this.#figures, saved: Date.now() });
		const current = { sessionId: this.sessionId, agent: this.agentId, cwd: this.cwd, record: this.history.find((h) => h.sessionId === this.sessionId)?.record };
		// This tab's pointer, restored on refresh; the global key is only a
		// fallback for a brand-new tab that has no pointer of its own.
		sessionStorage.setItem(`webacp.current.${device}`, JSON.stringify(current));
		localStorage.setItem(`webacp.last.${device}`, JSON.stringify(current));
	}

	/** A kept transcript, with what can no longer be answered closed. */
	async #transcript(sessionId: string): Promise<{ items: Item[]; figures: number } | null> {
		const device = this.device?.id;
		const kept = device ? await loadTranscript(device, sessionId) : undefined;
		if (!kept?.items?.length) return null;
		const items = (kept.items as any[]).map((item) => {
			const copy = { ...item, id: nextItemId++ };
			delete copy.rpcId;
			if (copy.kind === 'permission' && !copy.answer) copy.answer = 'No answer (the page was reloaded)';
			if (copy.kind === 'form' && copy.values === undefined) copy.values = null;
			if (copy.kind === 'device' && !copy.outcome) copy.outcome = 'expired';
			if (copy.kind === 'user' && copy.audio?.data) {
				const bytes = Uint8Array.from(atob(copy.audio.data), (c) => c.charCodeAt(0));
				copy.audio = { ...copy.audio, url: URL.createObjectURL(new Blob([bytes], { type: copy.audio.mime ?? 'audio/wav' })) };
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
	async #restoreLast(loaded: DeviceInfo) {
		if (this.#restoreTried || this.items.length || this.phase !== 'idle' || this.sessionId) return;
		this.#restoreTried = true;
		const device = this.device?.id ?? '';
		const pointer = `webacp.current.${device}`;
		const current = loadSessionJson<Restored | null>(pointer, null);
		const last = current?.sessionId ? current : loadJson<Restored | null>(`webacp.last.${device}`, null);
		if (!last?.sessionId) return;
		if (!current?.sessionId) sessionStorage.setItem(pointer, JSON.stringify(last));
		const kept = await this.#transcript(last.sessionId);
		if (!kept || this.items.length) return;
		this.items = kept.items;
		this.#figures = kept.figures;
		if (loaded.agents.some((a) => a.id === last.agent && a.available)) this.agentId = last.agent;
		if (last.cwd) this.cwd = last.cwd;
		this.agentName = loaded.agents.find((a) => a.id === last.agent)?.name ?? last.agent;
		this.offerResume = false;
		this.#restored = last;
	}

	/** Reopen a kept conversation whose agent ended, for the next message. */
	async #reopen(restored: Restored, replay: 'hide' | 'show' = 'hide'): Promise<boolean> {
		this.phase = 'starting';
		this.#replay = replay;
		try {
			await this.#waitOnline();
			const init = await this.#initialize(restored.agent);
			if (!init.agentCapabilities?.loadSession) throw new Error('cannot reopen sessions');
			const loaded = await this.#conn!.request('session/load', { sessionId: restored.sessionId, cwd: restored.cwd, mcpServers: [] });
			this.sessionId = restored.sessionId;
			this.modes = readModes(loaded);
			this.#takeOptions(loaded?.configOptions);
			this.phase = 'ready';
			return true;
		} catch {
			this.phase = 'idle';
			// A recorded conversation goes on in a new session that reads the record.
			if (!restored.record) this.notice(replay === 'show' ? 'This conversation could not be reopened on your computer.' : 'The earlier session could not be reopened: this message starts a new one.', 'info');
			return false;
		} finally {
			this.#replay = null;
			this.#scheduleSave();
		}
	}

	// ---- Folders ------------------------------------------------------------
	/** The subfolders of `path` (inside the shared folders), or the shared folders. */
	listFolders(path?: string | null): Promise<FolderList> {
		return this.#conn!.request('_webacp/folders', path ? { path } : {});
	}

	/** Folders anywhere on the computer, to pick one to share (0.1.4+).
	 * Without `path`: the places to start from (home, other disks). */
	browse(path?: string | null): Promise<{ path: string | null; parent: string | null; shared?: boolean; truncated?: boolean; folders: { name: string; path: string; shared: boolean; kind?: string }[] }> {
		return this.#conn!.request('_webacp/browse', path ? { path } : {});
	}

	async createFolder(parent: string, name: string): Promise<string> {
		const made = await this.#conn!.request('_webacp/folders/create', { parent, name });
		return made.path;
	}

	/** Share another folder of the computer (saved there). */
	async addRoot(path: string): Promise<string> {
		const result = await this.#conn!.request('_webacp/roots/add', { path });
		if (this.info) this.info.roots = result.roots;
		return result.added;
	}

	/** This page's own folder on the computer: where agents keep the app's
	 * data (docs/PROTOCOL.md §3.11). Made on first use. */
	async useAppFolder() {
		const made = await this.#conn!.request<{ path: string; created: boolean }>('_webacp/workspace');
		if (this.info) this.info.workspace = made.path;
		await this.useFolder(made.path);
		this.#loadRecorded();
	}

	/** Whether the device keeps app folders (0.2.0+). */
	get hasAppFolder(): boolean {
		return !!this.info && 'workspace' in this.info;
	}

	/** Whether the agent works in this page's own folder. */
	get inAppFolder(): boolean {
		return !!this.info?.workspace && this.cwd === this.info.workspace;
	}

	/** Work in `path`: a new conversation when one is going on elsewhere. */
	async useFolder(path: string) {
		if (path === this.cwd) return;
		localStorage.setItem(`webacp.cwd.${this.device?.id ?? ''}`, path);
		// A conversation going on keeps its folder: the new folder is a new one.
		if (this.items.length || this.#restored) {
			await this.hub.newChat({ cwd: path });
			return;
		}
		await this.#unprepare();
		this.cwd = path;
		this.prepare();
	}

	// ---- Made ready before the person writes ---------------------------------------
	/** Start the agent and open its session now, in the background, so the
	 * first message goes out at once (only for the conversation on screen,
	 * still empty). Failures stay quiet: sending tries again and says why. */
	/** Set while the hub opens a past conversation here: nothing to make ready. */
	opening = false;

	prepare() {
		if (this.opening || this.hub.current !== this || this.phase !== 'idle' || this.items.length || this.#restored) return;
		if (this.status !== 'online' || !this.agentId || !this.cwd || this.updating || !this.agent?.available) return;
		this.hub.makeRoom(this);
		this.warming = true;
		this.#exclusive(() => this.#startSession()).catch((error: unknown) => {
			this.warming = false;
			// The device's agent limit is global to the computer: another tab
			// may hold the last slot. Say so instead of failing quietly.
			if (Date.now() - this.#limitNoticeAt > 10_000) {
				this.#limitNoticeAt = Date.now();
				this.notice(message(error), 'info');
			}
		});
	}

	/** Undo \`prepare\` (the agent or the folder changed before anything was written). */
	async #unprepare() {
		this.warming = false;
		if (this.items.length || (this.phase === 'idle' && !this.sessionId)) return;
		await this.#exclusive(async () => {
			await this.#stopAgent();
			this.phase = 'idle';
			this.sessionId = '';
			this.modes = null;
		});
	}

	/** The kept conversation this one shows, before its agent is reopened. */
	get restoredSession(): string {
		return this.#restored?.sessionId ?? '';
	}

	/** Wait until this conversation's connection is up (or say why not). */
	waitOnline() {
		return this.#waitOnline();
	}

	/** Whether this conversation has an agent at work or kept for it. */
	get live(): boolean {
		return this.phase !== 'idle' || !!this.sessionId;
	}

	/** End this conversation's agent and its connection (it leaves the
	 * page's live conversations; its transcript stays kept). */
	async retire() {
		this.warming = false;
		try {
			if (this.live && this.status === 'online') await this.#conn?.request('_webacp/stop');
		} catch {
			// gone already
		}
		this.#conn?.close();
		this.#stopEffects();
		this.#closeNote();
	}

	/** Show a system notification for a waiting card (the page is elsewhere). */
	#showNote(item: Extract<Item, { kind: 'permission' }> | Extract<Item, { kind: 'form' }> | Extract<Item, { kind: 'device' }>) {
		const body =
			item.kind === 'permission'
				? item.title
				: item.kind === 'form'
					? (item.spec.title ?? 'A question waits for your answer')
					: item.request.action === 'camera'
						? 'Wants to use your camera'
						: item.request.action === 'files'
							? 'Asks you to choose files'
							: 'Wants to open a link';
		this.#closeNote();
		const note = showNote({ title: this.title, body, tag: `webacp:${this.conversation}`, onclick: () => { window.focus(); this.hub.reveal(this.conversation); note?.close(); } });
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

	/** Ask for notification permission (from a click in the sidebar) and turn
	 * on the "a conversation needs you" reminders. */
	async enableNotifications() {
		const p = await askNotification();
		if (p === 'granted') {
			this.s.notifyOn = true;
			localStorage.setItem('webacp.notify', 'on');
			this.toast('Notifications are on: you will hear about a conversation that needs you while you are elsewhere.');
		} else if (p === 'denied') {
			this.toast('Notifications are blocked in this browser. The list still shows a yellow dot when a conversation waits.');
		} else {
			this.toast('This browser cannot show notifications. The list shows a yellow dot instead.');
		}
	}

	#rememberFolder(path: string) {
		this.recentFolders = [path, ...this.recentFolders.filter((f) => f !== path)].slice(0, 8);
		localStorage.setItem('webacp.folders', JSON.stringify(this.recentFolders));
	}

	/** Whether the device saves voice messages for agents that do not take audio. */
	get takesVoice(): boolean {
		return !!this.promptCaps.audio || atLeast(this.info?.version, '0.1.1');
	}

	/** Bring the device up to `min` for `why`: it updates itself when it can
	 * (from 0.1.2 on); an older one gets a card with the command, once. */
	async ensureDevice(min: string, why: string): Promise<boolean> {
		const info = this.info;
		if (!info || atLeast(info.version, min)) return true;
		if (!atLeast(info.version, SELF_UPDATE)) {
			if (!this.items.some((i) => i.kind === 'update')) this.items.push({ kind: 'update', id: nextItemId++, device: info.name, version: info.version, why });
			return false;
		}
		return this.#selfUpdate(min);
	}

	/** `quiet`: a background attempt; a failure is only logged. */
	async #selfUpdate(min: string, quiet = false): Promise<boolean> {
		const before = this.info?.version;
		this.updating = true;
		try {
			const result = await this.#conn!.request('_webacp/update');
			if (!result.updated) return atLeast(before, min);
			// The device restarts into the new version; wait for it to come back.
			for (let i = 0; i < 240; i++) {
				await sleep(250);
				if (this.status === 'online' && this.info && this.info.version !== before) return atLeast(this.info.version, min);
			}
			return false;
		} catch (error) {
			if (quiet) console.info('webacp did not update:', message(error));
			else this.notice(`Could not update webacp on ${this.info?.name ?? 'your computer'}: ${message(error)}`, 'error');
			return false;
		} finally {
			this.updating = false;
		}
	}

	/** Speech on the computer (webacp DESIGN.md §18): 'ready' (it reads replies aloud and hears voice messages),
	 * 'installing', 'missing' (webacp 0.10 or later without it yet: it can get it) or 'none' (an older webacp). Nothing
	 * is ever downloaded into the browser: without the computer's speech, replies are read with the browser's own
	 * voice and voice messages go to the agent as recordings. */
	get computerSpeech(): 'ready' | 'installing' | 'missing' | 'none' {
		const speech = this.info?.speech;
		if (speech?.engine !== 'webacp-speech') return 'none';
		if (speech.languages?.length) return 'ready';
		return Object.keys(this.speechInstalls).length ? 'installing' : 'missing';
	}

	/** The computer's speech, when it has some: it then reads replies aloud and hears voice messages. */
	#device(): DeviceVoice | null {
		if (!this.#conn || this.status !== 'online' || !this.info?.speech?.languages?.length) return null;
		return (this.#voice ??= new DeviceVoice((method, params) => this.#conn!.request(method, params)));
	}

	/** What speech the computer has and can get (`_webacp/speech/info`). */
	speechInfo(): Promise<SpeechInfo> {
		return this.#conn!.request<SpeechInfo>('_webacp/speech/info');
	}

	/** About to hear a voice message: have the computer load its speech now (hearing it, then saying the reply), not
	 * when it arrives. */
	warmSpeech() {
		if (this.#device()) this.#conn?.request('_webacp/speech/warm', {}).catch(() => {});
	}

	/** Say a sample in `lang` with `voice` (from a tap in the voice settings). */
	previewVoice(lang: string, voice: string, text: string) {
		const device = this.#device();
		if (!device) return;
		this.speaker.stop();
		this.speaker.device = device;
		this.speaker.unlock();
		device.onchange = () => {};
		device.say(`preview-${Date.now()}`, text, true, { lang, voice }).catch((e) => this.notice(`Could not play the voice: ${message(e)}`, 'error'));
	}

	/** Have the computer get speech for `langs`, or its own languages (in the background; several at once; progress in
	 * `speechInstalls`). */
	async installSpeech(langs: string[] = []) {
		if (!this.#conn || this.computerSpeech === 'none') return;
		const keys = langs.length ? langs.filter((l) => !this.speechInstalls[l]) : ['*'];
		if (!keys.length || (keys[0] === '*' && Object.keys(this.speechInstalls).length)) return;
		this.speechInstalls = { ...this.speechInstalls, ...Object.fromEntries(keys.map((l) => [l, { done: 0, total: 0, lang: l }])) };
		this.#watchSpeech();
		const conn = this.#conn;
		try {
			await conn.request('_webacp/speech/install', { langs });
			this.info = await conn.request<DeviceInfo>('_webacp/info');
			this.notice(`Speech is ready on ${this.info?.name ?? 'your computer'}: it now reads replies aloud and hears voice messages.`, 'info');
		} catch (error) {
			this.notice(`Could not get speech on ${this.info?.name ?? 'your computer'}: ${message(error)}`, 'error');
		} finally {
			const rest = { ...this.speechInstalls };
			for (const l of keys) delete rest[l];
			this.speechInstalls = rest;
		}
	}

	/** Progress of the computer's installs (`{lang: "en,zh", done, total}` each), by language. */
	#installsFrom(list: SpeechInstall[]) {
		const out: Record<string, SpeechInstall> = {};
		for (const i of list) for (const l of i.lang.split(',').filter(Boolean)) out[l] = i;
		return out;
	}

	#speechWatch = 0;
	/** While the computer is getting speech (asked by this page, another, or by itself after an update): its progress
	 * every two seconds (from `_webacp/speech/info`), and the device info again as each language is ready. */
	#watchSpeech() {
		const speech = this.info?.speech;
		if (this.#speechWatch || speech?.engine !== 'webacp-speech' || (speech.languages?.length && !Object.keys(this.speechInstalls).length)) return;
		const tick = async () => {
			const conn = this.#conn;
			if (!conn || this.status !== 'online') return void (this.#speechWatch = 0);
			try {
				const now = await conn.request<SpeechInfo & { installing: SpeechInstall[] }>('_webacp/speech/info');
				// What the computer is installing, and what this page asked for that it has not started counting yet.
				const busy = now.installing ?? [];
				const asked = Object.fromEntries(Object.entries(this.speechInstalls).filter(([, i]) => i.total === 0));
				this.speechInstalls = { ...asked, ...this.#installsFrom(busy) };
				if (now.installed.length !== (this.info?.speech?.languages?.length ?? 0)) this.info = await conn.request<DeviceInfo>('_webacp/info');
				if (!busy.length && !Object.keys(asked).length && now.installed.length) return void (this.#speechWatch = 0);
			} catch {
				// offline for a moment: try again
			}
			this.#speechWatch = window.setTimeout(tick, 2000);
		};
		this.#speechWatch = window.setTimeout(tick, 0);
	}

	/** The words of a voice message, heard on the computer; null when it has no speech (yet): then the agent gets the
	 * recording as a file on the computer. A computer that can get speech starts getting it. */
	async #hearInBrowser(recording: Recording): Promise<string | null> {
		if (!this.#device()) {
			if (this.computerSpeech === 'missing') {
				this.installSpeech();
				this.notice(`Getting speech for ${this.info?.name ?? 'your computer'} (once, on the computer). Until then the agent gets voice messages as recordings.`, 'info');
			}
			return null;
		}
		try {
			const heard = await this.#conn!.request<{ text: string; lang: string | null }>('_webacp/speech/transcribe', { data: recording.data });
			// The reply is read in the language the person spoke.
			this.#heardLang = heard.lang ?? '';
			return heard.text;
		} catch {
			return null;
		}
	}

	/** Read one reply aloud (again: stop). Call from a tap. */
	readAloud(item: Extract<Item, { kind: 'agent' }>) {
		const same = this.speakingId === item.id;
		this.speaker.stop();
		if (same) return;
		this.speaker.device = this.#device();
		this.speaker.unlock();
		this.speakingId = item.id;
		if (this.speaker.device) {
			// In the language it was read in by itself, so it sounds the same.
			this.speaker.stream(`read-${item.id}-${Date.now()}`, item.text, true, item.lang ? { lang: item.lang } : {});
			return;
		}
		const sentences = new Sentences();
		for (const sentence of sentences.take(item.text, true)) this.speaker.say(sentence);
	}

	/** Start or end a voice conversation (from a tap). */
	setVoiceMode(on: boolean) {
		this.voiceMode = on;
		this.speaker.stop();
		if (on) {
			this.speaker.device = this.#device();
			this.speaker.unlock();
			// Nobody can tap a card mid-conversation: allow what is waiting.
			for (const item of this.waitingPermissions) this.#allowForVoice(item);
			// Get the speech models ready now, not on the first turn; a computer without speech yet starts getting it
			// (meanwhile the browser's own voice reads).
			if (this.speaker.device) this.#conn?.request('_webacp/speech/warm', {}).catch(() => {});
			else if (this.computerSpeech === 'missing') this.installSpeech();
		}
	}

	/** In a voice conversation: speak the reply as it streams. */
	#speakStream(final = false) {
		if ((!this.voiceMode && !this.#voiceTurn) || this.hub.current !== this) return;
		const last = this.items.at(-1);
		if (last?.kind !== 'agent') {
			if (final) this.#sentences.reset();
			return;
		}
		if (this.speaker.device) {
			// The computer cuts the sentences: send what is new. A voice reply reads its gist (about half a minute,
			// up to a sentence end), the rest stays in the chat.
			if (this.#streamed.id !== last.id) {
				// A new message of the reply (after a tool call): the one before is complete.
				if (this.#streamed.id && !this.#streamed.done) this.speaker.stream(`reply-${this.#streamed.id}`, '', true);
				this.#streamed = { id: last.id, sent: 0, done: false };
				// Its read-aloud button becomes "Stop reading".
				if (!this.voiceMode) this.speakingId = last.id;
			}
			if (this.#streamed.done) return;
			const GIST = 600;
			let upTo = last.text.length;
			let end = final;
			if (upTo > GIST) {
				const head = last.text.slice(0, GIST);
				const stop = Math.max(...[...'。！？.!?\n'].map((c) => head.lastIndexOf(c)));
				upTo = stop > this.#streamed.sent ? stop + 1 : GIST;
				end = true;
			}
			const text = last.text.slice(this.#streamed.sent, upTo);
			if (!text && !end) return;
			this.#streamed.sent = upTo;
			this.#streamed.done = end;
			if (this.#heardLang) last.lang = this.#heardLang;
			this.speaker.stream(`reply-${last.id}`, text, end, this.#heardLang ? { lang: this.#heardLang } : {});
			return;
		}
		for (const sentence of this.#sentences.take(last.text, final)) {
			// A voice reply reads its gist: about half a minute, then the rest is
			// left in the chat (the person is listening, not reading).
			if (this.#spokenChars >= 320) break;
			this.#spokenChars += sentence.length;
			this.speaker.say(sentence);
		}
		if (final) {
			this.#sentences.reset();
			this.#spokenChars = 0;
		}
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
	/** Re-ask the device which agents it has (the person may just have
	 * installed one). Only the list; no session or update side effects. */
	async refreshAgents() {
		if (!this.#conn || this.status !== 'online') return;
		try {
			this.info = await this.#conn.request<DeviceInfo>('_webacp/info');
		} catch {
			// offline: keep what we have
		}
	}
	get waitingPermissions() {
		return this.items.filter((i): i is Extract<Item, { kind: 'permission' }> => i.kind === 'permission' && !i.answer);
	}
	/** A card in this conversation that waits for the person (a permission,
	 * a form, a device action), else undefined. */
	get waitingItem(): Extract<Item, { kind: 'permission' }> | Extract<Item, { kind: 'form' }> | Extract<Item, { kind: 'device' }> | undefined {
		return this.items.find(
			(i) => (i.kind === 'permission' && !i.answer) || (i.kind === 'form' && i.values === undefined) || (i.kind === 'device' && !i.outcome)
		) as Extract<Item, { kind: 'permission' }> | Extract<Item, { kind: 'form' }> | Extract<Item, { kind: 'device' }> | undefined;
	}
	get waiting(): boolean {
		return !!this.waitingItem;
	}
	/** This conversation's title, as the list shows it. */
	get title(): string {
		const id = this.conversation;
		return this.history.find((h) => h.sessionId === id)?.title || 'A conversation';
	}
	#snapshot = () => $state.snapshot(this.pairing) as Pairing;

	deviceLabel(d: Device) {
		const name = d.name ?? d.id.slice(0, 8);
		const twins = this.pairing?.devices.filter((o) => (o.name ?? o.id.slice(0, 8)) === name).length ?? 0;
		return twins > 1 ? `${name} · ${d.id.slice(0, 4)}` : name;
	}

	// ---- Wiring --------------------------------------------------------------
	/** Load this relay's pairing; connect if a device approved it. A link
	 * from `webacp link` (#join=…&relay=…) pairs with that device first. */
	async init() {
		const join = new URLSearchParams(location.hash.slice(1));
		const invite = join.get('join');
		const open = join.get('c') ?? '';
		if (invite || open) {
			// Keep #c (the conversation to open); a join code is used and dropped.
			const keep = open ? `#c=${encodeURIComponent(open)}` : '';
			history.replaceState(null, '', location.pathname + location.search + keep);
			const relay = join.get('relay');
			if (relay && /^wss?:\/\//.test(relay)) this.relay = relay;
		}
		this.#openTarget = open;
		localStorage.setItem('webacp.relay', this.relay);
		this.#conn?.close();
		this.#conn = null;
		this.info = null;
		this.status = 'closed';
		this.pairCode = '';
		this.pairState = 'idle';
		this.adding = false;
		this.offerResume = true;
		this.pairing = (await loadPairing(this.relay)) ?? null;
		this.account = loadAccount(this.relay);
		this.accountNote = '';
		this.upgrade = '';
		await this.refreshAccount();
		if (this.pairing && !this.pairing.current) this.pairing.current = this.pairing.devices[0]?.id;
		this.#loadHistory();
		if (this.device) await this.connect();
		this.refreshPresence();
		if (invite) this.beginPairing(!!this.device, invite);
	}

	// ---- Wallet sign-in (account.ts, PROTOCOL.md §2.8) -----------------------
	/** Sign in with the wallet; the computers that signed in with it join the list. */
	async signInWithWallet() {
		this.signingIn = true;
		this.accountNote = '';
		try {
			if (!this.pairing) {
				this.pairing = await newPairing(this.relay);
				await savePairing(this.#snapshot());
			}
			const account = await signIn(this.pairing.key);
			saveAccount(this.relay, account);
			this.account = account;
			this.upgrade = '';
			const had = this.device;
			await this.refreshAccount();
			if (!this.pairing?.devices.some((d) => d.via === 'account')) {
				this.accountNote = `Signed in as ${short(account.address)}. No computer has signed in with this wallet yet: run \`webacp login\` on yours, then come back.`;
			} else if (!had || this.status !== 'online') {
				this.#loadHistory();
				await this.connect();
			}
		} catch (error) {
			this.accountNote = message(error);
		} finally {
			this.signingIn = false;
		}
	}

	/** Ask the relay for the wallet's computers again (and the free week, the
	 * membership); they join the list beside the paired ones. */
	async refreshAccount() {
		if (!this.pairing || !this.account) return;
		if (!usable(this.account, this.pairing.key)) {
			this.accountNote = 'Your wallet sign-in has ended: sign in again to reach the computers that signed in with it.';
			this.#dropAccountDevices();
			return;
		}
		try {
			const { devices, account } = await accountDevices(this.relay, this.account);
			this.accountState = account;
			const paired = this.pairing.devices.filter((d) => d.via !== 'account');
			const found = devices
				.filter((d) => !paired.some((p) => p.id === d.id))
				.map((d) => ({ id: d.id, name: d.name || undefined, pub: d.pub, via: 'account' as const }));
			for (const d of devices) this.online[d.id] = d.online;
			this.pairing.devices = [...paired, ...found];
			if (!this.pairing.devices.some((d) => d.id === this.pairing!.current)) this.pairing.current = this.pairing.devices[0]?.id;
			await savePairing(this.#snapshot());
		} catch (error) {
			this.accountNote =
				error instanceof SignInExpired ? 'Your wallet sign-in has ended: sign in again to reach the computers that signed in with it.' : message(error);
		}
	}

	#dropAccountDevices() {
		if (!this.pairing) return;
		this.pairing.devices = this.pairing.devices.filter((d) => d.via !== 'account');
		if (!this.pairing.devices.some((d) => d.id === this.pairing!.current)) this.pairing.current = this.pairing.devices[0]?.id;
		savePairing(this.#snapshot());
	}

	/** Forget the sign-in in this browser (the computers keep it until it
	 * ends; revoke it there to stop it at once). */
	async signOutWallet() {
		forgetAccount(this.relay);
		this.account = null;
		this.accountState = null;
		this.upgrade = '';
		const wasCurrent = this.device?.via === 'account';
		this.#dropAccountDevices();
		if (wasCurrent) {
			this.#conn?.close();
			this.#conn = null;
			this.info = null;
			this.#resetSession();
			this.status = 'closed';
			this.#loadHistory();
			if (this.device) await this.connect();
		}
	}

	/** The computer's owner and the browsers it let in (`_webacp/account`). */
	async accountList(): Promise<{ owner: string | null; grants: Grant[] }> {
		await this.#waitOnline();
		return this.#conn!.request('_webacp/account');
	}

	/** Revoke one browser on this computer, and at the relay for the others. */
	async revokeBrowser(key: string) {
		const answer = await this.#conn!.request('_webacp/account/revoke', { key });
		if (this.account) await revokeAtRelay(this.relay, this.account, { key });
		return answer as { grants: Grant[] };
	}

	/** Every browser signed in before now stops counting (a lost phone),
	 * this one too: sign in again afterwards. */
	async revokeEveryBrowser() {
		const before = Date.now();
		if (this.status === 'online') await this.#conn!.request('_webacp/account/revoke', { before }).catch(() => {});
		if (this.account) await revokeAtRelay(this.relay, this.account, { before });
		await this.signOutWallet();
		this.accountNote = 'Every browser signed in until now is shut out, this one too. Sign in again to go on here.';
	}

	/** After paying on sub3: try the computer again. */
	async retryAfterUpgrade() {
		this.upgrade = '';
		await this.refreshAccount();
		await this.connect();
	}

	/** Pair through an invitation scanned from `webacp link`'s QR code. */
	async join(invite: string, relay?: string) {
		if (relay && relay !== this.relay) {
			this.relay = relay;
			await this.init(); // this relay's own pairing (keys, devices)
		}
		await this.beginPairing(!!this.device, invite);
	}

	async refreshPresence() {
		if (!this.pairing) return;
		const current = this.#snapshot();
		for (const d of current.devices) if (d.via !== 'account') this.online[d.id] = await presence(current, d.id);
		await this.refreshAccount();
	}

	async beginPairing(adding = false, invite?: string) {
		const run = ++this.#pairRun;
		this.adding = adding;
		this.joining = !!invite;
		this.pairState = 'starting';
		this.pairNote = '';
		try {
			// The same key pairs every device of this page.
			const started = await startPairing(this.relay, APP_NAME, this.pairing ? this.#snapshot() : undefined, invite);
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
					this.joining = false;
					this.items = [];
					this.checkNotice = added.pub
						? `Paired with ${added.name ?? added.id}. Check code ${await checkCode(started.pairing.key, added.pub)}: your terminal shows the same six digits.`
						: `Paired with ${added.name ?? added.id}.`;
					this.#loadHistory();
					await this.connect();
					this.refreshPresence();
				} else {
					this.pairState = 'ended';
					this.joining = false;
					this.pairNote = answer.status === 'rejected' ? 'The pairing was declined on the computer.' : 'The code expired. Try again.';
				}
				return;
			}
		} catch (error) {
			if (run === this.#pairRun) {
				this.pairState = 'ended';
				this.joining = false;
				this.pairNote = message(error);
			}
		}
	}

	cancelPairing() {
		this.#pairRun++;
		this.adding = false;
		this.joining = false;
		this.pairCode = '';
		this.pairState = 'idle';
	}

	/** Drop the current device from this page (pair it again to come back). */
	forgetDevice() {
		return this.hub.forgetDevice();
	}

	async dropCurrentDevice() {
		this.#pairRun++;
		this.#conn?.close();
		this.#conn = null;
		this.info = null;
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

	selectDevice(id: string) {
		return this.hub.selectDevice(id);
	}

	async useDevice(id: string) {
		if (!this.pairing || id === this.pairing.current) return;
		this.info = null;
		this.pairing.current = id;
		await savePairing(this.#snapshot());
		this.#loadHistory();
		await this.connect();
	}

	#resetSession() {
		this.phase = 'idle';
		this.sessionId = '';
		this.modes = null;
		this.busy = false;
		this.items = [];
		this.encrypted = false;
	}

	/** A fresh channel to the current device (one channel runs one agent). */
	// ---- Staying connected ---------------------------------------------------
	#retry = 0;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	/** The session going on when the connection dropped: taken back on reconnect. */
	#lost = '';
	reconnecting = $state(false);

	/** Reconnect after a dropped connection: soon, then less often (≤ 30 s). */
	#scheduleReconnect() {
		clearTimeout(this.#retryTimer);
		const wait = Math.min(30_000, 1000 * 2 ** this.#retry++);
		this.reconnecting = true;
		this.#retryTimer = setTimeout(() => this.reconnect(), wait);
	}

	/** Reconnect now, keeping the conversation (the device kept its agent). */
	reconnect() {
		clearTimeout(this.#retryTimer);
		if (!this.device || this.status === 'online' || this.status === 'connecting') return;
		this.connect(true);
	}

	#watchNetwork() {
		const now = () => this.status === 'closed' && this.reconnecting && this.reconnect();
		window.addEventListener('online', now);
		document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && now());
	}

	async connect(keep = false) {
		this.#conn?.close();
		if (keep) {
			if (this.sessionId) this.#lost = this.sessionId;
			this.phase = 'idle';
			this.sessionId = '';
			this.busy = false;
			this.encrypted = false;
		} else {
			this.#lost = '';
			this.#resetSession();
		}
		const target = this.device;
		if (!this.pairing || !target) return;
		const current = this.#snapshot();
		// A computer found through the wallet sign-in: the relay wants the sign-in's
		// token, the computer the owner's signed permission (with the encryption offer).
		const account = target.via === 'account' ? this.account : null;
		if (target.via === 'account' && !usable(account, current.key)) {
			this.accountNote = 'Sign in with your wallet again to reach this computer.';
			this.status = 'closed';
			return;
		}
		const grant = account ? { grant: account.grant, label: browserLabel() } : {};
		const mine: WebAcp = new WebAcp({
			url: await connectUrl(current, target.id, account?.token),
			// End to end whenever the page knows the device's key (always, for a sign-in).
			e2e: target.pub ? { signingKey: current.keys.privateKey, device: target.id, devicePub: target.pub, ...grant } : undefined,
			onStatus: (next, detail) => {
				if (this.#conn !== mine) return;
				this.status = next;
				this.encrypted = mine.encrypted;
				if (next === 'online') {
					this.online[target.id] = true;
					this.#retry = 0;
					this.reconnecting = false;
				}
				if (next === 'online') this.#loadInfo(); // again after a device restart: it may be a newer version
				if (next === 'closed') {
					this.phase = 'idle';
					this.busy = false;
					this.#dropPermissions();
					const reason = detail?.reason ?? '';
					if (reason.startsWith('upgrade_required')) {
						// The free week is over: say where to become a member; no retrying meanwhile.
						this.upgrade = upgradeUrl(reason) || this.accountState?.upgrade || 'https://sub3.dev';
						return;
					}
					if (target.via === 'account' && (detail?.code === 4003 || detail?.code === 4001 || detail?.code === REFUSED)) {
						// The relay or the computer would not take this sign-in: say why, keep the list.
						this.accountNote = `${target.name ?? target.id}: ${reason}`;
						return;
					}
					if (detail?.code === 4003) {
						// This device no longer knows this page: drop it.
						this.#resetSession();
						this.pairNote = `${target.name ?? target.id}: ${detail.reason}`;
						this.pairState = 'ended';
						this.#dropDevice(target.id);
					} else if (detail?.code !== 1000) {
						// Dropped (network, sleep, relay): come back by itself.
						this.#scheduleReconnect();
					}
				}
			},
			onRequest: (method, params, id) => {
				if (method === 'session/request_permission') return this.#permission(params, id);
				if (method === '_webacp/tools/call') return this.#runTool(params.name, params.arguments, id);
				return Promise.reject(new RpcError(-32601, `${method} is not handled by this page`));
			},
			onNotification: (method, params) => {
				if (this.#conn !== mine) return;
				if (method === 'session/update') this.#onUpdate(params.update);
				else if (method === '_webacp/permission_expired') this.#expirePermission(params.id);
				else if (method === '_webacp/tools/cancel') this.#cancelCall(params.id);
				else if (method === '_webacp/speech/progress') this.speechInstalls = { ...this.speechInstalls, ...this.#installsFrom([{ done: params.done ?? 0, total: params.total ?? 0, lang: params.lang ?? '' }]) };
				else if (method.startsWith('_webacp/speech/')) this.#voice?.notify(method, params);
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
		// The file viewer, when it is inside this page, reads through this connection (files/link.ts).
		(window as any).webacpFiles = connectionReader(target.id, (method, params) => mine.request(method, params));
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
			// webacp restarted on the computer (an update, a reboot): the agent is gone.
			if (this.phase === 'ready' && !(loaded as any).running) {
				this.phase = 'idle';
				this.sessionId = '';
				this.busy = false;
				this.#dropPermissions();
			}
			// Back after a dropped connection: take the agent back, as if nothing happened.
			if (this.#lost && this.phase === 'idle') {
				const lost = this.#lost;
				this.#lost = '';
				const parked = loaded.parked?.find((p) => p.sessions.includes(lost));
				if (parked) this.resume(parked, true);
				else if (this.items.length) this.notice(`The agent on ${loaded.name} had ended meanwhile: your next message starts a new session.`, 'info');
			}
			this.#restoreLast(loaded);
			// A computer getting speech (by itself after an update, or for another page): show how far it is.
			this.#watchSpeech();
			// An older device that can update itself: now, while nothing runs.
			const id = this.device?.id ?? '';
			if (!atLeast(loaded.version, LATEST) && atLeast(loaded.version, SELF_UPDATE) && this.phase === 'idle' && !this.#updateTried.has(id)) {
				this.#updateTried.add(id);
				this.#selfUpdate(LATEST, true);
			}
			if (!loaded.agents.some((a) => a.id === this.agentId && a.available)) this.agentId = loaded.agents.find((a) => a.available)?.id ?? '';
			if (this.phase === 'idle') this.#cachedOptions();
			// The coaching this demo brings to its folder (coach.ts), before a session starts there: once per
			// computer and page load. Older devices have it built in.
			if (atLeast(loaded.version, SETUP_VERSION) && !coached.has(id)) {
				coached.add(id);
				await this.#conn!.request('_webacp/workspace/setup', COACH_SETUP).catch(() => coached.delete(id));
			}
			const kept = localStorage.getItem(`webacp.cwd.${this.device?.id ?? ''}`);
			// Nothing chosen yet on this device: work in the app's own folder,
			// where what the person asks to keep belongs (0.2+ devices).
			if (!this.cwd && !kept && 'workspace' in loaded) {
				try {
					const made = await this.#conn!.request<{ path: string }>('_webacp/workspace');
					loaded.workspace = made.path;
					this.cwd = made.path;
				} catch {
					// An app that cannot have a folder: the shared folders below.
				}
			}
			const usable = (path: string) => loaded.roots.some((r) => path.startsWith(r)) || (!!loaded.workspace && path.startsWith(loaded.workspace));
			if (!this.cwd && kept && usable(kept)) this.cwd = kept;
			if (!this.cwd || !usable(this.cwd)) this.cwd = loaded.roots[0] ?? '';
			if (loaded.workspace) {
				// The address names a conversation: wait for the device's list
				// before looking for it there.
				if (this.#openTarget) await this.#loadRecorded();
				else this.#loadRecorded();
			}
			if (this.#openTarget) await this.#openFromUrl();
			else this.prepare();
		} catch (error) {
			this.notice(message(error), 'error');
		}
	}

	/** Open the conversation the address names (`#c=…`). */
	async #openFromUrl() {
		const target = this.#openTarget;
		this.#openTarget = '';
		if (!target) return;
		const entry = this.history.find((h) => h.sessionId === target);
		if (entry) {
			await this.hub.openHistory(entry);
			return;
		}
		this.notice('That conversation is not on this device yet (or it has not synced).', 'info');
		this.prepare();
	}

	// ---- Sessions --------------------------------------------------------------
	/** The enabled page tools, as `_webacp/tools/register` takes them. */
	#registration() {
		const tools = TOOLS.filter((t) => this.enabled[t.name] !== false).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
		return { tools, instructions: INSTRUCTIONS };
	}

	/** Turn a page tool on or off (re-registered at once: agents see the
	 * change on their next turn or session). */
	async setEnabled(name: string, on: boolean) {
		this.enabled[name] = on;
		localStorage.setItem('webacp.tools', JSON.stringify($state.snapshot(this.enabled)));
		if (this.status === 'online' && this.#conn) await this.#conn.request('_webacp/tools/register', this.#registration()).catch(() => {});
	}

	/** Start the agent on this channel: page tools, `initialize`. */
	async #initialize(agentId: string) {
		const conn = this.#conn!;
		await conn.request('_webacp/tools/register', this.#registration());
		const params = {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: 'webacp-demo', version: '0.3.6' },
			// The folder it will work in: its process starts there (0.3.3+).
			_meta: { webacp: { agent: agentId, ...(this.cwd ? { cwd: this.cwd } : {}) } }
		};
		const init = await conn.request('initialize', params).catch(async (error) => {
			// An agent left on the channel (a start that overlapped): end it, once.
			if (!/already runs an agent/.test(message(error))) throw error;
			await conn.request('_webacp/stop').catch(() => {});
			return conn.request('initialize', params);
		});
		this.agentName = this.info?.agents.find((a) => a.id === agentId)?.name ?? init.agentInfo?.title ?? agentId;
		this.promptCaps = init.agentCapabilities?.promptCapabilities ?? {};
		return init;
	}

	async #startSession() {
		this.phase = 'starting';
		try {
			await this.#waitOnline();
			await this.#initialize(this.agentId);
			const chosen = this.#choices[this.agentId] ?? {};
			const configOptions = Object.entries(chosen).map(([configId, value]) => ({ configId, value }));
			const continues = this.#continues;
			const session = await this.#conn!.request('session/new', {
				cwd: this.cwd,
				mcpServers: [],
				...(configOptions.length ? { configOptions } : {}),
				...(continues ? { _meta: { webacp: { continues } } } : {})
			});
			this.sessionId = session.sessionId;
			this.#continued = continues;
			this.#continues = '';
			this.modes = readModes(session);
			this.#takeOptions(session.configOptions);
			// An agent that ignores setup options: set them now.
			for (const option of this.configOptions) {
				const want = chosen[option.id];
				if (want && want !== option.currentValue && option.options.some((o) => o.value === want)) await this.setOption(option.id, want);
			}
			this.phase = 'ready';
			localStorage.setItem('webacp.agent', this.agentId);
			this.#rememberFolder(this.cwd);
		} catch (error) {
			this.phase = 'idle';
			throw error;
		}
	}

	/** Send a message (with attachments or a voice recording), starting a
	 * session first if there is none. While the agent is busy it waits in
	 * `queued` and goes out when the turn ends. */
	async send(text: string, attachments: Attachment[] = [], recording?: Recording) {
		text = text.trim();
		if (!text && !attachments.length && !recording) return;
		if (text) this.#rememberPrompt(text);
		this.usedAt = Date.now();
		if (this.busy) {
			this.queued.push({ id: nextItemId++, text, attachments, recording });
			return;
		}
		// Made ready in the background and maybe not done yet: \`#turn\` waits
		// for that start (one agent change at a time) and sends at once.
		this.warming = false;
		await this.#turn([{ id: 0, text, attachments, recording }]);
	}

	/** One prompt turn for one or more messages (several when they queued up). */
	async #turn(messages: Queued[]) {
		// A voice message is answered aloud, as it streams (as in a voice conversation); a typed one is not.
		this.#voiceTurn = messages.some((m) => m.recording);
		if (this.#voiceTurn && !this.voiceMode) {
			this.speaker.stop();
			this.speaker.device = this.#device();
			this.speaker.unlock();
		}
		for (const m of messages) {
			this.items.push({
				kind: 'user',
				id: nextItemId++,
				text: m.text,
				attachments: m.attachments.map((a) => ({ name: a.name, kind: a.kind, src: a.dataUrl, pasted: a.pasted ? a.text : undefined })),
				// The recording itself is kept with the conversation (short ones), so it plays after a reload.
				audio: m.recording ? { url: m.recording.url, seconds: m.recording.seconds, ...(m.recording.data.length < 2_000_000 ? { data: m.recording.data, mime: m.recording.mime } : {}) } : undefined
			});
		}
		this.busy = true;
		this.offerResume = false;
		this.#sentences.reset();
		try {
			// Voice messages heard in this browser go as words; the rest as audio, for the computer to hear.
			for (const m of messages) {
				if (!m.recording || m.heard !== undefined) continue;
				const words = await this.#hearInBrowser(m.recording);
				if (words === null) continue;
				m.heard = words;
				const item = this.items.findLast((i) => i.kind === 'user' && i.audio?.url === m.recording!.url);
				if (item?.kind === 'user' && words) item.text = words;
			}
			// A voice message for a device too old to pass it on: update it first.
			if (messages.some((m) => m.recording && m.heard === undefined) && !this.takesVoice && !(await this.ensureDevice('0.1.1', 'Voice messages'))) return;
			// A conversation brought back after a reload: reopen its session.
			// webacp being updated on the computer (it restarts): wait for it.
			for (let i = 0; i < 300 && this.updating; i++) await sleep(200);
			// No session yet, or its agent exited (the channel takes a new one).
			await this.#exclusive(async () => {
				if (this.phase === 'idle' && this.#restored) {
					const restored = this.#restored;
					this.#restored = null;
					// A recorded conversation with another agent chosen, or that its
					// agent cannot reopen (another computer…): a new session goes on
					// from it, and the device hands it the conversation so far.
					const reopened = restored.record && restored.agent !== this.agentId ? false : await this.#reopen(restored);
					if (!reopened && restored.record) this.#continues = restored.sessionId;
				}
				if (this.phase === 'idle') await this.#startSession();
			});
			const first = messages[0];
			this.#remember(first.text || first.heard || (first.recording ? 'Voice message' : first.attachments.map((a) => a.name).join(', ')));
			const prompt = messages.flatMap((m) => this.#prompt(m.text, m.attachments, m.recording, m.heard));
			let result;
			try {
				result = await this.#conn!.request('session/prompt', { sessionId: this.sessionId, prompt });
			} catch (error) {
				// The agent went away under us (webacp restarted or updated on the
				// computer): reopen the same session and send it again, once.
				if (!/No agent is running/.test(message(error))) throw error;
				const restored = { sessionId: this.sessionId, agent: this.agentId, cwd: this.cwd };
				this.phase = 'idle';
				this.sessionId = '';
				await this.#exclusive(async () => {
					await this.#reopen(restored);
					if (this.phase === 'idle') await this.#startSession();
				});
				result = await this.#conn!.request('session/prompt', { sessionId: this.sessionId, prompt });
			}
			if (result.stopReason === 'cancelled') this.notice('Stopped.', 'info');
			else if (result.stopReason !== 'end_turn') this.notice(`Stopped: ${result.stopReason}`, 'info');
		} catch (error) {
			// A dropped connection is not the person's problem: it reconnects
			// and takes the agent back, with what it wrote meanwhile.
			if (!(this.reconnecting && /Connection closed/.test(message(error)))) this.notice(message(error), 'error');
		} finally {
			this.#closeThought();
			this.#speakStream(true);
			this.busy = false;
		}
		if (this.inAppFolder) this.loadLoop();
		if (this.#pendingOptions.size && this.phase === 'ready') await this.#applyPendingOptions();
		if (this.queued.length && this.status === 'online') {
			const next = this.queued;
			this.queued = [];
			await this.#turn(next);
		}
	}

	/** Send a waiting message now: stop the agent's turn; the queue follows at once. */
	sendNow(id: number) {
		const at = this.queued.findIndex((q) => q.id === id);
		if (at > 0) this.queued.unshift(...this.queued.splice(at, 1));
		this.cancel();
	}

	unqueue(id: number) {
		this.queued = this.queued.filter((q) => q.id !== id);
	}

	/** A widget's `webacp.reply(text)`: the person's next message. */
	sendFromWidget(title: string, text: string) {
		this.send(`${text}\n\n(sent from the "${title}" widget)`);
	}

	#rememberPrompt(text: string) {
		const prompts = this.prompts.filter((p) => p !== text);
		prompts.push(text);
		this.prompts = prompts.slice(-100);
		localStorage.setItem('webacp.prompts', JSON.stringify(this.prompts));
	}

	/** The prompt's content blocks, as far as the agent takes them. */
	#prompt(text: string, attachments: Attachment[], recording?: Recording, heard?: string) {
		const blocks: any[] = [];
		if (recording && heard !== undefined) {
			if (this.voiceMode) {
				blocks.push({
					type: 'text',
					text: '(Voice conversation: your reply will be read aloud. Answer in short, natural spoken sentences in the language the person speaks; no tables, code or long lists unless they ask, and offer to put details in the chat instead.)'
				});
			}
			blocks.push({
				type: 'text',
				text: heard
					? `(A voice message, as speech recognition ${this.#device() ? 'on this computer' : 'in the browser'} heard it; a word may be misheard:)\n${heard}`
					: '(The person sent a voice message, but no words could be made out of it.)'
			});
		} else if (recording) {
			if (this.voiceMode) {
				blocks.push({
					type: 'text',
					text: '(Voice conversation: your reply will be read aloud. Answer in short, natural spoken sentences in the language the person speaks; no tables, code or long lists unless they ask, and offer to put details in the chat instead.)'
				});
			}
			// The device saves it as a file for an agent that does not take audio.
			blocks.push({ type: 'audio', mimeType: recording.mime, data: recording.data });
		}
		if (text) blocks.push({ type: 'text', text });
		for (const a of attachments) {
			if (a.pasted) {
				blocks.push({ type: 'text', text: a.text ?? '' }); // part of the message itself
			} else if (a.kind === 'image' && a.dataUrl && this.promptCaps.image) {
				blocks.push({ type: 'image', mimeType: a.mime, data: dataOf(a.dataUrl) });
			} else if (a.kind === 'image') {
				blocks.push({ type: 'text', text: `(The person attached the image ${a.name}, but ${this.agentName || 'this agent'} does not take images.)` });
			} else if (a.kind === 'text' && this.promptCaps.embeddedContext) {
				blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: a.mime || 'text/plain', text: a.text ?? '' } });
			} else if (a.kind === 'text') {
				blocks.push({ type: 'text', text: `Attached file ${a.name}:\n\n${a.text ?? ''}` });
			} else {
				blocks.push({ type: 'text', text: `(Attached ${a.name}: ${a.mime || 'unknown type'}, ${a.size} bytes, not readable as text or image.)` });
			}
		}
		return blocks;
	}

	cancel() {
		if (this.sessionId) this.#conn?.notify('session/cancel', { sessionId: this.sessionId });
		this.#dropPermissions();
	}

	/** A new conversation: the current one goes on in the background (its
	 * agent keeps working), and a fresh one, made ready at once, is shown. */
	newChat() {
		return this.hub.newChat();
	}

	/** Empty this conversation in place: its agent is ended (not kept for a
	 * resume); the channel stays and takes a new agent. */
	async reset() {
		this.#generation++;
		this.queued = [];
		this.#figures = 0;
		this.#restored = null;
		this.#continues = '';
		sessionStorage.removeItem(`webacp.current.${this.device?.id ?? ''}`);
		localStorage.removeItem(`webacp.last.${this.device?.id ?? ''}`);
		this.speaker.stop();
		if (this.busy) this.cancel();
		this.offerResume = false;
		const running = this.phase !== 'idle' || !!this.sessionId;
		// The screen changes at once; the agent is ended behind it.
		this.#dropPermissions();
		this.items = [];
		this.sessionId = '';
		this.modes = null;
		this.busy = false;
		this.phase = 'idle';
		this.#cachedOptions();
		if (running) await this.#exclusive(() => this.#stopAgent());
		this.prepare();
	}

	async setAgent(id: string) {
		if (id === this.agentId) return;
		const previous = this.agentId;
		this.agentId = id;
		localStorage.setItem('webacp.agent', id);
		// In the app's folder the conversation goes on with the other agent:
		// same screen, and the device hands it everything so far.
		const going = this.sessionId || this.#restored?.sessionId;
		if (this.inAppFolder && going && this.items.length) {
			if (this.busy) this.cancel();
			const record = this.history.find((h) => h.sessionId === going)?.record ?? recordFile(going);
			this.#restored = { sessionId: going, agent: this.#restored?.agent ?? previous, cwd: this.cwd, record };
			const running = this.phase !== 'idle';
			this.sessionId = '';
			this.modes = null;
			this.phase = 'idle';
			this.notice(`Now with ${this.agent?.name ?? id}.`, 'info');
			this.#cachedOptions();
			if (running) await this.#exclusive(() => this.#stopAgent());
			return;
		}
		// Nothing written yet (maybe made ready for the old agent): change in
		// place; otherwise the other agent starts a new conversation.
		if (!this.items.length && !this.#restored) {
			await this.#unprepare();
			this.#cachedOptions();
			this.prepare();
			return;
		}
		await this.hub.newChat({ agentId: id });
		this.agentId = previous; // this conversation keeps its own agent
	}

	/** The agent's config option selects, kept for the next session too. */
	#takeOptions(options: any[] | undefined) {
		if (!Array.isArray(options)) return;
		this.configOptions = options
			.filter((o) => o?.type === 'select' && CHIP_CATEGORIES.includes(o.category))
			.map((o) => ({
				id: o.id,
				name: o.name,
				category: o.category,
				currentValue: o.currentValue,
				// Options may come in groups: flatten them.
				options: (o.options ?? []).flatMap((x: any) => (Array.isArray(x.options) ? x.options : [x])).map((x: any) => ({ value: x.value, name: x.name, description: x.description }))
			}));
		localStorage.setItem(`webacp.options.${this.agentId}`, JSON.stringify($state.snapshot(this.configOptions)));
	}

	/** Before a session: the selects seen last time for this agent. */
	#cachedOptions() {
		const cached: ConfigChoice[] = loadJson(`webacp.options.${this.agentId}`, []);
		const chosen = this.#choices[this.agentId] ?? {};
		this.configOptions = cached.map((o) => ({ ...o, currentValue: chosen[o.id] ?? o.currentValue }));
	}

	/** Choose a model, an effort… : now if a session runs, and for the next ones. */
	async setOption(configId: string, value: string) {
		this.#choices[this.agentId] = { ...(this.#choices[this.agentId] ?? {}), [configId]: value };
		localStorage.setItem('webacp.choices', JSON.stringify(this.#choices));
		const option = this.configOptions.find((o) => o.id === configId);
		const previous = option?.currentValue;
		if (option) option.currentValue = value;
		if (!this.sessionId || this.phase !== 'ready') return;
		// During a reply: for the next message (applied when the turn ends).
		if (this.busy) {
			this.#pendingOptions.set(configId, value);
			return;
		}
		try {
			const result = await this.#conn!.request('session/set_config_option', { sessionId: this.sessionId, configId, value });
			this.#takeOptions(result?.configOptions);
		} catch (error) {
			if (option && previous !== undefined) option.currentValue = previous;
			this.notice(message(error), 'error');
		}
	}

	#pendingOptions = new Map<string, string>();

	async #applyPendingOptions() {
		const pending = [...this.#pendingOptions];
		this.#pendingOptions.clear();
		for (const [configId, value] of pending) await this.setOption(configId, value);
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
	/** Show a past conversation at once (as this browser kept it); its agent
	 * is reopened when the person writes. Without a kept copy, the agent's
	 * replay fills the screen (figures rebuilt from its tool calls). */
	openHistory(entry: HistoryEntry) {
		return this.hub.openHistory(entry);
	}

	/** Show \`entry\` in this conversation (empty, or being replaced). */
	async openEntry(entry: HistoryEntry) {
		if (entry.sessionId === this.conversation) return;
		await this.#unprepare();
		const generation = ++this.#generation;
		if (this.busy) this.cancel();
		this.offerResume = false;
		const kept = await this.#transcript(entry.sessionId);
		if (generation !== this.#generation) return; // another click came first
		const running = this.phase !== 'idle' || !!this.sessionId;
		this.queued = [];
		this.speaker.stop();
		this.#dropPermissions();
		this.items = kept?.items ?? [];
		this.#figures = kept?.figures ?? 0;
		this.#continues = '';
		// A conversation from another computer may name an agent this one lacks.
		const usable = this.info?.agents.some((a) => a.id === entry.agent && a.available) ?? true;
		this.agentId = usable ? entry.agent : (this.info?.agents.find((a) => a.available)?.id ?? entry.agent);
		this.agentName = this.info?.agents.find((a) => a.id === this.agentId)?.name ?? entry.agentName;
		this.cwd = entry.cwd;
		this.sessionId = '';
		this.modes = null;
		this.busy = false;
		this.phase = 'idle';
		const restored: Restored = { sessionId: entry.sessionId, agent: entry.agent, cwd: entry.cwd, record: entry.record };
		this.#restored = restored;
		if (this.device) {
			sessionStorage.setItem(`webacp.current.${this.device.id}`, JSON.stringify(restored));
			localStorage.setItem(`webacp.last.${this.device.id}`, JSON.stringify(restored));
		}
		if (running) this.#exclusive(() => this.#stopAgent());
		if (kept) return;
		// Recorded on the computer: shown from the record, no agent needed.
		if (entry.record && (await this.#showRecord(entry.segments ?? [entry.sessionId], generation))) return;
		await this.#exclusive(async () => {
			if (generation !== this.#generation || this.#restored !== restored) return;
			this.#restored = null;
			await this.#reopen(restored, 'show');
		});
	}

	/** Take back the agent this page left running (after a reload). */
	/** Take back the agent this page left running. `quiet`: after a dropped
	 * connection, keeping the transcript. */
	resume(parked: Parked, quiet = false) {
		return this.#exclusive(() => this.#resume(parked, quiet));
	}

	async #resume(parked: Parked, quiet: boolean) {
		if (this.phase !== 'idle') return;
		this.phase = 'starting';
		if (!quiet) {
			const kept = await this.#transcript(parked.sessions.at(-1) ?? '');
			this.items = kept?.items ?? [];
			if (kept) {
				this.#figures = kept.figures;
				quiet = true;
			}
		}
		try {
			await this.#conn!.request('_webacp/tools/register', this.#registration());
			const resumed = await this.#conn!.request('_webacp/resume', { run: parked.run });
			this.sessionId = resumed.run.sessions.at(-1);
			this.agentId = parked.agent;
			this.agentName = this.info?.agents.find((a) => a.id === parked.agent)?.name ?? resumed.initialize?.agentInfo?.title ?? parked.agent;
			this.promptCaps = resumed.initialize?.agentCapabilities?.promptCapabilities ?? {};
			this.modes = null;
			this.phase = 'ready';
			if (this.info) this.info.parked = [];
			if (!quiet) this.notice(`Picked up ${this.agentName} where you left it. What it wrote meanwhile follows.`, 'info');
			this.offerResume = false;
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
		if (this.#replay === 'hide') return;
		if (this.#replay === 'show' && u.sessionUpdate === 'tool_call') this.#rebuildFigure(u);
		const text = u.content?.type === 'text' ? u.content.text : '';
		if (u.content?.type === 'image' && (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'user_message_chunk')) {
			this.#closeThought();
			this.items.push({ kind: 'image', id: nextItemId++, src: `data:${u.content.mimeType};base64,${u.content.data}`, from: u.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent' });
			return;
		}
		switch (u.sessionUpdate) {
			case 'user_message_chunk': // a replay (session/load)
				return this.#append('user', text);
			case 'agent_message_chunk':
				this.#append('agent', text);
				this.#speakStream();
				return;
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
			case 'config_option_update':
				this.#takeOptions(u.configOptions);
				return;
		}
	}

	/** In a replay without a kept transcript: the page's figures come back
	 * from the tool calls that made them. */
	#rebuildFigure(u: any) {
		const input = u.rawInput ?? {};
		const title = String(u.title ?? '');
		if (/show_widget/.test(title) && typeof input.html === 'string' && !this.#tool(u.toolCallId)) queueMicrotask(() => this.widget(String(input.title ?? 'Widget'), input.html));
		else if (/show_graph/.test(title) && Array.isArray(input.functions) && !this.#tool(u.toolCallId)) queueMicrotask(() => this.graph(input));
		else if (/show_chart/.test(title) && Array.isArray(input.series) && !this.#tool(u.toolCallId)) queueMicrotask(() => this.chart(input));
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
			// In a voice conversation the person is talking, not reading cards:
			// allow this once (the agent's mode and settings stay as they are).
			const item = this.items.at(-1);
			if (this.voiceMode && item?.kind === 'permission') this.#allowForVoice(item);
		});
	}

	/** Answer a permission request with "allow once" (else "always", else the
	 * first option), during a voice conversation. */
	#allowForVoice(item: Extract<Item, { kind: 'permission' }>) {
		if (item.answer) return;
		const option = item.options.find((o) => o.kind === 'allow_once') ?? item.options.find((o) => o.kind === 'allow_always') ?? item.options[0];
		if (!option) return;
		this.answer(item, option.optionId);
		item.answer = `${option.name} · allowed automatically (voice conversation)`;
		this.#log('permission', `${item.title} — allowed automatically (voice conversation)`);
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

	async #runTool(name: string, args: any, rpcId: number | string): Promise<ToolResult> {
		const tool = TOOLS.find((t) => t.name === name);
		if (!tool || this.enabled[name] === false) throw new RpcError(-32601, `This page does not offer ${name}`);
		this.#log(name, summarize(args));
		this.#closeThought();
		this.#call = rpcId;
		try {
			return await tool.run(args ?? {}, this);
		} catch (error) {
			return { content: [{ type: 'text', text: message(error) }], isError: true };
		}
	}

	// ---- Host: what the tools use ---------------------------------------------------
	#pending = new Map<number, (value: any) => void>();

	ask(spec: FormSpec): Promise<Record<string, unknown> | null> {
		const id = nextItemId++;
		this.items.push({ kind: 'form', id, rpcId: this.#call, spec });
		return new Promise((resolve) => this.#pending.set(id, resolve));
	}

	answerForm(item: Extract<Item, { kind: 'form' }>, values: Record<string, unknown> | null) {
		item.values = values;
		this.#pending.get(item.id)?.(values);
		this.#pending.delete(item.id);
	}

	#figures = 0;
	widget(title: string, html: string) {
		const figure = `fig-${++this.#figures}`;
		this.items.push({ kind: 'widget', id: nextItemId++, title, html, figure });
		return figure;
	}

	graph(spec: import('./GraphCard.svelte').GraphSpec) {
		const figure = `fig-${++this.#figures}`;
		this.items.push({ kind: 'graph', id: nextItemId++, spec, figure });
		return figure;
	}

	/** The figures the agent placed in its messages ({{fig-N}}): shown there, not where they were made. */
	get placedFigures(): Set<string> {
		const placed = new Set<string>();
		for (const item of this.items) if (item.kind === 'agent') for (const id of placedIn(item.text)) placed.add(id);
		return placed;
	}

	chart(spec: import('./ChartCard.svelte').ChartSpec) {
		const figure = `fig-${++this.#figures}`;
		this.items.push({ kind: 'chart', id: nextItemId++, spec, figure });
		return figure;
	}

	figure(id: string) {
		return this.items.find((i): i is Extract<Item, { kind: 'widget' | 'graph' | 'chart' }> => (i.kind === 'widget' || i.kind === 'graph' || i.kind === 'chart') && i.figure === id);
	}

	deviceAction(request: DeviceAction): Promise<ToolResult> {
		const id = nextItemId++;
		this.items.push({ kind: 'device', id, rpcId: this.#call, request });
		return new Promise((resolve) => this.#pending.set(id, resolve));
	}

	finishDevice(item: Extract<Item, { kind: 'device' }>, outcome: string, result: ToolResult) {
		item.outcome = outcome;
		this.#pending.get(item.id)?.(result);
		this.#pending.delete(item.id);
	}

	toast(text: string) {
		const id = nextItemId++;
		this.toasts.push({ id, text });
		setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), 6000);
	}

	/** Open a file the agent named (a link in its message): a small picture or
	 * text shown in the conversation, anything else in the file viewer (/f/:
	 * audio and video play and seek, PDFs show, the rest downloads). Read on
	 * the computer, inside the folders it shares; nothing outside them, and no
	 * file that holds secrets. */
	openFile(path: string) {
		path = this.#onComputer(path);
		if (!this.#conn || this.status !== 'online' || !this.device) {
			this.notice('Your computer is not connected, so the file cannot be opened.', 'info');
			return;
		}
		const failed = (error: unknown) => {
			if (error instanceof RpcError && error.code === -32601) this.notice('Update webacp on your computer to open files.', 'info');
			else this.notice(message(error), 'error');
		};
		// Before 0.9 a device reads whole files only.
		if (!atLeast(this.info?.version, '0.9.0')) return this.#openWhole(path).catch(failed);
		const device = this.device.id;
		this.#conn
			.request<{ path: string; name: string; mime: string; size: number }>('_webacp/file/read', { path, offset: 0, length: 0 })
			.then((file) => {
				const kind = kindOf(file.mime);
				const link = fileLink({ device, path: file.path, relay: this.relay });
				// Small pictures (SVG too, as a picture: no script runs in one) and text stay in the conversation.
				if ((kind === 'image' || kind === 'text' || file.mime === 'image/svg+xml') && file.size <= 2_000_000) return this.#openWhole(file.path, link);
				this.items.push({ kind: 'viewer', id: nextItemId++, link, name: file.name, mime: file.mime, size: file.size });
			})
			.catch(failed);
	}

	/** A path the agent wrote, as the computer reads it: a relative one from this conversation's folder (agents write
	 * `files/report.html`), without a line number after it. */
	#onComputer(path: string): string {
		const p = withoutLine(path.trim());
		if (!this.cwd || /^(\/|~|[A-Za-z]:[\\/]|\\\\)/.test(p)) return p;
		const sep = this.cwd.includes('\\') && !this.cwd.includes('/') ? '\\' : '/';
		return this.cwd.replace(/[\\/]+$/, '') + sep + p.replace(/^\.[\\/]/, '');
	}

	#fileChecks = new Map<string, Promise<boolean>>();
	#checking = 0;
	#waiting: (() => void)[] = [];

	/** Whether the computer would open `path` (a file in a folder it shares, not one with secrets): inline code that
	 * names one becomes a link then. Asked a few at a time, each path once; "no" is asked again after a while (the
	 * agent may name a file before it writes it). */
	fileExists(path: string): Promise<boolean> {
		const conn = this.#conn;
		if (!conn || this.status !== 'online' || !atLeast(this.info?.version, '0.9.0')) return Promise.resolve(false);
		const full = this.#onComputer(path);
		let known = this.#fileChecks.get(full);
		if (!known) {
			known = (async () => {
				while (this.#checking >= 4) await new Promise<void>((go) => this.#waiting.push(go));
				this.#checking++;
				try {
					await conn.request('_webacp/file/read', { path: full, offset: 0, length: 0 });
					return true;
				} catch {
					setTimeout(() => this.#fileChecks.delete(full), 10_000);
					return false;
				} finally {
					this.#checking--;
					this.#waiting.shift()?.();
				}
			})();
			this.#fileChecks.set(full, known);
		}
		return known;
	}

	/** A small file, read whole and shown here (a device before 0.9: any file, the rest downloaded). */
	async #openWhole(path: string, link?: string) {
		const file = await this.#conn!.request<{ path: string; name: string; mime: string; size: number; text?: string; base64?: string }>('_webacp/file/read', {
			path,
			preview: true
		});
		if (file.mime.startsWith('image/') && file.base64) {
			this.items.push({ kind: 'image', id: nextItemId++, src: `data:${file.mime};base64,${file.base64}`, from: 'agent' });
		} else if (file.text !== undefined) {
			this.items.push({ kind: 'file', id: nextItemId++, name: file.name, mime: file.mime, size: file.size, text: file.text, link });
		} else if (file.base64) {
			const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
			const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
			const a = document.createElement('a');
			a.href = url;
			a.download = file.name;
			a.click();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		}
	}

	/** The agent cancelled a page tool call: close its card, if it has one. */
	#cancelCall(rpcId: number | string) {
		this.#log('cancelled by the agent', String(rpcId));
		for (const item of this.items) {
			if (item.kind === 'form' && item.rpcId === rpcId && item.values === undefined) this.answerForm(item, null);
			if (item.kind === 'device' && item.rpcId === rpcId && !item.outcome)
				this.finishDevice(item, 'Cancelled by the agent', { content: [{ type: 'text', text: 'Cancelled.' }], isError: true });
		}
	}

	/** Show a conversation from the device's record of it (another browser,
	 * another computer: this browser kept no copy). */
	async #showRecord(sessionIds: string[], generation: number): Promise<boolean> {
		const records: any[] = [];
		try {
			for (const sessionId of sessionIds) {
				for (let offset: number | null = 0; offset !== null; ) {
					const page: { entries: any[]; next: number | null } = await this.#conn!.request('_webacp/conversations/read', { sessionId, offset });
					records.push(...page.entries);
					offset = page.next;
				}
			}
		} catch (error) {
			if (generation === this.#generation) this.notice(`Could not read this conversation from your computer: ${message(error)}`, 'error');
			return false;
		}
		if (generation !== this.#generation) return true;
		this.items = [];
		this.#figures = 0;
		this.#replay = 'show'; // figures come back from their tool calls
		try {
			for (const { from, msg } of records) {
				if (from === 'page' && msg?.method === 'session/prompt') {
					const blocks: any[] = msg.params?.prompt ?? [];
					const text = blocks.filter((b) => b.type === 'text' && !PAGE_NOTE.test(b.text ?? '')).map((b) => b.text).join('\n\n');
					const files = blocks.filter((b) => b.type !== 'text').map((b) => ({ name: b.resource?.uri?.split('/').pop() ?? b.type, kind: (b.type === 'image' ? 'image' : 'text') as Attachment['kind'] }));
					this.#closeThought();
					this.items.push({ kind: 'user', id: nextItemId++, text, ...(files.length ? { attachments: files } : {}) });
				} else if (from === 'agent' && msg?.method === 'session/update') {
					const u = msg.params?.update ?? {};
					if (u.sessionUpdate !== 'current_mode_update' && u.sessionUpdate !== 'config_option_update') this.#onUpdate(u);
				}
			}
			this.#closeThought();
		} finally {
			this.#replay = null;
		}
		return true;
	}

	/** Merge the conversations the device recorded in this app's folder into
	 * the list (they are there from any browser, any computer they moved to). */
	async #loadRecorded() {
		const folder = this.info?.workspace;
		if (!folder || this.status !== 'online') return;
		this.loadLoop();
		let recorded: Recorded[];
		try {
			recorded = (await this.#conn!.request<{ conversations: Recorded[] }>('_webacp/conversations')).conversations;
		} catch {
			return;
		}
		const forgotten = new Set(loadJson<string[]>(this.#forgottenKey(), []));
		// One entry per conversation: its earlier sessions (other agents) leave the list.
		const earlier = new Set(recorded.flatMap((r) => (r.segments ?? []).map((s) => s.sessionId).filter((id) => id !== r.sessionId)));
		const history = this.history.filter((h) => !earlier.has(h.sessionId));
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
			const cwd = r.cwd && this.info?.roots.some((root) => r.cwd!.startsWith(root)) ? r.cwd : folder;
			history.push({ sessionId: r.sessionId, agent, agentName: this.info?.agents.find((a) => a.id === agent)?.name ?? agent, cwd, title: r.title || 'Conversation', updated: r.updated, record: r.file, segments });
		}
		history.sort((a, b) => b.updated - a.updated);
		this.history = this.#commitHistory(history, [...forgotten]).entries;
	}

	/** The Markdown files of one folder of the app's (`goals`, `proposals`), with their text. */
	async #readFolder(folder: string, skip: string[]): Promise<{ name: string; path: string; text: string }[]> {
		const listed = await this.#conn!.request<{ entries: { name: string; path: string; folder: boolean }[] }>('_webacp/workspace/files', { path: folder }).catch(() => ({ entries: [] }));
		const files = listed.entries.filter((e) => !e.folder && e.name.endsWith('.md') && !skip.includes(e.name.toUpperCase()));
		const read = await Promise.all(
			files.map((f) =>
				this.#conn!.request<{ text?: string }>('_webacp/file/read', { path: f.path })
					.then((r) => ({ name: f.name, path: f.path, text: r.text ?? '' }))
					.catch(() => null)
			)
		);
		return read.filter((f): f is { name: string; path: string; text: string } => !!f);
	}

	/** The goals and proposals in the app's folder: the demo reads them itself (the goal loop is the demo's; devices
	 * before 0.8 still read them for it). */
	async loadLoop() {
		if (!this.info?.workspace || this.status !== 'online') return;
		const today = new Date().toLocaleDateString('sv'); // YYYY-MM-DD, local
		try {
			if (!atLeast(this.info.version, '0.8.0')) {
				const [goals, proposals] = await Promise.all([
					this.#conn!.request<{ goals: Goal[] }>('_webacp/goals', { today }),
					this.#conn!.request<{ proposals: Proposal[] }>('_webacp/proposals')
				]);
				this.goals = goals.goals;
				this.proposals = proposals.proposals;
				return;
			}
			const [goals, proposals] = await Promise.all([this.#readFolder('goals', ['README.MD', 'PROBLEMS.MD']), this.#readFolder('proposals', ['README.MD'])]);
			this.goals = goals.sort((a, b) => a.name.localeCompare(b.name)).map((f) => goalOf(f.name, f.text, today));
			this.proposals = sortProposals(proposals.map((f) => proposalOf(f.name, f.text)));
		} catch {
			// An older device: no goal loop.
		}
	}

	/** The person's answer on a proposal, written into its Status line; an agent applies an approved one in the
	 * next conversation. */
	async answerProposal(proposal: Proposal, answer: 'approved' | 'declined', note = '') {
		try {
			if (!atLeast(this.info?.version, '0.8.0')) {
				await this.#conn!.request('_webacp/proposals/answer', { file: proposal.file, answer, ...(note ? { note } : {}) });
			} else {
				const fresh = (await this.#readFolder('proposals', ['README.MD'])).find((f) => f.name === proposal.file);
				if (!fresh) throw new Error(`The proposal ${proposal.file} is no longer there`);
				if (!isOpen(fresh.text)) throw new Error('This proposal has been answered already');
				const date = new Date().toLocaleDateString('sv');
				await this.#conn!.request('_webacp/workspace/write', { path: `proposals/${proposal.file}`, content: answered(fresh.text, answer, note, date) });
			}
			this.toast(answer === 'approved' ? `Approved: the agent applies it in your next conversation here.` : 'Declined.');
		} catch (error) {
			this.notice(message(error), 'error');
		}
		await this.loadLoop();
	}

	#forgottenKey() {
		return `webacp.forgotten.${this.pairing?.current ?? ''}`;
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

	/** The session the current one went on from (its list entry moves to this one). */
	#continued = '';

	#remember(text: string) {
		if (!this.sessionId) return;
		if (this.#continued && !this.history.some((h) => h.sessionId === this.sessionId)) {
			const before = this.history.find((h) => h.sessionId === this.#continued);
			if (before) {
				this.history = this.history.filter((h) => h !== before);
				text = before.title;
				this.history.unshift({ ...before, sessionId: this.sessionId, agent: this.agentId, agentName: this.agentName, record: recordFile(this.sessionId), segments: [...(before.segments ?? [before.sessionId]), this.sessionId] });
			}
		}
		this.#continued = '';
		const existing = this.history.find((h) => h.sessionId === this.sessionId);
		const now = Date.now();
		const entry: HistoryEntry = existing ?? {
			sessionId: this.sessionId,
			agent: this.agentId,
			agentName: this.agentName,
			cwd: this.cwd,
			title: text.replace(/\s+/g, ' ').slice(0, 60),
			updated: now,
			titleAt: now,
			// The device records sessions in the app's folder under this name.
			...(this.inAppFolder ? { record: recordFile(this.sessionId) } : {})
		};
		entry.updated = now;
		this.history = this.#commitHistory([entry, ...this.history.filter((h) => h.sessionId !== entry.sessionId)]).entries;
	}

	/** The one way out for changes to the list shared by every tab. */
	#commitHistory(entries: HistoryEntry[], forgotten: string[] = []): SyncState<HistoryEntry> {
		return this.s.sync.publish(this.pairing?.current ?? '', entries, forgotten);
	}

	forgetHistory(entry: HistoryEntry) {
		if (this.device) dropTranscript(this.device.id, entry.sessionId);
		// The computer keeps its record; every tab's list stops showing it.
		const forgotten = entry.record ? [...loadJson<string[]>(this.#forgottenKey(), []), entry.sessionId] : [];
		this.history = this.#commitHistory(this.history.filter((h) => h.sessionId !== entry.sessionId), forgotten).entries;
	}

	/** Name the current conversation (the `set_conversation_title` tool).
	 * `locked`: the person named it, so this changes nothing. */
	setConversationTitle(title: string): 'set' | 'unchanged' | 'locked' | 'none' {
		const id = this.conversation;
		if (!id) return 'none';
		const entry = this.history.find((h) => h.sessionId === id);
		if (entry?.titleBy === 'user') return 'locked';
		if (entry && entry.titleBy === 'agent' && entry.title === title) return 'unchanged';
		const now = Date.now();
		const next: HistoryEntry = entry
			? { ...($state.snapshot(entry) as HistoryEntry), title, titleBy: 'agent', titleAt: now }
			: { sessionId: id, agent: this.agentId, agentName: this.agentName, cwd: this.cwd, title, updated: now, titleAt: now, titleBy: 'agent', ...(this.inAppFolder ? { record: recordFile(id) } : {}) };
		this.history = this.#commitHistory([next, ...this.history.filter((h) => h.sessionId !== id)]).entries;
		// Another tab may have locked it at the same instant: the merge keeps
		// the person's title, so report what actually happened.
		return this.history.find((h) => h.sessionId === id)?.titleBy === 'user' ? 'locked' : 'set';
	}

	/** The person renamed a conversation (`Sidebar`): their title is final. */
	renameConversation(sessionId: string, title: string) {
		const text = title.replace(/\s+/g, ' ').trim().slice(0, 80);
		const entry = this.history.find((h) => h.sessionId === sessionId);
		if (!entry || !text) return;
		if (entry.titleBy === 'user' && entry.title === text) return;
		const next: HistoryEntry = { ...($state.snapshot(entry) as HistoryEntry), title: text, titleBy: 'user', titleAt: Date.now() };
		this.history = this.#commitHistory([next, ...this.history.filter((h) => h.sessionId !== sessionId)]).entries;
	}
}


/** What the page's conversations share: the pairing and the device, the
 * history, the app's goals, the page tools' data, voice settings. */
class Shared {
	relay = $state(localStorage.getItem('webacp.relay') ?? (import.meta.env.DEV ? 'ws://127.0.0.1:8787' : PUBLIC_RELAY));
	pairing = $state<Pairing | null>(null);
	online = $state<Record<string, boolean | undefined>>({});
	pairState = $state<'idle' | 'starting' | 'waiting' | 'ended'>('idle');
	pairCode = $state('');
	pairNote = $state('');
	/** The wallet sign-in for this relay (account.ts), and what the relay says of it. */
	account = $state<Account | null>(null);
	accountState = $state<AccountState | null>(null);
	accountNote = $state('');
	upgrade = $state('');
	signingIn = $state(false);
	adding = $state(false);
	checkNotice = $state('');
	/** Pairing through a device's QR code (`webacp link`). */
	joining = $state(false);
	pairRun = 0;
	info = $state<DeviceInfo | null>(null);
	/** The computer getting speech (`installSpeech`): bytes so far and in all. */
	speechInstalls = $state<Record<string, SpeechInstall>>({});
	/** The person's model / effort choices, per agent. */
	choices: Record<string, Record<string, string>> = loadJson('webacp.choices', {});
	/** Offer a run this page left behind (only right after the page loads). */
	offerResume = $state(true);
	history = $state<HistoryEntry[]>([]);
	/** The app's goals and the proposals waiting for the person (its own folder). */
	goals = $state<Goal[]>([]);
	proposals = $state<Proposal[]>([]);
	notes = new Notes();
	enabled = $state<Record<string, boolean>>(loadEnabled());
	toolLog = $state<{ name: string; detail: string; at: string }[]>([]);
	toasts = $state<{ id: number; text: string }[]>([]);
	/** What the person sent before, newest last (↑ / ↓ in the composer). */
	prompts = $state<string[]>(loadJson('webacp.prompts', []));
	/** Folders sessions ran in lately, newest first. */
	recentFolders = $state<string[]>(loadJson('webacp.folders', []));
	// Speech is the page's (webacp DESIGN.md §13): this browser reads replies aloud and hears voice messages; while
	// its model downloads, or where it cannot run, the agent gets the recording as a file on the computer.
	/** A voice conversation: replies are spoken, then it listens again. */
	voiceMode = $state(false);
	/** The agent message being read aloud (its item id). */
	speakingId = $state(0);
	speaking = $state(false);
	speaker = new Speaker(null);
	updating = $state(false);
	updateTried = new Set<string>();
	restoreTried = false;
	/** Whether the page is visible and focused: a conversation waiting in
	 * another tab, or with the window in the background, counts as "away". */
	visible = $state(typeof document !== 'undefined' ? document.visibilityState === 'visible' : true);
	focused = $state(typeof document !== 'undefined' ? document.hasFocus() : true);
	/** The person turned on "tell me when a conversation needs me". */
	notifyOn = $state(localStorage.getItem('webacp.notify') === 'on');
	/** The list is shared by every tab of this app; the pointer to "this
	 * tab's conversation" is not (it lives in sessionStorage, see Chat). */
	readonly sync = new HistorySync<HistoryEntry>({ resolve: resolveHistoryEntry, keep: isUserTitle });

	constructor() {
		this.speaker.onchange = (speaking) => {
			this.speaking = speaking;
			if (!speaking) this.speakingId = 0;
		};
		this.speaker.onerror = (error) => {
			console.warn('speech on the computer failed:', error);
			const id = nextItemId++;
			this.toasts.push({ id, text: `Speech on the computer failed: ${error}` });
			setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), 8000);
		};
		if (typeof document !== 'undefined') {
			document.addEventListener('visibilitychange', () => (this.visible = document.visibilityState === 'visible'));
			window.addEventListener('focus', () => (this.focused = true));
			window.addEventListener('blur', () => (this.focused = false));
			window.addEventListener('storage', (event) => {
				if (event.key === 'webacp.notify') this.notifyOn = event.newValue === 'on';
			});
		}
		$effect.root(() => {
			let unwatch: (() => void) | null = null;
			let watched = '';
			$effect(() => {
				const key = this.pairing?.current ?? '';
				if (key === watched) return;
				unwatch?.();
				watched = key;
				unwatch = key ? this.sync.watch(key, (state) => { this.history = state.entries; }) : null;
			});
		});
	}
}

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

/** The file the device records a session in (`.webacp/conversations/`). */
const recordFile = (sessionId: string) => `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')}.jsonl`;

function loadJson<T>(key: string, fallback: T): T {
	try {
		return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
	} catch {
		return fallback;
	}
}

function loadSessionJson<T>(key: string, fallback: T): T {
	try {
		return JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? fallback;
	} catch {
		return fallback;
	}
}

function loadEnabled(): Record<string, boolean> {
	try {
		return JSON.parse(localStorage.getItem('webacp.tools') ?? '{}');
	} catch {
		return {};
	}
}

function summarize(args: unknown) {
	const text = JSON.stringify(args ?? {});
	return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

function readModes(session: any) {
	if (session?.modes) return { current: session.modes.currentModeId, available: session.modes.availableModes };
	const option = session?.configOptions?.find((o: any) => o.id === 'mode');
	if (option) return { current: option.currentValue, available: option.options.map((o: any) => ({ id: o.value, name: o.name })) };
	return null;
}
