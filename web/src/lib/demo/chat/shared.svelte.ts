import { commandRelay } from '../../../../../clients/ts/install.ts';
import type { Account } from '../../account.ts';
import type { WebAcpAccount as AccountState } from '../../../../../clients/ts/accounts.ts';
import type { Pairing } from '../../pairing.ts';
import { Notes } from '../tools/notes.svelte.ts';
import { Speaker } from '../voice/voice.ts';
import { HistorySync } from './history-sync.ts';
import { isUserTitle, resolveHistoryEntry } from './conversations.svelte.ts';
import type { DeviceInfo, Goal, HistoryEntry, ManageJob, ManagedAgent, Proposal, SpeechInstall } from './types.ts';
import { loadJson, nextId } from './util.ts';

const PUBLIC_RELAY = 'wss://relay.webacp.dev';

// The first demo stored no record path, segments or title metadata.
function validHistoryEntry(e: HistoryEntry): boolean {
	return e.sessionId.length > 0 && typeof e.title === 'string' && typeof e.cwd === 'string' &&
		typeof e.agent === 'string' && typeof e.agentName === 'string' &&
		(e.record === undefined || typeof e.record === 'string') &&
		(e.titleBy === undefined || e.titleBy === 'user' || e.titleBy === 'agent') &&
		(e.titleAt === undefined || Number.isFinite(e.titleAt));
}

function initialRelay() {
	const stored = localStorage.getItem('webacp.relay');
	if (!stored) return import.meta.env.DEV ? 'ws://127.0.0.1:8787' : PUBLIC_RELAY;
	try {
		return commandRelay(stored);
	} catch {
		return PUBLIC_RELAY;
	}
}

/** What the page's conversations share: the pairing and the device, the
 * history, the app's goals, the page tools' data, voice settings. */
export class Shared {
	relay = $state(initialRelay());
	pairing = $state<Pairing | null>(null);
	checkingPresence = false;
	online = $state<Record<string, boolean | undefined>>({});
	pairState = $state<'idle' | 'starting' | 'waiting' | 'ended'>('idle');
	pairCode = $state('');
	pairSeconds = $state(0);
	/** The pairing check's six digits, once the computer answered (§2.2): the person compares them there. */
	pairCheck = $state('');
	pairNote = $state('');
	/** The wallet sign-in for this relay (account.ts), and what the relay says of it. */
	account = $state<Account | null>(null);
	accountState = $state<AccountState | null>(null);
	accountNote = $state('');
	upgrade = $state('');
	/** The computer itself is past its free week with no owner: it signs in (`webacp login`) before membership helps. */
	upgradeSignIn = $state(false);
	signingIn = $state(false);
	adding = $state(false);
	checkNotice = $state('');
	/** Pairing through a device's QR code (`webacp link`). */
	joining = $state(false);
	/** A join link or QR code that names another relay than the page's: nothing is sent there
	 * until the person agrees (computers.svelte.ts). */
	relayAsk = $state<{ invite: string; relay: string } | null>(null);
	pairRun = 0;
	pairAbort?: AbortController;
	info = $state<DeviceInfo | null>(null);
	/** Remote management state (`_webacp/manage*`, when `info.manage` is true). */
	managedAgents = $state<ManagedAgent[]>([]);
	manageOs = $state('');
	manageJobs = $state<Record<string, ManageJob>>({});
	manageNote = $state('');
	manageLoading = $state(false);
	terminalOpen = $state(false);
	settingsTab = $state<'computer' | 'agents' | 'voice' | 'account' | 'connection' | null>(null);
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
	loopWarning = $state('');
	notes = new Notes();
	enabled = $state<Record<string, boolean>>(loadJson('webacp.tools', {}));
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
	readonly sync = new HistorySync<HistoryEntry>({ resolve: resolveHistoryEntry, keep: isUserTitle, valid: validHistoryEntry });

	readonly #events = new AbortController();
	readonly #stopEffects: () => void;

	get signal() { return this.#events.signal; }
	get disposed() { return this.signal.aborted; }

	dispose() {
		this.#events.abort();
		this.#stopEffects();
		this.sync.close();
		this.speaker.stop();
	}

	constructor() {
		this.speaker.onchange = (speaking) => {
			this.speaking = speaking;
			if (!speaking) this.speakingId = 0;
		};
		this.speaker.onerror = (error) => {
			console.warn('speech on the computer failed:', error);
			const id = nextId();
			this.toasts.push({ id, text: `Speech on the computer failed: ${error}` });
			setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), 8000);
		};
		if (typeof document !== 'undefined') {
			const { signal } = this.#events;
			document.addEventListener('visibilitychange', () => (this.visible = document.visibilityState === 'visible'), { signal });
			window.addEventListener('focus', () => (this.focused = true), { signal });
			window.addEventListener('blur', () => (this.focused = false), { signal });
			window.addEventListener('storage', (event) => {
				if (event.key === 'webacp.notify') this.notifyOn = event.newValue === 'on';
			}, { signal });
		}
		this.#stopEffects = $effect.root(() => {
			let unwatch: (() => void) | null = null;
			let watched = '';
			$effect(() => {
				const key = this.pairing?.current ?? '';
				if (key === watched) return;
				unwatch?.();
				watched = key;
				unwatch = key ? this.sync.watch(key, (state) => { this.history = state.entries; }) : null;
			});
			return () => unwatch?.();
		});
	}
}
