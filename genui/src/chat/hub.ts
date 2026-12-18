// The page's conversations and what they share: the pairing and the devices,
// the conversation list, the app's goals, page tool switches, voice settings,
// toasts. A port of the webacp demo's `Hub` + `Shared`. Several conversations
// run at once, each with its own connection and agent; past the device's
// agent limit the least recently used idle background one ends its agent.
import { loadOnce } from '../load-once.ts';
import type { Json } from '../core/protocol.ts';
import { runtimeGuide } from '../core/runtime.ts';
import { batch, computed, effect, signal, type ReadonlySignal, type Signal } from '../signal.ts';
import type { WebAcpConnection } from '../../../clients/ts/connection.ts';
import { deviceIdOf } from '../../../clients/ts/keys.ts';
import { PUBLIC_RELAY, newPairing, pairingFetch, pairingStatus, presence, requestPairing, type Device, type Pairing } from '../../../clients/ts/pairing.ts';
import { installCommands } from '../../../clients/ts/install.ts';
import { type AccountGrant, type OwnedDevice, ownedDevices, revokeAtRelay } from '../../../clients/ts/accounts.ts';
import { RpcError } from '../../../clients/ts/rpc.ts';
import { installGuide } from './agents.ts';
import { type ConnectRoute, ConversationImpl } from './conversation.ts';
import { browserEnv } from './env.ts';
import { HistorySync, cleanTitle, groupHistory, titleFrom } from './history.ts';
import { isInjectedTitle } from './record.ts';
import { hasGoalLoop } from './device-voice.ts';
import { loadInstructions } from './instructions-load.ts';
import type { InstalledPackage } from './package.ts';
import type { TasksEngine } from './tasks.ts';
import type { Push } from './types.ts';
import { forgetPairing, loadPairing, savePairing } from './pairing.ts';
import { parseHash, parseInvitation, validRelay } from '../../../clients/ts/invitation.ts';
import { type ChatStrings, chatStrings, fill } from './strings.ts';
import { ALL_TOOLS, PERSON_TOOLS, TOOL_NEEDS } from './tools.ts';
import { transcriptText } from './transcripts.ts';
import type {
	AccountView,
	ChatEnv,
	CheckNotice,
	ConfigChoice,
	Conversation,
	DeviceInfo,
	Goal,
	HistoryEntry,
	HistoryGroup,
	Hub,
	HubOptions,
	InstallGuide,
	PairedDevice,
	PairingState,
	ProgramKeys,
	Proposal,
	SearchHit,
	SignedInBrowser,
	Timing,
	Toast,
	ToolGroupInfo,
	ToolInfo,
	ToolLogEntry,
} from './types.ts';
import { isObject, message, newId, num, readJson, recordFile, str, writeJson, writeText } from './util.ts';
import { type ComputerSpeech, parseSpeechInfo, parseSpeechProgress } from './computer-speech.ts';
import type { ReadAlong } from './read-along.ts';
import type { Speaker } from './voice.ts';
import { loadVoiceKit, voiceKitNow } from './voice-load.ts';
import { END_SILENCE_MS, PAUSE_CHOICES } from './voice-base.ts';

/** The speaker and read-along before the voice chunk is there (./voice-kit.ts): nothing is
 * being said, so stopping, ducking or ending a stream do nothing, and a tap's unlock still
 * unlocks (env.audio does that without the chunk). Anything else is a bug and says so. */
function idleSpeech(env: ChatEnv): { speaker: Speaker; readAlong: ReadAlong } {
	const stub = <T extends object>(name: string, safe: Record<string, unknown>) =>
		new Proxy(safe, {
			get(target, key) {
				if (typeof key === 'symbol' || key in target) return target[key as string];
				throw new Error(`hub.${name}.${key} before the voice chunk is loaded (await hub.speech())`);
			},
			set: (target, key, value) => ((target[key as string] = value), true),
		}) as unknown as T;
	const speaker = stub<Speaker>('speaker', {
		busy: false,
		speaking: false,
		state: { status: 'idle', at: 0, count: 0, rate: 1, loop: false },
		segments: [],
		synth: null,
		stop() {},
		duck() {},
		unlock: () => env.audio.unlock(),
	});
	const readAlong = stub<ReadAlong>('readAlong', { speaker, state: signal(speaker.state), progress: signal(null), stop() {}, stream() {}, heard: () => '' });
	return { speaker, readAlong };
}

const DEFAULT_TIMING: Timing = {
	save: 600,
	pairPoll: 2000,
	presence: 20_000,
	backoff: (n) => Math.min(30_000, 1000 * 2 ** n),
	handshake: 10_000,
	notifyGrace: 1200,
	toast: 6000,
	onlineStep: 50,
	onlineTries: 300,
	updateStep: 250,
	updateTries: 240,
};

/** A request that never got an answer (offline, the relay down, a certificate refused): each browser
 * words it its own way ("Load failed", "Failed to fetch", "NetworkError…"), none of them for people. */
const networkFailed = (e: unknown) => e instanceof TypeError && /load failed|failed to fetch|networkerror|network connection|internet connection/i.test(e.message);
const hostOf = (relay: string) => {
	try {
		return new URL(relay).host;
	} catch {
		return relay;
	}
};

const IDLE_PAIRING: PairingState = { state: 'idle', code: '', commands: null, note: '', adding: false, joining: false, checkCode: '' };

export function createHub(options: HubOptions): Hub {
	return new HubImpl(options);
}

export class HubImpl implements Hub {
	readonly env: ChatEnv;
	readonly s: ChatStrings;
	readonly timing: Timing;
	readonly options: HubOptions;
	readonly key: (name: string) => string;

	readonly relay = signal(PUBLIC_RELAY);
	/** The relays the app allows: `agent.relay` first, then `agent.relays` (the build's CSP lists exactly these). */
	readonly relays: readonly string[];
	readonly #pairing = signal<Pairing | null>(null);
	/** The owner's computers from the relay (§2.8), each checked against its key. */
	readonly #owned = signal<OwnedDevice[]>([]);
	/** The computer chosen here (paired or owned); falls back on the pairing's. */
	readonly #chosen = signal('');
	readonly #online = signal<Record<string, boolean | undefined>>({});
	readonly accountView = signal<AccountView>({ state: 'off', computers: 0, needsGrant: false });
	readonly weekOver = signal<{ upgrade: string | null } | null>(null);
	readonly devices: ReadonlySignal<PairedDevice[]>;
	readonly device: ReadonlySignal<PairedDevice | null>;
	readonly hasDevice: ReadonlySignal<boolean>;
	readonly pairing = signal<PairingState>(IDLE_PAIRING);
	readonly checkNotice = signal<CheckNotice | null>(null);
	readonly info = signal<DeviceInfo | null>(null);
	readonly ready = signal(false);
	readonly syncing = signal(false);
	readonly listed = signal(false);
	readonly updating = signal(false);
	/** Offer a run this page left behind (only right after the page loads). */
	readonly offerResume = signal(true);
	readonly conversations = signal<ConversationImpl[]>([]);
	readonly current: Signal<ConversationImpl>;
	readonly history = signal<HistoryEntry[]>([]);
	/** Conversations that are a scheduled task's latest run whose result the person has not opened (tasks.ts keeps it). */
	readonly unseenRuns = signal<ReadonlySet<string>>(new Set());
	readonly historyGroups: ReadonlySignal<HistoryGroup[]>;
	readonly goals = signal<Goal[]>([]);
	readonly proposals = signal<Proposal[]>([]);
	readonly #enabled: Signal<Record<string, boolean>>;
	readonly toolGroups: ToolGroupInfo[];
	readonly tools: ReadonlySignal<ToolInfo[]>;
	readonly toolLog = signal<ToolLogEntry[]>([]);
	readonly toasts = signal<Toast[]>([]);
	readonly prompts: Signal<string[]>;
	readonly recentFolders: Signal<string[]>;
	readonly voiceOut: Signal<'computer' | 'browser'>;
	readonly voiceOutChosen: Signal<boolean>;
	/** In a voice conversation the person's words go out when they finish (default: the page judges it) or when they tap (docs/voice-interruption.md R9). */
	readonly voiceSend: Signal<'auto' | 'tap'>;
	/** A silence this long (seconds) means the person is done talking in a voice conversation; one of PAUSE_CHOICES (R9). */
	readonly voicePause: Signal<number>;
	/** How the person cuts in while the agent speaks: by talking (`natural`), by saying a wake word, or only by a tap. */
	readonly callCutIn: Signal<'natural' | 'wake' | 'tap'>;
	/** The words that cut in with `wake` (comma-separated); empty: the agent's name. */
	readonly callWakeWord: Signal<string>;
	/** Soft cue sounds in a call (it starts, the words went, it waits for you, it is thinking). */
	readonly callCues: Signal<boolean>;
	/** The computer's speech: its languages, their voices, what is installing (`loadComputerSpeech`; null before). */
	readonly computerSpeech = signal<ComputerSpeech | null>(null);
	/** The computer voice chosen per language (`{"zh": "moss-nano:Lingyu"}`), sent with every reading and call. */
	readonly computerVoices: Signal<Record<string, string>>;
	readonly speaking = signal(false);
	readonly speakingId = signal(0);
	readonly notifyOn: Signal<boolean>;
	readonly visible: Signal<boolean>;
	readonly focused: Signal<boolean>;
	readonly voiceActive = signal<ConversationImpl | null>(null);
	readonly account = { value: null as Json | null, set: false };
	readonly updateTried = new Set<string>();

	#sync: HistorySync;
	#choices: Record<string, Record<string, string>>;
	#restoreTried = false;
	#openTarget = '';
	#pairRun = 0;
	#pairAbort?: AbortController;
	#started = false;
	#stopped = false;
	#stops: (() => void)[] = [];

