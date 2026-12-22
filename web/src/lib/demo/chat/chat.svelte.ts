// The demo's state: pairing, the connection to the device, the current
// session and its transcript, history and the page tools. Components read
// it and call its methods; all protocol traffic goes through `WebAcp`
// (../../webacp.ts), as docs/PROTOCOL.md describes.
//
// A `Chat` is one conversation. It holds the conversation's state (the
// reactive fields below) and the public methods components call; the work
// is done by its parts, one file each in this folder, which read and write
// that state through the Chat (never a copy of it):
//   connection   the channel to the device, staying connected, its info
//   lifecycle    one agent change at a time: start, reopen, resume, stop
//   config       the agent's model / effort selects and its mode
//   turns        sending prompts, the queue, the agent's streamed updates
//   permissions  permission requests answered in the page
//   page-tools   the tools this page offers the agent, and their cards
//   speech       voice messages, reading aloud, the computer's speech
//   files        folders and the files the agent names
//   app-folder   this page's own folder and the goal loop in it
//   keeping      the transcript kept in this browser
//   conversations the conversation list, titles, the device's records
//   computers    pairing and the list of computers
//   wallet       the wallet sign-in
//   reminders    a system notification when a conversation waits
// What the page's conversations share is `Shared` (shared.svelte.ts); the
// conversations themselves are the `Hub` (hub.svelte.ts).

import { installCommands } from '../../../../../clients/ts/install.ts';
import type { WebAcp, DeviceStatus } from '../../webacp.ts';
import type { Device } from '../../pairing.ts';
import type { Host } from '../tools/tools.ts';
import type { Hub } from './hub.svelte.ts';
import type { Shared } from './shared.svelte.ts';
import type { AgentInfo, ConfigChoice, Item, ModeState, Queued, Restored, WaitingItem } from './types.ts';
import { atLeast, nextId } from './util.ts';
import { Connection } from './connection.ts';
import { Lifecycle } from './lifecycle.ts';
import { Config } from './config.svelte.ts';
import { Turns } from './turns.ts';
import { Permissions } from './permissions.ts';
import { PageTools } from './page-tools.svelte.ts';
import { Speech } from './speech.ts';
import { Files } from './files.ts';
import { AppFolder } from './app-folder.ts';
import { Keeping } from './keeping.svelte.ts';
import { Conversations } from './conversations.svelte.ts';
import { Computers } from './computers.svelte.ts';
import { Wallet } from './wallet.ts';
import { Reminders } from './reminders.svelte.ts';
import { Manage } from './manage.ts';

export type * from './types.ts';
export { atLeast, message, said } from './util.ts';

export class Chat implements Host {
	get notes() { return this.s.notes; }
	get speaker() { return this.s.speaker; }

	// ---- Connection (this conversation's own) --------------------------------
	status = $state<DeviceStatus>('closed');
	encrypted = $state(false);
	/** This conversation's channel to the device (connection.ts makes it). */
	conn: WebAcp | null = null;
	reconnecting = $state(false);

	// ---- Agent and session ------------------------------------------------
	#agentId = $state(localStorage.getItem('webacp.agent') ?? '');
	cwd = $state('');
	phase = $state<'idle' | 'starting' | 'ready'>('idle');
	sessionId = $state('');
	#agentTitle = $state('');
	#agentTitleFor = $state('');
	modes = $state<ModeState | null>(null);
	modesForAgent = $state('');
	/** The session's model / effort selects; before a session, the ones seen
	 * last time for this agent, with the person's choices. */
	configOptions = $state<ConfigChoice[]>([]);
	optionsForAgent = $state('');

