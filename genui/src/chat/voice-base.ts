// Voice, the part the page's entry carries: the constants, the turn and barge-in detectors
// a voice conversation runs on every frame, base64, and the tap's audio unlock. The rest
// (the speaker, the microphone, the browser's audio and voices, read-along) is the voice
// chunk (./voice-kit.ts), loaded at the first use of a voice feature; ./voice.ts re-exports
// all of this.

export const RATE = 16_000;
/** Shorter clips are discarded, including an accidental double tap. */
export const MIN_SECONDS = 0.5;
/** A voice message stops (and is sent) at 5 minutes. */
export const MAX_SECONDS = 300;
/**
 * Past this much of one telling in a voice conversation, its next short pause sends
 * it (no word cut at MAX_SECONDS); the rest goes on as its continuation. 16 kHz WAV
 * is ~43 kB a second as base64: five minutes stay well under one message's limit.
 */
export const SOFT_SECONDS = MAX_SECONDS - 30;
/** That short pause. */
export const SPLIT_PAUSE_SECONDS = 0.4;
/** Nobody talking this long in a voice conversation: its recording starts again (no minutes of silence kept). */
export const FORCE_SEND_SECONDS = 120;
/** A mic level over this while the agent holds the floor: the person may be talking over it (barge-in; docs/voice-interruption.md). */
export const BARGE_IN = 0.12;
/** Voice over the threshold for this long (summed, short gaps allowed): the person has taken the floor. */
export const BARGE_CONFIRM_MS = 200;
/** Quiet this long before that: only a sound (a knock, a click); the voice comes back up. */
export const BARGE_RELEASE_MS = 200;
/** After the agent's voice starts, this long only learns its echo (never interrupts). */
export const BARGE_GRACE_MS = 250;
/** The threshold stays this many times over the echo the mic still hears of the agent's voice … */
export const ECHO_MARGIN = 2;
/** … which is held at its peak and fades with this time constant … */
export const ECHO_TAU_MS = 1500;
/**
 * … and, once the grace is over, rises at most this fast (dB a second): a person starting
 * softly under the threshold must not raise it out of their own reach (their voice grows
 * faster than this; the agent's echo is followed). Measured: tools/vad-eval (docs §4.1).
 */
export const ECHO_RISE_DB_S = 24;
/** … and never needs more than this. */
export const BARGE_MAX = 0.45;
/** The agent's voice while someone may be talking over it. */
export const DUCK = 0.25;
/** A recording sent in a voice conversation starts this long before the person started talking. */
export const PREFIX_SECONDS = 0.4;
/** After the agent's voice stops, its echo in the room: the turn detector waits this long. */
export const ECHO_TAIL_MS = 250;
/** The voice level the turn detector hears (and a barge-in needs when no voice plays: no echo to rise above). */
export const VOICE_IN = 0.08;
/** The pauses the person can choose (seconds): how long a silence means they are done (R9). */
export const PAUSE_CHOICES = [1, 1.5, 2, 3, 5, 8] as const;
/** The default: an interviewer lets them finish (people pause ~0.3–0.6 s mid-sentence). */
export const END_SILENCE_MS = 1500;
/** Past this much talking in one turn (seconds), they are telling something. */
export const PATIENCE_AFTER_S = 3;
/** A pause this long that the person then goes on from: they think while they talk. */
export const HESITATION_MS = 500;
/** Each turn answered aloud without them going on: the learned extra wait shrinks by this. */
export const SETTLE_STEP_MS = 50;

/**
 * How long the page waits for the person to finish (R9), all from the pause they
 * chose: it only ever waits longer than that, never shorter.
 */
export interface Patience {
	/** Their chosen pause: a silence this long ends a turn. */
	endSilenceMs: number;
	/** Past PATIENCE_AFTER_S of talking, each further second adds this (telling something long). */
	perSecondMs: number;
	/** A pause of HESITATION_MS or more that they go on from adds this to the turn (thinking while talking). */
	hesitationStepMs: number;
	/** The most one turn waits. */
	turnMaxMs: number;
	/** Talking again this soon after their words went out (before the agent's voice): they were cut off … */
	resumeMs: number;
	/** … and later turns wait this much longer, up to maxEndMs. */
	cutOffStepMs: number;
	maxEndMs: number;
}

/** The waits that follow from the pause the person chose. */
export function patienceFor(pauseMs = END_SILENCE_MS): Patience {
	const base = Math.max(500, pauseMs);
	return {
		endSilenceMs: base,
		perSecondMs: base / 20,
		hesitationStepMs: base / 4,
		turnMaxMs: base * 2.5,
		resumeMs: Math.max(2000, base * 2),
		cutOffStepMs: base / 4,
		maxEndMs: base * 2,
	};
}

