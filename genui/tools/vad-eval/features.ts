// Stage 1: every scenario → per 32 ms beat: the level and `voicing` as openBrowserMic reads them,
// Silero's chance through the worklet's own downsampler, and whether the clean speech is speech there.
// Scenarios: each speech file clean, 8 dB quieter, and in noise (keys, clicks, a vacuum cleaner, rain,
// footsteps, a crying baby: 10 dB under the voice; keys and the vacuum also at 0 and 20 dB); each noise
// kind alone (its 8 clips end to end) as loud as the voice and 10 dB under. 1.5 s of room before each.
// Usage: bun tools/vad-eval/features.ts <dir>   (after fetch.sh; writes <dir>/features.json, ~4 min)
import { Silero, decodeSileroWeights } from '../../src/chat/vad/silero.ts';
(globalThis as any).AudioWorkletProcessor ??= class { port = { postMessage() {} } };
const { Downsampler } = await import('../../src/chat/vad/worklet.ts');
import { voicing, VOICE_IN } from '../../src/chat/voice.ts';
import { readdirSync } from 'node:fs';

const work = `${process.argv[2]}/work`;
const out = `${process.argv[2]}/features.json`;
const R = 48000;
const HOP = 1536; // 32 ms at 48 kHz
const weights = decodeSileroWeights(await Bun.file(new URL('../../src/chat/vad/silero-16k.bin', import.meta.url)).arrayBuffer());