	constructor(options: HubOptions) {
		this.options = options;
		this.env = { ...browserEnv(options.appId), ...options.env } as ChatEnv;
		this.s = chatStrings(options.lang);
		this.timing = { ...DEFAULT_TIMING, ...options.timing };
		const prefix = `genui:${options.appId}:chat.`;
		this.key = (name) => prefix + name;
		const env = this.env;
		const prefs = env.prefs;
		const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');

		// The business decides: the app's relay, or one of its other relays the person chose here (a
		// choice no longer allowed falls back). The key `relay` of old pages held whatever was in use,
		// not a choice: it is dropped.
		const main = options.relay ?? PUBLIC_RELAY;
		this.relays = [...new Set([main, ...(options.relays ?? [])])];
		const chosen = readText(prefs, this.key('relayChoice'));
		this.relay.set(chosen && this.relays.includes(chosen) ? chosen : main);
		if (chosen && chosen !== this.relay.peek()) writeText(prefs, this.key('relayChoice'), null);
		writeText(prefs, this.key('relay'), null);
		this.#choices = readJson(prefs, this.key('choices'), {}, isObject);
		this.#enabled = signal(readJson<Record<string, boolean>>(prefs, this.key('tools'), {}, isObject));
		this.prompts = signal(readJson<string[]>(prefs, this.key('prompts'), [], strings).slice(-100));
		this.recentFolders = signal(readJson<string[]>(prefs, this.key('folders'), [], strings).slice(0, 8));
		// Whose voice reads replies, as the person chose it (device-voice.ts readsAloudWith: not chosen,
		// the computer's on WebACP 0.10+ with speech installed, else this browser's).
		const voiceOut = readText(prefs, this.key('voiceOut'));
		this.voiceOut = signal(voiceOut === 'computer' ? 'computer' : 'browser');
		this.voiceOutChosen = signal(voiceOut === 'computer' || voiceOut === 'browser');
		this.voiceSend = signal(readText(prefs, this.key('voiceSend')) === 'tap' ? 'tap' : 'auto');
		const barge = readText(prefs, this.key('voiceBargeIn'));
		this.callCutIn = signal(barge === 'wake' || barge === 'tap' ? barge : 'natural');
		this.callWakeWord = signal(readText(prefs, this.key('voiceWakeWord')) ?? '');
		this.callCues = signal(readText(prefs, this.key('voiceCues')) !== 'off');
		const pause = Number(readText(prefs, this.key('voicePause')));
		this.computerVoices = signal(readJson<Record<string, string>>(prefs, this.key('computerVoices'), {}, (v) => isObject(v) && Object.values(v).every((x) => typeof x === 'string')));
		this.voicePause = signal((PAUSE_CHOICES as readonly number[]).includes(pause) ? pause : END_SILENCE_MS / 1000);
		this.notifyOn = signal(readText(prefs, this.key('notify')) === 'on');
		this.visible = signal(env.visible());
		this.focused = signal(env.focused());
		this.#idle = idleSpeech(env);
		this.#sync = new HistorySync({ prefs, prefix, channel: env.broadcast(`${prefix}history`), onStorage: (l) => env.onStorage(l) });

		// Signed in: the owner's computers are being asked for from the first frame (never a pairing card meanwhile).
		if (options.account?.session()) this.accountView.set({ state: 'loading', computers: 0, needsGrant: false });
		this.#chosen.set(readText(prefs, this.key('device')) ?? '');
		this.devices = computed(() => {
			const pairing = this.#pairing.get();
			const owned = this.#owned.get();
			const online = this.#online.get();
			// A pairing comes first, as on the device (§2.8): an owned computer that is also paired goes by its pairing.
			const paired = pairing?.devices ?? [];
			const list: (Device & { via: 'pairing' | 'account'; seen?: boolean })[] = [
				...paired.map((d) => ({ ...d, via: 'pairing' as const })),
				...owned.filter((o) => !paired.some((p) => p.id === o.id)).map((o) => ({ id: o.id, ...(o.name ? { name: o.name } : {}), pub: o.pub, via: 'account' as const, seen: o.online })),
			];
			const current = this.#currentOf(list.map((d) => d.id), pairing, this.#chosen.get());
			const named = (d: Device) => d.name ?? d.id.slice(0, 8);
			return list.map((d) => {
				const twins = list.filter((o) => named(o) === named(d)).length;
				return { id: d.id, ...(d.name ? { name: d.name } : {}), label: twins > 1 ? `${named(d)} · ${d.id.slice(0, 4)}` : named(d), online: online[d.id] ?? d.seen, current: d.id === current, via: d.via };
			});
		});
		this.device = computed(() => this.devices.get().find((d) => d.current) ?? null);
		this.hasDevice = computed(() => !!this.device.get());
		this.historyGroups = computed(() => groupHistory(this.history.get(), env.now(), this.s));
		this.toolGroups = [
			{ id: 'interface', title: this.s.groupInterface, description: this.s.groupInterfaceNote },
			{ id: 'device', title: this.s.groupDevice, description: this.s.groupDeviceNote },
			{ id: 'schedule', title: this.s.groupSchedule, description: this.s.groupScheduleNote },
		];
		this.tools = computed(() => {
			const enabled = this.#enabled.get();
			return ALL_TOOLS.map((t) => ({ name: t.name, group: t.group, label: this.s.tools[t.name as keyof ChatStrings['tools']], description: t.description, enabled: this.#isEnabled(t.name, enabled) }));
		});

		// Set before the first conversation exists: its effects read it.
		this.current = signal<ConversationImpl>(null as unknown as ConversationImpl);
		const first = new ConversationImpl(this);
		this.current.set(first);
		this.conversations.set([first]);
	}

	// ---- Lifecycle -------------------------------------------------------------------------
	async start() {
		if (this.#started) return;
		this.#started = true;
		const env = this.env;
		const hash = parseHash(env.location.hash());
		if (hash.invite || hash.open) {
			// Keep #c (the conversation to open); a join code is used and dropped (§2.2.1).
			env.location.replaceHash(hash.open ? `#c=${encodeURIComponent(hash.open)}` : '');
			if (hash.relay && hash.relay !== this.relay.peek()) {
				if (this.#allowed(hash.relay)) this.#chooseRelay(hash.relay);
				else {
					this.#refuseRelay(hash.relay);
					hash.invite = undefined;
				}
			}
		}
		this.#openTarget = hash.open ?? '';
		await this.#loadPairing();
		await this.#loadOwned();
		const device = computed(() => this.device.get()?.id ?? '');
		let unwatch: (() => void) | null = null;
		this.#stops.push(
			effect(() => {
				const id = device.get();
				unwatch?.();
				unwatch = id ? this.#sync.watch(id, (state) => this.history.set(state.entries)) : (this.history.set([]), null);
			}),
			() => unwatch?.(),
		);
		// The computer's agents by name, kept: a fresh load while it is offline still says whose conversation it is.
		this.#stops.push(
			effect(() => {
				const agents = this.info.get()?.agents;
				const id = this.deviceNow()?.id;
				if (!agents?.length || !id) return;
				const names = Object.fromEntries(agents.map((a) => [a.id, a.name]));
				if (JSON.stringify(names) !== JSON.stringify(readJson(this.env.prefs, this.key(`agentNames.${id}`), {}, isObject))) writeJson(this.env.prefs, this.key(`agentNames.${id}`), names);
			}),
		);
		// The address names the conversation on screen, so a copied link opens it: once it is in the
		// list (a session made ahead and not used yet is in no list, and a reload could not open it).
		this.#stops.push(
			effect(() => {
				const id = this.current.get().conversationId.get();
				const listed = !!id && this.history.get().some((h) => h.sessionId === id || h.segments?.includes(id));
				if (this.#openTarget) return;
				env.location.replaceHash(listed ? `#c=${encodeURIComponent(id)}` : '');
			}),
		);
		this.#stops.push(
			env.onWindow('visible', () => {
				this.visible.set(true);
				this.#checkMembership();
			}),
			env.onWindow('hidden', () => {
				this.visible.set(false);
				// The page may be going away (a reload): what is on screen is kept now, not after the debounce.
				for (const c of this.conversations.peek()) void c.flush().catch(() => {});
			}),
			env.onWindow('focus', () => {
				this.focused.set(true);
				this.#checkMembership();
			}),
			env.onWindow('blur', () => this.focused.set(false)),
			env.onStorage((key) => {
				if (key === this.key('notify')) this.notifyOn.set(readText(env.prefs, this.key('notify')) === 'on');
			}),
		);
		// A computer that schedules tasks: what ran meanwhile; one that pushes: this browser's
		// subscription, when the person turned push on here. Nothing is loaded for other computers.
		const abilities = computed(() => {
			const features = this.current.get().status.get() === 'online' ? (this.info.get()?.features ?? []) : [];
			return `${this.device.get()?.id ?? ''}|${features.includes('tasks') ? 't' : ''}${features.includes('push') ? 'p' : ''}`;
		});
		this.#stops.push(
			effect(() => {
				const can = abilities.get().split('|')[1]!;
				if (can.includes('t')) void this.tasks().then((t) => t.refresh()).catch(() => {});
				// Loaded with the computer (settings then shows it without a wait); it does nothing until turned on.
				if (can.includes('p')) void this.push().then((p) => p.sync()).catch(() => {});
			}),
		);
		if (env.push) this.#stops.push(env.push.onMessage((message) => this.#pushClicked(message)));
		const timer = env.setInterval(() => void this.refreshPresence(), this.timing.presence);
		this.#stops.push(() => env.clearInterval(timer));
		// The owner's computers (§2.8): asked now; waited for only when this browser knows of no computer yet.
		const asking = this.refreshAccount();
		if (!this.deviceNow() && this.accountView.peek().state === 'loading') {
			this.ready.set(true);
			await asking;
			if (this.#stopped) return;
		}
		if (this.deviceNow()) {
			// What this browser has is shown first; the connection comes up behind it (and
			// keeps what is on screen: `connect(true)` never empties the thread).
			const c = this.current.peek();
			const target = this.#openTarget ? this.history.peek().find((h) => h.sessionId === this.#openTarget) : undefined;
			const local = c.restoreLocal(target);
			const connecting = c.connect(true);
			await local;
			this.ready.set(true);
			await connecting;
		} else this.ready.set(true);
		this.#up = true;
		void this.refreshPresence();
		if (hash.invite) void this.beginPairing({ adding: this.hasDevice.peek(), invite: hash.invite });
	}

	stop() {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#pairAbort?.abort();
		this.#pairRun++;
		for (const stop of this.#stops) stop();
		this.#stops = [];
		this.speaker.stop();
		for (const c of this.conversations.peek()) c.dispose();
		this.#sync.close();
	}

	async #loadPairing() {
		const pairing = await loadPairing(this.env.kv, this.relay.peek());
		if (pairing && !pairing.devices.some((d) => d.id === pairing.current)) pairing.current = pairing.devices[0]?.id;
		this.#pairing.set(pairing);
	}

	/** The chosen computer among `ids`: chosen here, else the pairing's, else the first. */
	#currentOf(ids: string[], pairing: Pairing | null, chosen: string): string | undefined {
		if (chosen && ids.includes(chosen)) return chosen;
		if (pairing?.current && ids.includes(pairing.current)) return pairing.current;
		return ids[0];
	}

	pairingNow() {
		return this.#pairing.peek();
	}

	deviceNow(): Device | undefined {
		const p = this.#pairing.peek();
		const owned = this.#owned.peek();
		const id = this.device.peek()?.id;
		if (!id) return undefined;
		const paired = p?.devices.find((d) => d.id === id);
		if (paired) return paired;
		const o = owned.find((d) => d.id === id);
		return o && { id: o.id, ...(o.name ? { name: o.name } : {}), pub: o.pub };
	}

	/** How to connect to the current computer: its pairing (first), or as its owner with the sub3
	 * token and the owner's permission for this browser's key (§2.8). Null: no way now. */
	async connectRoute(): Promise<ConnectRoute | null> {
		const target = this.deviceNow();
		if (!target) return null;
		const pairing = this.#pairing.peek();
		if (pairing?.devices.some((d) => d.id === target.id)) return { keys: pairing, device: target };
		const link = this.options.account;
		const session = link?.session();
		if (!link || !session || link.mismatch() || !target.pub) return null;
		const browser = await link.browserKey(this.relay.peek());
		const now = this.env.now();
		const grant = session.grant && session.grant.key === browser.key && session.grant.expires * 1000 > now ? session.grant : null;
		const stamp = grant ? `${browser.key}:${grant.expires}` : '';
		const accepted = readJson<Record<string, string>>(this.env.prefs, this.key('accepted'), {}, isObject);
		return {
			keys: { relay: this.relay.peek(), keys: browser.keys, key: browser.key },
			device: target,
			token: session.token,
			account: {
				grant: grant ? ({ message: grant.message, signature: grant.signature } satisfies AccountGrant) : null,
				label: link.label,
				// The device keeps an accepted key until its permission ends: the grant goes again only when new.
				send: !!grant && accepted[target.id] !== stamp,
				onAccepted: (withGrant) => {
					if (!withGrant || !stamp) return;
					writeJson(this.env.prefs, this.key('accepted'), { ...readJson<Record<string, string>>(this.env.prefs, this.key('accepted'), {}, isObject), [target.id]: stamp });
					if (this.accountView.peek().needsGrant) this.accountView.set({ ...this.accountView.peek(), needsGrant: false });
				},
			},
		};
	}

	async #savePairing(pairing: Pairing | null) {
		this.#pairing.set(pairing ? { ...pairing, devices: [...pairing.devices] } : null);
		if (pairing) await savePairing(this.env.kv, pairing);
	}

