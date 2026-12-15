// Stage 3: talking over the agent. Its voice (a recording's pauses shortened to 0.3 s, as a reply's
// sentences follow each other) leaks back into the mic at a residual level against the person's
// voice (what the browser's echo canceller leaves, with a room's reverb); 4–8 s in, the person
// talks, in half the runs starting softly. The real SpeechGate and Barge over Silero's answers:
//   falseInterrupts / ducksBefore  before the person speaks (the agent stopping / dipping by itself)
//   interrupted, latency, missed   after (missed: not within 2 s)
// Usage: bun tools/vad-eval/barge.ts <dir>     RES=-20,-8 (residuals, dB)  LEAD=400 (ms of silence
// before each reply's voice)  DEBUG=<agent>/<person>/<dB> (that run's frames)
(globalThis as any).AudioWorkletProcessor ??= class { port = { postMessage() {} } };
const { Downsampler } = await import('../../src/chat/vad/worklet.ts');
import { Silero, decodeSileroWeights } from '../../src/chat/vad/silero.ts';
import { Barge, SpeechGate, VOICE_IN, voicing } from '../../src/chat/voice.ts';

/** What the echo canceller leaves: 30 ms late, a small room's reverb (combs, RT60 0.3 s), ±3 dB wander. */
function room(x: Float32Array) {
	const y = new Float32Array(x.length);
	const delay = Math.round(0.03 * R);
	const combs = [29.7, 37.1, 41.1, 43.7].map((ms) => ({ d: Math.round((ms / 1000) * R), g: 10 ** ((-3 * ms) / 1000 / 0.3), buf: new Float32Array(Math.round((ms / 1000) * R)), i: 0 }));
	for (let n = 0; n < x.length; n++) {
		const v = n >= delay ? x[n - delay]! : 0;
		let wet = 0;
		for (const c of combs) {
			const out = c.buf[c.i]!;
			c.buf[c.i] = v + out * c.g;
			c.i = (c.i + 1) % c.d;
			wet += out;
		}
		y[n] = (v + wet * 0.25) * 10 ** ((3 * Math.sin((2 * Math.PI * n) / R / 2.3)) / 20);
	}
	return y;
}
/** They start softly: the first 0.6 s rises from −15 dB. */
const soft = (x: Float32Array) => x.map((v, i) => (i < 0.6 * R ? v * 10 ** ((-15 * (1 - i / (0.6 * R))) / 20) : v));

const work = `${process.argv[2]}/work`;
const R = 48000, HOP = 1536, DT = 32;
const LEAD = Math.round((Number(process.env.LEAD ?? 0) / 1000) * R);
const weights = decodeSileroWeights(await Bun.file(new URL('../../src/chat/vad/silero-16k.bin', import.meta.url)).arrayBuffer());
const load = async (p: string) => new Float32Array(await Bun.file(p).arrayBuffer());
const frameRms = (x: Float32Array) => Float32Array.from({ length: Math.floor(x.length / HOP) }, (_, k) => {
	let s = 0;
	for (let i = k * HOP; i < (k + 1) * HOP; i++) s += x[i]! * x[i]!;
	return Math.sqrt(s / HOP);
});
const pct = (a: Float32Array, q: number) => Float32Array.from(a).sort()[Math.floor(q * a.length)]!;
const norm = (x: Float32Array, p95: number) => {
	const g = p95 / pct(frameRms(x), 0.95);
	return x.map((v) => v * g);
};
function features(x: Float32Array) {
	const model = new Silero(weights);
	const level: number[] = [], voiced: number[] = [], p: number[] = [];
	let pos = 0;
	const ds = new Downsampler(R, (chunk) => {
		const prob = model.process(chunk);
		let s = 0;
		for (let i = pos - 1024; i < pos; i++) s += i >= 0 ? x[i]! * x[i]! : 0;
		const lv = Math.min(1, Math.sqrt(s / 1024) * 4);
		level.push(lv);
		voiced.push(lv > VOICE_IN / 2 && pos >= 2048 ? voicing(x.subarray(pos - 2048, pos), R) : 0);
		p.push(prob);
	});
	for (let i = 0; i < x.length; i += 128) {
		pos = Math.min(x.length, i + 128);
		ds.push(x.subarray(i, pos));
	}
	return { level, voiced, p };
}
/** First frame of ≥ 300 ms of speech. */
function onset(x: Float32Array) {
	const r = frameRms(x);
	const thr = pct(r, 0.95) * 0.1;
	for (let k = 0; k < r.length - 10; k++) if (r.slice(k, k + 10).every((v) => v > thr * 0.3) && r[k]! > thr) return k * HOP;
	return 0;
}