	get agentId(): string {
		return this.#agentId;
	}
	set agentId(id: string) {
		if (id === this.#agentId) return;
		this.#agentId = id;
		if (this.optionsForAgent && this.optionsForAgent !== id) {
			this.configOptions = [];
			this.optionsForAgent = '';
		}
		if (this.modesForAgent && this.modesForAgent !== id) {
			this.modes = null;
			this.modesForAgent = '';
		}
		this.promptCaps = {};
		this.config?.clearPending();
	}
	get agentName(): string {
		return this.agent?.name || (this.#agentTitleFor === this.#agentId ? this.#agentTitle : '') || this.#agentId;
	}
	set agentName(name: string) {
		this.#agentTitle = name;
		this.#agentTitleFor = this.#agentId;
	}
	/** What the agent takes in a prompt (`promptCapabilities`). */
	promptCaps = $state<{ image?: boolean; audio?: boolean; embeddedContext?: boolean }>({});
	items = $state<Item[]>([]);
	busy = $state(false);
	/** The session whose connection dropped, until its agent is taken back: still this conversation. */
	lost = $state('');
	/** The connection dropped while the agent worked: its reply is not over, only cut. */
	cut = $state(false);
	/** Messages waiting for the agent to finish its turn. */
	queued = $state<Queued[]>([]);
	/** Real-time Silero-VAD voice call state on this conversation. */
	callActive = $state(false);
	callHearing = $state(false);
	/** What the computer has heard so far of the turn under way (`_webacp/voice/partial`). */
	callPartial = $state('');
	/** The microphone is dictating into the message box (a call that only gives words back). */
	dictating = $state(false);
	callDucked = $state(false);
	voiceMuted = $state(false);
	callQueuedText = $state('');
	callWokeText = $state('');
	callError = $state('');
	/** Active side-by-side / modal document preview opened from chat links. */
	previewDoc = $state<{
		name: string;
		mime: string;
		size: number;
		text?: string;
		url?: string;
		workspacePath?: string;
		loading?: boolean;
		error?: string;
	} | null>(null);
	/** The agent and its session are being made ready before the person
	 * writes (`prepare`): nothing to show for it. */
	warming = $state(false);

	/** The page's conversations, and what they share. */
	readonly hub: Hub;
	readonly s: Shared;
	#stopEffects: () => void;
	/** When the person last looked at or wrote in this conversation. */
	usedAt = Date.now();
	/** Set while the hub opens a past conversation here: nothing to make ready. */
	opening = false;

	// ---- Keeping conversations ----------------------------------------------
	/** A conversation shown after a reload whose agent has ended: the next
	 * message reopens it (`session/load`) with the replay hidden. */
	restored = $state<Restored | null>(null);
	/** The recorded session the next one goes on from: the device hands the
	 * new agent the whole conversation so far (`_meta.webacp.continues`). */
	continues = '';
	/** The next session starts without what is installed for the agent on the
	 * computer: instruction files, skills, plugins, hooks, MCP servers
	 * (`_meta.webacp.bare`). */
	bare = false;
	/** During `session/load`: hide the replay (the page has the transcript),
	 * or show it and rebuild the figures from the tool calls. `join`: a
	 * record read to complete what is on screen, which has its figures. */
	replay: 'hide' | 'show' | 'join' | null = null;
	/** Bumped by every switch of conversation: older switches give up. */
	generation = 0;
	/** The figures made so far in this conversation (`fig-N`). */
	figures = 0;

	// ---- Its parts ------------------------------------------------------------
	readonly connection = new Connection(this);
	readonly lifecycle = new Lifecycle(this);
	readonly config = new Config(this);
	readonly turns = new Turns(this);
	readonly permissions = new Permissions(this);
	readonly pageTools = new PageTools(this);
	readonly speech = new Speech(this);
	readonly files = new Files(this);
	readonly appFolder = new AppFolder(this);
	readonly keeping = new Keeping(this);
	readonly conversations = new Conversations(this);
	readonly computers = new Computers(this);
	readonly wallet = new Wallet(this);
	readonly reminders = new Reminders(this);
	readonly manage = new Manage(this);

	constructor(hub: Hub) {
		this.hub = hub;
		this.s = hub.s;
		this.connection.watchNetwork();
		this.#stopEffects = $effect.root(() => {
			this.keeping.watch();
			// The address bar names the conversation on screen, so a copied link
			// opens it. Replaced, not pushed: the back button stays the person's.
			$effect(() => {
				if (this.hub.current === this) this.hub.link(this.conversation);
			});
			this.reminders.watch();
		});
	}

