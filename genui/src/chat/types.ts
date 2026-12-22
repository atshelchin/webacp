import type { ComputerSpeech } from './computer-speech.ts';
// The chat core's public API. Views read signals (`.get()` inside an `effect`
// re-runs on change) and call methods; nothing here touches the DOM except
// through the seams in `ChatEnv`. Start with `createHub` (./hub.ts).
//
// Conventions
// - Every item has a stable numeric `id`. Items are immutable: a change
//   replaces the item object (and the array), never mutates it, so a view can
//   diff `items` by id and object identity.
// - Methods never throw for the person's ordinary actions: problems become a
//   `notice` item or a toast. Methods that return a Promise resolve when the
//   step is done; awaiting them is optional.
// - Text the engine writes (notices, outcomes) is in the hub's language
//   (`HubOptions.lang`); agent text is never translated and is untrusted:
//   render it with textContent / `renderRich`, never as HTML.
import type { Capability } from '../core/actions.ts';
import type { Json, UIEvent } from '../core/protocol.ts';
import type { ReadonlySignal } from '../signal.ts';
import type { KvBackend } from '../storage.ts';
import type { Surfaces, SurfacesOptions } from '../core/surfaces.ts';
import type { WebSocketFactory } from '../../../clients/ts/connection.ts';
import type { ExtractedDoc } from './attachments.ts';
import type { ReadAlong } from './read-along.ts';

// ---- Items (the thread) --------------------------------------------------------

/** What the person sent, as shown in their bubble. */
export interface SentAttachment {
	name: string;
	kind: 'image' | 'text' | 'other';
	/** Images: a data URL (kept in the transcript). */
	src?: string;
	/** Pasted long text: the text itself (shown as a card). */
	pasted?: string;
	mime?: string;
	size?: number;
	/** Attached text files: previewable text body. */
	text?: string;
	/** Browser-local object URL for preview/download in this session. */
	url?: string;
	/** Base64 binary body (up to MAX_KEPT_BINARY_BYTES) so preview survives reload. */
	data?: string;
	/** Saved path on the computer (`_webacp/file/upload`) for reloading large files via `_webacp/file/read`. */
	path?: string;
}

/** One speaker turn of a transcribed voice message (device diarization, §3.8). */
export interface VoiceSegment {
	start: number;
	end: number;
	speaker: number;
	text: string;
	/** The main speaker (the person). */
	main: boolean;
}

export interface UserItem {
	kind: 'user';
	id: number;
	/** For a voice message: empty until the device's transcript arrives. */
	text: string;
	attachments?: SentAttachment[];
	/** A voice message: `url` plays it (a blob URL); `data` is kept for short recordings (< 2 MB) so it plays after a reload. */
	audio?: { url: string; seconds: number; data?: string; mime?: string };
	segments?: VoiceSegment[];
	/** A voice message no transcript will come for: the agent hears it, or transcribes the file the
	 * device saved (WebACP 0.7+, §3.8). Without it, a voice message without `text` waits for the device's words. */
	heard?: 'agent';
	/** Sent from another browser on the same agent (its label), shown only while several are attached (§3.13). */
	from?: string;
}

/** The agent's reply text (Markdown with rich blocks), streamed: appended chunk by chunk.
 * It is still streaming while it is the last item and `busy` is true. */
export interface AgentItem {
	kind: 'agent';
	id: number;
	text: string;
}

/** The agent's thinking. `ended` is set when anything else follows. */
export interface ThoughtItem {
	kind: 'thought';
	id: number;
	text: string;
	started: number;
	ended?: number;
}

/** A tool call's content, normalized from ACP's `ToolCallContent`. */
export type ToolContent =
	| { type: 'text'; text: string }
	| { type: 'image'; mimeType: string; data: string }
	| { type: 'diff'; path: string; oldText: string | null; newText: string }
	/** A terminal the agent runs (ACP); the page has no terminal: show a placeholder. */
	| { type: 'terminal'; terminalId: string };

export interface ToolItem {
	kind: 'tool';
	id: number;
	callId: string;
	title: string;
	/** ACP: pending | in_progress | completed | failed (other strings possible). */
	status: string;
	/** ACP tool kind: read | edit | delete | move | search | execute | think | fetch | other. */
	toolKind?: string;
	content: ToolContent[];
	rawInput?: unknown;
	/** When the call is one of this page's own tools: its name (e.g. "ui_render"); views may show these more quietly. */
	own?: string;
}

export interface PermissionOption {
	optionId: string;
	name: string;
	/** ACP: allow_once | allow_always | reject_once | reject_always. */
	kind: string;
}

export interface PermissionItem {
	kind: 'permission';
	id: number;
	/** The request's JSON-RPC id (as a string). */
	rpcId: string;
	callId?: string;
	title: string;
	/** The tool's input, as text (≤ 2000 chars), when the agent gave one. */
	detail?: string;
	options: PermissionOption[];
	/** Set once answered: the chosen option's name, or why it closed (cancelled, expired…). Absent: waiting. */
	answer?: string;
	/** When the device answers `cancelled` by itself (5 minutes, §3.5), in ms since the epoch. */
	expiresAt: number;
}

export interface PlanEntry {
	content: string;
	/** pending | in_progress | completed */
	status: string;
	priority?: string;
}

export interface PlanItem {
	kind: 'plan';
	id: number;
	entries: PlanEntry[];
}

export interface NoticeItem {
	kind: 'notice';
	id: number;
	text: string;
	tone: 'info' | 'error';
}

/** A `ui_ask` question: rendered as a GenUI block (mount `documentId` like a `ui` item). */
export interface FormItem {
	kind: 'form';
	id: number;
	documentId: string;
	title?: string;
	/** Absent: waiting for the person; null: skipped/dismissed; else the answer. */
	values?: Record<string, Json> | null;
}

/** What a device tool asks the person to do (the card's content). */
export type DeviceRequest =
	| { action: 'camera'; facing?: 'user' | 'environment' }
	| { action: 'files'; accept?: string; multiple?: boolean }
	| { action: 'open_url'; url: string }
	| { action: 'scan'; kinds?: ('qr' | 'lumen')[] };

/** A card the person must act on before the agent's tool call continues. */
export interface DeviceItem {
	kind: 'device';
	id: number;
	request: DeviceRequest;
	/** Absent: waiting; else what happened (e.g. "Photo sent", "Declined: …"). */
	outcome?: string;
}

export interface ImageItem {
	kind: 'image';
	id: number;
	/** A data: URL (validated image MIME type). */
	src: string;
	from: 'agent' | 'user';
}

/** A text file the agent named, opened by the person (`openFile`). */
export interface FileItem {
	kind: 'file';
	id: number;
	name: string;
	mime: string;
	size: number;
	text: string;
	/** The line the link named (`src/a.ts:12`): shown and marked first. */
	line?: number;
}

/** A file the agent named, too big to open whole, read from the computer in parts (WebACP 0.9+,
 * `file/read` with `offset`; ./file-open.ts): progress and Cancel, then audio and video play here,
 * anything else downloads. Only while this page is open (`url` is a `blob:` URL). */
export interface TransferItem {
	kind: 'transfer';
	id: number;
	name: string;
	mime: string;
	size: number;
	/** Bytes read so far. */
	read: number;
	/** `large`: more than this page assembles in memory, not read. */
	state: 'reading' | 'done' | 'cancelled' | 'failed' | 'large';
	/** The assembled file (audio and video). */
	url?: string;
	/** Why it failed, for the person. */
	error?: string;
}