const load = async (p: string) => new Float32Array(await Bun.file(p).arrayBuffer());
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const frameRms = (x: Float32Array) => {
	const n = Math.floor(x.length / HOP);
	const r = new Float32Array(n);
	for (let k = 0; k < n; k++) {
		let s = 0;
		for (let i = k * HOP; i < (k + 1) * HOP; i++) s += x[i]! * x[i]!;
		r[k] = Math.sqrt(s / HOP);
	}
	return r;
};
const pct = (a: Float32Array, q: number) => {
	const s = Float32Array.from(a).sort();
	return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const scale = (x: Float32Array, g: number) => x.map((v) => v * g);

/** Speech labels from the clean signal: on above −30 dB of its loud frames, gaps < 200 ms closed, blips < 64 ms dropped. */
function labels(clean: Float32Array): Uint8Array {
	const r = frameRms(clean);
	const thr = Math.max(pct(r, 0.95) * 0.0316, pct(r, 0.1) * 3, 1e-4);
	const l = Uint8Array.from(r, (v) => (v > thr ? 1 : 0));
	for (let k = 0; k < l.length; k++) {
		if (l[k]) continue;
		let j = k;
		while (j < l.length && !l[j]) j++;
		if (k > 0 && j < l.length && j - k <= 6) l.fill(1, k, j);
		k = j;
	}
	for (let k = 0; k < l.length; k++) {
		if (!l[k]) continue;
		let j = k;
		while (j < l.length && l[j]) j++;
		if (j - k < 2) l.fill(0, k, j);
		k = j;
	}
	return l;
}

/** The browser path, offline: Silero via the worklet's downsampler; level and voicing as openBrowserMic reads them at each beat. */
function features(x: Float32Array) {
	const model = new Silero(weights);
	const level: number[] = [], voiced: number[] = [], p: number[] = [];
	let pos = 0;
	const ds = new Downsampler(R, (chunk) => {
		const prob = model.process(chunk);
		const end = pos;
		let s = 0;
		for (let i = end - 1024; i < end; i++) s += i >= 0 ? x[i]! * x[i]! : 0;
		const lv = Math.min(1, Math.sqrt(s / 1024) * 4);
		const win = x.subarray(Math.max(0, end - 2048), end);
		level.push(lv);
		voiced.push(lv > VOICE_IN / 2 && win.length === 2048 ? voicing(win, R) : 0);
		p.push(prob);
	});
	for (let i = 0; i < x.length; i += 128) {
		pos = Math.min(x.length, i + 128);
		ds.push(x.subarray(i, pos));
	}
	return { level, voiced, p };
}

const TARGET_P95 = 0.09; // speech frames' 95th-percentile RMS: active speech ≈ −26 dBFS (level ≈ 0.2)
const PRE = 47 * HOP; // ~1.5 s, whole frames
const hiss = (n: number) => Float32Array.from({ length: n }, () => rnd() * 0.0017);

const speechFiles = readdirSync(`${work}/speech`).filter((f) => f.endsWith('.f32')).sort();
const noiseFiles = readdirSync(`${work}/noise`).filter((f) => f.endsWith('.f32')).sort();
const byCat = new Map<string, string[]>();
for (const f of noiseFiles) {
	const c = f.split('--')[0]!;
	byCat.set(c, [...(byCat.get(c) ?? []), f]);
}
/** A category's clips, each at the same loudness (its 95th-percentile frame RMS = `p95`), end to end. */
async function noiseBed(cat: string, p95: number) {
	const parts: Float32Array[] = [];
	for (const f of byCat.get(cat)!) {
		const x = await load(`${work}/noise/${f}`);
		const q = pct(frameRms(x), 0.95);
		parts.push(q > 1e-5 ? scale(x, p95 / q) : x);
	}
	const all = new Float32Array(parts.reduce((a, b) => a + b.length, 0));
	let at = 0;
	for (const p of parts) all.set(p, at), (at += p.length);
	return all;
}

type Scenario = { name: string; kind: 'speech' | 'noise'; file?: string; noise?: string; snr?: number; gain?: number; level: number[]; voiced: number[]; p: number[]; label: number[] };
const scenarios: Scenario[] = [];
const t0 = performance.now();

// Speech: clean, quiet, and in noise.
const MIX: [string, number][] = [
	['keyboard_typing', 10], ['mouse_click', 10], ['vacuum_cleaner', 10], ['rain', 10], ['footsteps', 10], ['crying_baby', 10],
	['keyboard_typing', 0], ['vacuum_cleaner', 0], ['keyboard_typing', 20], ['vacuum_cleaner', 20],
];
const beds = new Map<string, Float32Array>();
for (const [c] of MIX) if (!beds.has(c)) beds.set(c, await noiseBed(c, 1));
for (const [fi, f] of speechFiles.entries()) {
	const raw = await load(`${work}/speech/${f}`);
	const g = TARGET_P95 / pct(frameRms(raw), 0.95);
	const clean = scale(raw, g);
	const lab = labels(clean);
	const speechRms = (() => {
		const r = frameRms(clean);
		let s = 0, n = 0;
		for (let k = 0; k < r.length; k++) if (lab[k]) (s += r[k]! ** 2), n++;
		return Math.sqrt(s / Math.max(1, n));
	})();
	const preLabel = new Array(PRE / HOP).fill(0);
	const variants: { name: string; noise?: string; snr?: number; gain: number }[] = [
		{ name: 'clean', gain: 1 },
		{ name: 'quiet(-8dB)', gain: 0.4 },
		...MIX.map(([c, snr]) => ({ name: `${c}@${snr}dB`, noise: c, snr, gain: 1 })),
	];
	for (const v of variants) {
		const x = new Float32Array(PRE + clean.length);
		x.set(hiss(x.length));
		for (let i = 0; i < clean.length; i++) x[PRE + i]! += clean[i]! * v.gain;
		if (v.noise) {
			const bed = beds.get(v.noise)!;
			const bedRms = Math.sqrt(bed.reduce((a, b) => a + b * b, 0) / bed.length);
			const ng = (speechRms / bedRms) * 10 ** (-v.snr! / 20);
			const off = (fi * 977_123) % bed.length;
			for (let i = 0; i < x.length; i++) x[i]! += bed[(off + i) % bed.length]! * ng;
		}
		const ft = features(x);
		scenarios.push({ name: `${f.replace('.f32', '')} ${v.name}`, kind: 'speech', file: f, noise: v.noise ?? 'none', snr: v.snr, gain: v.gain, ...ft, label: [...preLabel, ...lab].slice(0, ft.p.length) });
	}
	console.error(`${f} done ${((performance.now() - t0) / 1000).toFixed(0)} s`);
}

// Noise alone: as loud as the voice, and 10 dB under.
for (const cat of byCat.keys()) {
	for (const gain of [1, 0.316]) {
		const bed = await noiseBed(cat, TARGET_P95 * gain);
		const x = new Float32Array(PRE + bed.length);
		x.set(hiss(x.length));
		for (let i = 0; i < bed.length; i++) x[PRE + i]! += bed[i]!;
		const ft = features(x);
		scenarios.push({ name: `${cat} ${gain === 1 ? '0dB' : '-10dB'}`, kind: 'noise', noise: cat, gain, ...ft, label: new Array(ft.p.length).fill(0) });
	}
	console.error(`${cat} done ${((performance.now() - t0) / 1000).toFixed(0)} s`);
}

const round = (a: number[]) => a.map((v) => Math.round(v * 1e4) / 1e4);
await Bun.write(out, JSON.stringify(scenarios.map((s) => ({ ...s, level: round(s.level), voiced: round(s.voiced), p: round(s.p) }))));
console.error(`${scenarios.length} scenarios, ${scenarios.reduce((a, s) => a + s.p.length, 0)} frames`);