/** A frame this voice-like (see `voicing`) is a person's voice; keys, clicks, hiss and hum stay well under it. */
export const VOICING_MIN = 0.6;
/** Silero VAD: a voice starts at this chance … */
export const SPEECH_ON = 0.6;
/** … and goes on while the chance stays over this. */
export const SPEECH_OFF = 0.35;
/** Judged by `voicing` alone, a voice must also stand this far over the room's steady noise … */
export const NOISE_MARGIN = 2.5;
/** … judged by Silero VAD, only this far (it tells voice from noise itself; more only loses words in a noisy room). */
export const SILERO_MARGIN = 1.25;
/** Less of a person's voice than this in a turn: nothing to send (a cough, a word from the next room). */
export const MIN_SPEECH_MS = 200;
/** A recording sent in a voice conversation ends this long after the person's last word. */
export const SUFFIX_SECONDS = 0.3;
/** A pause longer than this in what the person says … */
export const PAUSE_OVER_SECONDS = 0.8;
/** … is sent this long (half after the word before, half before the word after): less to send and transcribe, nothing said lost. */
export const PAUSE_KEPT_SECONDS = 0.5;
/** A voice reply reads its gist (about half a minute); the rest stays in the chat. */
export const SPOKEN_CHARS = 320;
/** The page's note ahead of a voice-conversation message (agent-facing). */
export const VOICE_PREAMBLE =
	'(Voice conversation: your reply will be read aloud. Answer in short, natural spoken sentences in the language the person speaks; no tables, code or long lists unless they ask, and offer to put details in the chat instead. Before you use any tool, first say in one short sentence what you are about to do, so they are not left in silence.)';
/** How much of what was heard the interruption note quotes. */
const NOTE_CHARS = 100;

/** The page's note for the agent after the person stopped its reply: what they heard of it (agent-facing). */
export function interruptionNote(heard: string, continued = false): string {
	const said = heard.replace(/\s+/g, ' ').trim();
	if (!said && continued)
		return '(Voice conversation: the person had not finished: this message continues their previous one, which you began answering before they went on. Take both together as one request.)';
	if (!said) return '(Voice conversation: the person stopped your last reply before any of it was read aloud; they heard none of it.)';
	const tail = said.length > NOTE_CHARS ? `…${said.slice(-NOTE_CHARS)}` : said;
	return `(Voice conversation: the person stopped your last spoken reply. They heard it up to "${tail}"; nothing after that was heard, so do not assume they know it.)`;
}

/**
 * Only a person's voice counts (docs/voice-interruption.md §4.1): a frame's level
 * passes when it is voice-like and stands over the room's steady noise, which is
 * followed down at once and up slowly (a fan, a hum, traffic).
 */
export class SpeechGate {
	#floor = 0;
	#last = 0;
	#on = false;

	get floor() {
		return this.#floor;
	}