/** A computer whose webacp is too old to update itself: the command that updates it. */
export interface UpdateItem {
	kind: 'update';
	id: number;
	device: string;
	version: string;
	/** The feature that needs the update (e.g. "Voice messages"). */
	why: string;
	commands: { unix: string; windows: string };
}

/** A GenUI document block. Its element comes from `HubOptions.mountUi` (or
 * `Conversation.uiElement(documentId)`); `surfaces` renders into it. */
export interface UiItem {
	kind: 'ui';
	id: number;
	documentId: string;
	title?: string;
	/** The document left the live set (evicted); the element shows its last state. */
	closed?: boolean;
}

/** The person's action in a GenUI block (a `dispatch` with its label): shown as their turn. */
export interface ActionItem {
	kind: 'action';
	id: number;
	/** The dispatch label (≤ 200 chars), null when the action has none. */
	label: string | null;
	/** The event name. */
	name: string;
	documentId: string | null;
	/** Done in another browser on the same agent (its label), see UserItem.from. */
	from?: string;
}

export type Item =
	| UserItem
	| AgentItem
	| ThoughtItem
	| ToolItem
	| PermissionItem
	| PlanItem
	| NoticeItem
	| FormItem
	| DeviceItem
	| ImageItem
	| FileItem
	| TransferItem
	| UpdateItem
	| UiItem
	| ActionItem;

export type ItemKind = Item['kind'];
/** A card that waits for the person (it rings a notification while they are elsewhere). */
export type WaitingItem = PermissionItem | FormItem | DeviceItem;

// ---- Composer --------------------------------------------------------------------

import type { Attachment } from '../../../clients/ts/attachments.ts';
export type { Attachment };

/** A voice recording: 16 kHz mono 16-bit WAV. */
export interface Recording {
	/** base64 of the WAV file. */
	data: string;
	mime: 'audio/wav';
	seconds: number;
	/** A blob URL to play it. */
	url: string;
}

/** A message (or UI event) waiting for the agent's turn to end. */
/** How full the agent's context is (ACP `usage_update`, or an estimate). Tokens. */
export interface ContextUsage {
	used: number;
	size: number;
	/** used / size, at most 1. */
	fraction: number;
	/** Cumulative cost of the session, when the agent reports it. */
	cost?: { amount: number; currency: string };
	/** Not reported by the agent: estimated from the characters that passed through this page (÷ 3.5, plus 20k for the agent's own prompt, of an assumed 200k window). */
	estimated: boolean;
}

/** app.json `chat.context`. */
export interface ContextPolicy {
	/** From this fraction of the context on, the composer shows a quiet meter (0.6). */
	warnAt: number;
	/** At the end of the turn that crosses it, tidy up by itself (agents with a compact command); null: never (default). */
	tidyAt: number | null;
}

export interface Queued {
	id: number;
	text: string;
	attachments: Attachment[];
	recording?: Recording;
	/** A UI event from a GenUI block (then `text` is its label or name). */
	event?: UIEvent;
	/** Waiting in the computer's queue (§3.13): its id there. Absent: waiting in this page (for the connection). */
	remote?: string;
	/** Sent by another browser on the agent (its label); absent for this page's own. */
	from?: string;
	/** Sent by the page, not typed: the quiet line the thread shows instead of a bubble. */
	note?: string;
	/** `text` is a slash command (e.g. "/compact"): sent as the prompt's only block. */
	slash?: boolean;
	/** `text` is the page's request to the agent: sent marked as context (§3.4). */
	context?: boolean;
}

/** ↑ / ↓ through earlier prompts (100 kept, newest last); the unsent draft comes back at the end. */
export interface PromptRecall {
	/** The text to show for one step (−1: older, +1: newer), or null when there is nothing to go to. */
	step(direction: -1 | 1, draft: string): string | null;
	/** Escape: back to the draft (null when not browsing). */
	escape(): string | null;
	/** Forget the browsing position (after sending). */
	reset(): void;
	/** −1 while on the draft. */
	readonly index: number;
}

// ---- Device, agent and pickers ---------------------------------------------------

export interface AgentInfo {
	id: string;
	name: string;
	available: boolean;
	deniedModes: string[];
	/** The launch command (fallback text for install hints). */
	command?: string;
	/** It can start without what is installed for it on the computer (`_meta.webacp.bare`, §3.16). */
	bare?: boolean;
}

/** A run this page left on the device, waiting to be resumed (§3.7). */
export interface Parked {
	run: number;
	agent: string;
	sessions: string[];
	parkedSeconds: number;
}

/** `_webacp/info`, sanitized. */
export interface DeviceInfo {
	device: string;
	name: string;
	version: string;
	agents: AgentInfo[];
	roots: string[];
	parked: Parked[];
	/** Agents the device runs at once (0: no limit) and how many run now. */
	/** `parkSeconds`: how long the agent waits after the page leaves (300 on released devices); `terminals`, `queued`: per agent (the unreleased `terminals` patch, else 0). */
	limits: { agents: number; runningAgents: number; parkSeconds: number; terminals: number; queued: number };
	/** What the device can do beyond its version: `terminals` = several pages on one agent (§3.13), from the unreleased `terminals` patch (no release has `features`, 0.8.0 included). */
	features: string[];
	/** The computer's speech engine (`null`: none; absent: device too old); the languages installed; `call`: it takes voice calls (the page sends its microphone, 16 kHz). */
	speech?: { engine: string | null; languages?: string[]; call?: { rate: number } };
	lockRoots: boolean;
	/** This app's own folder: a path, null before it exists, absent when the device has none (< 0.2). */
	workspace?: string | null;
	/** Background memory upkeep (`null`: turned off on the device). */
	memory?: { updating: boolean } | null;
	running: boolean;
	/** The computer takes program keys (`_webacp/account/keys/add`, docs/programs.md); only from a WebACP that has them. */
	programKeys?: true;
}

/** The person's permission mode picker (`session/set_mode`). */
export interface Modes {
	current: string;
	available: { id: string; name: string; description?: string }[];
}

/** A model / thought-level select (`configOptions`, category model | thought_level). */
export interface ConfigChoice {
	id: string;
	name: string;
	category?: string;
	currentValue: string;
	options: { value: string; name: string; description?: string }[];
}

export interface FolderList {
	path: string | null;
	parent: string | null;
	folders: { name: string; path: string }[];
	truncated?: boolean;
	home?: string;
}

export interface BrowseList {
	path: string | null;
	parent: string | null;
	shared?: boolean;
	truncated?: boolean;
	folders: { name: string; path: string; shared: boolean; kind?: string }[];
}

import type { InstallGuide } from '../../../clients/ts/agents.ts';
export type { InstallGuide };

// ---- History ----------------------------------------------------------------------

import type { HistoryEntry, HistoryGroup } from '../../../clients/ts/history.ts';
export type { HistoryEntry, HistoryGroup };

export interface SearchHit {
	entry: HistoryEntry;
	/** Where it matched first. */
	where: 'title' | 'text';
	/** A short excerpt around the match (text hits). */
	snippet?: string;
}

/** A goal in the app's folder (`_webacp/goals`, §3.11). */
export interface Goal {
	file: string;
	title: string;
	status?: string;
	doneWhen?: string;
	kind?: string;
	feedback?: string;
	steps: { total: number; verified: number; selfReported: number };
	waiting: string[];
	toVerify: string[];
	recheck?: { text: string; date: string; due: boolean } | null;
}