	// ---- Pairing and devices --------------------------------------------------------------------
	/** Only the app's relays (`agent.relay`, `agent.relays`): the build's CSP allows no other. */
	#allowed(url: string): string | null {
		const relay = validRelay(url);
		return relay && this.relays.includes(relay) ? relay : null;
	}

	#chooseRelay(relay: string) {
		this.relay.set(relay);
		writeText(this.env.prefs, this.key('relayChoice'), relay === this.relays[0] ? null : relay);
	}

	/** An invitation naming a relay this app does not use: refused, and said why. */
	#refuseRelay(relay: string) {
		const note = fill(this.s.relayNotAllowed, { relay, allowed: this.relays.join(', ') });
		this.pairing.set({ ...IDLE_PAIRING, state: 'ended', note });
		this.toast(note, 'error');
	}

	async setRelay(url: string) {
		const relay = this.#allowed(url);
		if (!relay) throw new Error(fill(this.s.relayNotAllowed, { relay: url.trim() || '?', allowed: this.relays.join(', ') }));
		if (relay === this.relay.peek()) return;
		this.#chooseRelay(relay);
		this.cancelPairing();
		await this.#leaveDevice();
		this.info.set(null);
		await this.#loadPairing();
		await this.current.peek().connect();
		void this.refreshPresence();
	}

	async beginPairing(options: { adding?: boolean; invite?: string } = {}) {
		this.#pairAbort?.abort();
		this.#pairAbort = new AbortController();
		const ask = pairingFetch(this.env.fetch, this.#pairAbort.signal);
		const run = ++this.#pairRun;
		const env = this.env;
		this.pairing.set({ ...IDLE_PAIRING, state: 'starting', adding: !!options.adding, joining: !!options.invite });
		const end = (note: string) => {
			if (run === this.#pairRun) this.pairing.set({ ...this.pairing.peek(), state: 'ended', code: '', commands: null, note, joining: false, checkCode: '' });
		};
		try {
			// The same key pairs every device of this page (§2.2).
			let pairing = this.#pairing.peek();
			if (!pairing) {
				// This browser's key (the one its sign-in names, when the app has accounts): one key, both ways in.
				const browser = this.options.account ? await this.options.account.browserKey(this.relay.peek()).catch(() => null) : null;
				pairing = browser ? { relay: this.relay.peek(), keys: browser.keys, key: browser.key, devices: [] } : await newPairing(this.relay.peek());
				if (run !== this.#pairRun) return;
				await this.#savePairing(pairing);
			}
			if (run !== this.#pairRun) return;
			const started = await requestPairing(ask, pairing, this.options.appName, options.invite);
			if (run !== this.#pairRun) return;
			this.pairing.set({ ...this.pairing.peek(), state: 'waiting', code: started.code, commands: installCommands(this.relay.peek(), started.code), expires: started.expires });
			while (run === this.#pairRun) {
				await new Promise<void>((r) => env.setTimeout(() => r(), this.timing.pairPoll));
				if (run !== this.#pairRun) return;
				if (env.now() >= started.expires) return end(this.s.pairExpired);
				const answer = await pairingStatus(ask, pairing, started);
				if (run !== this.#pairRun) return;
				if (env.now() >= started.expires) return end(this.s.pairExpired);
				if (answer.status === 'pending') continue;
				if (answer.status === 'check') {
					// The computer answered: show the six digits while the person compares them there (§2.2).
					if (this.pairing.peek().checkCode !== answer.checkCode) this.pairing.set({ ...this.pairing.peek(), checkCode: answer.checkCode });
					continue;
				}
				if (answer.status === 'rejected') {
					return end(answer.reason === 'device_outdated' ? this.s.pairDeviceOutdated : answer.reason === 'changed' ? this.s.pairChanged : this.s.pairDeclined);
				}
				if (answer.status === 'expired') return end(this.s.pairExpired);
				if (!answer.devicePub) return end(this.s.pairNoKey);
				if ((await deviceIdOf(answer.devicePub).catch(() => '')) !== answer.device) return end(this.s.pairKeyMismatch);
				if (run !== this.#pairRun) return;
				const latest = this.#pairing.peek() ?? pairing;
				const added: Device = { id: answer.device, ...(answer.deviceName ? { name: answer.deviceName } : {}), pub: answer.devicePub };
				await this.#savePairing({ ...latest, devices: [...latest.devices.filter((d) => d.id !== added.id), added], current: added.id });
				if (run !== this.#pairRun) return;
				this.#choose(added.id);
				this.pairing.set(IDLE_PAIRING);
				this.checkNotice.set({ device: added.id, ...(added.name ? { name: added.name } : {}), code: answer.checkCode ?? '' });
				await this.#leaveDevice();
				this.info.set(null);
				await this.current.peek().connect();
				void this.refreshPresence();
				return;
			}
		} catch (error) {
			end(networkFailed(error) ? fill(this.s.relayUnreachable, { relay: hostOf(this.relay.peek()) }) : message(error));
		}
	}

	cancelPairing() {
		this.#pairAbort?.abort();
		this.#pairRun++;
		this.pairing.set(IDLE_PAIRING);
	}

	dismissCheckNotice() {
		this.checkNotice.set(null);
	}

	join(text: string): boolean {
		const parsed = parseInvitation(text);
		if (!parsed) return false;
		if (parsed.relay && parsed.relay !== this.relay.peek() && !this.#allowed(parsed.relay)) {
			this.#refuseRelay(parsed.relay);
			return true;
		}
		void (async () => {
			if (parsed.relay && parsed.relay !== this.relay.peek()) await this.setRelay(parsed.relay);
			await this.beginPairing({ adding: this.hasDevice.peek(), invite: parsed.invite });
		})();
		return true;
	}

	async forgetDevice() {
		this.#pairAbort?.abort();
		this.#pairRun++;
		await this.#leaveDevice();
		await this.#dropDevice(this.device.peek()?.id);
	}

	/** The device refused this page (4003): it is forgotten here. */
	async revoked(device: string, reason: string) {
		const name = this.#pairing.peek()?.devices.find((d) => d.id === device)?.name ?? device;
		this.pairing.set({ ...IDLE_PAIRING, state: 'ended', note: fill(this.s.revoked, { device: name, reason: reason || 'revoked' }) });
		await this.#leaveDevice();
		await this.#dropDevice(device);
	}

	async #dropDevice(id: string | undefined) {
		const pairing = this.#pairing.peek();
		if (!pairing) return;
		this.info.set(null);
		const devices = pairing.devices.filter((d) => d.id !== id);
		if (this.#chosen.peek() === id) this.#choose('');
		if (!devices.length) {
			await forgetPairing(this.env.kv, pairing.relay);
			this.#pairing.set(null);
			await this.current.peek().connect();
			return;
		}
		await this.#savePairing({ ...pairing, devices, current: devices[0]!.id });
		await this.current.peek().connect();
	}

	#choose(id: string) {
		this.#chosen.set(id);
		writeText(this.env.prefs, this.key('device'), id || null);
	}

	async selectDevice(id: string) {
		const known = this.devices.peek().find((d) => d.id === id);
		if (!known || known.current) return;
		await this.#leaveDevice();
		this.info.set(null);
		this.#choose(id);
		const pairing = this.#pairing.peek();
		if (pairing?.devices.some((d) => d.id === id)) await this.#savePairing({ ...pairing, current: id });
		await this.current.peek().connect();
	}

	async refreshPresence() {
		const view = this.accountView.peek().state;
		if (view === 'ready' || view === 'error') void this.refreshAccount();
		const pairing = this.#pairing.peek();
		if (!pairing) return;
		for (const d of pairing.devices) {
			const online = await presence(this.env.fetch, pairing, d.id);
			this.#online.set({ ...this.#online.peek(), [d.id]: online });
		}
	}

	setPresence(device: string, online: boolean) {
		if (online) this.weekOver.set(null);
		if (this.#online.peek()[device] !== online) this.#online.set({ ...this.#online.peek(), [device]: online });
	}

	// ---- The owner's computers (WebACP accounts, §2.8) ------------------------------------------
	/** The list kept from the last answer (shown before the relay answers), each id checked against its key again. */
	async #loadOwned() {
		const link = this.options.account;
		if (!link?.session() || link.mismatch()) return;
		const kept = readJson<{ relay?: string; devices?: unknown[] }>(this.env.prefs, this.key('owned'), {}, isObject);
		if (kept.relay !== this.relay.peek() || !Array.isArray(kept.devices)) return;
		const devices: OwnedDevice[] = [];
		for (const d of kept.devices.slice(0, 50)) {
			if (!isObject(d) || typeof d.id !== 'string' || typeof d.pub !== 'string') continue;
			if ((await deviceIdOf(d.pub).catch(() => '')) !== d.id) continue;
			devices.push({ id: d.id, pub: d.pub, name: str(d.name, 80), since: num(d.since), online: false });
		}
		this.#owned.set(devices);
	}

	#accountRun = 0;
	/** `start()` is done: a computer found later is connected here. */
	#up = false;

	async refreshAccount() {
		const run = ++this.#accountRun;
		const link = this.options.account;
		const session = link?.session();
		const view = this.accountView.peek();
		const set = (next: Partial<AccountView>) => run === this.#accountRun && this.accountView.set({ ...this.accountView.peek(), ...next });
		if (!link || !session) {
			this.#owned.set([]);
			return void set({ state: 'off', computers: 0, needsGrant: false, reason: undefined, webacp: undefined });
		}
		const mismatch = link.mismatch();
		if (mismatch) {
			// A session from another sub3 than the relay trusts (people sign in where it does, so only a
			// leftover can be): never sent to the relay; one fresh sign-in fixes it. Pairing stays possible.
			this.#owned.set([]);
			return void set({ state: 'mismatch', reason: mismatch, computers: 0, needsGrant: true });
		}
		if (view.state === 'off' || view.state === 'mismatch' || view.state === 'revoked') set({ state: 'loading', reason: undefined, ...(view.state === 'mismatch' ? { needsGrant: false } : {}) });
		const answer = await ownedDevices(this.env.fetch, this.relay.peek(), session.token);
		if (run !== this.#accountRun || this.#stopped) return;
		if (answer.kind === 'ok' && (!answer.owner || answer.owner === session.address.toLowerCase())) {
			const before = this.deviceNow()?.id;
			const shutOut = this.accountView.peek().webacp?.allowed === false;
			this.#owned.set(answer.devices);
			writeJson(this.env.prefs, this.key('owned'), { relay: this.relay.peek(), devices: answer.devices.map(({ online: _o, ...d }) => d) });
			set({ state: 'ready', reason: undefined, computers: answer.devices.length, webacp: answer.account });
			// The person became a WebACP member (or the relay lets them in again): the connection it closed with
			// 4005 is not retried by itself.
			if (shutOut && answer.account?.allowed && before && this.device.peek()?.via === 'account' && this.#up && !this.#stopped) {
				const c = this.current.peek();
				if (c.status.peek() !== 'online' && c.status.peek() !== 'connecting') c.reconnect(true);
			}
			// No computer chosen before: the first owned one, online first.
			if (!before && this.deviceNow() === undefined && answer.devices.length) {
				const pick = answer.devices.find((d) => d.online) ?? answer.devices[0]!;
				this.#choose(pick.id);
			}
			if (!before && this.deviceNow() && this.#up && !this.#stopped) {
				this.info.set(null);
				await this.current.peek().connect();
			}
			return;
		}
		if (answer.kind === 'unsupported') {
			this.#owned.set([]);
			return void set({ state: 'unsupported', computers: 0 });
		}
		if (answer.kind === 'refused' || answer.kind === 'ok') {
			this.#owned.set([]);
			return void set({ state: 'refused', reason: answer.kind === 'refused' ? answer.reason : 'another account', computers: 0 });
		}
		// Not now (offline, the relay away): the list kept stays.
		set({ state: 'error', reason: answer.reason });
	}

	/** The person signed in again (or out): the owner's computers again, and the connection with the new permission. */
	accountChanged() {
		void this.refreshAccount().then(() => {
			const c = this.current.peek();
			const target = this.devices.peek().find((d) => d.current);
			if (target?.via === 'account' && c.status.peek() !== 'online') c.reconnect(true);
		});
	}

	/** An account connection was refused: by the device (`_webacp/e2e/refused`) or the relay (4003). */
	accountRefused(reason: string, hadGrant: boolean): 'revoked' | 'needs-grant' | 'other' {
		if (/revoked|revocation/i.test(reason)) {
			this.accountView.set({ ...this.accountView.peek(), state: 'revoked', reason });
			this.options.account?.revoked();
			return 'revoked';
		}
		if (!hadGrant && /sign in/i.test(reason)) {
			this.accountView.set({ ...this.accountView.peek(), needsGrant: true });
			return 'needs-grant';
		}
		void this.refreshAccount();
		return 'other';
	}

	accountSignIn() {
		this.options.account?.signIn();
	}

	/** Back on this page while WebACP's membership is missing (perhaps just bought in sub3's tab): asked now,
	 * not at the next presence round. */
	#checkMembership() {
		if (this.accountView.peek().webacp?.allowed === false) void this.refreshAccount();
	}

	/** The relay's 4005: WebACP's free week is over and the owner is not a member, or (`signIn`) the
	 * computer has no owner and its own week is over: it signs in before a membership can count. */
	upgradeRequired(link: string | null, signIn = false) {
		if (signIn) return void this.weekOver.set({ upgrade: link });
		const view = this.accountView.peek();
		const webacp = { trialEnds: view.webacp?.trialEnds ?? null, member: view.webacp?.member ?? false, allowed: false, upgrade: link ?? view.webacp?.upgrade ?? null };
		this.accountView.set({ ...view, webacp });
	}

	#accountConnection() {
		const c = this.current.peek();
		return c.status.peek() === 'online' ? c.connection : null;
	}

	#tasks = loadOnce(async () => (await import('./tasks.ts')).createTasks(this));

	/** Scheduled tasks: their code is a chunk, loaded when the computer has them or a view asks. */
	tasks(): Promise<TasksEngine> {
		return this.#tasks();
	}

	#push = loadOnce(async () => (await import('./push.ts')).createPush(this));

	/** Notifications while the page is closed: a chunk, loaded when it is on or a view asks. */
	push(): Promise<Push> {
		return this.#push();
	}

	/** `_webacp/tasks/changed` from the computer. */
	tasksChanged(params: unknown) {
		void this.tasks().then((t) => t.changed(params)).catch(() => {});
	}

	/** A task's run ended: its conversation is in the computer's list now. */
	taskRan() {
		this.conversationsChanged(this.current.peek());
	}

	/** The browser allows notifications (asked for push): the open page tells results that way too. */
	notificationsGranted() {
		this.notifyOn.set(true);
		writeText(this.env.prefs, this.key('notify'), 'on');
	}

	/** A click on a pushed notification, told by the service worker: its conversation, on screen. */
	#pushClicked(message: unknown) {
		if (!isObject(message) || message.type !== 'genui:push') return;
		const session = typeof message.sessionId === 'string' ? message.sessionId : '';
		if (!session) return;
		const open = () => {
			const entry = this.history.peek().find((h) => h.sessionId === session || h.segments?.includes(session));
			if (entry) void this.openHistory(entry);
			return !!entry;
		};
		// The list may not have the run yet: once more after reading it.
		if (!open()) void this.loadRecorded(this.current.peek()).then(open, () => {});
	}

	/** The connection of the conversation on screen while it is online (program keys use it as the browsers' list does). */
	onlineConnection() {
		return this.#accountConnection();
	}

	#programKeys = loadOnce(async () => (await import('./program-keys.ts')).createProgramKeys(this));

	/** Program keys: their code is a chunk, loaded the first time the Programs panel asks. */
	programKeys(): Promise<ProgramKeys | null> {
		if (this.options.programKeys === false) return Promise.resolve(null);
		return this.#programKeys();
	}

	async signedInBrowsers(): Promise<SignedInBrowser[] | null> {
		const conn = this.#accountConnection();
		if (!conn) return null;
		try {
			const r: any = await conn.request('_webacp/account');
			const grants = Array.isArray(r?.grants) ? r.grants : [];
			return grants
				// Browsers only: a device with program keys says `kind` (none said: a browser, as before them).
				.filter((g: unknown) => isObject(g) && typeof g.key === 'string' && (g.kind === undefined || g.kind === 'browser'))
				.slice(0, 200)
				.map((g: any) => ({
					key: str(g.key, 64),
					origin: str(g.origin, 300),
					label: str(g.label, 80),
					issued: num(g.issued),
					expires: num(g.expires),
					firstUsed: num(g.firstUsed),
					lastUsed: num(g.lastUsed),
					self: g.this === true,
				}));
		} catch {
			return null; // a device before 0.4, or none signed in
		}
	}

	/** The relay can take a revocation: it has accounts (not an older relay) and this token is one it trusts. */
	#relayRevokes(): boolean {
		return this.accountView.peek().state !== 'unsupported' && !this.options.account?.mismatch();
	}

	async revokeBrowser(key: string) {
		const conn = this.#accountConnection();
		const session = this.options.account?.session();
		const done = await Promise.all([
			conn?.request('_webacp/account/revoke', { key }).then(
				() => true,
				() => false,
			) ?? false,
			// The relay holds it off on the owner's computers that are away too.
			session && this.#relayRevokes() ? revokeAtRelay(this.env.fetch, this.relay.peek(), session.token, { key }) : false,
		]);
		if (!done.some(Boolean)) throw new Error(this.s.notConnected);
	}

	async revokeOtherBrowsers(): Promise<number> {
		const list = (await this.signedInBrowsers()) ?? [];
		let n = 0;
		for (const g of list) {
			if (g.self) continue;
			await this.revokeBrowser(g.key).then(() => n++, () => {});
		}
		return n;
	}

	/** Signing out: this browser's permission ends now (the relay and the computer it is on), not in 30 days. */
	async revokeThisBrowser() {
		const link = this.options.account;
		const session = link?.session();
		if (!link || !session || link.mismatch()) return;
		const browser = await link.browserKey(this.relay.peek()).catch(() => null);
		if (!browser) return;
		const c = this.current.peek();
		const viaAccount = this.devices.peek().find((d) => d.current)?.via === 'account';
		// The computer first: the relay's revocation closes this browser's connections, and a
		// request still on its way through the relay would be lost. At most 3 s for its answer.
		const computer = viaAccount && c.status.peek() === 'online' ? c.connection?.request('_webacp/account/revoke', { key: browser.key }).catch(() => {}) : undefined;
		if (computer) {
			let timer: unknown;
			await Promise.race([computer, new Promise<void>((r) => (timer = this.env.setTimeout(r, 3000)))]);
			this.env.clearTimeout(timer);
		}
		// An older relay has no accounts: nothing to revoke there (its computers know this key only by pairing).
		if (this.#relayRevokes()) await revokeAtRelay(this.env.fetch, this.relay.peek(), session.token, { key: browser.key });
	}

	// ---- Conversations -----------------------------------------------------------------------
	isCurrent(c: ConversationImpl) {
		return this.current.peek() === c;
	}

	liveOf(sessionId: string): 'waiting' | 'busy' | 'live' | null {
		const c = this.conversations.peek().find((x) => x.conversationId.peek() === sessionId);
		if (!c || c === this.current.peek()) return null;
		if (c.waitingItem.peek()) return 'waiting';
		if (c.busy.peek()) return 'busy';
		return c.live.peek() ? 'live' : null;
	}

	#show(c: ConversationImpl) {
		if (this.voiceActive.peek() && this.voiceActive.peek() !== c) this.voiceActive.peek()!.voice.stop();
		this.current.set(c);
		c.usedAt = this.env.now();
		c.prepare();
	}

	holds(sessionId: string, except: ConversationImpl): boolean {
		return this.conversations.peek().some((c) => c !== except && !c.retired && c.sessionId.peek() === sessionId);
	}

	reveal(sessionId: string): boolean {
		const c = this.conversations.peek().find((x) => x.conversationId.peek() === sessionId);
		if (c) {
			this.#show(c);
			return true;
		}
		const entry = this.history.peek().find((h) => h.sessionId === sessionId);
		if (entry) {
			void this.openHistory(entry);
			return true;
		}
		return false;
	}

	agentNameOf(id: string): string {
		const live = this.info.get()?.agents.find((a) => a.id === id)?.name;
		if (live) return live;
		const device = this.device.get()?.id;
		const kept = device ? readJson<Record<string, unknown>>(this.env.prefs, this.key(`agentNames.${device}`), {}, isObject)[id] : undefined;
		return typeof kept === 'string' ? str(kept, 120) : '';
	}

	async newConversation(options: { agentId?: string; cwd?: string } = {}): Promise<Conversation> {
		const cur = this.current.peek();
		this.offerResume.set(false);
		if (!cur.thread.list.length && !cur.restored.peek()) {
			if (options.agentId && options.agentId !== cur.agentId.peek()) await cur.setAgent(options.agentId);
			if (options.cwd && options.cwd !== cur.cwd.peek()) await cur.useFolder(options.cwd);
			cur.prepare();
			return cur;
		}
		const device = this.deviceNow()?.id ?? '';
		writeText(this.env.session, this.key(`current.${device}`), null);
		writeText(this.env.prefs, this.key(`last.${device}`), null);
		const next = new ConversationImpl(this, { agentId: options.agentId ?? cur.agentId.peek(), cwd: options.cwd ?? cur.cwd.peek() });
		this.conversations.set([...this.conversations.peek(), next]);
		this.#show(next);
		await next.connect(); // online → its device info → made ready
		return next;
	}

	async openHistory(target: HistoryEntry | string) {
		const entry = typeof target === 'string' ? this.history.peek().find((h) => h.sessionId === target) : target;
		if (!entry) return;
		// A task's result is seen once its conversation is opened.
		void this.#tasks.started()?.then((t) => t.sawSession(entry.sessionId)).catch(() => {});
		const live = this.conversations.peek().find((c) => c.conversationId.peek() === entry.sessionId);
		if (live) return this.#show(live);
		const cur = this.current.peek();
		if (!cur.thread.list.length && !cur.restored.peek()) {
			await cur.openEntry(entry);
			return;
		}
		const next = new ConversationImpl(this, { agentId: entry.agent, cwd: entry.cwd });
		next.opening = true;
		next.loading.set({ from: 'browser', read: 0 });
		this.conversations.set([...this.conversations.peek(), next]);
		this.voiceActive.peek()?.voice.stop();
		this.current.set(next);
		try {
			// This browser's copy shows at once; only a record waits for the connection.
			const connecting = next.connect();
			await next.openEntry(entry);
			await connecting;
		} finally {
			next.opening = false;
		}
	}

	/** Before `keep` starts an agent: end the agent of the conversation used least
	 * recently (not at work, not on screen) while the device is full (§6). */
	makeRoom(keep: ConversationImpl) {
		const max = this.info.peek()?.limits.agents ?? 4;
		if (!max) return; // the device has no limit (0)
		let live = this.conversations.peek().filter((c) => c !== keep && c.live.peek());
		while (live.length >= max) {
			const idle = live.filter((c) => !c.busy.peek() && c !== this.current.peek()).sort((a, b) => a.usedAt - b.usedAt);
			const victim = idle[0];
			if (!victim) break;
			void victim.retire();
			this.conversations.set(this.conversations.peek().filter((c) => c !== victim));
			live = live.filter((c) => c !== victim);
		}
	}

	/** Only reconnects to the same computer may reuse the local prompt queue,
	 * pending history reads and draft attachments. Leave the current agent parked. */
	async #leaveDevice() {
		const cur = this.current.peek();
		const others = this.conversations.peek().filter((c) => c !== cur);
		this.stopSpeaking();
		cur.dispose();
		const next = new ConversationImpl(this);
		batch(() => {
			this.conversations.set([next]);
			this.current.set(next);
		});
		await Promise.all(others.map((c) => c.retire()));
	}

	// ---- History ---------------------------------------------------------------------------------
	commitHistory(entries: HistoryEntry[], forgotten: string[] = []): HistoryEntry[] {
		const device = this.deviceNow()?.id;
		if (!device) return this.history.peek();
		return this.#sync.publish(device, entries, forgotten).entries;
	}

	setConversationTitle(sessionId: string, fallback: () => HistoryEntry, title: string): 'set' | 'unchanged' | 'locked' | 'none' {
		if (!this.deviceNow()) return 'none';
		const entry = this.history.peek().find((h) => h.sessionId === sessionId);
		if (entry?.titleBy === 'user') return 'locked';
		if (entry && entry.titleBy === 'agent' && entry.title === title) return 'unchanged';
		const now = this.env.now();
		const next: HistoryEntry = { ...(entry ?? fallback()), title, titleBy: 'agent', titleAt: now };
		const merged = this.commitHistory([next]);
		// Another tab may have locked it at the same instant: the merge keeps the
		// person's title, so report what actually happened.
		const locked = merged.find((h) => h.sessionId === sessionId)?.titleBy === 'user';
		// Every browser sees it (§3.11); the device keeps a person's title over the agent's.
		if (!locked) void this.#renameOnDevice(sessionId, title, 'agent');
		return locked ? 'locked' : 'set';
	}

	rename(sessionId: string, title: string) {
		const text = title.replace(/\s+/g, ' ').trim().slice(0, 80);
		const entry = this.history.peek().find((h) => h.sessionId === sessionId);
		if (!entry || !text || (entry.titleBy === 'user' && entry.title === text)) return;
		this.commitHistory([{ ...entry, title: text, titleBy: 'user', titleAt: Math.max(this.env.now(), (entry.titleAt ?? 0) + 1) }]);
		void this.#renameOnDevice(sessionId, text, 'person');
	}

	/** Per computer: whether it keeps titles (`_webacp/conversations/rename`, the unreleased `terminals` patch); unknown until asked. */
	#renames = new Map<string, boolean | Promise<void>>();
	/** Titles written to the computer and not answered yet: a list read meanwhile does not undo them. */
	#writing = new Map<string, Promise<void>>();

	#keepsTitles(device: string): boolean {
		const known = this.#renames.get(device);
		return typeof known === 'boolean' ? known : !!this.info.peek()?.features.includes('terminals');
	}

	/** Write a title to the computer (every browser of it sees it); an older device: noted, never asked again. */
	#renameOnDevice(sessionId: string, title: string, by: 'person' | 'agent') {
		const device = this.deviceNow()?.id;
		const c = this.conversations.peek().find((x) => x.status.peek() === 'online' && x.connection) ?? null;
		const conn = this.current.peek().status.peek() === 'online' ? this.current.peek().connection : c?.connection;
		if (!device || !conn || this.#renames.get(device) === false || !this.info.peek()?.workspace) return;
		// One capability probe per device. Once supported, only writes to
		// the same session wait for one another, in the order of the edits.
		const key = `${device}:${sessionId}`;
		const support = this.#renames.get(device);
		const previous = this.#writing.get(key) ?? (typeof support === 'object' ? support : undefined);
		const write: Promise<void> = Promise.resolve(previous).then(async () => {
			if (device !== this.deviceNow()?.id || this.#renames.get(device) === false) return;
			const r: any = await conn.request('_webacp/conversations/rename', { sessionId, title, by });
			this.#renames.set(device, true);
			if (device !== this.deviceNow()?.id || this.#writing.get(key) !== write) return;
			// The device keeps the person's title over an agent's.
			if (isObject(r) && typeof r.title === 'string' && r.titleBy === 'person' && (by === 'agent' || r.title !== title)) {
				const entry = this.history.peek().find((h) => h.sessionId === sessionId);
				if (entry && (entry.titleBy !== 'user' || entry.title !== r.title)) this.commitHistory([{ ...entry, title: str(r.title, 200), titleBy: 'user', titleAt: Math.max(this.env.now(), (entry.titleAt ?? 0) + 1) }]);
			}
		}).catch((error) => {
			if (error instanceof RpcError && error.code === -32601) this.#renames.set(device, false);
		}).finally(() => {
			if (this.#renames.get(device) === write) this.#renames.delete(device);
			if (this.#writing.get(key) === write) this.#writing.delete(key);
		});
		this.#writing.set(key, write);
		if (support === undefined) this.#renames.set(device, write);
	}

	forget(sessionId: string) {
		const entry = this.history.peek().find((h) => h.sessionId === sessionId);
		const device = this.deviceNow()?.id;
		if (!entry || !device) return;
		for (const id of entry.segments ?? [entry.sessionId]) void this.env.transcripts.delete(`${device}:${id}`);
		void this.env.transcripts.delete(`${device}:${entry.sessionId}`);
		// A tombstone: every tab stops listing it, and the device's record does not bring it back.
		this.commitHistory([], [entry.sessionId, ...(entry.segments ?? [])]);
	}

	async search(query: string): Promise<SearchHit[]> {
		const q = query.trim().toLowerCase();
		const device = this.deviceNow()?.id;
		if (!q || !device) return [];
		const entries = this.history.peek();
		const hits: SearchHit[] = entries.filter((e) => e.title.toLowerCase().includes(q)).map((entry) => ({ entry, where: 'title' as const }));
		if (hits.length === entries.length) return hits;
		const matched = new Set(hits.map((h) => h.entry.sessionId));
		const kept = await this.env.transcripts.list(`${device}:`).catch(() => []);
		if (this.#stopped || this.deviceNow()?.id !== device) return [];
		const texts = new Map(kept);
		for (const entry of entries) {
			if (matched.has(entry.sessionId)) continue;
			const text = [entry.sessionId, ...(entry.segments ?? [])].map((id) => transcriptText(texts.get(`${device}:${id}`))).join('\n');
			const at = text.toLowerCase().indexOf(q);
			if (at < 0) continue;
			const start = Math.max(0, at - 40);
			const snippet = `${start ? '…' : ''}${text.slice(start, at + q.length + 60).replace(/\s+/g, ' ').trim()}${at + q.length + 60 < text.length ? '…' : ''}`;
			hits.push({ entry, where: 'text', snippet });
		}
		return hits;
	}

	/** Merge the conversations the device recorded in this app's folder into the
	 * list (they are there from any browser, any computer, §3.11), whichever account
	 * is signed in here: they belong to the computer. A title the device took from
	 * text the page injected, and any title the agent gave, come from reading the
	 * record, in the background (cached per conversation and change). */
	async loadRecorded(c: ConversationImpl) {
		const info = this.info.peek();
		const folder = info?.workspace;
		const conn = c.connection;
		const device = this.deviceNow()?.id;
		if (!device || !folder || !conn || c.status.peek() !== 'online') return;
		const current = () => !this.#stopped && !c.retired && c.connection === conn && c.status.peek() === 'online' && this.deviceNow()?.id === device && this.info.peek()?.workspace === folder;
		void this.loadLoop(c);
		let recorded: Recorded[];
		this.syncing.set(true);
		try {
			// A device with the unreleased `terminals` patch tells this connection when the list changes (no polling, §3.13).
			const r = await conn.request('_webacp/conversations', info.features.includes('terminals') ? { watch: true } : {});
			recorded = (Array.isArray(r?.conversations) ? r.conversations : []).flatMap((x: unknown) => readRecorded(x)).slice(0, 500);
		} catch {
			batch(() => {
				this.syncing.set(false);
				this.listed.set(true);
			});
			return;
		}
		batch(() => {
			this.syncing.set(false);
			this.listed.set(true);
		});
		if (!current()) return;
		const cache = this.#titles(device);
		if (recorded.some((r) => r.titleBy)) this.#renames.set(device, true);
		const changed = recorded.flatMap((r) => this.#recordedEntry(device, r, cache) ?? []);
		if (changed.length) this.commitHistory(changed);
		// Records are read for titles only when the list does not carry them: a computer that keeps
		// titles is read only for a legacy title taken from injected text (fixed once, written back).
		const keeps = this.#keepsTitles(device);
		const stale = recorded.filter(
			(r) => !r.titleBy && cache[r.sessionId]?.u !== r.updated && this.history.peek().find((h) => h.sessionId === r.sessionId)?.titleBy !== 'user' && (!keeps || isInjectedTitle(r.title)),
		);
		if (stale.length) void this.#deriveTitles(conn, device, stale, current);
	}

	#changedTimer: unknown;

	/** `_webacp/conversations/changed` (§3.13): the list again, a moment later (they come in bursts). */
	conversationsChanged(c: ConversationImpl) {
		this.env.clearTimeout(this.#changedTimer);
		this.#changedTimer = this.env.setTimeout(() => void this.loadRecorded(c.retired ? this.current.peek() : c), 300);
	}

	/** Derived titles of recorded conversations (local, per account like the rest): sessionId → what its record said, as of `u`. */
	#titles(device: string): TitleCache {
		return readJson<TitleCache>(this.env.prefs, this.key(`titles.${device}`), {}, isObject);
	}

	#saveTitles(device: string, cache: TitleCache) {
		const kept = Object.entries(cache)
			.filter(([, v]) => isObject(v) && typeof v.u === 'number')
			.sort((a, b) => b[1].u - a[1].u)
			.slice(0, 600);
		writeJson(this.env.prefs, this.key(`titles.${device}`), Object.fromEntries(kept));
	}

	/** The list entry a recorded conversation gives (null: not listed, or nothing new). A scheduled
	 * task's run keeps its mark and, until the person renames it, the task's title. */
	#recordedEntry(device: string, r: Recorded, cache: TitleCache): HistoryEntry | null {
		const entry = this.#recordedPlain(device, r, cache);
		if (!r.task) return entry;
		const known = entry ?? this.history.peek().find((h) => h.sessionId === r.sessionId);
		if (!known || known.task === r.task) return entry;
		return { ...known, task: r.task };
	}

	#recordedPlain(device: string, r: Recorded, cache: TitleCache): HistoryEntry | null {
		const info = this.info.peek();
		const folder = info?.workspace;
		if (!info || !folder) return null;
		const known = this.history.peek().find((h) => h.sessionId === r.sessionId);
		const cached = cache[r.sessionId]?.u === r.updated ? cache[r.sessionId] : undefined;
		// What the record says: its first words (the device's title unless it is injected text), the agent's title.
		const first = cached ? (cached.t ?? '') : isInjectedTitle(r.title) ? '' : titleFrom(r.title);
		const agent = cached?.a ? { title: cached.a, at: cached.aat ?? 0 } : null;
		const file = r.file;
		const writing = this.#writing.has(`${device}:${r.sessionId}`);
		if (known) {
			const next: HistoryEntry = { ...known, record: file, segments: r.segments, updated: Math.max(known.updated, r.updated) };
			// A title kept on the computer is the same in every browser: the person's (our "user") and the agent's.
			if (r.titleBy === 'person' && !writing && (known.titleBy !== 'user' || known.title !== r.title)) Object.assign(next, { title: r.title, titleBy: 'user', titleAt: Math.max((known.titleAt ?? 0) + 1, r.updated) });
			else if (r.titleBy === 'agent' && !writing && known.titleBy !== 'user' && (known.titleBy !== 'agent' || known.title !== r.title)) Object.assign(next, { title: r.title, titleBy: 'agent', titleAt: Math.max((known.titleAt ?? 0) + 1, r.updated) });
			else if (r.titleBy) {
				// as kept
			} else if (known.titleBy !== 'user') {
				if (agent && (known.titleBy !== 'agent' || (known.titleAt ?? 0) < agent.at)) Object.assign(next, { title: agent.title, titleBy: 'agent', titleAt: agent.at });
				else if (!known.titleBy && first && first !== known.title && this.#placeholder(known.title)) Object.assign(next, { title: first, titleAt: Math.max((known.titleAt ?? 0) + 1, cached?.at ?? 0) });
			}
			return JSON.stringify(next) === JSON.stringify(known) ? null : next;
		}
		if (this.#sync.state(device).forgotten.some((id) => r.segments.includes(id))) return null;
		// Opened but never written in (a session made ready before the person wrote): not a conversation.
		if (cached ? cached.e === 1 : !r.title) return null;
		// Where it worked (devices from 0.3.13 on record every session), if still shared.
		const cwd = r.cwd && info.roots.some((root) => r.cwd!.startsWith(root)) ? r.cwd : folder;
		if (r.titleBy) {
			return {
				sessionId: r.sessionId,
				agent: r.agent,
				agentName: info.agents.find((a) => a.id === r.agent)?.name ?? r.agent,
				cwd,
				title: r.title || this.s.recordedTitle,
				updated: r.updated,
				record: file,
				segments: r.segments,
				titleBy: r.titleBy === 'person' ? 'user' : 'agent',
				titleAt: r.updated,
			};
		}
		return {
			sessionId: r.sessionId,
			agent: r.agent,
			agentName: info.agents.find((a) => a.id === r.agent)?.name ?? r.agent,
			cwd,
			title: agent?.title ?? (first || this.s.recordedTitle),
			updated: r.updated,
			record: file,
			segments: r.segments,
			...(agent ? { titleBy: 'agent' as const, titleAt: agent.at } : first && cached?.at ? { titleAt: cached.at } : {}),
		};
	}

	/** A title that stands for nothing the person said (shown until the record is read). */
	#placeholder(title: string) {
		return !title || title === this.s.recordedTitle || title === this.s.voiceMessage || isInjectedTitle(title);
	}

	#derive?: { queue: Map<string, Recorded>; current: () => boolean };

	/** Reads records in the background, newest first, one at a time, for their titles. */
	async #deriveTitles(conn: WebAcpConnection, device: string, list: Recorded[], current: () => boolean) {
		// A conversation can reconnect to another computer while a read is pending.
		// Only a still-current reader may accept more work.
		const active = this.#derive?.current() ? this.#derive.queue : undefined;
		const queue = active ?? new Map<string, Recorded>();
		for (const r of list) queue.set(r.sessionId, r);
		if (active) return;
		this.#derive = { queue, current };
		try {
			for (const [id, r] of queue) {
				if (!current()) return;
				queue.delete(id);
				const entries: unknown[] = [];
				try {
					for (const sessionId of r.segments) {
						for (let offset: number | null = 0, pages = 0; offset !== null && pages < 50; pages++) {
							const page: any = await conn.request('_webacp/conversations/read', { sessionId, offset });
							if (!current()) return;
							if (Array.isArray(page?.entries)) for (const e of page.entries.slice(0, 20_000)) entries.push(e);
							offset = typeof page?.next === 'number' && page.next > offset ? page.next : null;
						}
					}
				} catch {
					continue; // unreadable now: the device's title stays
				}
				const { recordTitle } = await import('./record-read.ts');
				if (!current()) return;
				const read = recordTitle(entries, { s: this.s, names: OWN_NAMES });
				const cache = this.#titles(device);
				cache[id] = { u: r.updated, ...(read.title !== null ? { t: read.title, at: read.at } : { e: 1 }), ...(read.agent ? { a: read.agent.title, aat: read.agent.at } : {}) };
				this.#saveTitles(device, cache);
				const entry = this.#recordedEntry(device, r, cache);
				if (entry) this.commitHistory([entry]);
				// The computer took its title from injected text (pages of old): the corrected one goes
				// back to it once, so every browser shows it (an agent's title never beats the person's there).
				const fixed = read.agent?.title ?? read.title;
				if (fixed && isInjectedTitle(r.title) && this.#keepsTitles(device)) void this.#renameOnDevice(r.sessionId, cleanTitle(fixed), 'agent');
			}
		} finally {
			if (this.#derive?.queue === queue) this.#derive = undefined;
		}
	}

	/** Computers that answered the goal loop's methods with "method not found": never asked again. */
	#noLoop = new Set<string>();

	/** The goals and proposals in the app's folder: the built-in goal loop of devices 0.3 to 0.7.
	 * WebACP 0.8 deleted it (an app would bring its own with `_webacp/workspace/setup`): nothing is
	 * asked, nothing shown. */
	async loadLoop(c: ConversationImpl = this.current.peek()) {
		const conn = c.connection;
		const info = this.info.peek();
		const device = this.deviceNow()?.id ?? '';
		if (!hasGoalLoop(info) || this.#noLoop.has(device)) {
			if (this.goals.peek().length) this.goals.set([]);
			if (this.proposals.peek().length) this.proposals.set([]);
			return;
		}
		if (!conn || c.status.peek() !== 'online') return;
		const d = new Date(this.env.now());
		const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; // local
		try {
			const [goals, proposals, read] = await Promise.all([conn.request('_webacp/goals', { today }), conn.request('_webacp/proposals'), import('./goal-loop.ts')]);
			const { readGoals, readProposals } = read;
			this.goals.set(readGoals(goals));
			this.proposals.set(readProposals(proposals));
		} catch (error) {
			// A device without them after all: hidden, and not asked again.
			if (error instanceof RpcError && error.code === -32601) {
				this.#noLoop.add(device);
				this.goals.set([]);
				this.proposals.set([]);
			}
		}
	}

	/** The person's answer on a proposal; an agent applies an approved one in the next conversation. */
	async answerProposal(file: string, answer: 'approved' | 'declined', note = '') {
		const c = this.current.peek();
		try {
			if (!c.connection || c.status.peek() !== 'online') throw new Error(this.s.notConnected);
			await c.connection.request('_webacp/proposals/answer', { file, answer, ...(note ? { note } : {}) });
			this.toast(answer === 'approved' ? this.s.approved : this.s.declinedProposal);
		} catch (error) {
			c.notice(message(error), 'error');
		}
		await this.loadLoop(c);
	}

	claimRestore() {
		if (this.#restoreTried) return false;
		this.#restoreTried = true;
		return true;
	}

	hasOpenTarget() {
		return !!this.#openTarget;
	}

	takeOpenTarget() {
		const target = this.#openTarget;
		this.#openTarget = '';
		return target;
	}

	// ---- Page tools --------------------------------------------------------------------------
	#isEnabled(name: string, enabled = this.#enabled.peek()) {
		if (typeof enabled[name] === 'boolean') return enabled[name];
		const tool = ALL_TOOLS.find((t) => t.name === name);
		const defaults = this.options.tools ?? {};
		if (typeof defaults[name] === 'boolean') return defaults[name];
		if (tool && typeof defaults[tool.group] === 'boolean') return defaults[tool.group]!;
		return true;
	}

	enabled(name: string) {
		return this.#isEnabled(name);
	}

	/** Computers (id@version) asked this page load whether they hold the domain instructions. */
	#rules = new Map<string, Promise<boolean>>();
	/** What each computer (id@version) has of the app's package, brought up to date once per page load. */
	#packages = new Map<string, Promise<InstalledPackage | null>>();
	/** The package's index with absolute paths, per computer: for sessions the device tells no rules. */
	#indexes = new Map<string, string>();

	#deviceAt() {
		return `${this.deviceNow()?.id ?? ''}@${this.info.peek()?.version}`;
	}

	/** The app's package on this computer (package.ts `installPackage`): installed or updated once per
	 * page load and version; null when the app has none or the computer cannot hold it. */
	devicePackage(conn: { request(method: string, params: unknown): Promise<unknown> }): Promise<InstalledPackage | null> {
		const source = this.options.package;
		if (!source) return Promise.resolve(null);
		const info = this.info.peek();
		const at = this.#deviceAt();
		let held = this.#packages.get(at);
		if (!held) {
			held = loadInstructions()
				.then(async (m) => {
					const installed = await m.installPackage((method, params) => conn.request(method, params), info, source);
					this.#indexes.set(at, installed ? m.packageIndex(installed.manifest, installed.folder) : '');
					return installed;
				})
				.catch(() => null);
			this.#packages.set(at, held);
		}
		return held;
	}

	/** The app's domain instructions as the page gives them itself (registration, first prompt): with the
	 * index of the package installed on this computer, by absolute path. */
	domainText(): string {
		const index = this.#indexes.get(this.#deviceAt()) ?? '';
		const domain = this.options.instructions?.trim() ?? '';
		return [domain, index].filter(Boolean).join('\n\n');
	}

	/** Whether this computer holds the app's domain instructions as its folder's rules
	 * (instructions.ts `deviceRules`): asked once per page load and version. The package is installed
	 * first; the rules end with its index (paths inside the app's folder). */
	deviceRules(conn: { request(method: string, params: unknown): Promise<unknown> }): Promise<boolean> {
		const info = this.info.peek();
		const id = this.deviceNow()?.id ?? '';
		const at = `${id}@${info?.version}`;
		let held = this.#rules.get(at);
		if (!held) {
			held = Promise.all([loadInstructions(), this.devicePackage(conn)])
				.then(([m, installed]) => m.deviceRules((method, params) => conn.request(method, params), info, m.withIndex(this.options.instructions, installed ? m.packageIndex(installed.manifest) : ''), this.env.prefs, this.key(`rules.${id}`)))
				.catch(() => false);
			this.#rules.set(at, held);
		}
		return held;
	}

	/** The tools and instructions to register; `domain` false: without the app's domain instructions (the computer gives them). */
	async registration(domain = true) {
		const { chatInstructions } = await loadInstructions();
		// On a device with several browsers per agent, a question goes to each of them; the first answer counts (§3.13).
		const terminals = !!this.info.peek()?.features.includes('terminals');
		const features = this.info.peek()?.features ?? [];
		const tools = ALL_TOOLS.filter((t) => this.#isEnabled(t.name) && (!TOOL_NEEDS[t.name] || features.includes(TOOL_NEEDS[t.name]!))).map(({ name, description, inputSchema }) => ({
			name,
			description,
			inputSchema: terminals && PERSON_TOOLS.has(name) ? { ...inputSchema, 'x-webacp-person': true } : inputSchema,
		}));
		return { tools, instructions: chatInstructions(domain ? this.domainText() : '', this.options.widgets !== false) };
	}

	/** Turn a page tool on or off (re-registered at once: agents see it on their next turn or session). */
	async setToolEnabled(name: string, on: boolean) {
		if (!ALL_TOOLS.some((t) => t.name === name)) return;
		const next = { ...this.#enabled.peek(), [name]: on };
		this.#enabled.set(next);
		writeJson(this.env.prefs, this.key('tools'), next);
		await Promise.all(
			this.conversations.peek().map(async (c) => (c.status.peek() === 'online' && c.connection ? c.connection.request('_webacp/tools/register', await this.registration(!c.domainOnDevice)).catch(() => {}) : undefined)),
		);
	}

	log(name: string, detail: string) {
		this.toolLog.set([{ name, detail, at: this.env.now() }, ...this.toolLog.peek()].slice(0, 200));
	}

	guide() {
		return runtimeGuide(this.options.capabilities);
	}

	// ---- Shared bits -------------------------------------------------------------------------
	toast(text: string, tone = 'info') {
		const id = newId();
		this.toasts.set([...this.toasts.peek(), { id, text, tone }]);
		this.env.setTimeout(() => this.dismissToast(id), this.timing.toast);
	}

	dismissToast(id: number) {
		this.toasts.set(this.toasts.peek().filter((t) => t.id !== id));
	}

	rememberPrompt(text: string) {
		const prompts = [...this.prompts.peek().filter((p) => p !== text), text].slice(-100);
		this.prompts.set(prompts);
		writeJson(this.env.prefs, this.key('prompts'), prompts);
	}

	rememberFolder(path: string) {
		if (!path) return;
		const folders = [path, ...this.recentFolders.peek().filter((f) => f !== path)].slice(0, 8);
		this.recentFolders.set(folders);
		writeJson(this.env.prefs, this.key('folders'), folders);
	}

	choices(agentId: string): Record<string, string> {
		const c = this.#choices[agentId];
		return isObject(c) ? Object.fromEntries(Object.entries(c).filter(([, v]) => typeof v === 'string')) : {};
	}

	choose(agentId: string, configId: string, value: string) {
		this.#choices = { ...this.#choices, [agentId]: { ...this.choices(agentId), [configId]: value } };
		writeJson(this.env.prefs, this.key('choices'), this.#choices);
	}

	cacheOptions(agentId: string, options: ConfigChoice[]) {
		writeJson(this.env.prefs, this.key(`options.${agentId}`), options);
	}

	cachedOptions(agentId: string): ConfigChoice[] {
		const cached = readJson<unknown[]>(this.env.prefs, this.key(`options.${agentId}`), [], Array.isArray);
		return cached.filter((o): o is ConfigChoice => isObject(o) && typeof o.id === 'string' && typeof o.currentValue === 'string' && Array.isArray(o.options));
	}

	setVoiceOut(choice: 'computer' | 'browser') {
		this.voiceOut.set(choice);
		this.voiceOutChosen.set(true);
		writeText(this.env.prefs, this.key('voiceOut'), choice);
		this.current.peek().tuneSpeaker();
	}

	// ---- Speech on the computer: its languages and voices; installing one ----------------------
	/** Asks the computer which languages and voices it has (nothing when it has no speech or is offline). */
	async loadComputerSpeech(): Promise<ComputerSpeech | null> {
		const c = this.current.peek();
		const conn = c.connection;
		if (!conn || c.status.peek() !== 'online' || !this.info.peek()?.speech?.engine) return this.computerSpeech.peek();
		try {
			const parsed = parseSpeechInfo(await conn.request('_webacp/speech/info'));
			if (parsed) this.computerSpeech.set(parsed);
			return parsed;
		} catch {
			return this.computerSpeech.peek();
		}
	}

	/** Downloads a language's speech on the computer; progress comes as `speechProgress`. Then the languages again. */
	async installSpeech(lang: string): Promise<void> {
		const conn = this.current.peek().connection;
		if (!conn) throw new Error(this.s.speechOffline);
		this.speechProgress({ lang, done: 0, total: 0 });
		try {
			await conn.request('_webacp/speech/install', { langs: [lang] });
		} finally {
			const now = this.computerSpeech.peek();
			if (now) this.computerSpeech.set({ ...now, installing: now.installing.filter((i) => i.lang !== lang) });
			await this.loadComputerSpeech();
			// The languages in `_webacp/info` too (calls and dictation need one installed).
			await this.current.peek().refreshInfo?.();
		}
	}

	/** `_webacp/speech/progress` (the computer downloading a language for this page). */
	speechProgress(p: unknown) {
		const step = parseSpeechProgress(p);
		const now = this.computerSpeech.peek();
		if (!step || !now) return;
		this.computerSpeech.set({ ...now, installing: [...now.installing.filter((i) => i.lang !== step.lang), step] });
	}

	setComputerVoice(lang: string, voice: string) {
		const next = { ...this.computerVoices.peek(), [lang]: voice };
		this.computerVoices.set(next);
		writeJson(this.env.prefs, this.key('computerVoices'), next);
	}

	setVoicePause(seconds: number) {
		if (!(PAUSE_CHOICES as readonly number[]).includes(seconds)) return;
		this.voicePause.set(seconds);
		writeText(this.env.prefs, this.key('voicePause'), String(seconds));
	}

	setVoiceSend(choice: 'auto' | 'tap') {
		this.voiceSend.set(choice);
		writeText(this.env.prefs, this.key('voiceSend'), choice);
	}

	setCallCutIn(mode: 'natural' | 'wake' | 'tap') {
		this.callCutIn.set(mode);
		writeText(this.env.prefs, this.key('voiceBargeIn'), mode);
	}

	setCallWakeWord(words: string) {
		const clean = words.slice(0, 120);
		this.callWakeWord.set(clean);
		writeText(this.env.prefs, this.key('voiceWakeWord'), clean || null);
	}

	setCallCues(on: boolean) {
		this.callCues.set(on);
		writeText(this.env.prefs, this.key('voiceCues'), on ? null : 'off');
	}

	stopSpeaking() {
		this.speaker.stop();
	}

	// ---- The voice engine (the speaker, read-along): the voice chunk, made at its first use ----
	#speech: { speaker: Speaker; readAlong: ReadAlong } | null = null;
	#idle: { speaker: Speaker; readAlong: ReadAlong };

	/** Reads replies aloud. Before the voice chunk is there: one that is silent (see idleSpeech). */
	get speaker(): Speaker {
		return (this.#speechNow() ?? this.#idle).speaker;
	}

	get readAlong(): ReadAlong {
		return (this.#speechNow() ?? this.#idle).readAlong;
	}

	/** The voice chunk is here: the speaker and read-along are the real ones. */
	speechLoaded(): boolean {
		return !!this.#speechNow();
	}

	/** Loads the voice chunk (once) and makes the speaker and read-along. */
	async speech(): Promise<void> {
		if (!this.#speechNow()) this.#makeSpeech(await loadVoiceKit());
	}

	#speechNow() {
		if (!this.#speech) {
			const kit = voiceKitNow();
			if (kit) this.#makeSpeech(kit);
		}
		return this.#speech;
	}

	#makeSpeech(kit: NonNullable<ReturnType<typeof voiceKitNow>>) {
		if (this.#speech) return;
		const env = this.env;
		const speaker = new kit.Speaker(env.audio);
		// speakingId follows the read-along session (kept while paused), cleared by it when reading ends.
		speaker.onchange = (speaking) => this.speaking.set(speaking);
		const readAlong = new kit.ReadAlong(speaker, { prefs: env.prefs, key: this.key, speakingId: this.speakingId, language: () => kit.pageLanguage(this.options.lang, env.language?.()), setTimeout: (fn, ms) => env.setTimeout(fn, ms), clearTimeout: (h) => env.clearTimeout(h) });
		speaker.onerror = (error) => this.toast(fill(this.s.speechFailed, { error }), 'error');
		this.#speech = { speaker, readAlong };
		// What was set on the silent one meanwhile (the computer's voice) is set again.
		this.conversations.peek().find((c) => c === this.current.peek())?.tuneSpeaker();
	}

	async enableNotifications() {
		const p = await this.env.notifications.ask();
		if (p === 'granted') {
			this.notifyOn.set(true);
			writeText(this.env.prefs, this.key('notify'), 'on');
			this.toast(this.s.notifyOn);
		} else if (p === 'denied') this.toast(this.s.notifyBlocked);
		else this.toast(this.s.notifyUnsupported);
		return p;
	}

	installGuide(agentId: string): InstallGuide {
		return installGuide(agentId, this.info.peek()?.agents.find((a) => a.id === agentId)?.command);
	}

	setAccount(value: Json | null) {
		this.account.value = value;
		this.account.set = true;
		for (const c of this.conversations.peek()) {
			try {
				c.surfaces.setRuntimeState('account', value);
			} catch {
				// an invalid value: the blocks keep the last one
			}
		}
	}
}

const OWN_NAMES: ReadonlySet<string> = new Set(ALL_TOOLS.map((t) => t.name));

/** A recorded conversation as `_webacp/conversations` lists it, checked. */
interface Recorded {
	sessionId: string;
	agent: string;
	cwd?: string;
	title: string;
	started: number;
	updated: number;
	file: string;
	/** Its sessions, oldest first (this one last). */
	segments: string[];
	/** Who named it, when the computer keeps titles (the unreleased `terminals` patch): absent = its first words. */
	titleBy?: 'person' | 'agent';
	/** The scheduled task whose run it is (the unreleased `tasks-push` patch). */
	task?: string;
}

type TitleCache = Record<string, { u: number; t?: string; at?: number; a?: string; aat?: number; e?: 1 }>;

function readRecorded(x: unknown): Recorded[] {
	if (!isObject(x) || typeof x.sessionId !== 'string' || !x.sessionId) return [];
	const sessionId = str(x.sessionId, 200);
	const segments: string[] = Array.isArray(x.segments)
		? x.segments
				.map((s: unknown) => (isObject(s) ? s.sessionId : s))
				.filter((s: unknown): s is string => typeof s === 'string' && !!s)
				.slice(0, 200)
		: [];
	if (!segments.includes(sessionId)) segments.push(sessionId);
	return [
		{
			sessionId,
			agent: str(x.agent, 64),
			...(typeof x.cwd === 'string' ? { cwd: str(x.cwd, 4096) } : {}),
			title: typeof x.title === 'string' ? str(x.title, 400) : '',
			started: num(x.started),
			updated: num(x.updated),
			file: typeof x.file === 'string' ? str(x.file, 300) : recordFile(sessionId),
			segments,
			...(x.titleBy === 'person' || x.titleBy === 'agent' ? { titleBy: x.titleBy } : {}),
			...(typeof x.task === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(x.task) ? { task: x.task } : {}),
		},
	];
}

function readText(prefs: ChatEnv['prefs'], key: string): string | null {
	try {
		return prefs.getItem(key);
	} catch {
		return null;
	}
}
