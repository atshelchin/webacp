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
import type { Account } from '../../account.ts';
import type { WebAcpAccount as AccountState } from '../../../../../clients/ts/accounts.ts';
import { type Device, type Pairing } from '../../pairing.ts';
import type { DeviceAction, FormSpec, Host, ToolResult } from '../tools/tools.ts';
import type { Attachment } from '../files/files.ts';
import type { Recording } from '../voice/voice.ts';
import { placedInMessage } from '../render/blocks.ts';
import type { Hub } from './hub.svelte.ts';
import type { Shared } from './shared.svelte.ts';
import type { AgentInfo, ConfigChoice, DeviceInfo, Goal, HistoryEntry, Item, Mode, Parked, Proposal, Queued, Restored, SpeechInstall, WaitingItem } from './types.ts';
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

export type * from './types.ts';
export { atLeast, message, said } from './util.ts';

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
	get pairSeconds(): number { return this.s.pairSeconds; }
	set pairSeconds(value: number) { this.s.pairSeconds = value; }
	get pairCheck(): string { return this.s.pairCheck; }
	set pairCheck(value: string) { this.s.pairCheck = value; }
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
	get relayAsk(): { invite: string; relay: string } | null { return this.s.relayAsk; }
	set relayAsk(value: { invite: string; relay: string } | null) { this.s.relayAsk = value; }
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

	// ---- Connection (this conversation's own) --------------------------------
	status = $state<DeviceStatus>('closed');
	encrypted = $state(false);
	/** This conversation's channel to the device (connection.ts makes it). */
	conn: WebAcp | null = null;
	reconnecting = $state(false);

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
	/** During `session/load`: hide the replay (the page has the transcript),
	 * or show it and rebuild the figures from the tool calls. */
	replay: 'hide' | 'show' | null = null;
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

	constructor(hub: Hub) {
		this.hub = hub;
		this.s = hub.s;
		this.connection.watchNetwork();
		this.#stopEffects = $effect.root(() => {
			this.keeping.watch();
			// The address bar names the conversation on screen, so a copied link
			// opens it. Replaced, not pushed: the back button stays the person's.
			$effect(() => {
				if (this.hub.current !== this) return;
				const id = this.conversation;
				const hash = id ? `#c=${encodeURIComponent(id)}` : '';
				if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
			});
			this.reminders.watch();
		});
	}

	/** The conversation on screen (its agent may not be running yet). */
	get conversation(): string {
		return this.sessionId || this.restored?.sessionId || '';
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
	get waitingPermissions() {
		return this.items.filter((i): i is Extract<Item, { kind: 'permission' }> => i.kind === 'permission' && !i.answer);
	}
	/** A card in this conversation that waits for the person (a permission,
	 * a form, a device action), else undefined. */
	get waitingItem(): WaitingItem | undefined {
		return this.items.find(
			(i) => (i.kind === 'permission' && !i.answer) || (i.kind === 'form' && i.values === undefined) || (i.kind === 'device' && !i.outcome)
		) as WaitingItem | undefined;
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
		const placed = new Set<string>();
		for (const item of this.items) if (item.kind === 'agent') for (const id of placedInMessage(item)) placed.add(id);
		return placed;
	}

	// ---- Transcript --------------------------------------------------------------
	notice(text: string, tone: 'info' | 'error') {
		this.items.push({ kind: 'notice', id: nextId(), text, tone });
	}

	// ---- What components call, done by the parts --------------------------------
	// The connection (connection.ts)
	connect(keep = false) { return this.connection.connect(keep); }
	reconnect() { return this.connection.reconnect(); }
	/** Wait until this conversation's connection is up (or say why not). */
	waitOnline() {
		return this.connection.waitOnline();
	}
	ensureDevice(min: string, why: string) { return this.connection.ensureDevice(min, why); }
	refreshAgents() { return this.connection.refreshAgents(); }

	// The agent and its session (lifecycle.ts, config.svelte.ts)
	prepare() { return this.lifecycle.prepare(); }
	reset() { return this.lifecycle.reset(); }
	setAgent(id: string) { return this.lifecycle.setAgent(id); }
	openEntry(entry: HistoryEntry) { return this.lifecycle.openEntry(entry); }
	resume(parked: Parked, quiet = false) { return this.lifecycle.resume(parked, quiet); }
	setOption(configId: string, value: string) { return this.config.setOption(configId, value); }
	setMode(id: string) { return this.config.setMode(id); }

	// Prompts (turns.ts)
	send(text: string, attachments: Attachment[] = [], recording?: Recording) { return this.turns.send(text, attachments, recording); }
	sendNow(id: number) { return this.turns.sendNow(id); }
	unqueue(id: number) { return this.turns.unqueue(id); }
	sendFromWidget(title: string, text: string) { return this.turns.sendFromWidget(title, text); }
	cancel() { return this.turns.cancel(); }

	// Permission requests and page tools (permissions.ts, page-tools.svelte.ts)
	answer(item: Extract<Item, { kind: 'permission' }>, optionId: string | null) { return this.permissions.answer(item, optionId); }
	setEnabled(name: string, on: boolean) { return this.pageTools.setEnabled(name, on); }
	ask(spec: FormSpec): Promise<Record<string, unknown> | null> { return this.pageTools.ask(spec); }
	answerForm(item: Extract<Item, { kind: 'form' }>, values: Record<string, unknown> | null) { return this.pageTools.answerForm(item, values); }
	widget(title: string, html: string) { return this.pageTools.widget(title, html); }
	graph(spec: import('../render/GraphCard.svelte').GraphSpec) { return this.pageTools.graph(spec); }
	chart(spec: import('../render/ChartCard.svelte').ChartSpec) { return this.pageTools.chart(spec); }
	figure(id: string) { return this.pageTools.figure(id); }
	deviceAction(request: DeviceAction): Promise<ToolResult> { return this.pageTools.deviceAction(request); }
	finishDevice(item: Extract<Item, { kind: 'device' }>, outcome: string, result: ToolResult) { return this.pageTools.finishDevice(item, outcome, result); }
	toast(text: string) { return this.pageTools.toast(text); }

	// Speech (speech.ts)
	speechInfo() { return this.speech.speechInfo(); }
	warmSpeech() { return this.speech.warmSpeech(); }
	previewVoice(lang: string, voice: string, text: string) { return this.speech.previewVoice(lang, voice, text); }
	installSpeech(langs: string[] = []) { return this.speech.installSpeech(langs); }
	readAloud(item: Extract<Item, { kind: 'agent' }>) { return this.speech.readAloud(item); }
	setVoiceMode(on: boolean) { return this.speech.setVoiceMode(on); }

	// Folders and files (files.ts, app-folder.ts)
	listFolders(path?: string | null) { return this.files.listFolders(path); }
	browse(path?: string | null) { return this.files.browse(path); }
	createFolder(parent: string, name: string) { return this.files.createFolder(parent, name); }
	addRoot(path: string) { return this.files.addRoot(path); }
	useFolder(path: string) { return this.files.useFolder(path); }
	openFile(path: string) { return this.files.openFile(path); }
	fileExists(path: string) { return this.files.fileExists(path); }
	useAppFolder() { return this.appFolder.useAppFolder(); }
	loadLoop() { return this.appFolder.loadLoop(); }
	answerProposal(proposal: Proposal, answer: 'approved' | 'declined', note = '') { return this.appFolder.answerProposal(proposal, answer, note); }

	// The conversation list (conversations.svelte.ts, hub.svelte.ts)
	/** A new conversation: the current one goes on in the background (its
	 * agent keeps working), and a fresh one, made ready at once, is shown. */
	newChat() {
		return this.hub.newChat();
	}
	/** Reopen a past conversation: the agent replays it (`session/load`). */
	/** Show a past conversation at once (as this browser kept it); its agent
	 * is reopened when the person writes. Without a kept copy, the agent's
	 * replay fills the screen (figures rebuilt from its tool calls). */
	openHistory(entry: HistoryEntry) {
		return this.hub.openHistory(entry);
	}
	forgetHistory(entry: HistoryEntry) { return this.conversations.forgetHistory(entry); }
	setConversationTitle(title: string) { return this.conversations.setConversationTitle(title); }
	renameConversation(sessionId: string, title: string) { return this.conversations.renameConversation(sessionId, title); }

	// Computers and the wallet sign-in (computers.svelte.ts, wallet.ts)
	init() { return this.computers.init(); }
	join(invite: string, relay?: string) { return this.computers.join(invite, relay); }
	refreshPresence() { return this.computers.refreshPresence(); }
	beginPairing(adding = false, invite?: string) { return this.computers.beginPairing(adding, invite); }
	/** Pair through the other relay a join link named (the person agreed to it). */
	pairThroughRelay() { return this.computers.pairThroughRelay(); }
	cancelPairing() { return this.computers.cancelPairing(); }
	deviceLabel(d: Device) { return this.computers.deviceLabel(d); }
	/** Drop the current device from this page (pair it again to come back). */
	forgetDevice() { return this.hub.forgetDevice(); }
	dropCurrentDevice() { return this.computers.dropDevice(this.pairing?.current); }
	selectDevice(id: string) { return this.hub.selectDevice(id); }
	useDevice(id: string) { return this.computers.useDevice(id); }
	signInWithWallet() { return this.wallet.signInWithWallet(); }
	refreshAccount(initial = false) { return this.wallet.refreshAccount(initial); }
	signOutWallet() { return this.wallet.signOutWallet(); }
	accountList() { return this.wallet.accountList(); }
	revokeBrowser(key: string) { return this.wallet.revokeBrowser(key); }
	revokeEveryBrowser() { return this.wallet.revokeEveryBrowser(); }
	retryAfterUpgrade() { return this.wallet.retryAfterUpgrade(); }

	// Notifications (reminders.svelte.ts)
	enableNotifications() { return this.reminders.enableNotifications(); }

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
		this.connection.dispose();
		this.reminders.close();
	}
}
