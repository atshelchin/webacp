// The voice controller (src/chat/voice-controller.ts) on a hand-driven clock and
// frame queue: the meters publish at a calm rate while the turn detector still
// sees every frame's level; finish / discard / a conversation switch release the
// microphone; failures end the recording with a notice.
import { afterEach, describe, expect, test } from 'bun:test';
import { resolveObjectURL } from 'node:buffer';
import { Thread } from '../src/chat/thread.ts';
import { LEVEL_STEP, METER_MS, VoiceController } from '../src/chat/voice-controller.ts';
import {
	BARGE_CONFIRM_MS,
	BARGE_GRACE_MS,
	BARGE_IN,
	Barge,
	DUCK,
	END_SILENCE_MS,
	FORCE_SEND_SECONDS,
	MAX_SECONDS,
	PATIENCE_AFTER_S,
	PAUSE_KEPT_SECONDS,
	PAUSE_OVER_SECONDS,
	PREFIX_SECONDS,
	SOFT_SECONDS,
	SPEECH_OFF,
	SPEECH_ON,
	SUFFIX_SECONDS,
	SpeechGate,
	Turns,
	VOICING_MIN,
	interruptionNote,
	keepSamples,
	openBrowserMic,
	patienceFor,
	sentenceAt,
	voicing,
} from '../src/chat/voice.ts';
import type { ChatEnv, MicLike, Recording } from '../src/chat/types.ts';
import { type Signal, effect, signal } from '../src/signal.ts';

const FRAME = 16;

function fakeMic(levels: (i: number) => number, o: { finish?: () => Promise<Recording> } = {}) {
	let i = 0;
	const mic = {
		closed: false,
		reads: [] as number[],
		cancelled: 0,
		level() {
			const v = levels(i++);
			mic.reads.push(v);
			return v;
		},
		record() {
			let seconds = 0;
			return {
				get seconds() {
					return (seconds += FRAME / 1000);
				},
				finish: o.finish ?? (async () => ({ data: 'UklGRg==', mime: 'audio/wav', seconds: 2, url: 'blob:x' })),
				cancel: () => void mic.cancelled++,
			};
		},
		close() {
			mic.closed = true;
		},
	};
	return mic;
}

// Every controller runs on the same manual clock, including calls and VAD beats.
const controllers: VoiceController[] = [];
afterEach(() => {
	for (const voice of controllers.splice(0)) voice.stop();
});