	/** The conversation on screen (its agent may not be running yet). */
	get conversation(): string {
		return this.sessionId || this.lost || this.restored?.sessionId || '';
	}

	/** The kept conversation this one shows, before its agent is reopened. */
	get restoredSession(): string {
		return this.restored?.sessionId ?? '';
	}

	/** Whether this conversation has an agent at work or kept for it. */
	get live(): boolean {
		return this.phase !== 'idle' || !!this.sessionId;
	}

	/** Whether the device keeps app folders (0.2.0+). */
	get hasAppFolder(): boolean {
		return !!this.info && 'workspace' in this.info;
	}

	/** Whether the agent works in this page's own folder. */
	get inAppFolder(): boolean {
		return !!this.info?.workspace && this.cwd === this.info.workspace;
	}

	/** Whether the device saves voice messages for agents that do not take audio. */
	get takesVoice(): boolean {
		return !!this.promptCaps.audio || atLeast(this.info?.version, '0.1.1');
	}

	get computerSpeech(): 'ready' | 'installing' | 'missing' | 'none' {
		return this.speech.computerSpeech;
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
	readonly waitingCards = $derived(this.turns.waitingCards);
	get waitingPermissions() {
		return this.waitingCards.filter((i) => i.kind === 'permission');
	}
	/** A card in this conversation that waits for the person (a permission,
	 * a form, a device action), else undefined. */
	get waitingItem(): WaitingItem | undefined {
		return this.waitingCards[0];
	}
	get waiting(): boolean {
		return !!this.waitingItem;
	}
	/** This conversation's title, as the list shows it. */
	get title(): string {
		const id = this.conversation;
		return this.history.find((h) => h.sessionId === id)?.title || 'A conversation';
	}
	/** The figures the agent placed in its messages ({{fig-N}}): shown there, not where they were made. */
	get placedFigures(): Set<string> {
		return this.turns.placedFigures;
	}

	// ---- Transcript --------------------------------------------------------------
	notice(text: string, tone: 'info' | 'error') {
		this.items.push({ kind: 'notice', id: nextId(), text, tone });
	}

	// These calls intentionally hide additional options on their owners.
	refreshPresence() { return this.computers.refreshPresence(); }
	newChat() { return this.hub.newChat(); }
	beginPairing(adding = false, invite?: string) { return this.computers.beginPairing(adding, invite); }
	dropCurrentDevice() { return this.computers.dropDevice(this.pairing?.current); }

	/** End this conversation's agent and its connection (it leaves the
	 * page's live conversations; its transcript stays kept). */
	async retire() {
		this.warming = false;
		try {
			if (this.live && this.status === 'online') await this.conn?.request('_webacp/stop');
		} catch {
			// gone already
		}
		this.dispose();
	}

	dispose() {
		this.generation++;
		this.#stopEffects();
		this.keeping.flush();
		this.speech.dispose();
		for (const item of this.items) {
			if (item.kind === 'user' && item.audio?.url) URL.revokeObjectURL(item.audio.url);
		}
		for (const item of this.queued) {
			if (item.recording) URL.revokeObjectURL(item.recording.url);
		}
		this.queued = [];
		this.manage.dispose();
		this.connection.dispose();
		this.reminders.close();
	}
}

// The public Chat API is shared by components and page tools. Keep an
// explicit allowlist, with types and defaults taken from the owners.
const shared = [
	'relay', 'pairing', 'online', 'pairState', 'pairCode', 'pairSeconds',
	'pairCheck', 'account', 'accountState', 'accountNote', 'upgrade', 'upgradeSignIn', 'signingIn',
	'pairNote', 'adding', 'checkNotice', 'joining', 'relayAsk', 'info',
	'managedAgents', 'manageOs', 'manageJobs', 'manageNote', 'manageLoading',
	'terminalOpen', 'settingsTab',
	'speechInstalls', 'offerResume', 'history', 'goals', 'proposals', 'toolLog',
	'toasts', 'prompts', 'recentFolders', 'voiceMode', 'speakingId', 'speaking',
	'updating', 'enabled',
] as const satisfies readonly (keyof Shared)[];
for (const key of shared) {
	Object.defineProperty(Chat.prototype, key, {
		configurable: true,
		get(this: Chat) { return this.s[key]; },
		set(this: Chat, value) { Reflect.set(this.s, key, value); }
	});
}

function forward<K extends string, T extends Record<K, (...args: never[]) => unknown>>(
	part: (chat: Chat) => T, ...names: K[]
): Pick<T, K> {
	const methods = {} as Pick<T, K>;
	for (const name of names) {
		Object.defineProperty(methods, name, {
			enumerable: true,
			value(this: Chat, ...args: unknown[]) {
				const owner = part(this);
				return Reflect.apply(owner[name], owner, args);
			}
		});
	}
	return methods;
}
const methods = {
	...forward((c): Connection => c.connection, 'connect', 'waitOnline', 'reconnect', 'ensureDevice', 'refreshAgents'),
	...forward((c): Lifecycle => c.lifecycle, 'prepare', 'reset', 'setAgent', 'openEntry', 'resume'),
	...forward((c): Config => c.config, 'setOption', 'setMode', 'cycleMode'),
	...forward((c): Turns => c.turns, 'send', 'sendNow', 'unqueue', 'sendFromWidget', 'cancel'),
	...forward((c): Permissions => c.permissions, 'answer'),
	...forward((c): PageTools => c.pageTools, 'setEnabled', 'ask', 'answerForm', 'widget', 'graph', 'chart', 'figure', 'deviceAction', 'finishDevice', 'toast'),
	...forward((c): Speech => c.speech, 'speechInfo', 'warmSpeech', 'previewVoice', 'installSpeech', 'readAloud', 'setVoiceMode'),
	...forward((c): Files => c.files, 'listFolders', 'browse', 'createFolder', 'addRoot', 'useFolder', 'openFile', 'fileExists', 'listWorkspaceFiles', 'attachWorkspaceFile', 'callAppApi', 'extractDocument'),
	...forward((c): AppFolder => c.appFolder, 'useAppFolder', 'loadLoop', 'answerProposal'),
	...forward((c): Conversations => c.conversations, 'forgetHistory', 'setConversationTitle', 'renameConversation'),
	...forward((c): Computers => c.computers, 'init', 'join', 'pairThroughRelay', 'cancelPairing', 'deviceLabel', 'useDevice'),
	...forward((c): Hub => c.hub, 'openHistory', 'forgetDevice', 'selectDevice'),
	...forward((c): Wallet => c.wallet, 'signInWithWallet', 'refreshAccount', 'signOutWallet', 'accountList', 'revokeBrowser', 'revokeEveryBrowser', 'retryAfterUpgrade'),
	...forward((c): Reminders => c.reminders, 'enableNotifications'),
	...forward((c): Manage => c.manage, 'loadManage', 'installAgent', 'loginAgent', 'answerManageJob', 'cancelManageJob', 'dismissManageJob', 'setAgentKey', 'checkAgent', 'useAgentChoice', 'restartComputer', 'openTerminal', 'terminalInput', 'terminalResize', 'closeTerminal'),
};
for (const [key, value] of Object.entries(methods)) {
	Object.defineProperty(Chat.prototype, key, { value, writable: true, configurable: true });
}
type Methods = typeof methods;
export interface Chat extends Pick<Shared, (typeof shared)[number]>, Methods {}