/** A proposed change waiting for the person (`_webacp/proposals`). */
export interface Proposal {
	file: string;
	title: string;
	status: string;
	date?: string;
	changes?: string;
	why?: string;
	evidence?: string;
	note?: string;
	text: string;
}

// ---- Status ------------------------------------------------------------------------

/** This conversation's connection. */
export type ConnectionStatus = 'closed' | 'connecting' | 'online' | 'offline';

/** One word for the header / sidebar dot. */
export type Indicator =
	| 'unpaired' // no computer paired
	| 'connecting'
	| 'reconnecting' // dropped, coming back by itself
	| 'offline' // the computer is offline (`webacp up`)
	| 'closed' // not connected (see notices)
	| 'updating' // webacp updates itself on the computer
	| 'resuming' // the agent of the conversation on screen is being taken back (after a reload)
	| 'starting' // the agent / session is starting (not shown while only warming)
	| 'working' // the agent's turn
	| 'waiting' // a card waits for the person
	| 'ready';

export type Phase = 'idle' | 'starting' | 'ready';

/** A conversation's content on its way to the screen: from this browser's copy, or read
 * from the computer's record (`read`: entries so far). `failed`: it could not be read now
 * (`offline`: the computer is not connected); `retryLoad()` tries again. */
export interface LoadState {
	from: 'browser' | 'computer';
	read: number;
	failed?: 'offline' | 'error';
	error?: string;
}

// ---- Voice ---------------------------------------------------------------------------

/** Recording one voice message (composer). */
export interface VoiceMessageState {
	seconds: number;
	/** The last 48 mic levels (0–1), oldest first, for the waveform. */
	levels: number[];
	/** Converting to WAV after stop. */
	preparing: boolean;
}

/** A continuous voice conversation (VoiceBar). */
export interface VoiceConversationState {
	phase: 'starting' | 'listening' | 'muted' | 'error';
	/** A device call's reply is playing here. The browser's speaker has its own signal. */
	speaking?: boolean;
	/** Smoothed mic level 0–1. */
	level: number;
	/** The person has spoken in this turn (a pause or a tap sends it). */
	heard: boolean;
	/** Why the mic is unavailable (phase error). */
	problem: string;
	/** A device call: what the person has said so far in this turn (`_webacp/voice/partial`), '' when none. */
	partial?: string;
	/** A device call: their last words that went to the agent (shown until the reply starts). */
	said?: string;
	/** A device call: the computer lowered the reading because the person may be talking over it. */
	ducked?: boolean;
	/** Phase error: the browser keeps the microphone from this page (the person can allow it in the site's settings). */
	blocked?: boolean;
}

export interface Voice {
	/** Recording a voice message, or null. */
	readonly message: ReadonlySignal<VoiceMessageState | null>;
	/** Start recording a voice message (from a tap: the browser asks for the mic). Max 5 minutes, then it sends. */
	record(): Promise<void>;
	/** Stop and send it with `text` (the composer's draft) and the draft attachments; recordings < 0.5 s are dropped. */
	finish(text?: string): Promise<void>;
	/** Discard the recording. */
	discard(): void;

	/** A voice conversation is on (replies are spoken, then it listens again). */
	readonly conversing: ReadonlySignal<boolean>;
	readonly conversation: ReadonlySignal<VoiceConversationState | null>;
	/** Turn the voice conversation on/off (call from a tap: it unlocks audio). */
	converse(on: boolean): Promise<void>;
	/** The mic button: interrupts the voice, else stops the agent's turn, else sends what was heard. */
	tap(): void;
	/** Mute / unmute the mic during a voice conversation. */
	toggleMute(): void;
	/** What the agent is doing, as a kind of work (never its command), for the voice bar: execute | read | edit | search | fetch | think | show (a block for the page) | other, or '' when idle. */
	readonly working: ReadonlySignal<string>;
	/** A form or a device card waits in the chat. */
	readonly needsChat: ReadonlySignal<boolean>;
	/** Read on every animation frame by the call's picture: the mic's and the computer's voice levels (0–1), and the sentence being said. */
	live(): { mic: number; out: number; saying: string };
	/** The computer can write down what is said, for the message box (`voice-dictate`). */
	readonly canDictate: ReadonlySignal<boolean>;
	/** Dictation into the message box, or null. `partial`: what is being said now, not final yet. */
	readonly dictation: ReadonlySignal<DictationState | null>;
	/** Start dictating (from a tap): each finished phrase goes to `put`; or stop. */
	dictate(on: boolean, put?: (text: string) => void): Promise<void>;
}

export interface DictationState {
	phase: 'starting' | 'listening' | 'error';
	partial: string;
	problem: string;
}

// ---- Conversation ------------------------------------------------------------------------

/** What the person gives a device card (DeviceItem) to finish it. */
export type DeviceResponse =
	| { decline: true; why?: string }
	/** camera: a frame (a <video> showing the stream, a canvas, an ImageBitmap or a Blob). */
	| { photo: CanvasImageSource | Blob }
	| { files: ArrayLike<File> }
	/** open_url: open it (from the click: popups need the gesture). */
	| { open: true }
	/** scan: open the scanner (`openScanner`). */
	| { scan: true };

/** One conversation: its own connection to the device, its own agent and session. */
export interface Conversation {
	/** A sample sentence in one of the computer's voices (Settings' "listen"). */
	sampleVoice(lang: string, voice: string, text: string): Promise<{ mimeType: string; data: string } | null>;
	/** Local id (not the session id). */
	readonly key: number;

	// connection
	readonly status: ReadonlySignal<ConnectionStatus>;
	readonly encrypted: ReadonlySignal<boolean>;
	readonly reconnecting: ReadonlySignal<boolean>;
	/** One word for the header. */
	readonly indicator: ReadonlySignal<Indicator>;
	/** Reconnect now (after a drop). `force`: also when an attempt is still going on (the person's Retry). */
	reconnect(force?: boolean): void;

	// agent and session
	readonly phase: ReadonlySignal<Phase>;
	/** Being made ready in the background before the person writes (show nothing for it). */
	readonly warming: ReadonlySignal<boolean>;
	readonly busy: ReadonlySignal<boolean>;
	readonly sessionId: ReadonlySignal<string>;
	/** The conversation on screen: the session id, or the restored one before its agent is reopened. */
	readonly conversationId: ReadonlySignal<string>;
	/** Its title in the list ("" until it has one). */
	readonly title: ReadonlySignal<string>;
	readonly agentId: ReadonlySignal<string>;
	readonly agentName: ReadonlySignal<string>;
	readonly agent: ReadonlySignal<AgentInfo | undefined>;
	readonly cwd: ReadonlySignal<string>;
	/** The agent works in this app's own folder. */
	readonly inAppFolder: ReadonlySignal<boolean>;
	/** The app works in a project of the person's (`chat.folder`) and none is chosen yet. */
	readonly needsProject: ReadonlySignal<boolean>;
	/** The device keeps app folders (≥ 0.2). */
	readonly hasAppFolder: ReadonlySignal<boolean>;
	readonly modes: ReadonlySignal<Modes | null>;
	readonly configOptions: ReadonlySignal<ConfigChoice[]>;
	readonly promptCaps: ReadonlySignal<{ image?: boolean; audio?: boolean; embeddedContext?: boolean }>;
	/** Has an agent at work or kept for it. */
	readonly live: ReadonlySignal<boolean>;
	/** A run this page left on the device, offered once after loading ("Pick it up"). */
	readonly parked: ReadonlySignal<Parked | null>;
	/** Take a parked run back. */
	resume(parked: Parked): Promise<void>;
	/** The device can update itself / is updating. */
	readonly updating: ReadonlySignal<boolean>;