function setup(mic: MicLike | ChatEnv['openMic'], mode: 'pause' | 'auto' = 'pause') {
	let now = 1000;
	const frames = new Set<() => void>();
	const env = {
		now: () => now,
		frame(fn: () => void) {
			frames.add(fn);
			return () => void frames.delete(fn);
		},
		openMic: typeof mic === 'function' ? mic : async () => mic,
	};
	const notices: string[] = [];
	const sent: { text: string; recording?: Recording; message?: unknown }[] = [];
	const other = {};
	const ducks: number[] = [];
	const speaker = {
		busy: false,
		state: { status: 'idle' },
		stop() {
			speaker.busy = false;
			speaker.state = { status: 'idle' };
		},
		duck: (level: number) => void ducks.push(level),
	};
	const interrupts: number[] = [];
	const hub = {
		current: signal<unknown>(null),
		voiceActive: signal<unknown>(null),
		speaking: signal(false),
		voiceSend: signal<'auto' | 'pause' | 'tap'>(mode),
		voicePause: undefined as Signal<number> | undefined,
		speaker,
		speechLoaded: () => true,
		speech: async () => {},
	};
	const c: any = {
		env,
		hub,
		thread: new Thread(Date.now),
		busy: signal(false),
		s: { microphone: 'Microphone: {error}', recordingFailed: 'Recording failed: {error}', deviceOffline: 'offline', micBlocked: 'This page may not use the microphone', micMissing: 'No microphone found', micBusy: 'Another app is using the microphone' },
		notice: (text: string) => void notices.push(text),
		status: signal('online'),
		voiceReady() {},
		projectMissing: () => false,
		onVoiceMode() {},
		continued: [] as boolean[],
		voiceInterrupted(continued = false) {
			interrupts.push(now);
			c.continued.push(continued);
			speaker.stop();
		},
		async send(text: string, o: { recording?: Recording }) {
			sent.push({ text, recording: o.recording, message: voice.message.peek() });
			if (c.busyOnSend) c.busy.set(true);
		},
	};
	hub.current.set(c);
	const voice = new VoiceController(c);
	controllers.push(voice);
	/** Runs `n` animation frames, FRAME ms apart. */
	const run = (n: number) => {
		for (let k = 0; k < n; k++) {
			now += FRAME;
			const due = [...frames];
			frames.clear();
			for (const fn of due) fn();
		}
	};
	return { voice, c, run, frames, notices, sent, hub, other, ducks, interrupts, now: env.now, advance: (ms: number) => (now += ms) };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('the call caption: the sentence being said', () => {
	const reply = '好，我们现在就开始。德语里最常用的问候，按时间分三个：早上说 Guten Morgen，意思是“早上好”。白天说 Guten Tag，意思是“你好”。晚上说 Guten Abend。';
	test('several sentences sent as one text: the one at the share played, never the whole text', () => {
		expect(sentenceAt(reply, 0).text).toBe('好，我们现在就开始。');
		expect(sentenceAt(reply, 0.5).text).toStartWith('德语里最常用的问候');
		expect(sentenceAt(reply, 0.99).text).toBe('晚上说 Guten Abend。');
		for (const share of [0, 0.3, 0.6, 0.9]) expect(sentenceAt(reply, share).text.length).toBeLessThan(reply.length);
	});
	test('it never steps back (more pieces arriving make the share smaller); one sentence is itself', () => {
		expect(sentenceAt(reply, 0.05, 2)).toMatchObject({ index: 2, text: '白天说 Guten Tag，意思是“你好”。' });
		expect(sentenceAt('Just one sentence here.', 0.6)).toEqual({ text: 'Just one sentence here.', index: 0 });
	});
});

describe('voice controller: publish rate', () => {
	test('a voice message: one bar per ~70 ms (the loudest frame since the last), not one per frame', async () => {
		const mic = fakeMic((i) => (i % 10) / 10);
		const t = setup(mic);
		let published = 0;
		const stop = effect(() => void (t.voice.message.get() && published++));
		await t.voice.record();
		published = 0;
		t.run(125); // 2 s of frames
		stop();
		expect(mic.reads.length).toBe(126); // the first tick + 125 frames: every frame read
		const expected = Math.floor((125 * FRAME) / METER_MS); // ~14 per second
		expect(published).toBeGreaterThanOrEqual(expected - 1);
		expect(published).toBeLessThanOrEqual(expected + 1);
		expect(published).toBeLessThan(125 / 3);
		const levels = t.voice.message.peek()!.levels;
		expect(levels.length).toBe(Math.min(48, published));
		// Every bar is the peak of 4–5 frames of a 0…0.9 ramp (a frame averages 0.45).
		for (const l of levels) expect(l).toBeGreaterThanOrEqual(0.3);
		expect(levels.reduce((a, b) => a + b, 0) / levels.length).toBeGreaterThan(0.6);
		t.voice.discard();
	});

	test('a voice conversation: every level reaches the turn detector at its exact time; the state publishes only on real change', async () => {
		const fed: [number, number][] = [];
		const feed = Turns.prototype.feed;
		Turns.prototype.feed = function (level: number, now?: number) {
			fed.push([level, now!]);
			return feed.call(this, level, now);
		};
		try {
			// 20 frames of speech, then silence: the turn ends END_SILENCE_MS after it stops.
			let finishedAt = -1;
			const mic = fakeMic((i) => (i < 20 ? 0.5 : 0), {
				finish: async () => ((finishedAt = mic.reads.length), { data: 'UklGRg==', mime: 'audio/wav', seconds: 2, url: 'blob:x' }),
			});
			const t = setup(mic);
			let published = 0;
			const stop = effect(() => void (t.voice.conversation.get() && published++));
			await t.voice.converse(true);
			published = 0;
			t.run(120);
			stop();
			expect(fed.length).toBe(mic.reads.length);
			expect(fed.map(([l]) => l)).toEqual(mic.reads.slice(0, fed.length));
			// Times are consecutive frames: none skipped.
			for (let i = 1; i < fed.length; i++) expect(fed[i]![1] - fed[i - 1]![1]).toBe(FRAME);
			await settle();
			expect(t.sent.length).toBe(1);
			// Silent from read 20 on: the turn ends on the first frame more than END_SILENCE_MS later.
			expect(finishedAt).toBe(20 + Math.floor(END_SILENCE_MS / FRAME) + 1 + 1);
			// 121 frames, but only a handful of updates: heard on/off and a decaying level.
			expect(published).toBeLessThan(20);
			await t.voice.converse(false);
			expect(mic.closed).toBe(true);
		} finally {
			Turns.prototype.feed = feed;
		}
	});

	test('a steady level publishes nothing; a change beyond the step does, at most every METER_MS', async () => {
		let level = 0.3;
		const mic = fakeMic(() => level);
		const t = setup(mic);
		await t.voice.converse(true);
		t.run(60); // settles on 0.3
		let published = 0;
		const stop = effect(() => void (t.voice.conversation.get() && published++));
		published = 0;
		t.run(60);
		expect(published).toBe(0);
		level = 0.3 + LEVEL_STEP * 5;
		t.run(30);
		expect(published).toBeGreaterThan(0);
		expect(published).toBeLessThanOrEqual(Math.ceil((30 * FRAME) / METER_MS));
		stop();
		t.voice.toggleMute();
		expect(t.voice.conversation.peek()!.phase).toBe('muted');
	});
});

describe('voice controller: finish and discard', () => {
	test('discard while asking for the microphone closes a late grant', async () => {
		const mic = fakeMic(() => 0);
		const t = setup(mic);
		const opening = t.voice.record();
		t.voice.discard();
		await opening;
		expect(mic.closed).toBe(true);
		expect(t.voice.message.peek()).toBeNull();
		expect(t.frames.size).toBe(0);
	});

	test('a failed audio graph releases the browser stream and context', async () => {
		const globals = ['navigator', 'AudioContext'] as const;
		const before = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
		let tracks = 0, contexts = 0;
		const stream = { getTracks: () => [{ stop: () => tracks++ }] };
		class Context {
			createMediaStreamSource() { throw new Error('track ended'); }
			async close() { contexts++; }
		}
		try {
			Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => stream } } });
			Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: Context });
			await expect(openBrowserMic()).rejects.toThrow('track ended');
			expect([tracks, contexts]).toEqual([1, 1]);
		} finally {
			globals.forEach((key, i) => before[i] ? Object.defineProperty(globalThis, key, before[i]!) : Reflect.deleteProperty(globalThis, key));
		}
	});

	test('leaving a voice conversation while the chunk loads never opens the microphone', async () => {
		const mic = fakeMic(() => 0);
		let opens = 0;
		const t = setup(async () => { opens++; return mic; });
		t.hub.speechLoaded = () => false;
		const opening = t.voice.converse(true);
		await t.voice.converse(false);
		await opening;
		expect(opens).toBe(0);
		expect(t.voice.conversation.peek()).toBeNull();
	});

	test('a recorder startup error closes the mic immediately; tapping retries exactly once', async () => {
		const bad = fakeMic(() => 0);
		bad.record = () => { throw new Error('recorder unavailable'); };
		const next = fakeMic(() => 0);
		let tries = 0;
		const t = setup(async () => ++tries === 1 ? bad : next);
		await t.voice.converse(true);
		expect(bad.closed).toBe(true);
		expect(t.voice.conversation.peek()).toMatchObject({ phase: 'error', problem: 'recorder unavailable' });
		t.voice.toggleMute();
		expect(t.voice.conversation.peek()?.phase).toBe('error');
		t.voice.tap();
		t.voice.tap();
		await settle();
		expect(tries).toBe(2);
		expect(t.voice.conversation.peek()?.phase).toBe('listening');
		t.voice.stop();
		expect(next.closed).toBe(true);
	});

	test('finish: the row goes and the mic is released before the (long) send; the recording and text go out', async () => {
		const mic = fakeMic(() => 0.5);
		const t = setup(mic);
		let micAtSend: boolean | null = null;
		await t.voice.record();
		t.run(10);
		const sending = t.voice.finish('with words');
		expect(t.voice.message.peek()!.preparing).toBe(true);
		expect(t.frames.size).toBe(0);
		micAtSend = mic.closed;
		await sending;
		expect(micAtSend).toBe(false); // still open while MediaRecorder hands the file over
		expect(mic.closed).toBe(true);
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]!.text).toBe('with words');
		expect(t.sent[0]!.recording!.seconds).toBe(2);
		expect(t.sent[0]!.message).toBeNull(); // the row was gone when the turn started
	});

	test('discard: nothing sent, the mic closed, no frame left', async () => {
		const mic = fakeMic(() => 0.5);
		const t = setup(mic);
		await t.voice.record();
		t.run(5);
		t.voice.discard();
		expect(t.voice.message.peek()).toBeNull();
		expect(mic.closed).toBe(true);
		expect(mic.cancelled).toBe(1);
		expect(t.frames.size).toBe(0);
		expect(t.sent).toHaveLength(0);
		await t.voice.record(); // a new one can start
		expect(t.voice.message.peek()).not.toBeNull();
		t.voice.discard();
	});

	test.each(['discarded message', 'short message', 'short turn'])('%s releases the unused recording URL', async (kind) => {
		const url = URL.createObjectURL(new Blob(['wave']));
		const mic = fakeMic(() => 0.5, {
			finish: async () => ({ data: 'UklGRg==', mime: 'audio/wav', seconds: kind === 'discarded message' ? 1 : 0.4, url }),
		});
		const t = setup(mic);
		if (kind === 'short turn') {
			await t.voice.converse(true);
			t.run(25);
			t.voice.tap();
			await settle();
			t.voice.stop();
		} else {
			await t.voice.record();
			const sending = t.voice.finish();
			if (kind === 'discarded message') t.voice.discard();
			await sending;
		}
		expect(t.sent).toHaveLength(0);
		expect(resolveObjectURL(url)).toBeUndefined();
	});

	test('a failed conversion ends the recording with a notice and releases the mic', async () => {
		const mic = fakeMic(() => 0.5, { finish: async () => Promise.reject(new Error('Unable to decode audio data')) });
		const t = setup(mic);
		await t.voice.record();
		t.run(3);
		await t.voice.finish();
		expect(t.voice.message.peek()).toBeNull();
		expect(mic.closed).toBe(true);
		expect(t.notices).toEqual(['Recording failed: Unable to decode audio data']);
		expect(t.sent).toHaveLength(0);
	});

	test('a microphone that cannot open: a notice, nothing left open; a second tap while opening is ignored', async () => {
		let opens = 0;
		const t = setup(async () => {
			opens++;
			await settle();
			throw new Error('Permission denied');
		});
		const a = t.voice.record();
		const b = t.voice.record();
		await Promise.all([a, b]);
		expect(opens).toBe(1);
		expect(t.voice.message.peek()).toBeNull();
		expect(t.notices).toEqual(['Microphone: Permission denied']);
	});

	test('another conversation shown: the recording is dropped and the mic released, also while the mic is still opening', async () => {
		const mic = fakeMic(() => 0.5);
		const t = setup(mic);
		await t.voice.record();
		t.hub.current.set(t.other);
		await settle();
		expect(t.voice.message.peek()).toBeNull();
		expect(mic.closed).toBe(true);

		let release!: (m: MicLike) => void;
		const late = fakeMic(() => 0.5);
		const u = setup(() => new Promise<MicLike>((r) => (release = r)));
		const opening = u.voice.record();
		u.hub.current.set(u.other);
		await settle();
		release(late);
		await opening;
		expect(late.closed).toBe(true);
		expect(u.voice.message.peek()).toBeNull();
		expect(u.frames.size).toBe(0);
	});
});

