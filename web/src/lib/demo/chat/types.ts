// The shapes the demo's state deals in: what the device says of itself, the
// items of a transcript, the conversation list's entries. Components import
// them through chat.svelte.ts.

import type { DeviceAction, FormSpec } from '../tools/tools.ts';
import type { Attachment } from '../files/files.ts';
import type { Recording } from '../voice/voice.ts';

export type AgentInfo = { id: string; name: string; available: boolean; deniedModes: string[]; /** It can start without what is installed for it on the computer (`_meta.webacp.bare`). */ bare?: boolean; /** The launch command (may be npx or a path): fallback copy for install hints. */ command?: string };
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
	/** Whether this origin may manage the computer (`_webacp/manage*`). */
	manage?: boolean;
	/** Optional capabilities advertised by the connected device. */
	features?: string[];
	agents: AgentInfo[];
	roots: string[];
	parked: Parked[];
	/** The computer's speech: since 0.10 (DESIGN.md §18) `engine` "webacp-speech" and the languages installed. */
	speech?: { engine: string | null; languages?: string[]; call?: { rate: number } };
	/** Since 0.1.2: pages may not add shared folders. */
	lockRoots?: boolean;
	/** Since 0.2.0: this page's own folder on the computer, once made
	 * (`_webacp/workspace`); null before. Absent: the device has none. */
	workspace?: string | null;
};
/** A conversation the device recorded in the app's folder (`_webacp/conversations`). */
export type Recorded = { sessionId: string; agent?: string; cwd?: string; title: string; started: number; updated: number; file: string; segments?: { sessionId: string; agent?: string; file?: string }[] };

export type FolderList = { path: string | null; parent: string | null; folders: { name: string; path: string }[]; truncated?: boolean; home?: string };
export type WorkspaceFileEntry = { path: string; rel: string; size: number };
/** A message written while the agent was busy, sent when its turn ends. */
export type Queued = { id: number; text: string; attachments: Attachment[]; recording?: Recording; heard?: string };
export type Mode = { id: string; name: string; description?: string };
export type ModeState = {
	current: string;
	available: Mode[];
	via?: 'modes' | 'config' | 'client';
	configId?: string;
	turboBacking?: string;
};
export type PermissionOption = { optionId: string; name: string; kind: string };
export type PlanEntry = { content: string; status: string; priority?: string };
/** A select from the agent's session config options (model, effort, …). */
export type ConfigChoice = { id: string; name: string; category?: string; currentValue: string; via?: 'config' | 'set_model'; options: { value: string; name: string; description?: string }[] };

export type SentAttachment = {
	name: string;
	kind: Attachment['kind'];
	src?: string;
	pasted?: string;
	mime?: string;
	size?: number;
	text?: string;
	url?: string;
	data?: string;
	path?: string;
};

export type Item =
	| { kind: 'user'; id: number; text: string; attachments?: SentAttachment[]; audio?: { url: string; seconds: number; data?: string; mime?: string }; segments?: { start: number; end: number; speaker: number; text: string; main: boolean }[] }
	/** `lang`: the language it was read aloud in by itself (a voice reply), for reading it again the same way. */
	| { kind: 'agent'; id: number; text: string; lang?: string }
	| { kind: 'thought'; id: number; text: string; started: number; ended?: number }
	| { kind: 'tool'; id: number; callId: string; title: string; status: string; toolKind?: string; content: any[]; rawInput?: unknown }
	| { kind: 'permission'; id: number; rpcId: number | string; callId?: string; title: string; options: PermissionOption[]; answer?: string; auto?: boolean }
	| { kind: 'plan'; id: number; entries: PlanEntry[] }
	| { kind: 'notice'; id: number; text: string; tone: 'info' | 'error' }
	| { kind: 'form'; id: number; rpcId?: number | string; spec: FormSpec; values?: Record<string, unknown> | null }
	| { kind: 'widget'; id: number; title: string; html: string; figure?: string }
	| { kind: 'graph'; id: number; spec: import('../render/GraphCard.svelte').GraphSpec; figure?: string }
	| { kind: 'chart'; id: number; spec: import('../render/ChartCard.svelte').ChartSpec; figure?: string }
	| { kind: 'device'; id: number; rpcId?: number | string; request: DeviceAction; outcome?: string }
	| { kind: 'image'; id: number; src: string; from: 'agent' | 'user' }
	/** A text file the agent named, opened by the person: shown as a card. */
	| { kind: 'file'; id: number; name: string; mime: string; size: number; text: string; link?: string }
	/** Any other file the agent named (audio, video, a PDF, a large file): the file viewer (/f/) in the conversation. */
	| { kind: 'viewer'; id: number; link: string; name: string; mime: string; size: number }
	/** A device too old to update itself: the one command that updates it. */
	| { kind: 'update'; id: number; device: string; version: string; why: string };

/** A card in a conversation that waits for the person. */
export type WaitingItem = Extract<Item, { kind: 'permission' }> | Extract<Item, { kind: 'form' }> | Extract<Item, { kind: 'device' }>;

export type { Goal, Proposal } from '../coach/loop.ts';
export type { HistoryEntry } from '../../../../../clients/ts/history.ts';
export type Restored = { sessionId: string; agent: string; cwd: string; record?: string; targetAgent?: string; /** Go on in a session started without what is installed for the agent. */ bare?: boolean };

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

export interface Checked {
	starts: boolean;
	needsSignIn?: boolean;
	authMethods?: { id: string; name: string; description: string | null }[] | null;
	error?: string;
	reply?: string;
	tried: boolean;
	seconds: number;
	at: number;
}

export interface ManagedAgent {
	id: string;
	name: string;
	available: boolean;
	install: 'npm' | 'installer' | null;
	login: boolean;
	keys: string[];
	keysSet: string[];
	signedIn: boolean | null;
	/** Ways to work without a login of its own (goose on Claude Code's sign-in). */
	choices: { id: string; label: string; uses: string | null }[];
	chosen: string | null;
	/** What the sign-in button says, when "Sign in" is not enough. */
	loginLabel: string | null;
	/** A few words on how it is signed in, or on its setup (never an account's address). */
	detail: string | null;
	/** The last check or try (`_webacp/manage/check`, `try`). */
	checked: Checked | null;
}

export interface ManageJob {
	job: string;
	agent: string;
	kind: 'install' | 'login';
	state: 'running' | 'done' | 'failed' | 'cancelled';
	output: string;
	url: string | null;
	code: string | null;
	prompt: 'code' | null;
	detail: string;
}

/** What a terminal on the computer sends back. */
export interface TerminalListener {
	output: (bytes: Uint8Array) => void;
	exit: (code: number | null) => void;
}