	// thread
	readonly items: ReadonlySignal<readonly Item[]>;
	/** Set while the conversation's content is still on its way (null once shown). */
	readonly loading: ReadonlySignal<LoadState | null>;
	/** Counts files the person opened from a link: each ends as a card, or a word on why not, at the end of the thread. */
	readonly opened: ReadonlySignal<number>;
	/** Try reading the conversation again after `loading.failed`. */
	retryLoad(): void;
	/** The first card waiting for the person, if any. */
	readonly waitingItem: ReadonlySignal<WaitingItem | undefined>;
	notice(text: string, tone?: 'info' | 'error'): void;
	/** Copyable text of a user / agent / file item ('' otherwise). */
	textOf(itemId: number): string;
	/** Ask the computer about a conversation's context (`_webacp/context*`, WebACP PROTOCOL §3.16); rejects while it is offline. */
	askContext(method: string, params: Record<string, unknown>): Promise<any>;

	// composer
	readonly draftAttachments: ReadonlySignal<Attachment[]>;
	/** Read files into the draft (images re-encoded as needed, text files as text). */
	addFiles(files: ArrayLike<File>): Promise<void>;
	/** A paste: long text (≥ 1500 chars or > 20 lines) becomes a card in the draft and true is returned (prevent the default paste then). */
	addPastedText(text: string): boolean;
	removeAttachment(id: number): void;
	/** Send `text` with the draft attachments (cleared) and an optional recording. While the agent works it waits in `queued`. */
	send(text: string, options?: { attachments?: Attachment[]; recording?: Recording }): Promise<void>;
	readonly queued: ReadonlySignal<readonly Queued[]>;
	/** Stop the agent's turn and send this queued message at once. */
	sendNow(queuedId: number): void;
	unqueue(queuedId: number): void;
	/** Stop the agent's turn (`session/cancel`); open permission requests are answered cancelled. */
	cancel(): void;
	/** Empty this conversation in place (its agent ends). */
	reset(): Promise<void>;
	/** ↑ / ↓ prompt history for this composer. */
	readonly recall: PromptRecall;

	// cards
	answerPermission(itemId: number, optionId: string | null): void;
	answerDevice(itemId: number, response: DeviceResponse): Promise<void>;

	/** Whether this conversation can go on in a session started without what is installed for its agent. */
	readonly canGoBare: boolean;
	/** Go on in such a session, handed the conversation so far (§3.16); false when it cannot. */
	continueBare(): Promise<boolean>;

	// pickers
	setAgent(id: string): Promise<void>;
	setOption(configId: string, value: string): Promise<void>;
	setMode(id: string): Promise<void>;
	useFolder(path: string): Promise<void>;
	/** Work in this app's own folder (made on first use). */
	useAppFolder(): Promise<void>;
	/** Subfolders inside the shared folders (no path: the shared folders). */
	listFolders(path?: string | null): Promise<FolderList>;
	/** Folders anywhere on the computer, to share one (≥ 0.1.4; refused with lockRoots). */
	browse(path?: string | null): Promise<BrowseList>;
	createFolder(parent: string, name: string): Promise<string>;
	/** Share a folder (refused when the device locks its roots). Resolves with the path added. */
	addRoot(path: string): Promise<string>;
	removeRoot(path: string): Promise<void>;
	/** Open a file the agent named: an image or text appears in the thread, audio and video play in it
	 * (a big file is read in parts on WebACP 0.9+), anything else downloads. */
	/** Open a file the agent named: a path on the computer, with perhaps a line after it (`src/a.ts:12`). */
	openFile(path: string): void;
	/** Extract Markdown / spreadsheet tables / slides from a PDF or Office document (`_webacp/file/extract`). */
	extractDocument(params: { path?: string; base64?: string; name?: string; pages?: string; sheet?: string; rows?: string; maxChars?: number }): Promise<ExtractedDoc>;
	/** Call a zero-dependency Bun TypeScript endpoint in this app's `api/` folder (`_webacp/api`). */
	callAppApi(req: { path: string; method?: string; query?: Record<string, string>; headers?: Record<string, string>; body?: unknown }): Promise<{ status: number; ok: boolean; headers: Record<string, string>; body: unknown }>;
	/** Stop reading a file in parts (a `transfer` item). */
	cancelTransfer(itemId: number): void;
	/** Re-ask the device for its agents (after installing one). */
	refreshAgents(): Promise<void>;

	// speech
	/** Read one agent reply aloud (again: stop). Call from a tap. */
	readAloud(itemId: number): void;
	/** A block's `speak` action (RuntimeOptions.speak): `text` read at once in the person's voice, no
	 * agent, nothing in the thread; stops what was read. `ended` runs once. Returns what stops it. */
	speakText(text: string, lang: string | undefined, ended: () => void): () => void;
	readonly voice: Voice;

	// context use (how full the agent's context is)
	/** The agent's latest `usage_update` for this session, or an estimate (`estimated`) from
	 * what passed through this page when the agent reports none; null before anything. */
	readonly usage: ReadonlySignal<ContextUsage | null>;
	/** From app.json `chat.context`, with its defaults. */
	readonly contextPolicy: ContextPolicy;
	/** The agent offers a `compact` command: `tidy()` works. */
	readonly canTidy: ReadonlySignal<boolean>;
	/** A tidy-up or a hand-over is running. */
	readonly tidying: ReadonlySignal<boolean>;
	/** Has the agent compact this conversation ("/compact", a turn of its own shown as a quiet
	 * line). Only when idle with nothing waiting; resolves when done. */
	tidy(): Promise<void>;
	/** For agents that cannot compact: asks the agent for a short hand-over, then opens a new
	 * conversation whose first prompt carries it (and the block in use, shown there again). */
	continueFresh(): Promise<void>;

	// GenUI blocks
	/** This conversation's documents (one per `ui` / `form` item). */
	readonly surfaces: Surfaces;
	/** The element a `ui` / `form` item's document renders into. */
	uiElement(documentId: string): HTMLElement | undefined;

	// several browsers on one agent (§3.13)
	/** The browsers on this conversation's agent, this one included (empty: unknown or alone on an older device). */
	readonly terminals: ReadonlySignal<TerminalInfo[]>;
}

export interface TerminalInfo {
	label: string;
	/** This page. */
	me: boolean;
}

// ---- Hub ------------------------------------------------------------------------------------

export interface PairedDevice {
	id: string;
	name?: string;
	/** Name, with a short id when two devices share it. */
	label: string;
	/** Presence (refreshed every 20 s); undefined when unknown. */
	online?: boolean;
	current: boolean;
	/** How this browser reaches it: paired with a code, or as its owner's (signed in, §2.8). */
	via: 'pairing' | 'account';
}

export interface PairingState {
	state: 'idle' | 'starting' | 'waiting' | 'ended';
	/** The pairing code while waiting. */
	code: string;
	commands: { unix: string; windows: string; installed: string } | null;
	expires?: number;
	/** Why it ended (declined, expired, an error, a revoked pairing). */
	note: string;
	/** Pairing another computer (one is paired already). */
	adding: boolean;
	/** Pairing through an invitation (QR code / #join link). */
	joining: boolean;
	/** The pairing check's six digits, once the computer answered (webacp §2.2): shown while the person
	 * compares them on the computer and approves there; empty before. */
	checkCode: string;
}