// ---- Natural interruption (docs/voice-interruption.md) -------------------------------

/** A voice conversation on a hand-driven clock: frame k (from 0) reads levels(k) at 1000 + 16k ms. */
function talkSetup(levels: (i: number) => number, voicings?: (i: number) => number) {
	let i = 0;
	const finishes: number[] = [];
	const ends: number[] = [];
	const cutsSeen: [number, number][][] = [];
	const mic = {
		recordings: 0,
		level: () => levels(i++),
		voicing: () => (voicings ? voicings(i - 1) : 1),
		record() {
			mic.recordings++;
			const started = now();
			return {
				get seconds() {
					return (now() - started) / 1000;
				},
				async finish(from = 0, to = Infinity, cuts: readonly (readonly [number, number])[] = []): Promise<Recording> {
					finishes.push(from);
					ends.push(to);
					cutsSeen.push(cuts.map(([a, b]) => [a, b]));
					return { data: 'UklGRg==', mime: 'audio/wav', seconds: (now() - started) / 1000 - from, url: 'blob:x' };
				},
				cancel() {},
			};
		},
		close() {},
	};
	const t = setup(mic);
	const { now, hub } = t;
	const { speaker } = hub;
	/** The agent's voice on / off. */
	const speak = (on: boolean) => {
		speaker.busy = on;
		speaker.state = { status: on ? 'playing' : 'idle' };
		hub.speaking.set(on);
	};
	async function runAndSettle(frames: number) {
		t.run(frames);
		await settle();
	}
	return { ...t, runAndSettle, speak, finishes, ends, cutsSeen, mic };
}

async function listening(levels: (frame: number) => number, { speaking = false, tap = false, pause, voicing }: {
	speaking?: boolean;
	tap?: boolean;
	pause?: number;
	voicing?: (frame: number) => number;
} = {}) {
	const t = talkSetup(levels, voicing);
	if (tap) t.hub.voiceSend.set('tap');
	if (pause !== undefined) t.hub.voicePause = signal(pause);
	if (speaking) t.speak(true);
	await t.voice.converse(true);
	return t;
}

describe('natural interruption: the detector', () => {
	const feedAll = (b: Barge, levels: number[], playing = true, t0 = 0) => levels.map((l, k) => b.feed(l, t0 + k * FRAME, playing));

	test('the first loud frame ducks; 200 ms of voice interrupts; a knock lets the voice back up', () => {
		const voice = new Barge();
		const out = feedAll(voice, [...Array(20).fill(0), ...Array(20).fill(0.5)]);
		expect(out.indexOf('duck')).toBe(20);
		const at = out.indexOf('interrupt');
		expect((at - 20 + 1) * FRAME).toBeGreaterThanOrEqual(BARGE_CONFIRM_MS);
		expect((at - 20 + 1) * FRAME).toBeLessThanOrEqual(BARGE_CONFIRM_MS + FRAME);
		const knock = new Barge();
		const k = feedAll(knock, [...Array(20).fill(0), 0.7, 0.7, 0.7, ...Array(20).fill(0)]);
		expect(k.filter(Boolean)).toEqual(['duck', 'release']);
	});

	test('speech with gaps between syllables still interrupts (the gaps are not quiet long enough)', () => {
		const b = new Barge();
		const syllables = Array.from({ length: 60 }, (_, k) => (k < 20 ? 0 : (k - 20) % 5 < 3 ? 0.5 : 0.02));
		expect(feedAll(b, syllables)).toContain('interrupt');
	});

	test('its own voice starting is never judged; its echo raises the threshold', () => {
		const grace = new Barge();
		// Loud from the first frame the voice plays: within the grace only learned.
		expect(feedAll(grace, Array(Math.floor(BARGE_GRACE_MS / FRAME)).fill(0.3))).toEqual(Array(Math.floor(BARGE_GRACE_MS / FRAME)).fill(null));
		const echo = new Barge();
		const ringing = Array.from({ length: 200 }, (_, k) => 0.1 + 0.1 * Math.abs(Math.sin(k / 3)));
		expect(feedAll(echo, ringing).filter(Boolean)).toEqual([]);
		expect(echo.threshold).toBeGreaterThan(BARGE_IN);
		// The person, louder than the echo: taken.
		expect(feedAll(echo, Array(20).fill(0.6), true, 200 * FRAME)).toContain('interrupt');
	});

	test('someone starting softly ("um… wait") is not taken for the echo: their voice rising through the threshold takes the floor', () => {
		// The echo is faint; they start under the threshold and grow louder over ~0.3 s.
		const b = new Barge();
		const echo = Array(40).fill(0.02);
		const rising = Array.from({ length: 20 }, (_, k) => 0.06 + (0.3 * k) / 20);
		const out = feedAll(b, [...echo, ...rising, ...Array(30).fill(0.36)]);
		// (Learning every quiet frame as echo would raise the threshold step by step out of their reach.)
		expect(out).toContain('interrupt');
		expect(out.indexOf('interrupt') - 40).toBeLessThan(40);
	});

	test('its echo growing (the agent’s voice getting louder over seconds) is followed: never an interruption', () => {
		const b = new Barge();
		// 0.04 → 0.3 over 4 s, a syllable rhythm on top: ~4 dB a second.
		const louder = Array.from({ length: 250 }, (_, k) => (0.04 + (0.26 * k) / 250) * (0.6 + 0.4 * Math.abs(Math.sin(k / 4))));
		expect(feedAll(b, louder)).not.toContain('interrupt');
		// Its clip starting with half a second of silence (the grace hears nothing of it): still followed.
		expect(feedAll(new Barge(), [...Array(30).fill(0), ...louder])).not.toContain('interrupt');
	});
});

