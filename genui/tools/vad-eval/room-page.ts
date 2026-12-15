// room.ts's page: the app's microphone (openBrowserMic: the browser's echo cancelling, Silero on the
// audio thread), SpeechGate and Barge live on every beat; the agent's voice (an <audio>, as the app
// plays it) ducked on 'duck', back up on 'release', stopped on 'interrupt'. Every beat is logged.
import { Barge, DUCK, SpeechGate, openBrowserMic } from '../../src/chat/voice.ts';
import type { MicLike } from '../../src/chat/types.ts';

let mic: MicLike | null = null;
let audio: HTMLAudioElement | null = null;
/** The agent's voice at full (the app plays at 1; lower: as if the speakers were turned down). */
let full = 1;
let gate = new SpeechGate();
let barge = new Barge();
/** [ms (Date.now), level, Silero chance, voicing, gated level, agent playing 0/1, verdict] */
const log: (string | number)[][] = [];
const playing = () => !!audio && !audio.paused && !audio.ended;
(window as any).L = {
	async open() {
		mic = await openBrowserMic();
		mic.tick!(() => {
			const now = Date.now();
			const level = mic!.level();
			const v = mic!.voicing!();
			const p = mic!.speech!();
			const on = playing();
			const g = gate.feed(level, v, now, p);
			const verdict = barge.feed(g, now, on);
			if (verdict === 'duck' && audio) audio.volume = DUCK * full;
			if (verdict === 'release' && audio) audio.volume = full;
			if (verdict === 'interrupt') {
				audio?.pause();
				barge.reset();
			}
			log.push([now, +level.toFixed(4), +p.toFixed(3), +v.toFixed(2), +g.toFixed(4), on ? 1 : 0, verdict ?? '']);
		});
	},
	/** Silero runs (the beat comes from it). */
	ready: () => !Number.isNaN(mic?.speech?.() ?? NaN),
	play(url: string, volume = 1) {
		audio?.pause();
		audio = new Audio(url);
		audio.volume = full = volume;
		return new Promise<number>((ok, no) => {
			audio!.onplaying = () => ok(Date.now());
			audio!.play().catch((e) => no(String(e)));
		});
	},
	stopAgent: () => audio?.pause(),
	playing,
	take: () => log.splice(0),
	close: () => mic?.close(),
};
