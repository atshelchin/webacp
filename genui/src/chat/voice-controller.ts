// Voice in one conversation: recording a voice message (the composer's mic
// button) and the continuous voice conversation (the demo's VoiceBar): listen,
// send what was said when the person pauses, read the reply aloud as it
// streams, listen again; talking over the agent takes the floor back
// (docs/voice-interruption.md).
import { computed, effect, signal, type ReadonlySignal } from '../signal.ts';
import type { ConversationImpl } from './conversation.ts';
import { unfinished } from './record.ts';
import { cueSounding, playCue, unlockCues } from './cues.ts';
import { fill } from './strings.ts';
import type { CallPlayer, DictationState, MicLike, Recording, RecorderLike, Voice, VoiceConversationState, VoiceMessageState } from './types.ts';
import { message } from './util.ts';
import {
	Barge,
	DUCK,
	ECHO_TAIL_MS,
	FORCE_SEND_SECONDS,
	MAX_SECONDS,
	MIN_SECONDS,
	SOFT_SECONDS,
	SPLIT_PAUSE_SECONDS,
	PREFIX_SECONDS,
	END_SILENCE_MS,
	MIN_SPEECH_MS,
	PAUSE_KEPT_SECONDS,
	PAUSE_OVER_SECONDS,
	type Patience,
	patienceFor,
	SETTLE_STEP_MS,
	SUFFIX_SECONDS,
	SpeechGate,
	Turns,
	VOICE_IN,
	base64,
} from './voice-base.ts';

const LEVELS = 48;
/** The agent says nothing for this long after their words: a soft cue, then again every THINK_EVERY_MS. */
const THINK_AFTER_MS = 1600;
const THINK_EVERY_MS = 2800;
/**
 * The meters publish about 14 times a second: the mic is still read every
 * frame (the turn detector and barge-in see every sample), but a view redrawn
 * on every frame is wasteful.
 */
export const METER_MS = 70;
/** A voice conversation republishes its smoothed level only after it moved this much. */
export const LEVEL_STEP = 0.02;
const WORK: Record<string, string> = { execute: 'execute', read: 'read', edit: 'edit', delete: 'edit', move: 'edit', search: 'search', fetch: 'fetch', think: 'think' };

/** Cancelling before the call request suppresses it; cancelling after it also hangs up. */
export type CallStart = { requested: boolean; ended: boolean };
/** A voice call on the computer: its voice's player, the microphone's samples not sent yet, whether the computer has the call. */
/** Microphone audio kept while a call is being set up: 3 s at 16 kHz. */
const EARLY_SAMPLES = 48_000;

type DeviceCall = CallStart & { player: CallPlayer | null; pending: Int16Array[]; size: number; live: boolean; muted: boolean; unwatch?: () => void };

export class VoiceController implements Voice {
	readonly message = signal<VoiceMessageState | null>(null);
	readonly conversation = signal<VoiceConversationState | null>(null);
	readonly conversing: ReadonlySignal<boolean>;
	readonly working: ReadonlySignal<string>;
	readonly needsChat: ReadonlySignal<boolean>;
	readonly dictation = signal<DictationState | null>(null);
	readonly canDictate: ReadonlySignal<boolean>;

	#c: ConversationImpl;
	// The voice message: `#take` is set from the tap until it is sent or dropped.
	#take: object | null = null;
	#mic: MicLike | null = null;
	#recorder: RecorderLike | null = null;
	#stopFrame: (() => void) | null = null;
	#unwatch: (() => void) | null = null;
	// The voice conversation.
	#talkMic: MicLike | null = null;
	#talk: RecorderLike | null = null;
	#turns = new Turns();
	#barge = new Barge();
	/** The person took the floor (talked over the agent): only their turn's end is watched until it is sent. */
	#person = false;
	/** Where the person's words start in the recording (seconds). */
	#from = 0;
	/** When the agent last held the floor (its voice may still ring in the room). */
	#agentAt = -Infinity;
	/** Only a person's voice counts: not keys, clicks, hum or the room (§4.1). */
	#gate = new SpeechGate();
	#frameAt = 0;
	/** How much of a person's voice this recording holds (ms), and where it last was (recorder seconds). */
	#speechMs = 0;
	#lastSpeech = 0;
	/** The long pauses between their words (recorder seconds): cut short in what is sent (§4.5). */
	#cuts: [number, number][] = [];
	/** How long a pause ends the person's turn: learned from their cut-offs (R9). */
	#learned = 0;
	/** When their last words went out, while the agent has not answered aloud yet (0: it has). */
	#sentAt = 0;
	#talkFrame: (() => void) | null = null;
	/** The microphone's VAD beat drives the loop once it runs (it goes on in a background tab; animation frames do not). */
	#untick: (() => void) | null = null;
	#ticking = false;
	#run = 0;
	/** The smoothed level, every frame (the published one lags behind). */
	#level = 0;
	#shownAt = 0;