describe('natural interruption: the conversation', () => {
	test('each new reply gets its own echo grace period, then a louder person can interrupt', async () => {
		let level = 0.02;
		const t = await listening(() => level, { speaking: true });
		t.run(40);
		t.speak(false);
		t.run(50);
		t.speak(true);
		level = 0.2; // A louder reply comes back through the microphone from the first frame.
		t.run(35);
		expect(t.ducks).toEqual([]);
		expect(t.interrupts).toEqual([]);
		level = 0.6;
		t.run(20);
		expect(t.interrupts).toHaveLength(1);
	});

	test('muting releases a ducked reply and keeps the meter still until unmuted', async () => {
		const t = await listening((i) => i >= 40 ? 0.5 : 0.02, { speaking: true });
		t.run(40);
		t.voice.toggleMute();
		t.run(60);
		expect(t.voice.conversation.peek()).toMatchObject({ phase: 'muted', heard: false, level: 0 });
		expect(t.ducks).toEqual([DUCK, 1]);
		expect(t.interrupts).toEqual([]);
		t.voice.toggleMute();
		t.run(20);
		expect(t.interrupts).toHaveLength(1);
	});

	test('a turn still being converted when the connection drops never reaches a fresh conversation', async () => {
		let release!: () => void;
		const mic = fakeMic(() => 0.5, {
			finish: () => new Promise((resolve) => release = () => resolve({ data: 'UklGRg==', mime: 'audio/wav', seconds: 1, url: 'blob:x' })),
		});
		const next = fakeMic(() => 0);
		const t = setup(async () => mic.closed ? next : mic);
		await t.voice.converse(true);
		t.run(40);
		t.voice.tap();
		t.voice.disconnected();
		expect(mic.closed).toBe(true);
		expect(t.voice.conversation.peek()?.phase).toBe('error');
		await t.voice.converse(true);
		release();
		await settle();
		expect(t.sent).toEqual([]);
		expect(t.voice.conversation.peek()?.phase).toBe('listening');
	});

	test('talking over the agent: ducked at once, interrupted at ~200 ms, their words sent from just before they began', async () => {
		const t = await listening((i) => (i >= 40 && i < 60 ? 0.5 : 0.02), { speaking: true });
		t.run(39);
		expect(t.ducks).toEqual([]);
		t.run(1); // frame 40: the first word
		expect(t.ducks).toEqual([DUCK]);
		const onset = 1000 + 40 * FRAME;
		t.run(15);
		expect(t.interrupts.length).toBe(1);
		expect(t.interrupts[0]! - onset).toBeLessThanOrEqual(BARGE_CONFIRM_MS + FRAME);
		expect(t.ducks.at(-1)).toBe(1);
		expect(t.voice.conversation.peek()?.heard).toBe(true);
		await t.runAndSettle(Math.ceil(END_SILENCE_MS / FRAME) + 10); // the quiet that ends their turn
		expect(t.sent.length).toBe(1);
		// The recording starts 0.4 s before the first loud frame's start (§4.4).
		expect(t.finishes[0]).toBeCloseTo((onset - FRAME - 1000) / 1000 - PREFIX_SECONDS, 2);
		expect(t.interrupts.length).toBe(1);
	});

	test('a knock while the agent speaks: the voice dips and comes back; nothing stops, nothing is sent', async () => {
		const t = await listening((i) => (i >= 40 && i < 43 ? 0.7 : 0.02), { speaking: true });
		await t.runAndSettle(150);
		expect(t.ducks).toEqual([DUCK, 1]);
		expect(t.interrupts).toEqual([]);
		expect(t.sent).toEqual([]);
	});

	test('the agent’s echo (louder than the turn detector’s threshold) is never sent as the person’s words', async () => {
		// 2 s of the agent's voice coming back at 0.1–0.2, then quiet.
		const t = await listening((i) => (i < 125 ? 0.1 + 0.1 * Math.abs(Math.sin(i / 3)) : 0), { speaking: true });
		t.run(124);
		t.speak(false);
		await t.runAndSettle(150);
		expect(t.interrupts).toEqual([]);
		expect(t.sent).toEqual([]);
	});

	test('the agent working with a tool (silent): talking does not stop it, the words go out to wait for the turn', async () => {
		const t = talkSetup((i) => (i >= 20 && i < 40 ? 0.5 : 0));
		t.c.busy.set(true);
		t.c.thread.push({ kind: 'tool', status: 'in_progress', toolKind: 'execute', callId: 'a', title: 'Run', content: [] });
		await t.voice.converse(true);
		await t.runAndSettle(40 + Math.ceil(END_SILENCE_MS / FRAME) + 25);
		expect(t.interrupts).toEqual([]);
		expect(t.sent.length).toBe(1);
		// From 0.4 s before the voice; it began 0.32 s in, so from the start.
		expect(t.finishes[0]).toBe(0);
	});

	test('the agent preparing its reply (no voice yet, no tool): the person going on takes the floor', async () => {
		const t = talkSetup((i) => (i >= 20 && i < 40 ? 0.5 : 0));
		t.c.busy.set(true);
		await t.voice.converse(true);
		await t.runAndSettle(40 + Math.ceil(END_SILENCE_MS / FRAME) + 25);
		expect(t.interrupts.length).toBe(1);
		expect(t.sent.length).toBe(1);
	});

	test('a tap while it speaks is the same interruption', async () => {
		const t = await listening(() => 0, { speaking: true });
		t.voice.tap();
		expect(t.interrupts.length).toBe(1);
	});

	test('minutes of silence: the recording starts again, nothing is sent', async () => {
		const t = await listening(() => 0);
		await t.runAndSettle(Math.ceil((FORCE_SEND_SECONDS * 1000) / FRAME) + 20);
		expect(t.sent).toEqual([]);
		expect(t.mic.recordings).toBe(2);
	});
});

describe('not cutting the person off (R9)', () => {
	test('a pause they go on from: the rest of the turn waits longer for its end', () => {
		const turns = new Turns();
		let t = 0;
		const feed = (level: number, ms: number) => {
			let over = false;
			for (const end = t + ms; t < end; t += FRAME) over ||= turns.feed(level, t);
			return over;
		};
		expect(feed(0.5, 300)).toBe(false);
		expect(feed(0, 600)).toBe(false); // thinking
		expect(feed(0.5, 300)).toBe(false); // … and going on
		expect(turns.silenceMs).toBe(END_SILENCE_MS + patienceFor().hesitationStepMs);
		expect(feed(0, END_SILENCE_MS + 100)).toBe(false);
		expect(feed(0, 300)).toBe(true);
	});

	test('going on right after their words went out: the half-answered turn is taken back as a continuation, and later turns wait longer', async () => {
		// "帮我查一下天气" … 1 s … "北京的" … then a third turn later.
		const voiced = (i: number) => (i >= 10 && i < 30) || (i >= 150 && i < 170) || (i >= 400 && i < 420);
		const t = talkSetup((i) => (voiced(i) ? 0.5 : 0));
		t.c.busyOnSend = true;
		await t.voice.converse(true);
		await t.runAndSettle(130); // the first part, then END_SILENCE_MS of quiet: sent
		expect(t.sent.length).toBe(1);
		await t.runAndSettle(40); // going on soon after, the agent still preparing
		expect(t.interrupts.length).toBe(1);
		expect(t.c.continued).toEqual([true]);
		// Their second part ends only after the longer pause.
		t.c.busy.set(false);
		const sentBefore = t.sent.length;
		await t.runAndSettle(Math.floor((END_SILENCE_MS + 100) / FRAME));
		expect(t.sent.length).toBe(sentBefore);
		await t.runAndSettle(Math.ceil(patienceFor().cutOffStepMs / FRAME) + 2);
		expect(t.sent.length).toBe(2);
	});

	test('the note for a continuation asks for both parts together', () => {
		expect(interruptionNote('', true)).toMatch(/continues their previous one/);
		expect(interruptionNote('Hello there', true)).toMatch(/heard it up to "Hello there"/);
		expect(interruptionNote('')).toMatch(/heard none of it/);
	});
});

describe('sent when the person taps (the default)', () => {
	test('long pauses never send; the tap does', async () => {
		// Talk, think 30 s, talk again; then tap.
		const t = await listening((i) => (i < 20 || (i >= 1900 && i < 1940) ? 0.5 : 0), { tap: true });
		await t.runAndSettle(2100);
		expect(t.sent).toEqual([]);
		expect(t.voice.conversation.peek()?.heard).toBe(true);
		t.voice.tap();
		await settle();
		expect(t.sent.length).toBe(1);
		expect(t.interrupts).toEqual([]);
	});

	test('talking over the agent still stops it; the tap then sends their words (not a second interruption)', async () => {
		const t = await listening((i) => (i >= 40 && i < 70 ? 0.5 : 0), { tap: true, speaking: true });
		await t.runAndSettle(300);
		expect(t.interrupts.length).toBe(1);
		expect(t.sent).toEqual([]);
		t.voice.tap();
		await settle();
		expect(t.sent.length).toBe(1);
		expect(t.interrupts.length).toBe(1);
	});

	test('one long telling: sent at 5 minutes, not at 2', async () => {
		const t = await listening((i) => (i % 100 < 60 ? 0.5 : 0), { tap: true });
		await t.runAndSettle(Math.ceil((FORCE_SEND_SECONDS * 1000) / FRAME) + 100);
		expect(t.sent).toEqual([]);
		await t.runAndSettle(Math.ceil(((MAX_SECONDS - FORCE_SEND_SECONDS) * 1000) / FRAME) + 100);
		expect(t.sent.length).toBe(1);
	});
});