/** The last approval: both sides show this six-digit code. */
export interface CheckNotice {
	device: string;
	name?: string;
	code: string;
}

export interface Toast {
	id: number;
	text: string;
	tone: string;
}

export interface ToolInfo {
	/** The protocol name the agent calls. */
	name: string;
	group: 'interface' | 'device' | 'schedule';
	/** For the person, in the hub's language. */
	label: string;
	/** For the agent, in English. */
	description: string;
	enabled: boolean;
}

export interface ToolGroupInfo {
	id: ToolInfo['group'];
	/** In the hub's language, like its description. */
	title: string;
	description: string;
}

export interface ToolLogEntry {
	/** A page tool's name, or what happened, in the hub's language. */
	name: string;
	detail: string;
	at: number;
}

export interface Hub {
	/** Load the pairing and history, then connect (nothing connects before this). */
	start(): Promise<void>;
	/** The pairing is loaded and the tab's last conversation is back from this browser (before any connection). */
	readonly ready: ReadonlySignal<boolean>;
	/** The computer's list of recorded conversations is being merged in. */
	readonly syncing: ReadonlySignal<boolean>;
	/** The computer's list was merged in once (or it keeps none). */
	readonly listed: ReadonlySignal<boolean>;
	/** Close every connection and timer. */
	stop(): void;

	// pairing and devices
	readonly relay: ReadonlySignal<string>;
	/** The relays the app allows (`agent.relay` first, then `agent.relays`). */
	readonly relays: readonly string[];
	/** Use another of `relays` (its own pairing); any other is refused. */
	setRelay(url: string): Promise<void>;
	readonly devices: ReadonlySignal<PairedDevice[]>;
	readonly device: ReadonlySignal<PairedDevice | null>;
	readonly pairing: ReadonlySignal<PairingState>;
	/** Set when a pairing is approved; cleared by `dismissCheckNotice` or the person's next message. */
	readonly checkNotice: ReadonlySignal<CheckNotice | null>;
	dismissCheckNotice(): void;
	beginPairing(options?: { adding?: boolean; invite?: string }): Promise<void>;
	cancelPairing(): void;
	/** A scanned or pasted invitation (`webacp:join?invite=…` or a link with `#join=`): pairs and returns true, or false when it is not one. */
	join(text: string): boolean;
	forgetDevice(): Promise<void>;
	selectDevice(id: string): Promise<void>;
	refreshPresence(): Promise<void>;
	/** The current device's `_webacp/info`. */
	readonly info: ReadonlySignal<DeviceInfo | null>;
	/** An agent's name on the current computer: from its `_webacp/info`, or as last seen there (offline, a fresh load). */
	agentNameOf(id: string): string;

	// conversations
	readonly conversations: ReadonlySignal<Conversation[]>;
	readonly current: ReadonlySignal<Conversation>;
	/** A new, empty conversation (the current one goes on in the background). */
	newConversation(options?: { agentId?: string; cwd?: string }): Promise<Conversation>;
	/** Show a conversation from the list (live one here, or opened). */
	openHistory(entry: HistoryEntry | string): Promise<void>;
	/** Bring a conversation forward (a notification click). */
	reveal(sessionId: string): boolean;
	/** How a listed conversation is doing on this page when it is live here and not on screen. */
	liveOf(sessionId: string): 'waiting' | 'busy' | 'live' | null;
	/** Conversations that are a scheduled task's latest run, not opened yet. */
	readonly unseenRuns: ReadonlySignal<ReadonlySet<string>>;

	// history
	readonly history: ReadonlySignal<HistoryEntry[]>;
	readonly historyGroups: ReadonlySignal<HistoryGroup[]>;
	/** Titles and this browser's kept transcripts. */
	search(query: string): Promise<SearchHit[]>;
	rename(sessionId: string, title: string): void;
	forget(sessionId: string): void;

	// the app's folder
	readonly goals: ReadonlySignal<Goal[]>;
	readonly proposals: ReadonlySignal<Proposal[]>;
	loadLoop(): Promise<void>;
	answerProposal(file: string, answer: 'approved' | 'declined', note?: string): Promise<void>;

	// page tools
	readonly toolGroups: readonly ToolGroupInfo[];
	readonly tools: ReadonlySignal<ToolInfo[]>;
	setToolEnabled(name: string, on: boolean): Promise<void>;
	readonly toolLog: ReadonlySignal<ToolLogEntry[]>;

	// shared bits
	readonly toasts: ReadonlySignal<Toast[]>;
	toast(text: string, tone?: string): void;
	dismissToast(id: number): void;
	/** Earlier prompts, newest last (100). */
	readonly prompts: ReadonlySignal<string[]>;
	/** Folders sessions ran in lately, newest first (8). */
	readonly recentFolders: ReadonlySignal<string[]>;
	/** Whose voice reads replies, as chosen (device-voice.ts readsAloudWith decides with the device). */
	readonly voiceOut: ReadonlySignal<'computer' | 'browser'>;
	/** The person chose one (else the computer's when it speaks with its own models, 0.10+). */
	readonly voiceOutChosen: ReadonlySignal<boolean>;
	setVoiceOut(choice: 'computer' | 'browser'): void;
	/** When a voice conversation sends what the person said: when they finish (judged by the page), or on their tap. */
	readonly voiceSend: ReadonlySignal<'auto' | 'tap'>;
	setVoiceSend(choice: 'auto' | 'tap'): void;
	/** How the person cuts in while the agent speaks (`_webacp/voice/call` `bargeIn`). */
	readonly callCutIn: ReadonlySignal<'natural' | 'wake' | 'tap'>;
	setCallCutIn(mode: 'natural' | 'wake' | 'tap'): void;
	/** The wake words for `wake` (empty: the agent's name). */
	readonly callWakeWord: ReadonlySignal<string>;
	setCallWakeWord(words: string): void;
	/** Soft cue sounds in a call. */
	readonly callCues: ReadonlySignal<boolean>;
	setCallCues(on: boolean): void;
	/** How long a silence (seconds) means the person is done: one of PAUSE_CHOICES; the page only ever waits longer. */
	readonly voicePause: ReadonlySignal<number>;
	setVoicePause(seconds: number): void;
	/** The computer's speech languages and voices (webacp 0.10+): null until `loadComputerSpeech` answered. */
	readonly computerSpeech: ReadonlySignal<ComputerSpeech | null>;
	loadComputerSpeech(): Promise<ComputerSpeech | null>;
	/** Downloads a language's speech on the computer (progress in `computerSpeech.installing`). */
	installSpeech(lang: string): Promise<void>;
	/** The computer voice chosen per language, sent with every reading and call. */
	readonly computerVoices: ReadonlySignal<Record<string, string>>;
	setComputerVoice(lang: string, voice: string): void;
	readonly speaking: ReadonlySignal<boolean>;
	/** The agent item being read aloud (0: none). */
	readonly speakingId: ReadonlySignal<number>;
	stopSpeaking(): void;
	/** Reading aloud with the word being said (src/chat/read-along.ts): the views feed it what they show and follow its progress.
	 * Before the voice chunk is loaded (`speech()`): one that only stops (nothing is being read). */
	readonly readAlong: ReadAlong;
	/** Loads the voice chunk (./voice-kit.ts), once: then `readAlong` is the real one. Reading aloud and a voice conversation load it themselves. */
	speech(): Promise<void>;
	/** "Tell me when a conversation needs me" is on. */
	readonly notifyOn: ReadonlySignal<boolean>;
	/** From a click: asks the browser; returns what happened. */
	enableNotifications(): Promise<'granted' | 'denied' | 'unsupported' | 'default'>;
	/** How to install an agent the computer lacks. */
	installGuide(agentId: string): InstallGuide;
	/** Publishes `$account` into every conversation's GenUI blocks (null: no account). */
	setAccount(value: Json | null): void;