/** An agent's voice has no long silences: every pause over 0.3 s cut to 0.3 s. */
function squeeze(x: Float32Array) {
	const r = frameRms(x);
	const thr = pct(r, 0.95) * 0.03;
	const keep: number[] = [];
	let quiet = 0;
	for (let k = 0; k < r.length; k++) {
		quiet = r[k]! > thr ? 0 : quiet + 1;
		if (quiet <= 10) keep.push(k);
	}
	const out = new Float32Array(keep.length * HOP);
	keep.forEach((k, i) => out.set(x.subarray(k * HOP, (k + 1) * HOP), i * HOP));
	return out;
}

const TARGET = 0.09;
const agents = ['en-1', 'zh-1', 'en-6', 'zh-6'];
const people = ['real-en', 'real-de', 'zh-3', 'en-3', 'zh-8', 'en-8', 'zh-15', 'en-15'];
// The agent's voice in the mic, dB against the person's.
const residuals = (process.env.RES ?? '-30,-20,-14,-11,-8').split(',').map(Number);
console.log('residual  falseInterrupts  ducksBefore(/min)  interrupted  latency50/90ms  missed');
for (const dB of residuals) {
	let falseInt = 0, ducks = 0, minutes = 0, hits = 0, missed = 0;
	const lat: number[] = [];
	for (const [ai, a] of agents.entries()) {
		const voiceOnly = norm(room(squeeze(await load(`${work}/speech/${a}.f32`))), TARGET * 10 ** (dB / 20));
		const agent = new Float32Array(LEAD + voiceOnly.length);
		agent.set(voiceOnly, LEAD);
		for (const [pi, pn] of people.entries()) for (const softly of [false, true]) {
			if ((ai + pi) % 2) continue; // half the pairs
			const raw = norm(await load(`${work}/speech/${pn}.f32`), TARGET);
			const person0 = raw.subarray(onset(raw), onset(raw) + 3 * R);
			const person = softly ? soft(person0) : person0;
			const start = Math.round((4 + ((ai * 3 + pi) % 5)) * R); // they speak up 4–8 s into its voice
			const x = new Float32Array(Math.max(agent.length, start + person.length));
			x.set(agent);
			for (let i = 0; i < person.length; i++) x[start + i]! += person[i]!;
			const f = features(x);
			const gate = new SpeechGate();
			const barge = new Barge();
			let done = false;
			const startK = Math.ceil(start / HOP);
			for (let k = 0; k < f.p.length && !done; k++) {
				const at = 1000 + k * DT;
				const g = gate.feed(f.level[k]!, f.voiced[k]!, at, f.p[k]!);
				const playing = k * HOP < agent.length;
				const v = barge.feed(g, at, playing);
				if (process.env.DEBUG === `${a}/${pn}/${dB}` && k >= startK - 3 && k < startK + 60) console.log(k - startK, f.level[k]!.toFixed(3), f.p[k]!.toFixed(2), g.toFixed(3), gate.floor.toFixed(3), barge.threshold.toFixed(3), v ?? '');
				if (k < startK - 1) {
					if (v === 'interrupt') falseInt++, barge.reset();
					if (v === 'duck') ducks++;
				} else if (v === 'interrupt') {
					hits++;
					lat.push((k - startK) * DT);
					done = true;
				}
				if (k >= startK + 2000 / DT) break;
			}
			if (!done) missed++, process.env.WHO && console.log(`  missed: ${a} vs ${pn}${softly ? ' soft' : ''} at ${dB} dB`);
			minutes += start / R / 60;
		}
	}
	lat.sort((a, b) => a - b);
	console.log(`${String(dB).padStart(4)} dB  ${String(falseInt).padStart(10)}  ${String(ducks).padStart(10)} (${(ducks / minutes).toFixed(1)})  ${String(hits).padStart(8)}  ${lat[Math.floor(lat.length / 2)]}/${lat[Math.floor(lat.length * 0.9)]}  ${missed}`);
}