describe('only a person’s voice counts (keys, clicks, hum and the room are never sent)', () => {
	const R = 48_000;
	const N = 2048;
	const gen = (f: (t: number) => number) => Float32Array.from({ length: N }, (_, i) => f(i / R));
	let seed = 7;
	const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
	const vowel = (f0: number) => gen((t) => [1, 0.6, 0.5, 0.3, 0.2].reduce((sum, a, h) => sum + a * Math.sin(2 * Math.PI * f0 * (h + 1) * t + h), 0) * 0.2);

	test('voicing: vowels of low and high voices (even in noise) are voices; hiss, key and mouse clicks, typing, hum and rumble are not', () => {
		for (const f0 of [100, 150, 230, 350]) expect(voicing(vowel(f0), R)).toBeGreaterThan(0.9);
		expect(voicing(vowel(120).map((v) => v + noise() * 0.12), R)).toBeGreaterThan(0.9);
		const notVoices = {
			hiss: gen(() => noise() * 0.3),
			key: gen((t) => (t > 0.01 ? Math.exp(-(t - 0.01) * 400) * Math.sin(2 * Math.PI * 3000 * t) * 0.5 : 0)),
			keyBroadband: gen((t) => (t > 0.01 ? Math.exp(-(t - 0.01) * 600) * noise() * 0.6 : 0)),
			mouse: gen((t) => (t > 0.02 ? Math.exp(-(t - 0.02) * 800) * Math.sin(2 * Math.PI * 1200 * t) * 0.5 : 0)),
			typing: gen((t) => [0.002, 0.015, 0.03].reduce((sum, t0) => sum + (t > t0 ? Math.exp(-(t - t0) * 700) * noise() * 0.5 : 0), 0)),
			hum: gen((t) => Math.sin(2 * Math.PI * 50 * t) * 0.1),
		};
		for (const [name, x] of Object.entries(notVoices)) expect([name, voicing(x, R) < VOICING_MIN - 0.1]).toEqual([name, true]);
	});

	test('typing for 10 s, loud: never heard, never sent; while the agent speaks it is never even ducked', async () => {
		const typing = (i: number) => (i % 6 < 5 ? 0.4 : 0.01);
		const t = await listening(typing, { voicing: () => 0.3 });
		await t.runAndSettle(625);
		expect(t.voice.conversation.peek()?.heard).toBe(false);
		expect(t.sent).toEqual([]);
		t.speak(true);
		t.run(300);
		expect(t.ducks).toEqual([]);
		expect(t.interrupts).toEqual([]);
	});

	test('a cough (voice-like, but a moment): nothing is sent', async () => {
		const t = await listening((i) => (i >= 20 && i < 28 ? 0.5 : 0));
		await t.runAndSettle(200);
		expect(t.sent).toEqual([]);
	});

	test('the recording ends a moment after the last word, not after the pause that ended the turn', async () => {
		const t = await listening((i) => (i >= 50 && i < 80 ? 0.5 : 0));
		await t.runAndSettle(80 + Math.ceil(END_SILENCE_MS / FRAME) + 10);
		expect(t.sent.length).toBe(1);
		// The last voiced frame is 79: 79 frames after the recording began.
		expect(t.ends[0]).toBeCloseTo((79 * FRAME) / 1000 + SUFFIX_SECONDS, 2);
	});

	test('telling something long: the longer they have talked, the longer a pause it takes to end the turn', () => {
		const turns = new Turns();
		let now = 0;
		for (; now < 20_000; now += FRAME) turns.feed(0.5, now);
		expect(turns.wait).toBeCloseTo(END_SILENCE_MS + (turns.voicedMs / 1000 - PATIENCE_AFTER_S) * patienceFor().perSecondMs, 0);
		expect(turns.wait).toBeGreaterThan(END_SILENCE_MS + 900);
		const quiet = now;
		while (!turns.feed(0, now)) now += FRAME;
		expect(now - quiet).toBeGreaterThan(turns.wait - FRAME);
	});
});

describe('the pause the person chose: some think slowly (a foreign language, a new topic, their way)', () => {
	// Talk 0.5 s, think silently 2.5 s, talk 0.5 s, then quiet.
	const thinking = (i: number) => (i < 30 || (i >= 186 && i < 216) ? 0.5 : 0);

	test('the same pause to think: with the default it ends the turn; with 3 s chosen it does not', async () => {
		const quick = await listening(thinking);
		await quick.runAndSettle(186);
		expect(quick.sent.length).toBe(1); // cut off while thinking
		quick.voice.stop();

		const t = await listening(thinking, { pause: 3 });
		await t.runAndSettle(186);
		expect(t.sent).toEqual([]);
		const p = patienceFor(3000);
		await t.runAndSettle(30 + Math.floor(p.endSilenceMs / FRAME));
		expect(t.sent).toEqual([]); // going on after a long pause: this turn waits longer still
		await t.runAndSettle(Math.ceil(p.hesitationStepMs / FRAME) + 2);
		expect(t.sent.length).toBe(1);
	});

	test('it only ever waits longer than the chosen pause, never shorter', () => {
		for (const pause of [1000, 1500, 3000, 8000]) {
			const p = patienceFor(pause);
			expect(p.endSilenceMs).toBe(pause);
			expect(p.turnMaxMs).toBeGreaterThan(pause);
			expect(p.maxEndMs).toBeGreaterThan(pause);
		}
		const turns = new Turns(undefined, 3000, patienceFor(3000));
		expect(turns.wait).toBe(3000);
	});

	test('chosen during a turn: that turn already waits as long', async () => {
		const t = await listening(thinking, { pause: 1.5 });
		t.run(40);
		t.hub.voicePause!.set(5);
		await t.runAndSettle(146);
		expect(t.sent).toEqual([]);
	});
});

describe('one telling stays under one message’s size (5 minutes)', () => {
	test('talking on and on: sent at a short pause past 4½ minutes, the next part goes on recording', async () => {
		// Syllables (dipping between them, as speech does), with a 0.6 s breath every ~10 s.
		const t = await listening((i) => (i % 625 < 588 && i % 12 < 9 ? 0.5 : 0.02));
		await t.runAndSettle(Math.floor((SOFT_SECONDS * 1000) / FRAME) - 10);
		expect(t.sent).toEqual([]);
		await t.runAndSettle(Math.ceil(12_000 / FRAME));
		expect(t.sent.length).toBe(1);
		expect(t.sent[0]!.recording!.seconds).toBeLessThanOrEqual(MAX_SECONDS);
		expect(t.mic.recordings).toBe(2);
	});

	test('no pause at all: cut at 5 minutes', async () => {
		// Syllables without a breath.
		const t = await listening((i) => (i % 12 < 9 ? 0.5 : 0.02));
		await t.runAndSettle(Math.floor((MAX_SECONDS * 1000) / FRAME) - 5);
		expect(t.sent).toEqual([]);
		await t.runAndSettle(20);
		expect(t.sent.length).toBe(1);
	});
});