	// connecting as the computers' owner (WebACP accounts, §2.8)
	/** What connecting by account looks like now (see `AccountView`). */
	readonly accountView: ReadonlySignal<AccountView>;
	/** The computer was only paired (no owner) and its free week on the relay is over (4005 `sign_in:`): set until it connects again. */
	readonly weekOver: ReadonlySignal<{ upgrade: string | null } | null>;
	/** Ask the relay for the owner's computers again. */
	refreshAccount(): Promise<void>;
	/** The browsers the owner let use the current computer (`_webacp/account`); null when it cannot say. */
	signedInBrowsers(): Promise<SignedInBrowser[] | null>;
	/** Revoke one browser's permission (on the computer and at the relay). */
	revokeBrowser(key: string): Promise<void>;
	/** Revoke every other browser listed by the current computer. */
	revokeOtherBrowsers(): Promise<number>;
	/** Signing out: this browser's permission ends now (the relay, and the computer it is connected to by account). */
	revokeThisBrowser(): Promise<void>;
	/** The sign-in changed (a new permission, or none): the owner's computers again. */
	accountChanged(): void;
	/** From a click: sign in again, for a permission this browser lacks (`AccountView.needsGrant`). */
	accountSignIn(): void;
	/** Program keys (src/chat/program-keys.ts, a chunk loaded here); null when the app turned them off (`chat.programKeys: false`). */
	programKeys(): Promise<ProgramKeys | null>;
	/** Scheduled tasks on the person's computer (src/chat/tasks.ts, a chunk loaded here). */
	tasks(): Promise<Tasks>;
	/** Notifications while the page is closed (src/chat/push.ts, a chunk loaded here). */
	push(): Promise<Push>;
}

/** Connecting by account, for the views. */
export interface AccountView {
	/** off: no sign-in or the app has no account; mismatch: this browser's session was issued by another
	 * sub3 than the relay trusts (people sign in where the relay trusts, so only a leftover session can
	 * be): it is never sent, and `needsGrant` asks for one fresh sign-in; unsupported: an older relay;
	 * loading; ready; refused / error: the relay refused the sign-in or could not be asked (`reason`);
	 * revoked: this browser's permission was revoked. */
	state: 'off' | 'mismatch' | 'unsupported' | 'loading' | 'ready' | 'refused' | 'error' | 'revoked';
	reason?: string;
	/** The owner's computers (signed in to WebACP with this wallet). */
	computers: number;
	/** WebACP's own membership (not the app's subscription). */
	webacp?: { trialEnds: number | null; member: boolean | null; allowed: boolean; upgrade: string | null };
	/** A computer needs the owner's permission this browser does not have (signed in before it was asked for): one sign-in. */
	needsGrant: boolean;
}

export interface SignedInBrowser {
	key: string;
	origin: string;
	label: string;
	/** Unix ms. */
	issued: number;
	expires: number;
	firstUsed: number;
	lastUsed: number;
	/** This browser. */
	self: boolean;
}

/** The signed-in wallet's link to WebACP accounts (main.ts): read whenever the hub needs it. */
export interface AccountLink {
	/** The session token, the owner's address and permission for `key`, or null (signed out). */
	session(): { address: string; token: string; grant: { message: string; signature: string; expires: number; key: string } | null } | null;
	/** Why the token must not go to the relay (issued by another sub3 than it trusts: sign in again), or null. */
	mismatch(): string | null;
	/** This browser's key for accounts (one per origin and relay; made when missing). */
	browserKey(relay: string): Promise<{ keys: CryptoKeyPair; key: string }>;
	/** How this browser names itself to the computer and other browsers ("Chrome on macOS"). */
	label: string;
	/** From a click: sign in again (a fresh permission for this browser's key). */
	signIn(): void;
	/** This browser's permission was revoked: a new key, and the person signs in again. */
	revoked(): void;
	/** Call from a click: the owner's signature letting a program's key `key` act for them at this
	 * site, on the computer `device` only (the label `program-<device>`), for `days` days (sub3 popup;
	 * clients/ts/sub3.ts `programGrant`). Rejects with sub3's error codes (`blocked`, `cancelled`, `closed`,
	 * `unsupported`, `invalid`…). Absent: the app cannot ask. */
	programGrant?(key: string, days: number, device: string): Promise<{ address: string; message: string; signature: string; expires: number }>;
}

// ---- Program keys (WebACP program keys, docs/programs.md) --------------------------------------

/** Why this page cannot make a program key now: offline (not connected to the computer);
 * signed-out (nobody signed in with the wallet here); pairing (connected by a pairing code and the
 * app has no sign-in at all); not-owner (the computer is not signed in to WebACP with this wallet);
 * old-device (the computer's WebACP has no program keys); sub3 (sub3 answered with a browser
 * sign-in: it cannot make program keys). */
export type ProgramKeysWhyNot = 'offline' | 'signed-out' | 'pairing' | 'not-owner' | 'old-device' | 'sub3';

export type ProgramKeysState = { can: true } | { can: false; why: ProgramKeysWhyNot };

/** A program key the computer holds (`_webacp/account`, `kind: "program"`). Times are Unix ms (0: never). */
export interface ProgramKeyInfo {
	key: string;
	name: string;
	origin: string;
	issued: number;
	expires: number;
	firstUsed: number;
	lastUsed: number;
}

/** What went wrong making or revoking a key: a code for the view's words, and the computer's own reason when it gave one. */
export type ProgramKeyErrorCode = 'not-allowed' | 'name' | 'days' | 'blocked' | 'cancelled' | 'sub3' | 'wallet' | 'refused' | 'offline' | 'failed';

/** The engine's part for program keys (src/chat/program-keys.ts, loaded on first use). */
export interface ProgramKeys {
	/** Whether a key can be made now, and why not. */
	readonly state: ReadonlySignal<ProgramKeysState>;
	/** Bumped when the computer's keys changed (made or revoked here). */
	readonly changed: ReadonlySignal<number>;
	/** Make the key pair now (the panel opened), so the click that creates a key opens sub3's popup at once. */
	prepare(): Promise<void>;
	/** Forget the prepared pair (the panel closed). */
	discard(): void;
	/** From a click: asks sub3 for the owner's signature (popup), registers the key on the computer and
	 * returns the secret string, once. Nothing keeps a copy. Throws an Error with `code: ProgramKeyErrorCode`. */
	create(name: string, days: 30 | 90 | 365): Promise<string>;
	/** The computer's program keys; null when it cannot say now. Also learns the computer's owner (for `state`). */
	list(): Promise<ProgramKeyInfo[] | null>;
	/** Revoke one, on the computer and at the relay. */
	revoke(key: string): Promise<void>;
	/** "sub3 cannot make program keys" was remembered: try again. */
	retrySub3(): void;
}

// ---- Scheduled tasks and push (the unreleased `tasks-push` device patch; src/chat/tasks.ts, push.ts) ----

/** When a task runs, by the computer's clock. `daily`: `time` is "HH:MM", `days` 0 (Sunday)–6, absent = every day. */
export type TaskSchedule = { kind: 'daily'; time: string; days?: number[] } | { kind: 'interval'; minutes: number } | { kind: 'once'; at: number };