	/**
	 * The level as speech (0 when it is not). `speech`: Silero VAD's chance (NaN: it does not
	 * run), which then decides; else `voicing` (1 when the mic cannot tell).
	 */
	feed(level: number, voicing: number, now: number, speech = NaN): number {
		const dt = this.#last ? Math.max(0, Math.min(100, now - this.#last)) : 16;
		this.#last = now;
		const tau = level < this.#floor ? 300 : 4000;
		this.#floor += (level - this.#floor) * (1 - Math.exp(-dt / tau));
		const silero = !Number.isNaN(speech);
		const voice = silero ? (this.#on = speech >= (this.#on ? SPEECH_OFF : SPEECH_ON)) : voicing >= VOICING_MIN;
		return voice && level > this.#floor * (silero ? SILERO_MARGIN : NOISE_MARGIN) ? level : 0;
	}
}

export function base64(bytes: Uint8Array): string {
	let text = '';
	for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(text);
}

export function unbase64(text: string): Uint8Array<ArrayBuffer> {
	const raw = atob(text);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

/** Notices when someone starts and then stops talking, from mic levels. */
export class Turns {
	#speaking = 0;
	#streak = 0;
	#quietSince = 0;
	#voicedAt = 0;
	/** How long they have talked in this turn (ms). */
	voicedMs = 0;
	heard = false;
	/** When the voice that made `heard` true began (the clock `feed` is given). */
	startedAt = 0;
	constructor(
		readonly threshold = VOICE_IN,
		/** A pause this long ends the turn; it grows when they pause and go on (R9). */
		public silenceMs = END_SILENCE_MS,
		public patience: Patience = patienceFor(silenceMs),
	) {}

	/** Feed a level; true when they have finished a turn. */
	feed(level: number, now = Date.now()): boolean {
		if (level > this.threshold) {
			// Going on after a long pause: they think while they talk; wait longer for this turn's end.
			if (this.heard && this.#quietSince && now - this.#quietSince >= HESITATION_MS) this.silenceMs = Math.min(this.patience.turnMaxMs, this.silenceMs + this.patience.hesitationStepMs);
			if (!this.#speaking) this.#streak = now;
			else this.voicedMs += now - this.#voicedAt;
			this.#voicedAt = now;
			this.#speaking += 1;
			this.#quietSince = 0;
			if (this.#speaking >= 4 && !this.heard) {
				this.heard = true; // ~4 frames of voice, not a click
				this.startedAt = this.#streak;
			}
			return false;
		}
		this.#speaking = 0;
		if (!this.heard) return false;
		if (!this.#quietSince) this.#quietSince = now;
		return now - this.#quietSince > this.wait;
	}

	/** The pause that ends this turn now: longer the longer they have been telling something (R9). */
	get wait(): number {
		const telling = Math.max(0, this.voicedMs / 1000 - PATIENCE_AFTER_S) * this.patience.perSecondMs;
		return Math.max(this.silenceMs, Math.min(this.patience.turnMaxMs, this.silenceMs + telling));
	}
}

/**
 * Notices the person talking over the agent (docs/voice-interruption.md §4.1):
 * the first loud frame ducks the agent's voice, 200 ms of voice (gaps summed)
 * takes the floor, 200 ms of quiet before that lets the voice back up. While the
 * agent's voice plays, what the mic still hears of it (the echo the browser did
 * not cancel) raises the threshold, slowly (`ECHO_RISE_DB_S`): a person who starts
 * softly is not taken for the echo.
 */
export class Barge {
	#last = 0;
	#playingSince = 0;
	#echo = 0;
	#ducked = false;
	#voiced = 0;
	#quiet = 0;
	/** When the voice being judged began (the clock `feed` is given). */
	startedAt = 0;

	get ducked() {
		return this.#ducked;
	}

	#playing = false;

	/** The level a frame must pass now: with no voice playing, what the turn detector hears. */
	get threshold() {
		return Math.min(BARGE_MAX, Math.max(this.#playing || this.#echo > VOICE_IN / ECHO_MARGIN ? BARGE_IN : VOICE_IN, this.#echo * ECHO_MARGIN));
	}

	/** Feed a level; `playing`: the agent's voice is heard now. */
	feed(level: number, now: number, playing: boolean): 'duck' | 'release' | 'interrupt' | null {
		const dt = this.#last ? Math.max(0, Math.min(50, now - this.#last)) : 16;
		this.#last = now;
		this.#echo *= Math.exp(-dt / ECHO_TAU_MS);
		this.#playing = playing;
		if (!playing) this.#playingSince = 0;
		else if (!this.#playingSince) this.#playingSince = now;
		const threshold = this.threshold;
		if (!this.#ducked) {
			// Its own voice starting: learn how much of it comes back, judge nothing.
			if (playing && now - this.#playingSince < BARGE_GRACE_MS) {
				this.#echo = Math.max(this.#echo, level);
				return null;
			}
			if (level <= threshold) {
				// (From a little over nothing: a clip that starts with silence taught the grace nothing.)
				if (playing) this.#echo = Math.max(this.#echo, Math.min(level, Math.max(this.#echo, VOICE_IN / ECHO_MARGIN) * 10 ** ((ECHO_RISE_DB_S * dt) / 20_000)));
				return null;
			}
			this.#ducked = true;
			this.#voiced = dt;
			this.#quiet = 0;
			this.startedAt = now - dt;
			return this.#voiced >= BARGE_CONFIRM_MS ? this.#take() : 'duck';
		}
		if (level > threshold) {
			this.#voiced += dt;
			this.#quiet = 0;
			return this.#voiced >= BARGE_CONFIRM_MS ? this.#take() : null;
		}
		this.#quiet += dt;
		if (this.#quiet < BARGE_RELEASE_MS) return null;
		this.#ducked = false;
		return 'release';
	}

	/** Forget the voice being judged (the agent stopped holding the floor). */
	reset() {
		this.#ducked = false;
		this.#voiced = this.#quiet = 0;
	}

	#take(): 'interrupt' {
		this.#ducked = false;
		this.#voiced = this.#quiet = 0;
		return 'interrupt';
	}
}

export const formatSeconds = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// 0.05 s of silence (WAV), to unlock audio on iOS.
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
let element: HTMLAudioElement | null = null;
let silence: string | null = null;

/** The page's <audio> element (./voice.ts browserAudioOut plays through it): unlocked by a tap, it may sound later. */
export function sharedAudio(): HTMLAudioElement {
	return (element ??= new Audio());
}

/** From a tap (iOS): the <audio> element and the browser's speech may sound later. Here, in the
 * entry, so a tap unlocks them even while the voice chunk is still on its way. */
export function unlockAudio(): HTMLAudioElement {
	const audio = sharedAudio();
	// From a blob: URL, as play() does: the app's CSP allows blob: media, not data:.
	try {
		silence ??= URL.createObjectURL(new Blob([unbase64(SILENCE.slice(SILENCE.indexOf(',') + 1))], { type: 'audio/wav' }));
		audio.src = silence;
		audio.play().catch(() => {});
	} catch {
		// no blob URLs: nothing to unlock with
	}
	if (typeof speechSynthesis !== 'undefined') speechSynthesis.speak(new SpeechSynthesisUtterance(''));
	return audio;
}