describe('Silero VAD decides when it runs (docs/voice-interruption.md §4.1)', () => {
	test('the gate: its chance, not voicing; on at SPEECH_ON, held down to SPEECH_OFF', () => {
		const g = new SpeechGate();
		let t = 0;
		const feed = (speech: number, voicing = 1) => g.feed(0.5, voicing, (t += 32), speech);
		// A hum that looks voiced, Silero says no: not speech. Whispered words (no pitch), Silero says yes: speech.
		expect(feed(0.05, 0.95)).toBe(0);
		expect(feed(0.9, 0.1)).toBe(0.5);
		// Held while it dips a little, let go under SPEECH_OFF.
		expect(feed((SPEECH_ON + SPEECH_OFF) / 2)).toBe(0.5);
		expect(feed(SPEECH_OFF - 0.05)).toBe(0);
		expect(feed((SPEECH_ON + SPEECH_OFF) / 2)).toBe(0);
		// Not running (NaN): voicing decides.
		expect(feed(NaN, 0.9)).toBe(0.5);
		expect(feed(NaN, 0.2)).toBe(0);
	});

	test('a noisy room (a fan at 0.2): a voice at 0.3 passes when Silero hears it; voicing alone needs it far over the fan', () => {
		const run = (speech: number) => {
			const g = new SpeechGate();
			let t = 0;
			for (let k = 0; k < 300; k++) g.feed(0.2, 0, (t += 32), speech === speech ? 0 : NaN);
			return Array.from({ length: 10 }, () => g.feed(0.3, 0.9, (t += 32), speech)).filter(Boolean).length;
		};
		expect(run(0.95)).toBe(10);
		expect(run(NaN)).toBe(0);
	});

	test('the VAD’s beat drives the conversation once it comes: animation frames stop (a background tab has none)', async () => {
		let beat: (() => void) | null = null;
		let k = 0;
		// Speech for ~0.6 s, then quiet; Silero agrees with the level.
		const level = () => (k >= 5 && k < 25 ? 0.5 : 0);
		const mic: MicLike = {
			level,
			voicing: () => 0,
			speech: () => (level() ? 0.9 : 0.02),
			tick(fn: () => void) {
				beat = fn;
				return () => void (beat = null);
			},
			record() {
				const started = now();
				return { get seconds() { return (now() - started) / 1000; }, finish: async () => ({ data: 'UklGRg==', mime: 'audio/wav', seconds: 1, url: 'blob:x' }), cancel() {} };
			},
			close() {},
		};
		const { now, advance, voice, frames, sent } = setup(mic, 'auto');
		await voice.converse(true);
		expect(frames.size).toBe(1); // animation frames until the VAD runs
		advance(32);
		k++;
		beat!();
		expect(frames.size).toBe(0); // then its beat only
		// Only beats from here (no animation frame ever runs): the turn still ends and goes out.
		for (; k < 25 + Math.ceil(END_SILENCE_MS / 32) + 5; k++) {
			advance(32);
			beat!();
		}
		await settle();
		expect(sent.length).toBe(1);
		expect(frames.size).toBe(0);
		voice.stop();
		expect(beat).toBeNull();
	});
});

describe('long pauses are sent short (less to send and transcribe)', () => {
	test('keepSamples: the range without the cuts, in order, the joins faded (no click)', () => {
		const rate = 1000;
		// 1 s at 1, 3 s at 0, 1 s at 2: cut the middle of the pause.
		const all = Float32Array.from({ length: 5000 }, (_, i) => (i < 1000 ? 1 : i >= 4000 ? 2 : 0));
		const out = keepSamples(all, rate, 0, Infinity, [[1.25, 3.75]]);
		expect(out.length).toBe(2500);
		expect(out[500]).toBe(1);
		expect(out[2400]).toBe(2);
		// The quiet each side of the join stays; the samples next to the join are faded.
		expect(out[1200]).toBe(0);
		// A cut outside the range, or empty, changes nothing; a cut over the start clips.
		expect(keepSamples(all, rate, 0, 2, [[3, 4]]).length).toBe(2000);
		expect(keepSamples(all, rate, 1, 5, [[0, 2]]).length).toBe(3000);
		const loud = Float32Array.from({ length: 3000 }, () => 1);
		const joined = keepSamples(loud, rate, 0, Infinity, [[1, 2]]);
		expect(joined[999]).toBeLessThan(0.3);
		expect(joined[1000]).toBeLessThan(0.3);
		expect(joined[990]).toBeGreaterThan(0.5);
	});

	test('a 3 s silent pause mid-telling is sent as 0.5 s: the cut spans the middle of it', async () => {
		// 0.5 s speech, 3 s quiet, 0.5 s speech; then the tap sends it.
		const t = await listening((i) => ((i >= 10 && i < 41) || (i >= 228 && i < 259) ? 0.5 : 0), { tap: true });
		t.run(300);
		t.voice.tap();
		await settle();
		expect(t.sent.length).toBe(1);
		expect(t.cutsSeen[0]!.length).toBe(1);
		const [a, b] = t.cutsSeen[0]![0]!;
		expect(a).toBeCloseTo((40 * FRAME) / 1000 + PAUSE_KEPT_SECONDS / 2, 2);
		expect(b).toBeCloseTo((228 * FRAME) / 1000 - PAUSE_KEPT_SECONDS / 2, 2);
		expect(b - a).toBeGreaterThan(3 - PAUSE_KEPT_SECONDS - 0.1);
	});

	test('pauses up to 0.8 s (between phrases) are left as they are', async () => {
		const gap = Math.floor((PAUSE_OVER_SECONDS * 1000) / FRAME) - 2;
		const t = await listening((i) => ((i >= 10 && i < 41) || (i >= 41 + gap && i < 72 + gap) ? 0.5 : 0), { tap: true });
		t.run(200);
		t.voice.tap();
		await settle();
		expect(t.cutsSeen[0]).toEqual([]);
	});
});

// ---- A voice call on the computer (webacp docs/notes/voice-call.md) ----------------------

/** The page as only microphone and speaker: the computer takes calls. */
function callSetup() {
	let pcm: ((s: Int16Array) => void) | undefined;
	let lost: (() => void) | undefined;
	let opened = 0;
	const mic = { closed: false, level: () => 0.2, record: () => ({}) as any, close: () => void (mic.closed = true) };
	const player = {
		played: [] as [string, number][],
		ducks: [] as number[],
		flushed: 0,
		closed: false,
		now: null as { stream: string; seq: number } | null,
		busy: false,
		play(stream: string, seq: number) {
			player.played.push([stream, seq]);
		},
		playing: () => player.now,
		duck: (v: number) => void player.ducks.push(v),
		flush: () => void player.flushed++,
		close: () => void (player.closed = true),
	};
	const notes: [string, any][] = [];
	const calls: any[] = [];
	const t = setup(async (options) => {
		pcm = options?.pcm;
		lost = options?.lost;
		opened++;
		mic.closed = false;
		return mic;
	}, 'auto');
	t.hub.voicePause = signal(1.5);
	t.c.callsOnDevice = true;
	t.c.env.callPlayer = async () => player;
	t.c.startCall = async (settings: unknown) => { calls.push(settings); };
	t.c.callNotify = (method: string, params: unknown = {}) => void notes.push([method, params]);
	const samples = (v: number) => new Int16Array(512).fill(v);
	return { ...t, mic, player, notes, calls, feed: (s: Int16Array) => pcm?.(s), samples, tick: () => t.run(1), lose: () => lost?.(), opened: () => opened };
}

async function activeCall() {
	const u = callSetup();
	await u.voice.converse(true);
	return u;
}