/** How a task's latest run ended. `needs_you`: it ended, but the computer refused something it asked for. */
export interface TaskRun {
	at: number;
	ended: number;
	status: 'done' | 'needs_you' | 'failed';
	/** The run's recorded conversation. */
	sessionId: string | null;
	/** The first line of what the agent said last (at most 200 characters). */
	summary: string;
	/** What the computer refused, one line each. */
	refused: string[];
	/** The computer started the agent without the person's own allow rules, commands and network
	 * (it can for some agents). False: the agent's own rules applied to this run. */
	contained: boolean;
	seen: boolean;
}

export interface Task {
	id: string;
	title: string;
	prompt: string;
	schedule: TaskSchedule;
	enabled: boolean;
	agent?: string;
	created: number;
	/** The next run (ms); null when off or done. */
	next: number | null;
	running: boolean;
	last: TaskRun | null;
}

/** What a page gives to make or change a task. */
export interface TaskDraft {
	id: string;
	title: string;
	prompt: string;
	schedule: TaskSchedule;
	enabled?: boolean;
	agent?: string;
}

/** A task the app offers (`app.json` `tasks`): nothing runs until the person turns it on. */
export interface TaskTemplate extends TaskDraft {
	description?: string;
}

/** Why tasks cannot be used right now. `old-device`: the computer's webacp has no scheduler (or its owner turned it off). */
export type TasksWhyNot = 'offline' | 'old-device';
export type TasksState = { can: true } | { can: false; why: TasksWhyNot };

export interface Tasks {
	readonly state: ReadonlySignal<TasksState>;
	/** The current computer's tasks of this app, oldest first. */
	readonly list: ReadonlySignal<Task[]>;
	/** Those whose latest result the person has not seen. */
	readonly unseen: ReadonlySignal<Task[]>;
	/** What the app offers. */
	readonly templates: TaskTemplate[];
	/** The fewest minutes between two runs of an `interval` task, and the most tasks, as the computer said. */
	readonly limits: ReadonlySignal<{ tasks: number; minInterval: number }>;
	refresh(): Promise<void>;
	/** Make or change one. Rejects with a `TaskError`. */
	put(draft: TaskDraft): Promise<Task>;
	remove(id: string): Promise<void>;
	runNow(id: string): Promise<void>;
	/** The person saw these results (absent: all of them). */
	seen(ids?: string[]): Promise<void>;
	/** Open the conversation of a task's latest run and mark it seen; false when there is none here. */
	open(id: string): Promise<boolean>;
	/** "Every day at 08:00", in the page's language. */
	describe(schedule: TaskSchedule): string;
}

/** Notifications while the page is closed (Web Push sent by the person's own computer). */
export type PushState = 'unsupported' | 'old-device' | 'blocked' | 'off' | 'on';

export interface Push {
	readonly state: ReadonlySignal<PushState>;
	/** From a click: asks the browser, subscribes, and tells the computer. The state afterwards. */
	enable(): Promise<PushState>;
	disable(): Promise<void>;
	/** Give the current computer this browser's subscription when it does not have it yet. */
	sync(): Promise<void>;
	/** Have the computer send a test message; how many push services took it. */
	test(): Promise<{ sent: number; failed: number }>;
}

/** A browser push subscription as the page hands it on (base64url). */
export interface PushSubscriptionInfo {
	endpoint: string;
	p256dh: string;
	auth: string;
	/** The application server key it was made with (base64url, 65 bytes), when the browser tells. */
	key?: string;
}

// ---- Options and seams --------------------------------------------------------------------

export interface HubOptions {
	/** Namespaces local storage (`app.json` id). */
	appId: string;
	/** Shown on the computer when pairing; names the client. */
	appName: string;
	appVersion?: string;
	/** The app's relay (`agent.relay`, default `wss://relay.webacp.dev`): the one used unless the person chose one of `relays`. */
	relay?: string;
	/** More relays the app allows (`agent.relays`): the only others the page connects to, chooses among, or takes from an invitation. */
	relays?: string[];
	/** Preferred agent id. */
	agent?: string;
	/** The business's domain instructions (`agent.instructions`). */
	instructions?: string;
	/** The app's package (`agent.package`): reference files installed in the app's folder on the computer. */
	package?: import('./package.ts').PackageSource;
	/** When to show the context meter and tidy up by itself (`chat.context`; default: warn at 0.6, never tidy). */
	context?: Partial<ContextPolicy>;
	/** Engine strings (notices) language. */
	lang?: 'en' | 'zh';
	/** The app works in a folder of the person's (`chat.folder: "project"`): they choose it before the first message. */
	projectFolder?: boolean;
	/** Default on/off per page tool or group ("device"), from `chat.tools`. */
	tools?: Record<string, boolean>;
	/** Whether the agent may use sandboxed widget blocks (`chat.widgets`, default true). */
	widgets?: boolean;
	/** Trusted capabilities for `call` actions in GenUI blocks. */
	capabilities?: Record<string, Capability>;
	allowedOrigins?: string[];
	/** Trusted confirmation for capabilities with `confirm`. */
	confirm?(message: string): Promise<boolean>;
	/** The element a GenUI document renders into (called synchronously when a new document id arrives). Default: a detached <div class="chat-ui">. */
	mountUi?(conversation: Conversation, documentId: string, title?: string): HTMLElement;
	unmountUi?(conversation: Conversation, documentId: string): void;
	/** Errors from GenUI blocks (validation, render): default a toast. */
	onUiError?(conversation: Conversation, message: string): void;
	/** Connecting as the computers' owner (§2.8), when the app signs in with sub3. */
	account?: AccountLink;
	/** How this browser names itself to other browsers on the same agent ("Chrome on macOS"; the account's label wins). */
	label?: string;
	/** Whether people can make keys for programs here (`chat.programKeys`, default true). */
	programKeys?: boolean;
	/** Tasks the app offers to schedule (`app.json` `tasks`). */
	taskTemplates?: TaskTemplate[];
	env?: Partial<ChatEnv>;
	timing?: Partial<Timing>;
}

/** Delays, shortened by tests. */
export interface Timing {
	/** Transcript save debounce (600). */
	save: number;
	/** Pairing status poll (2000). */
	pairPoll: number;
	/** Presence refresh (20 000). */
	presence: number;
	/** Reconnect backoff by attempt (1, 2, 4… s, ≤ 30 s). */
	backoff(attempt: number): number;
	/** e2e handshake timeout (10 000). */
	handshake: number;
	/** Grace before "needs you" rings (1200). */
	notifyGrace: number;
	/** Toast life (6000). */
	toast: number;
	/** Poll step while waiting for the connection (50) and its tries (300). */
	onlineStep: number;
	onlineTries: number;
	/** Self-update: poll step (250) and tries (240). */
	updateStep: number;
	updateTries: number;
}

/** A synchronous string store (localStorage / sessionStorage). */
export type PrefStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Transcripts kept in this browser (IndexedDB by default). */
export interface TranscriptStore {
	get(key: string): Promise<SavedTranscript | undefined>;
	/** Only the engine can transfer its detached items. Documents are always borrowed. */
	put(key: string, value: SavedTranscript, transfer?: 'items'): Promise<void>;
	delete(key: string): Promise<void>;
	/** Every kept transcript whose key starts with `prefix`. */
	list(prefix: string): Promise<[string, SavedTranscript][]>;
}