	constructor(c: ConversationImpl) {
		this.#c = c;
		this.conversing = computed(() => c.hub.voiceActive.get() === c);
		this.working = computed(() => {
			const tool = c.thread.lastTool.get();
			if (!tool || !unfinished(tool.status) || !c.busy.get()) return '';
			// Writing a block for the page (it can take a while: the block is in the call).
			if (tool.own === 'ui_render' || tool.own === 'ui_patch') return 'show';
			return WORK[tool.toolKind ?? ''] ?? 'other';
		});
		this.needsChat = c.thread.needsChat;
		this.canDictate = computed(() => {
			const info = c.hub.info?.get();
			return c.status.get() === 'online' && !!info?.speech?.call && !!info.speech.languages?.length && !!info.features?.includes('voice-dictate');
		});
	}

	get #env() {
		return this.#c.env;
	}

	// ---- A voice message ------------------------------------------------------------
	async record() {
		if (this.#take || this.message.peek() || this.#c.projectMissing()) return;
		const take = {};
		this.#take = take;
		// Another conversation shown: the recording is dropped (never left running unseen).
		this.#unwatch = effect(() => {
			if (this.#c.hub.current.get() !== this.#c) queueMicrotask(() => this.#take === take && !this.message.peek()?.preparing && this.discard());
		});
		let opened: MicLike | null = null;
		let recorder: RecorderLike;
		try {
			opened = await this.#env.openMic();
			if (this.#take !== take) return opened.close();
			this.#mic = opened;
			recorder = this.#recorder = opened.record();
		} catch (error) {
			if (this.#take !== take) return opened?.close();
			this.#closeMessageMic();
			const why = this.#why(error);
			this.#c.notice(why === message(error) ? fill(this.#c.s.microphone, { error: why }) : why, 'error');
			return;
		}
		const mic = opened;
		this.message.set({ seconds: 0, levels: [], preparing: false });
		let peak = 0;
		let due = this.#env.now() + METER_MS;
		const tick = () => {
			const state = this.message.peek();
			if (this.#take !== take || !state || state.preparing) return;
			peak = Math.max(peak, mic.level());
			const seconds = recorder.seconds;
			const now = this.#env.now();
			// One bar per publish: the loudest frame since the last one.
			if (now >= due) {
				due = Math.max(due + METER_MS, now);
				this.message.set({ seconds, levels: [...state.levels.slice(-(LEVELS - 1)), peak], preparing: false });
				peak = 0;
			}
			if (seconds >= MAX_SECONDS) return void this.finish();
			this.#stopFrame = this.#env.frame(tick);
		};
		tick();
	}

	/** Stop and send, with `text` and the draft's attachments. */
	async finish(text = '') {
		const recorder = this.#recorder;
		const take = this.#take;
		const state = this.message.peek();
		if (!recorder || !state || state.preparing) return;
		this.#stopFrame?.();
		this.#stopFrame = null;
		this.message.set({ ...state, preparing: true });
		let recording: Recording;
		try {
			recording = await recorder.finish();
		} catch (error) {
			if (this.#take !== take) return;
			this.#closeMessageMic();
			this.#c.notice(fill(this.#c.s.recordingFailed, { error: message(error) }), 'error');
			return;
		}
		// Dropped meanwhile (the conversation was closed).
		if (this.#take !== take) return URL.revokeObjectURL(recording.url);
		// The row goes and the mic is released now: sending waits for the whole turn.
		this.#closeMessageMic();
		if (recording.seconds < MIN_SECONDS) return URL.revokeObjectURL(recording.url);
		try {
			await this.#c.send(text, { recording });
		} catch (error) {
			this.#c.notice(fill(this.#c.s.recordingFailed, { error: message(error) }), 'error');
		}
	}

	discard() {
		try {
			this.#recorder?.cancel();
		} finally {
			this.#closeMessageMic();
		}
	}

	#closeMessageMic() {
		this.#take = null;
		this.#unwatch?.();
		this.#unwatch = null;
		this.#stopFrame?.();
		this.#stopFrame = null;
		const mic = this.#mic;
		this.#mic = null;
		this.#recorder = null;
		this.message.set(null);
		mic?.close();
	}

	// ---- The voice conversation ---------------------------------------------------------
	async converse(on: boolean) {
		const c = this.#c;
		if (!on) return this.stop();
		if (this.conversing.peek() && this.conversation.peek()?.phase !== 'error') return;
		if (this.#dict) this.#endDictation();
		if (c.status.peek() !== 'online') return this.#patch({ problem: c.s.deviceOffline });
		if (c.projectMissing()) return;
		// The computer takes calls: it listens, the page only sends the microphone (webacp docs/notes/voice-call.md).
		const onDevice = c.callsOnDevice;
		// Each turn would wait for the agent to run a transcriber (and, unattended, allow it to): said, not started (§3.8).
		const info = c.hub.info?.peek();
		if (!onDevice && info && c.hearing === 'files') return void c.notice(fill(c.s.voiceConversationUnavailable, { computer: info.name }), 'info');
		const run = ++this.#run;
		this.#level = 0;
		this.conversation.set({ phase: 'starting', level: 0, heard: false, problem: '' });
		c.hub.voiceActive.set(c);
		c.onVoiceMode(true);
		if (onDevice) {
			unlockCues();
			return this.#callOnDevice(run);
		}
		try {
			// openMic uses the same voice chunk. Do not ask for permission after cancellation.
			if (!c.hub.speechLoaded()) await c.hub.speech();
			if (run !== this.#run) return;
			const mic = await this.#env.openMic();
			if (run !== this.#run) return mic.close();
			this.#talkMic = mic;
			this.#listen();
			this.#ticking = false;
			this.#untick =
				mic.tick?.(() => {
					if (!this.#ticking) {
						this.#ticking = true;
						this.#talkFrame?.();
						this.#talkFrame = null;
					}
					this.#loop();
				}) ?? null;
			this.#loop();
			c.voiceReady();
		} catch (error) {
			if (run === this.#run) this.#end(this.#why(error));
		}
	}

	// ---- A voice call on the computer (webacp docs/notes/voice-call.md) ---------------------
	// The page is only the microphone and the speaker: every 64 ms of the microphone goes to the
	// computer, which notices the person's turns, prompts the agent and reads its reply aloud;
	// its voice plays here, lowered or stopped when it says someone talks over it.

	#call: DeviceCall | null = null;

	live(): { mic: number; out: number; saying: string } {
		const call = this.#call;
		const muted = this.conversation.peek()?.phase === 'muted';
		const mic = muted ? 0 : (this.#talkMic?.level() ?? 0);
		if (call) return { mic, out: call.player?.level?.() ?? 0, saying: call.player?.saying?.() ?? '' };
		const speaker = this.#c.hub.speaker;
		const playing = speaker.state.status === 'playing';
		return { mic, out: playing ? 0.35 : 0, saying: '' };
	}

	/** A voice call on the computer is on: it reads the reply aloud, not the page. */
	get onDevice(): boolean {
		return this.#call !== null;
	}

	async #callOnDevice(run: number) {
		const c = this.#c;
		const call: DeviceCall = { player: null, pending: [], size: 0, live: false, muted: false, requested: false, ended: false };
		this.#call = call;
		const fail = (error: unknown) => {
			if (run === this.#run) this.#end(this.#why(error));
		};
		try {
			const opening = this.#env.callPlayer!();
			// With the microphone allowed already, the computer is asked while it opens (on a phone that
			// alone takes a second or more): what is said meanwhile is kept and goes out once the call is
			// on, and a call that ends before it is on is hung up (`requested`). Not allowed yet: nothing
			// is asked of the computer unless the person grants it.
			let sent = JSON.stringify(this.#callSettings());
			const granted = this.#env.micGranted;
			const early = granted ? await Promise.race([granted(), new Promise<false>((r) => setTimeout(() => r(false), 300))]).catch(() => false) : false;
			const starting = early && run === this.#run ? c.startCall(JSON.parse(sent), call) : null;
			starting?.catch(() => {}); // awaited below
			const player = await opening;
			call.player = player;
			if (run !== this.#run) return player.close();
			const mic = await this.#env.openMic({ pcm: (samples) => this.#callSamples(call, samples), failed: fail, lost: () => void this.#micLost(run, call) });
			if (run !== this.#run) return mic.close();
			this.#talkMic = mic;
			this.#keepAwake(run);
			await (starting ?? c.startCall(JSON.parse(sent), call));
			if (run !== this.#run) return;
			call.live = true;
			this.#patch({ phase: 'listening', heard: false, speaking: false });
			// The settings changed during the call (the pause, tap-to-send, how to cut in, or the agent's
			// name learned once its session started): the computer is told, only when they differ.
			call.unwatch = effect(() => {
				const settings = this.#callSettings(true);
				const now = JSON.stringify(settings);
				if (now === sent) return;
				sent = now;
				c.startCall(settings, call).catch(fail);
			});
			this.#callMeter(run);
			this.#cue('open');
			c.voiceReady();
		} catch (error) {
			fail(error);
		}
	}

	/** How long a pause ends their turn, and whether only a tap does. `track`: read as signals (an effect). */
	#callSettings(track = false) {
		const hub = this.#c.hub;
		const pause = (track ? hub.voicePause?.get() : hub.voicePause?.peek()) ?? END_SILENCE_MS / 1000;
		const send = track ? hub.voiceSend.get() : hub.voiceSend.peek();
		const bargeIn = (track ? hub.callCutIn?.get() : hub.callCutIn?.peek()) ?? 'natural';
		// The agent's name is known once its session started: followed, so the call learns it then.
		const words = ((track ? hub.callWakeWord?.get() : hub.callWakeWord?.peek()) ?? '').trim() || (track ? this.#c.agentName?.get() : this.#c.agentName?.peek()) || '';
		return {
			pause,
			endOn: send === 'tap' ? ('tap' as const) : ('pause' as const),
			...(bargeIn !== 'natural' ? { bargeIn } : {}),
			...(bargeIn === 'wake' && words ? { wakeWord: words } : {}),
		};
	}

	/** A cue sound, unless the person turned them off. */
	#cue(kind: Parameters<typeof playCue>[0]) {
		if (this.#c.hub.callCues?.peek() !== false) playCue(kind);
	}

	/** 32 ms of the microphone (16 kHz): sent two at a time, with the piece of the computer's voice playing meanwhile. */
	#callSamples(call: DeviceCall, samples: Int16Array) {
		if (call.ended || call.muted || (this.#call !== call && this.#dict !== call)) return;
		// One of our cues is sounding: the computer hears silence, not the tone.
		if (cueSounding()) samples = new Int16Array(samples.length);
		call.pending.push(samples);
		call.size += samples.length;
		if (!call.live) {
			// Not on yet (the computer is still answering): the last few seconds are kept for it.
			while (call.size > EARLY_SAMPLES && call.pending.length > 1) call.size -= call.pending.shift()!.length;
			return;
		}
		if (call.size < 1024) return;
		const bytes = new Uint8Array(call.size * 2);
		let at = 0;
		for (const p of call.pending.splice(0)) {
			bytes.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at);
			at += p.byteLength;
		}
		call.size = 0;
		const playing = call.player?.playing();
		this.#c.callNotify('_webacp/voice/hear', { data: base64(bytes), ...(playing ? { playing } : {}) });
	}

	/** The meter: the microphone's level, published at a calm rate. */
	#callMeter(run: number) {
		const mic = this.#talkMic;
		if (!mic || run !== this.#run) return;
		const at = this.#env.now();
		if (!this.#call?.muted) this.#level = this.#level * 0.6 + mic.level() * 0.4;
		// PCM may arrive ahead of playback and keep playing after synthesis finishes.
		const speaking = !!this.#call?.player?.playing();
		const state = this.conversation.peek();
		if (state && (state.speaking !== speaking || (Math.abs(this.#level - state.level) >= LEVEL_STEP && at - this.#shownAt >= METER_MS))) {
			this.#shownAt = at;
			// A reading that starts or ends is never ducked any more (a duck left without its release).
			this.#patch({ level: this.#level, speaking, ...(state.speaking !== speaking ? { ducked: false } : {}) });
		}
		this.#cues(at, speaking, state);
		this.#talkFrame = this.#env.frame(() => this.#callMeter(run));
	}

	// ---- Dictation into the message box (a call that only writes down, `voice-dictate`) ---------------
	#dict: (DeviceCall & { mic?: MicLike; put: (text: string) => void }) | null = null;

	async dictate(on: boolean, put: (text: string) => void = () => {}) {
		if (!on) return this.#endDictation();
		if (this.#dict || this.#call || this.#take || !this.canDictate.peek()) return;
		const c = this.#c;
		const call: DeviceCall & { mic?: MicLike; put: (text: string) => void } = { player: null, pending: [], size: 0, live: false, muted: false, requested: false, ended: false, put };
		this.#dict = call;
		this.dictation.set({ phase: 'starting', partial: '', problem: '' });
		const fail = (error: unknown) => {
			if (this.#dict === call) this.#endDictation(this.#why(error));
		};
		try {
			const mic = await this.#env.openMic({ pcm: (samples) => this.#callSamples(call, samples), failed: fail });
			if (this.#dict !== call) return mic.close();
			call.mic = mic;
			await c.startCall({ pause: this.#callSettings().pause, endOn: 'pause', dictate: true }, call);
			if (this.#dict !== call) return;
			call.live = true;
			this.dictation.set({ phase: 'listening', partial: '', problem: '' });
		} catch (error) {
			fail(error);
		}
	}

	#dictationNote(method: string, params: any) {
		const call = this.#dict!;
		const state = this.dictation.peek();
		switch (method) {
			case '_webacp/voice/partial':
				if (state && typeof params?.text === 'string') this.dictation.set({ ...state, partial: params.text.trim().slice(0, 2000) });
				return;
			case '_webacp/voice/hearing':
				if (state && params?.on !== true && state.partial) this.dictation.set({ ...state, partial: '' });
				return;
			case '_webacp/voice/heard': {
				const text = typeof params?.text === 'string' ? params.text.trim().slice(0, 20_000) : '';
				if (state) this.dictation.set({ ...state, partial: '' });
				if (text) call.put(text);
				return;
			}
			case '_webacp/voice/error':
				if (state) this.dictation.set({ ...state, problem: typeof params?.message === 'string' ? params.message.slice(0, 300) : '' });
				return;
			case '_webacp/voice/ended':
				return this.#endDictation();
		}
	}

	#endDictation(problem?: string) {
		const call = this.#dict;
		if (!call) return;
		this.#dict = null;
		call.ended = true;
		if (call.live || call.requested) this.#c.callNotify('_webacp/voice/hangup');
		call.mic?.close();
		this.dictation.set(problem === undefined ? null : { phase: 'error', partial: '', problem });
	}

	#quietSince = 0;
	#thoughtAt = 0;
	#askedFor: number | null = null;

	/** The call's cues: the agent asks for something; a soft swell while it is slow to say anything. */
	#cues(at: number, speaking: boolean, state: VoiceConversationState | null) {
		const c = this.#c;
		// (A stand-in conversation in the tests may have no waiting items.)
		const item = c.waitingItem?.peek();
		const asked = item ? item.id : null;
		if (asked !== this.#askedFor) {
			this.#askedFor = asked;
			if (asked !== null && state?.phase !== 'muted') this.#cue('attention');
		}
		if (!c.busy?.peek() || speaking || state?.heard || state?.phase !== 'listening' || asked !== null) {
			this.#quietSince = at;
			return;
		}
		if (at - this.#quietSince > THINK_AFTER_MS && at - this.#thoughtAt > THINK_EVERY_MS) {
			this.#thoughtAt = at;
			this.#cue('thinking');
		}
	}

	/** What the computer says about the call: the person talking, their words, its voice, talking over it. */
	callNote(method: string, params: any) {
		if (this.#dict && !this.#call) return this.#dictationNote(method, params);
		const call = this.#call;
		if (!call) return;
		const player = call.player;
		switch (method) {
			case '_webacp/speech/audio':
				if (typeof params?.stream === 'string' && params.stream.startsWith('call-') && typeof params.data === 'string')
					player?.play(params.stream, Number(params.seq) || 0, params.data, Number(params.rate) || 24_000, typeof params.text === 'string' ? params.text : undefined);
				if (this.conversation.peek()?.said) this.#patch({ said: '' });
				return;
			case '_webacp/voice/barge':
				// The screen says it heard them at once (a quiet voice that ends up not cutting in
				// at least shows it was noticed: they speak up), not only the lowered reading.
				if (params?.action === 'duck') {
					player?.duck(DUCK);
					this.#patch({ ducked: true });
				} else if (params?.action === 'release') {
					player?.duck(1);
					this.#patch({ ducked: false });
				}
				// Stopped: what plays and what waits (the computer stopped saying it).
				else if (params?.action === 'interrupt') {
					player?.flush();
					this.#patch({ speaking: false, ducked: false });
				}
				return;
			case '_webacp/voice/hearing':
				// A cough or a knock (`on: false`): nothing was said after all.
				return this.#patch({ heard: !call.muted && params?.on === true, ...(params?.on === true ? {} : { partial: '' }) });
			case '_webacp/voice/partial':
				if (call.muted || typeof params?.text !== 'string') return;
				return this.#patch({ partial: params.text.trim().slice(0, 600), heard: true });
			case '_webacp/voice/heard': {
				if (params?.queued !== true) this.#cue('send');
				const text = typeof params?.text === 'string' ? params.text.trim().slice(0, 600) : '';
				return this.#patch({ heard: false, partial: '', ...(text ? { said: text } : {}) });
			}
			case '_webacp/voice/error':
				return this.#patch({ problem: typeof params?.message === 'string' ? params.message.slice(0, 300) : '' });
			case '_webacp/voice/ended':
				// The computer has no call for this connection (webacp restarted, the relay put the page back):
				// the session is still there, so call again (a few times). Its agent gone or the page left it: over.
				if (typeof params?.reason === 'string' && /no call on this connection/i.test(params.reason)) return void this.#callAgain(call);
				return this.stop();
		}
	}

	// ---- Keeping a call going on a phone ---------------------------------------------------------
	#awake: { release(): Promise<void> } | null = null;
	#recalls: number[] = [];
	/** The connection dropped mid-call: call again once the conversation is back. */
	#resumeWhenOnline = false;

	/** The screen stays on while the call runs (a phone would lock and take the microphone). */
	#keepAwake(run: number) {
		const lock = (globalThis.navigator as any)?.wakeLock;
		if (!lock || typeof document === 'undefined') return;
		const take = () => {
			if (run !== this.#run || this.#awake || document.visibilityState !== 'visible') return;
			lock.request('screen').then((sentinel: any) => {
				if (run !== this.#run) return void sentinel.release();
				this.#awake = sentinel;
				sentinel.addEventListener?.('release', () => this.#awake === sentinel && (this.#awake = null));
			}, () => {});
		};
		// Released by the system when the page is hidden: taken again on coming back.
		const visible = () => {
			if (run !== this.#run) return document.removeEventListener('visibilitychange', visible);
			take();
		};
		document.addEventListener('visibilitychange', visible);
		take();
	}

	/** The system took the microphone (the phone locked or rang): open it again, now or when the page is back. */
	async #micLost(run: number, call: DeviceCall) {
		if (run !== this.#run || this.#call !== call) return;
		this.#talkMic = null;
		this.#patch({ phase: 'starting', heard: false, partial: '' });
		if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
			await new Promise<void>((resolve) => {
				const back = () => document.visibilityState === 'visible' && (document.removeEventListener('visibilitychange', back), resolve());
				document.addEventListener('visibilitychange', back);
			});
		}
		if (run !== this.#run || this.#call !== call) return;
		try {
			const mic = await this.#env.openMic({ pcm: (samples) => this.#callSamples(call, samples), failed: (e) => run === this.#run && this.#end(this.#why(e)), lost: () => void this.#micLost(run, call) });
			if (run !== this.#run || this.#call !== call) return mic.close();
			this.#talkMic = mic;
			this.#patch({ phase: call.muted ? 'muted' : 'listening' });
		} catch (error) {
			if (run === this.#run) this.#end(this.#why(error));
		}
	}

	/** The computer ended the call itself: call again (at most three times a minute), else end here. */
	async #callAgain(call: DeviceCall) {
		const run = this.#run;
		const now = this.#env.now();
		this.#recalls = this.#recalls.filter((t) => now - t < 60_000);
		if (this.#recalls.length >= 3 || this.#c.status.peek() !== 'online') return this.stop();
		this.#recalls.push(now);
		call.live = false;
		this.#patch({ phase: 'starting', heard: false, partial: '', speaking: false });
		call.player?.flush();
		try {
			await this.#c.startCall(this.#callSettings(), call);
			if (run !== this.#run || this.#call !== call) return;
			call.live = true;
			this.#patch({ phase: call.muted ? 'muted' : 'listening' });
		} catch (error) {
			if (run === this.#run) this.#end(this.#why(error));
		}
	}

	#listen() {
		if (!this.#talkMic) return;
		this.#talk = this.#talkMic.record();
		const patience = this.#patience();
		this.#turns = new Turns(undefined, this.#endWait(patience), patience);
		this.#person = false;
		this.#from = 0;
		this.#speechMs = 0;
		this.#lastSpeech = 0;
		this.#cuts = [];
		this.#patch({ phase: 'listening', heard: false });
	}

	#patch(changes: Partial<VoiceConversationState>) {
		const state = this.conversation.peek();
		if (state) this.conversation.set({ ...state, ...changes });
	}

	async #sendTalk() {
		const current = this.#talk;
		if (!current || !this.#talkMic) return;
		const run = this.#run;
		const from = this.#from;
		const to = this.#lastSpeech + SUFFIX_SECONDS;
		const cuts = this.#cuts;
		// No person's voice in it (a cough, a door, a voice from the next room): nothing goes out (§4.4).
		if (this.#speechMs < MIN_SPEECH_MS) {
			current.cancel();
			this.#listen();
			return;
		}
		this.#sentAt = this.#env.now();
		// Keep listening right away: the person can go on, or talk over the reply.
		this.#listen();
		try {
			// Only the person's words (and a moment around them): not the agent's voice before, not the quiet after (§4.4).
			const recording = await current.finish(from, Math.max(from + MIN_SECONDS, to), cuts);
			if (run === this.#run && recording.seconds >= MIN_SECONDS) await this.#c.send('', { attachments: [], recording });
			else URL.revokeObjectURL(recording.url);
		} catch (error) {
			if (run === this.#run) this.#patch({ problem: this.#why(error) });
		}
	}

	#loop() {
		const mic = this.#talkMic;
		if (!mic) return;
		const now = this.#talk ? mic.level() : 0;
		const at = this.#env.now();
		this.#level = this.#level * 0.6 + now * 0.4;
		// The meter shows every sound; the detectors hear only a person's voice.
		const dt = this.#frameAt ? Math.min(100, at - this.#frameAt) : 0;
		this.#frameAt = at;
		if (this.#talk) {
			const speech = this.#gate.feed(now, mic.voicing?.() ?? 1, at, mic.speech?.() ?? NaN);
			if (speech > VOICE_IN) {
				const at = this.#talk.seconds;
				// Talking again after a long pause: most of the pause need not be sent.
				if (this.#speechMs && at - this.#lastSpeech > PAUSE_OVER_SECONDS) this.#cuts.push([this.#lastSpeech + PAUSE_KEPT_SECONDS / 2, at - PAUSE_KEPT_SECONDS / 2]);
				this.#speechMs += dt;
				this.#lastSpeech = at;
			}
			this.#hear(speech, at);
		} else this.#unduck();
		const state = this.conversation.peek();
		if (state) {
			const heard = this.#talk ? this.#turns.heard : state.heard;
			if (heard !== state.heard || (Math.abs(this.#level - state.level) >= LEVEL_STEP && at - this.#shownAt >= METER_MS)) {
				this.#shownAt = at;
				this.#patch({ level: this.#level, heard });
			}
		}
		if (!this.#ticking) this.#talkFrame = this.#env.frame(() => this.#loop());
	}

	/**
	 * The agent holds the floor (§3): its voice is on (or waiting for the next
	 * sentence), or it prepares its reply. Working with a tool it does not: what
	 * the person says then waits for the turn to end.
	 */
	#agentFloor(): boolean {
		const c = this.#c;
		if (c.hub.speaker.busy) return true;
		if (!c.busy.peek()) return false;
		const work = this.working.peek();
		return !work || work === 'think';
	}

	/** One frame of the mic while listening: talking over the agent, or the end of the person's turn. */
	#hear(level: number, at: number) {
		const c = this.#c;
		const talk = this.#talk!;
		const playing = c.hub.speaker.state.status === 'playing';
		// Answered aloud without the person going on: their turns may end a little sooner again.
		if (playing && this.#sentAt) {
			this.#sentAt = 0;
			this.#learned = Math.max(0, this.#learned - SETTLE_STEP_MS);
		}
		if (!this.#person && this.#agentFloor()) {
			this.#agentAt = at;
			// The agent's own voice never counts as the person's turn: only a confirmed barge-in does (§4.1).
			const verdict = this.#barge.feed(level, at, playing);
			if (verdict === 'duck') c.hub.speaker.duck(DUCK);
			else if (verdict === 'release') c.hub.speaker.duck(1);
			else if (verdict === 'interrupt') this.#takeFloor(at);
			return;
		}
		this.#unduck();
		// Between replies the echo fades and the next playback needs its own grace period.
		if (!playing) this.#barge.feed(0, at, false);
		// Chosen meanwhile (in the settings): the turn under way waits as long as the next ones will.
		const patience = this.#patience();
		if (this.#turns.patience !== patience) {
			this.#turns.patience = patience;
			this.#turns.silenceMs = Math.max(this.#turns.silenceMs, this.#endWait(patience));
		}
		// Its voice still rings in the room for a moment.
		if (!this.#person && at - this.#agentAt < ECHO_TAIL_MS) return;
		const before = this.#turns.heard;
		const over = this.#turns.feed(level, at);
		// Sent on their tap (the default): a pause is never taken for the end, however long (R9).
		const auto = c.hub.voiceSend.peek() !== 'tap';
		if (!before && this.#turns.heard) {
			this.#from = Math.max(0, talk.seconds - (at - this.#turns.startedAt) / 1000 - PREFIX_SECONDS);
			this.#continued(this.#turns.startedAt);
		}
		if (over && auto) return void this.#sendTalk();
		if (!this.#turns.heard) {
			// Nobody talking: start again rather than keep minutes of silence.
			if (talk.seconds > FORCE_SEND_SECONDS) {
				talk.cancel();
				this.#listen();
			}
		} else {
			// One telling at most MAX_SECONDS (one message's size), sent at a pause near the end if there is one.
			const length = talk.seconds - this.#from;
			const pause = talk.seconds - this.#lastSpeech;
			if (length > MAX_SECONDS || (length > SOFT_SECONDS && pause >= SPLIT_PAUSE_SECONDS)) void this.#sendTalk();
		}
	}

	/** The person talked over the agent: it stops (voice and turn), their turn is under way (§4.2). */
	#takeFloor(at: number) {
		const talk = this.#talk!;
		const c = this.#c;
		c.voiceInterrupted(this.#continued(this.#barge.startedAt));
		c.hub.speaker.duck(1);
		this.#person = true;
		const patience = this.#patience();
		this.#turns = new Turns(undefined, this.#endWait(patience), patience);
		this.#turns.heard = true;
		this.#turns.startedAt = this.#barge.startedAt;
		this.#from = Math.max(0, talk.seconds - (at - this.#barge.startedAt) / 1000 - PREFIX_SECONDS);
		this.#patch({ heard: true });
	}

	/**
	 * The person started talking at `at`: soon after their last words went out
	 * and before the agent answered aloud, they are going on with them. Their
	 * turn was ended too early: the next ones wait longer for their end (R9).
	 */
	#continued(at: number): boolean {
		const sent = this.#sentAt;
		if (!sent) return false;
		this.#sentAt = 0;
		const patience = this.#patience();
		if (at - sent > patience.resumeMs) return false;
		this.#learned += patience.cutOffStepMs;
		this.#turns.silenceMs = Math.max(this.#turns.silenceMs, this.#endWait(patience));
		return true;
	}

	#patienceOf = { pause: NaN, patience: patienceFor() };

	/**
	 * How patient to be (R9): from the pause the person chose. Some think slowly,
	 * in a language not their own, on a topic new to them: they know best.
	 */
	#patience(): Patience {
		const pause = (this.#c.hub.voicePause?.peek() ?? END_SILENCE_MS / 1000) * 1000;
		if (pause !== this.#patienceOf.pause) this.#patienceOf = { pause, patience: patienceFor(pause) };
		return this.#patienceOf.patience;
	}

	/** The pause that ends a turn at first: the kind of speaker's, plus what their cut-offs taught. */
	#endWait(p: Patience): number {
		return Math.min(p.maxEndMs, p.endSilenceMs + this.#learned);
	}

	#unduck() {
		if (!this.#barge.ducked) return;
		this.#barge.reset();
		this.#c.hub.speaker.duck(1);
	}

	tap() {
		const state = this.conversation.peek();
		if (!state || state.phase === 'starting') return;
		if (state.phase === 'error') return void this.converse(true);
		if (this.#call) return this.#c.callNotify('_webacp/voice/tap');
		const c = this.#c;
		// What they said goes out (it waits if the agent works with a tool) …
		if (this.#talk && this.#turns.heard) void this.#sendTalk();
		// … else the agent's voice and turn stop, and it keeps listening (the same as talking over it).
		else if (c.hub.speaker.busy || c.busy.peek()) c.voiceInterrupted();
	}

	toggleMute() {
		const state = this.conversation.peek();
		if (!state || state.phase === 'starting' || state.phase === 'error') return;
		this.#level = 0;
		if (this.#call) {
			const on = state.phase !== 'muted';
			this.#call.muted = on;
			this.#call.pending.length = this.#call.size = 0;
			this.#c.callNotify('_webacp/voice/mute', { on });
			return this.#patch({ phase: on ? 'muted' : 'listening', heard: false, level: 0 });
		}
		if (state.phase === 'muted') return this.#listen();
		this.#talk?.cancel();
		this.#talk = null;
		this.#unduck();
		this.#patch({ phase: 'muted', heard: false, level: 0 });
	}

	/** Ends the voice conversation and any recording. */
	stop() {
		this.#end();
		if (this.#take) this.discard();
		this.#endDictation();
	}

	disconnected() {
		if (this.#dict) this.#endDictation(this.#c.s.deviceOffline);
		const state = this.conversation.peek();
		if (state && state.phase !== 'error') {
			this.#resumeWhenOnline = !!this.#call;
			this.#end(this.#c.s.deviceOffline);
		}
	}

	/** The conversation is back online after a drop: a call it had starts again (the person did not hang up). */
	reconnected() {
		if (!this.#resumeWhenOnline || this.conversation.peek()?.phase !== 'error') return;
		this.#resumeWhenOnline = false;
		void this.converse(true);
	}

	/** Failures release everything like a hangup, keeping only the error and retry control. */
	/** What went wrong, in the person's words: the browser's microphone errors said plainly, others as they are. */
	#why(error: unknown): string {
		const name = (error as { name?: unknown } | null)?.name;
		const s = this.#c.s;
		if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return s.micBlocked;
		if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return s.micMissing;
		if (name === 'NotReadableError' || name === 'TrackStartError') return s.micBusy;
		return message(error);
	}

	#end(problem?: string) {
		this.#run++;
		void this.#awake?.release().catch(() => {});
		this.#awake = null;
		if (problem === undefined) this.#resumeWhenOnline = false;
		const call = this.#call;
		this.#call = null;
		if (call) {
			if (problem === undefined && call.live) this.#cue('end');
			call.ended = true;
			if (call.live || call.requested) this.#c.callNotify('_webacp/voice/hangup');
			call.unwatch?.();
			call.player?.close();
		}
		this.#talkFrame?.();
		this.#talkFrame = null;
		this.#untick?.();
		this.#untick = null;
		this.#ticking = false;
		this.#barge = new Barge();
		this.#gate = new SpeechGate();
		this.#frameAt = 0;
		this.#person = false;
		this.#talk?.cancel();
		this.#talk = null;
		this.#talkMic?.close();
		this.#talkMic = null;
		this.conversation.set(problem === undefined ? null : { phase: 'error', level: 0, heard: false, problem, ...(problem === this.#c.s.micBlocked ? { blocked: true } : {}) });
		const c = this.#c;
		if (c.hub.voiceActive.peek() === c) {
			if (problem === undefined) c.hub.voiceActive.set(null);
			c.onVoiceMode(false);
		}
	}
}