describe('a voice call on the computer: the page only sends the microphone and plays the voice', () => {
	test('cancelling during microphone permission releases a late grant, without a call', async () => {
		const u = callSetup();
		let grant!: () => void;
		u.c.env.openMic = () => new Promise((resolve) => grant = () => resolve(u.mic));
		const starting = u.voice.converse(true);
		await settle();
		u.voice.toggleMute();
		u.voice.tap();
		await u.voice.converse(false);
		expect(u.player.closed).toBe(true);
		grant();
		await starting;
		expect(u.mic.closed).toBe(true);
		expect(u.notes).toEqual([]);
		expect(u.calls).toEqual([]);
		expect(u.voice.conversation.peek()).toBeNull();
	});

	test('a synchronous worklet failure cannot be overwritten by a successful mic opening', async () => {
		const u = callSetup();
		u.c.env.openMic = async ({ failed }: any) => {
			failed(new Error('cannot sample'));
			return u.mic;
		};
		await u.voice.converse(true);
		expect(u.voice.conversation.peek()).toMatchObject({ phase: 'error', problem: 'cannot sample' });
		expect(u.calls).toEqual([]);
		expect(u.mic.closed && u.player.closed).toBe(true);
		expect(u.frames.size).toBe(0);
	});

	test('the browser’s microphone errors are said plainly; only a blocked one says how to allow it', async () => {
		const cases: [string, string, boolean][] = [
			['NotAllowedError', 'This page may not use the microphone', true],
			['NotFoundError', 'No microphone found', false],
			['NotReadableError', 'Another app is using the microphone', false],
		];
		for (const [name, said, blocked] of cases) {
			const u = callSetup();
			u.c.env.openMic = async () => {
				throw new DOMException('raw browser words', name);
			};
			await u.voice.converse(true);
			expect(u.voice.conversation.peek()).toMatchObject({ phase: 'error', problem: said });
			expect(!!u.voice.conversation.peek()!.blocked).toBe(blocked);
			expect(u.calls).toEqual([]);
		}
		const u = callSetup();
		u.c.startCall = async () => {
			throw new Error('The computer said no');
		};
		await u.voice.converse(true);
		expect(u.voice.conversation.peek()).toMatchObject({ phase: 'error', problem: 'The computer said no' });
		expect(u.voice.conversation.peek()!.blocked).toBeUndefined();
	});

	test('the microphone allowed already: the call is asked for while it opens; what is said meanwhile goes out once the call is on', async () => {
		const u = callSetup();
		u.c.env.micGranted = async () => true;
		let grant!: () => void;
		let pcm!: (s: Int16Array) => void;
		u.c.env.openMic = (o: any) => new Promise((resolve) => ((pcm = o.pcm), (grant = () => resolve(u.mic))));
		let answer!: () => void;
		u.c.startCall = (settings: unknown, call: any) => {
			u.calls.push(settings);
			call.requested = true;
			return new Promise<void>((resolve) => (answer = resolve));
		};
		const starting = u.voice.converse(true);
		await settle();
		expect(u.calls).toHaveLength(1); // before the microphone is open
		grant();
		await settle();
		pcm(u.samples(7));
		pcm(u.samples(8));
		expect(u.notes).toEqual([]);
		answer();
		await starting;
		expect(u.voice.conversation.peek()).toMatchObject({ phase: 'listening' });
		pcm(u.samples(9));
		const sent = Buffer.concat(u.notes.filter(([m]) => m === '_webacp/voice/hear').map(([, p]) => Buffer.from(p.data, 'base64')));
		expect([sent.readInt16LE(0), sent.readInt16LE(1024), sent.readInt16LE(2048)]).toEqual([7, 8, 9]);
	});

	test('the microphone allowed already, the call hung up while it opens: the computer is told, the microphone released', async () => {
		const u = callSetup();
		u.c.env.micGranted = async () => true;
		let grant!: () => void;
		u.c.env.openMic = () => new Promise((resolve) => (grant = () => resolve(u.mic)));
		u.c.startCall = async (settings: unknown, call: any) => {
			u.calls.push(settings);
			call.requested = true;
		};
		const starting = u.voice.converse(true);
		await settle();
		await u.voice.converse(false);
		grant();
		await starting;
		expect(u.calls).toHaveLength(1);
		expect(u.notes.map(([m]) => m)).toEqual(['_webacp/voice/hangup']);
		expect(u.mic.closed && u.player.closed).toBe(true);
		expect(u.voice.conversation.peek()).toBeNull();
	});

	test('muting drops the unsent half-frame, silences the meter and ignores stale hearing', async () => {
		const u = await activeCall();
		u.feed(u.samples(123));
		u.voice.toggleMute();
		u.voice.callNote('_webacp/voice/hearing', { on: true });
		for (let i = 0; i < 5; i++) u.tick();
		expect(u.voice.conversation.peek()).toMatchObject({ phase: 'muted', heard: false, level: 0 });
		u.voice.toggleMute();
		u.feed(u.samples(456));
		expect(u.notes).toHaveLength(2);
		u.feed(u.samples(456));
		expect(Buffer.from(u.notes[2]![1].data, 'base64').readInt16LE(0)).toBe(456);
	});

	test('speaking tracks audible PCM, not arrival or synthesis end; interruption clears it immediately', async () => {
		const u = await activeCall();
		const part = { stream: 'call-1', seq: 0 };
		u.voice.callNote('_webacp/speech/audio', { ...part, rate: 24000, data: 'AAA=' });
		u.player.busy = true;
		u.tick();
		expect(!!u.voice.conversation.peek()?.speaking).toBe(false);
		u.player.now = part;
		u.tick();
		expect(u.voice.conversation.peek()?.speaking).toBe(true);
		u.voice.callNote('_webacp/speech/done', { stream: part.stream });
		u.tick();
		expect(u.voice.conversation.peek()?.speaking).toBe(true);
		u.player.now = null;
		u.tick();
		expect(u.voice.conversation.peek()).toMatchObject({ phase: 'listening', speaking: false });
		u.player.now = part;
		u.tick();
		u.voice.callNote('_webacp/voice/barge', { action: 'interrupt' });
		expect(u.voice.conversation.peek()?.speaking).toBe(false);
	});

	test('the call starts with the pause they chose; every 64 ms of the microphone goes out, with the piece playing', async () => {
		const u = await activeCall();
		expect(u.calls).toEqual([{ pause: 1.5, endOn: 'pause' }]);
		expect(u.voice.onDevice).toBe(true);
		expect(u.voice.conversation.peek()?.phase).toBe('listening');
		u.feed(u.samples(100));
		expect(u.notes).toEqual([]);
		u.feed(u.samples(100));
		expect(u.notes.length).toBe(1);
		const [method, params] = u.notes[0]!;
		expect(method).toBe('_webacp/voice/hear');
		const bytes = Buffer.from(params.data, 'base64');
		expect(bytes.length).toBe(2048);
		expect(bytes.readInt16LE(0)).toBe(100);
		expect(params.playing).toBeUndefined();
		u.player.now = { stream: 'call-1', seq: 4 };
		u.feed(u.samples(1));
		u.feed(u.samples(1));
		expect(u.notes[1]![1].playing).toEqual({ stream: 'call-1', seq: 4 });
	});

	test('nothing goes out before the computer has the call, nor while muted', async () => {
		const u = callSetup();
		let started!: () => void;
		u.c.startCall = () => new Promise<void>((r) => (started = r));
		const on = u.voice.converse(true);
		await settle();
		u.feed(u.samples(5));
		u.feed(u.samples(5));
		expect(u.notes).toEqual([]);
		started();
		await on;
		u.voice.toggleMute();
		expect(u.notes).toEqual([['_webacp/voice/mute', { on: true }]]);
		u.feed(u.samples(5));
		u.feed(u.samples(5));
		expect(u.notes.length).toBe(1);
		u.voice.toggleMute();
		expect(u.notes.at(-1)).toEqual(['_webacp/voice/mute', { on: false }]);
	});

	test('its voice plays as it comes; talking over it lowers it, a sound lets it back up, the person taking the floor stops it', async () => {
		const u = await activeCall();
		u.voice.callNote('_webacp/speech/audio', { stream: 'call-1', seq: 0, rate: 24000, data: 'AAA=' });
		u.voice.callNote('_webacp/speech/audio', { stream: 'other', seq: 0, rate: 24000, data: 'AAA=' });
		expect(u.player.played).toEqual([['call-1', 0]]);
		u.voice.callNote('_webacp/voice/barge', { action: 'duck' });
		u.voice.callNote('_webacp/voice/barge', { action: 'release' });
		expect(u.player.ducks).toEqual([DUCK, 1]);
		u.voice.callNote('_webacp/voice/barge', { action: 'interrupt' });
		expect(u.player.flushed).toBe(1);
		u.voice.callNote('_webacp/voice/hearing', { on: true });
		expect(u.voice.conversation.peek()?.heard).toBe(true);
		u.voice.callNote('_webacp/voice/heard', { turn: 't', text: 'hi' });
		expect(u.voice.conversation.peek()?.heard).toBe(false);
	});

	test('captions: what the person says so far, then their words until the reply sounds; a cough leaves nothing', async () => {
		const u = await activeCall();
		u.voice.callNote('_webacp/voice/hearing', { on: true });
		u.voice.callNote('_webacp/voice/partial', { text: ' 今天我们练 ' });
		expect(u.voice.conversation.peek()).toMatchObject({ heard: true, partial: '今天我们练' });
		u.voice.callNote('_webacp/voice/heard', { turn: 't', text: '今天我们练习一下德语问候吧。' });
		expect(u.voice.conversation.peek()).toMatchObject({ heard: false, partial: '', said: '今天我们练习一下德语问候吧。' });
		u.voice.callNote('_webacp/speech/audio', { stream: 'call-1', seq: 0, rate: 24000, data: 'AAA=', text: '好的。' });
		expect(u.voice.conversation.peek()?.said).toBe('');
		expect(u.player.played.at(-1)).toEqual(['call-1', 0]);
		u.voice.callNote('_webacp/voice/hearing', { on: true });
		u.voice.callNote('_webacp/voice/partial', { text: '嗯' });
		u.voice.callNote('_webacp/voice/hearing', { on: false });
		expect(u.voice.conversation.peek()).toMatchObject({ heard: false, partial: '' });
	});

	test('muted: words the computer still had in flight are not shown', async () => {
		const u = await activeCall();
		u.voice.toggleMute();
		u.voice.callNote('_webacp/voice/partial', { text: 'secret' });
		expect(u.voice.conversation.peek()?.partial ?? '').toBe('');
	});

	test('a tap goes to the computer (it decides: their words go out, or the agent stops)', async () => {
		const u = await activeCall();
		u.voice.tap();
		expect(u.notes).toEqual([['_webacp/voice/tap', {}]]);
	});

	test('a pause chosen during the call: the computer is told', async () => {
		const u = await activeCall();
		u.hub.voicePause!.set(3);
		u.hub.voiceSend.set('tap');
		expect(u.calls.slice(1)).toEqual([
			{ pause: 3, endOn: 'pause' },
			{ pause: 3, endOn: 'tap' },
		]);
	});

	test('hanging up: the computer is told, the microphone and the player are released; its voice no longer plays', async () => {
		const u = await activeCall();
		u.voice.stop();
		expect(u.notes).toEqual([['_webacp/voice/hangup', {}]]);
		expect(u.mic.closed).toBe(true);
		expect(u.player.closed).toBe(true);
		expect(u.voice.onDevice).toBe(false);
		u.voice.callNote('_webacp/speech/audio', { stream: 'call-2', seq: 0, rate: 24000, data: 'AAA=' });
		expect(u.player.played).toEqual([]);
		u.feed(u.samples(1));
		u.feed(u.samples(1));
		expect(u.notes.length).toBe(1);
	});

	test('the computer ending the call (the agent exited) ends it here', async () => {
		const u = await activeCall();
		u.voice.callNote('_webacp/voice/ended', { reason: 'the agent exited' });
		expect(u.voice.conversation.peek()).toBeNull();
		expect(u.mic.closed).toBe(true);
	});

	test('the call cannot start (no session, the computer refused): said, nothing left open', async () => {
		const u = callSetup();
		u.c.startCall = async () => {
			throw new Error('No speech is installed on this computer');
		};
		await u.voice.converse(true);
		expect(u.voice.conversation.peek()).toMatchObject({ phase: 'error', problem: 'No speech is installed on this computer' });
		expect(u.mic.closed && u.player.closed).toBe(true);
		expect(u.voice.onDevice).toBe(false);
		u.voice.stop();
		expect(u.notes).toEqual([]);
		expect(u.mic.closed && u.player.closed).toBe(true);
	});
});