export interface SavedTranscript {
	v: 1;
	items: unknown[];
	/** GenUI documents by id (their state folded in), restored through `surfaces.restore`. */
	documents: unknown[];
	saved: number;
}

export interface BroadcastLike {
	postMessage(message: unknown): void;
	onmessage: ((event: { data: unknown }) => void) | null;
	close(): void;
}

/** The microphone: an open stream with a level meter. */
/** Plays the computer's voice in a voice call (./voice.ts PcmPlayer). */
export interface CallPlayer {
	/** One piece of the computer's voice; `text` is the sentence a piece starts (its first piece carries it). */
	play(stream: string, seq: number, data: string, rate: number, text?: string): void;
	playing(): { stream: string; seq: number } | null;
	/** How loud its voice is right now, 0–1 (for the call's picture). Optional: test players may leave it out. */
	level?(): number;
	/** The sentence being said right now ('' between sentences). */
	saying?(): string;
	readonly busy: boolean;
	duck(level: number): void;
	flush(): void;
	close(): void;
}

export interface MicOptions {
	/** A voice call: every 32 ms of the microphone as 16 kHz 16-bit samples (the computer listens; no VAD here). */
	pcm?(samples: Int16Array): void;
	/** Those samples cannot come (no AudioWorklet, its script did not load). */
	failed?(error: unknown): void;
	/** The system took the microphone away (a phone locked, a phone call, another app): it is closed. */
	lost?(): void;
}

export interface MicLike {
	/** Loudness now, 0–1. */
	level(): number;
	/** How voice-like the sound level() just read is, 0–1 (keys, clicks, hum: low). Without it every sound counts as a voice. */
	voicing?(): number;
	/** Silero VAD's latest chance of a person's voice (every 32 ms); NaN until it runs. When it runs it decides, not voicing. */
	speech?(): number;
	/** Calls `fn` on the VAD's 32 ms beat (it goes on with the tab in the background); returns the unsubscribe. */
	tick?(fn: () => void): () => void;
	/** Start a recording on it. */
	record(): RecorderLike;
	close(): void;
}

export interface RecorderLike {
	readonly seconds: number;
	/**
	 * Stops; the recording from second `from` to second `to`, without the spans in `cuts`
	 * (a voice conversation keeps only the person's words, and their long pauses short).
	 */
	finish(from?: number, to?: number, cuts?: readonly (readonly [number, number])[]): Promise<Recording>;
	cancel(): void;
}

/** Plays audio clips and the browser's speech (Speaker's seams). */
export interface AudioOut {
	/** Plays a data: URL to its end (resolves when done or failed). */
	play(src: string, options?: PlayOptions): Promise<void>;
	/** Speaks with the browser's synthesis (resolves when done; at once when unsupported). */
	speak(text: string, lang?: string, options?: SpeakOptions): Promise<void>;
	stop(): void;
	/** From a tap (iOS). */
	unlock(): void;
	/** Whether `speak` has a voice at all (the browser has speech synthesis and voices); optional: assumed. */
	canSpeak?(): Promise<boolean>;
	/** The clips' loudness 0–1 until stop (someone may be talking over it); optional: the browser's speech cannot. */
	duck?(level: number): void;
	// Read-along (optional: without them a clip cannot pause, and word timings are spread by length).
	/** Holds / continues the clip that plays (its play() stays pending). */
	pause?(): void;
	resume?(): void;
	/** The playing clip's speed. */
	setRate?(rate: number): void;
	/** Word timings fitted to a clip's audio (src/chat/align.ts); null when it cannot be read. */
	align?(bytes: Uint8Array, mime: string, shapes: { weight: number; pause: number }[]): Promise<{ timings: { start: number; end: number }[]; method: 'audio' | 'proportional' } | null>;
}

/** Read-along: speed, and the clip's clock once it plays (seconds; the duration may be NaN). */
export interface PlayOptions {
	rate?: number;
	onstart?(clock: () => number, duration: number): void;
}

/** Read-along: speed, the voice (a voiceURI; else the best for `lang`), and the browser's events. */
export interface SpeakOptions {
	rate?: number;
	voice?: string | null;
	onstart?(voice: { name: string; boundaries: boolean | null } | null): void;
	/** A word starts at `charIndex` of the spoken text. */
	onboundary?(charIndex: number, charLength: number): void;
}

export interface ChatEnv {
	prefs: PrefStore;
	session: PrefStore;
	/** Where pairings are kept (shared with the old shell: store "pairings", key = relay). */
	kv: KvBackend;
	transcripts: TranscriptStore;
	fetch(input: string, init?: RequestInit): Promise<Response>;
	socket?: WebSocketFactory;
	broadcast(name: string): BroadcastLike | null;
	/** `storage` events from other tabs. */
	onStorage(listener: (key: string | null) => void): () => void;
	location: { hash(): string; replaceHash(hash: string): void };
	/** online / visible / focus changes. */
	onWindow(event: 'online' | 'visible' | 'hidden' | 'focus' | 'blur', listener: () => void): () => void;
	visible(): boolean;
	focused(): boolean;
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
	/** Next animation frame (voice meters). */
	frame(fn: () => void): () => void;
	/** Web Push in this browser (a service worker's subscription); absent where there is none (tests, old browsers). */
	push?: {
		supported(): boolean;
		/** The subscription there is now, or null. */
		current(): Promise<PushSubscriptionInfo | null>;
		/** Subscribe with this application server key (65 bytes, uncompressed P-256). */
		subscribe(key: Uint8Array): Promise<PushSubscriptionInfo>;
		unsubscribe(): Promise<void>;
		/** The page's origin (the contact a push service is told), when it is https. */
		origin?: string;
		/** Messages from the service worker (a notification was clicked). */
		onMessage(listener: (message: unknown) => void): () => void;
	};
	notifications: {
		permission(): 'granted' | 'denied' | 'default' | 'unsupported';
		ask(): Promise<'granted' | 'denied' | 'default' | 'unsupported'>;
		show(note: { title: string; body?: string; tag?: string; onclick?: () => void }): { close(): void } | null;
	};
	createSurfaces(options: SurfacesOptions): Surfaces;
	/** Reads a dropped / picked file into an attachment. */
	readAttachment(file: File): Promise<Attachment>;
	/** A JPEG data URL at most `maxSide` px on its longer side. */
	shrinkImage(source: CanvasImageSource | Blob, maxSide: number, quality: number): Promise<string>;
	openMic(options?: MicOptions): Promise<MicLike>;
	/** Whether the microphone is allowed already (opening it asks nothing): a call is then set up on the computer while it opens. */
	micGranted?(): Promise<boolean>;
	audio: AudioOut;
	/** The computer's voice in a voice call (Web Audio). */
	callPlayer?(): Promise<CallPlayer>;
	/** Downloads a file (openFile of a non-previewable file): its base64, or a Blob read in parts. */
	download(name: string, mime: string, data: string | Blob): void;
	/** Opens a URL in a new tab (http(s) only, checked before). */
	openUrl(url: string): void;
	/** Device tools' browser access. */
	device: {
		info(): Promise<Record<string, Json>>;
		location(precise: boolean): Promise<Record<string, Json>>;
		clipboardRead(): Promise<string>;
		clipboardWrite(text: string): Promise<void>;
	};
	scan: {
		available(): boolean;
		open(options: { kinds?: ('qr' | 'lumen')[]; title?: string; signal?: AbortSignal }): Promise<
			{ kind: 'qr'; text: string } | { kind: 'lumen'; name: string; bytes: Uint8Array; text?: string } | null
		>;
	};
	language(): string;
}
