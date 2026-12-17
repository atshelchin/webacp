// Short, quiet tones for a voice call: it is open, your words went out, the agent needs you, it is
// still thinking, the call ended. While one sounds, the microphone hears it, not the person: a call
// sends silence meanwhile (`cueSounding`), or the computer would take the tone for someone talking.

export type Cue = 'open' | 'send' | 'attention' | 'thinking' | 'end';

const NOTES: Record<Cue, number[]> = {
	open: [523.25, 659.25],
	send: [659.25],
	attention: [587.33, 783.99],
	thinking: [392, 493.88],
	end: [523.25, 392],
};

/** One context for every cue: iOS starts one only from a tap, and allows few. */
let context: AudioContext | null = null;
/** Until when (performance.now()) a cue sounds, with its ring in the room. */
let until = 0;

export function cueSounding(): boolean {
	return typeof performance !== 'undefined' && performance.now() < until;
}

/** Made from the tap that starts a call, so the cues may sound later. */
export function unlockCues() {
	if (typeof AudioContext === 'undefined') return;
	try {
		if (!context || context.state === 'closed') context = new AudioContext();
		if (context.state === 'suspended') void context.resume().catch(() => {});
	} catch {
		context = null;
	}
}

/** The context made in the tap that started the call (its voice plays through it), if any. */
export function tapAudio(): AudioContext | null {
	return context && context.state !== 'closed' ? context : null;
}

export function playCue(kind: Cue) {
	const ctx = context;
	if (!ctx || ctx.state === 'closed' || typeof ctx.createOscillator !== 'function') return;
	try {
		if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
		// A tap's cues are short; the thinking swell comes and goes slowly, and quieter.
		const slow = kind === 'thinking';
		const [step, attack, hold, peak] = slow ? [0.32, 0.22, 0.75, 0.018] : [0.065, 0.014, 0.085, 0.045];
		const notes = NOTES[kind];
		const now = ctx.currentTime + 0.01;
		until = Math.max(until, performance.now() + ((notes.length - 1) * step + hold) * 1000 + 250);
		notes.forEach((freq, i) => {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = 'sine';
			osc.frequency.value = freq;
			const t0 = now + i * step;
			gain.gain.setValueAtTime(0.0001, t0);
			gain.gain.exponentialRampToValueAtTime(peak, t0 + attack);
			gain.gain.exponentialRampToValueAtTime(0.0001, t0 + hold);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(t0);
			osc.stop(t0 + hold + 0.01);
		});
	} catch {
		// no sound: nothing else depends on it
	}
}