describe('dictation into the message box (a call that only writes down, voice-dictate)', () => {
	async function dictating() {
		const u = callSetup();
		(u.voice as any).canDictate = signal(true);
		const put: string[] = [];
		await u.voice.dictate(true, (text) => put.push(text));
		return { ...u, put };
	}

	test('it asks the computer to dictate, sends the microphone, shows what is being said, and hands each phrase over', async () => {
		const u = await dictating();
		expect(u.calls).toEqual([{ pause: 1.5, endOn: 'pause', dictate: true }]);
		expect(u.voice.dictation.peek()).toEqual({ phase: 'listening', partial: '', problem: '' });
		u.feed(u.samples(5));
		u.feed(u.samples(5));
		expect(u.notes.map(([m]) => m)).toEqual(['_webacp/voice/hear']);
		u.voice.callNote('_webacp/voice/partial', { text: '今天我们' });
		expect(u.voice.dictation.peek()?.partial).toBe('今天我们');
		u.voice.callNote('_webacp/voice/heard', { text: '今天我们练习一下。', dictated: true });
		expect(u.put).toEqual(['今天我们练习一下。']);
		expect(u.voice.dictation.peek()?.partial).toBe('');
		// Nothing is read aloud and no call view starts.
		expect(u.voice.conversation.peek()).toBeNull();
	});

	test('stopping hangs up and releases the microphone; a voice call ends dictation first', async () => {
		const u = await dictating();
		await u.voice.dictate(false);
		expect(u.notes.at(-1)).toEqual(['_webacp/voice/hangup', {}]);
		expect(u.mic.closed).toBe(true);
		expect(u.voice.dictation.peek()).toBeNull();
		const v = await dictating();
		await v.voice.converse(true);
		expect(v.voice.dictation.peek()).toBeNull();
		expect(v.notes.some(([m]) => m === '_webacp/voice/hangup')).toBe(true);
	});

	test('not offered by a computer that cannot: nothing starts', async () => {
		const u = callSetup();
		(u.voice as any).canDictate = signal(false);
		await u.voice.dictate(true, () => {});
		expect(u.calls).toEqual([]);
		expect(u.voice.dictation.peek()).toBeNull();
	});
});

describe('a call keeps going on a phone', () => {
	test('the system takes the microphone (the phone locked or rang): it opens again and the call goes on', async () => {
		const u = await activeCall();
		expect(u.opened()).toBe(1);
		u.lose();
		await settle();
		await settle();
		expect(u.opened()).toBe(2);
		expect(u.voice.conversation.peek()?.phase).toBe('listening');
		expect(u.notes.some(([m]) => m === '_webacp/voice/hangup')).toBe(false);
		expect(u.calls.length).toBe(1);
	});

	test('the computer has no call for this page any more (webacp restarted): called again, three times a minute at most', async () => {
		const u = await activeCall();
		for (let i = 0; i < 3; i++) {
			u.voice.callNote('_webacp/voice/ended', { reason: 'There is no call on this connection' });
			await settle();
			expect(u.voice.conversation.peek()?.phase).toBe('listening');
		}
		expect(u.calls.length).toBe(4);
		u.voice.callNote('_webacp/voice/ended', { reason: 'There is no call on this connection' });
		await settle();
		expect(u.voice.conversation.peek()).toBeNull();
	});

	test('the connection drops mid-call: offline shown; back online, the call starts again by itself', async () => {
		const u = await activeCall();
		(u.c as any).status.set('offline');
		u.voice.disconnected();
		expect(u.voice.conversation.peek()?.phase).toBe('error');
		(u.c as any).status.set('online');
		u.voice.reconnected();
		await settle();
		await settle();
		expect(u.voice.conversation.peek()?.phase).toBe('listening');
		expect(u.calls.length).toBe(2);
		// Hung up by the person: nothing comes back.
		u.voice.stop();
		u.voice.reconnected();
		await settle();
		expect(u.voice.conversation.peek()).toBeNull();
	});
});

