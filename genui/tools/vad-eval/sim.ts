// Stage 2: the voice controller's listening (#loop, #hear, #sendTalk: the gate, Turns, the trim and
// the long-pause cuts), beat by beat over the features, with the gate's settings swept. Per setting:
//   recall      labeled speech frames the gate passes
//   lost%       labeled speech frames not in what is sent (trimmed, cut out with a pause, never sent)
//   extra/merged  turns ended where the labels would not end one / not ended where they would
//                 (the labels run through the same controller: "the oracle")
//   leak/min    frames passed ≥ 320 ms from any labeled speech
//   onset       ms from a phrase's start (after ≥ 1 s without speech) to its first passed frame;
//               missed: none within 960 ms
//   falseSends  turns sent from the noise alone (48 min of it)
// Usage: bun tools/vad-eval/sim.ts <dir> [config names…]
//   CFGS='{"name":"a","on":0.5};{"name":"b","margin":2}' — these settings only (over the current ones)
//   SHOW='zh-1 clean' — that scenario's send times against the oracle's
import { MIN_SPEECH_MS, NOISE_MARGIN, PAUSE_KEPT_SECONDS, PAUSE_OVER_SECONDS, PREFIX_SECONDS, SILERO_MARGIN, SPEECH_OFF, SPEECH_ON, SUFFIX_SECONDS, SpeechGate, Turns, VOICE_IN, VOICING_MIN, patienceFor } from '../../src/chat/voice-base.ts';

type S = { name: string; kind: 'speech' | 'noise'; file?: string; noise?: string; snr?: number; gain?: number; level: number[]; voiced: number[]; p: number[]; label: number[] };
const all: S[] = await Bun.file(`${process.argv[2]}/features.json`).json();
const DT = 32;

/** mode: who decides a frame is a voice (Silero, `voicing`, both, either); margin: over the noise floor when Silero takes part, vmargin: when voicing alone decides. */
type Cfg = { name: string; mode: 'silero' | 'voicing' | 'both' | 'either'; on: number; off: number; margin: number; vmargin: number; vmin: number; minMs: number; pauseMs: number };
const BASE: Cfg = { name: 'now', mode: 'silero', on: SPEECH_ON, off: SPEECH_OFF, margin: SILERO_MARGIN, vmargin: NOISE_MARGIN, vmin: VOICING_MIN, minMs: MIN_SPEECH_MS, pauseMs: 1500 };

function makeGate(c: Cfg) {
	let floor = 0, last = 0, on = false;
	return (level: number, voiced: number, p: number, now: number) => {
		const dt = last ? Math.max(0, Math.min(100, now - last)) : 16;
		last = now;
		const tau = level < floor ? 300 : 4000;
		floor += (level - floor) * (1 - Math.exp(-dt / tau));
		on = p >= (on ? c.off : c.on);
		const v = voiced >= c.vmin;
		const voice = c.mode === 'silero' ? on : c.mode === 'voicing' ? v : c.mode === 'both' ? on && v : on || v;
		return voice && level > floor * (c.mode === 'voicing' ? c.vmargin : c.margin) ? level : 0;
	};
}

/** The controller (#loop/#hear/#sendTalk) while the person has the floor: what it sends. */
function run(s: S, c: Cfg, gated?: number[]) {
	const gate = makeGate(c);
	const g = gated ?? s.level.map((lv, k) => gate(lv, s.voiced[k]!, s.p[k]!, 1000 + k * DT));
	const sends: { at: number; from: number; to: number; cuts: [number, number][] }[] = [];
	let t0 = 0, turns!: Turns, speechMs = 0, last = 0, cuts: [number, number][] = [], from = 0, heardTurns = 0;
	const listen = (at: number) => {
		t0 = at;
		const pat = patienceFor(c.pauseMs);
		turns = new Turns(undefined, pat.endSilenceMs, pat);
		speechMs = 0, last = 0, cuts = [], from = 0;
	};
	const send = (at: number) => {
		if (speechMs >= c.minMs) sends.push({ at, from: t0 + from * 1000, to: t0 + Math.max(from + 0.5, last + SUFFIX_SECONDS) * 1000, cuts: cuts.map(([a, b]) => [t0 + a * 1000, t0 + b * 1000]) });
		listen(at);
	};
	listen(0);
	for (let k = 0; k < g.length; k++) {
		const at = 1000 + k * DT;
		const ms = at - 1000; // audio time of this beat
		const sec = (ms - t0) / 1000;
		if (g[k]! > VOICE_IN) {
			if (speechMs && sec - last > PAUSE_OVER_SECONDS) cuts.push([last + PAUSE_KEPT_SECONDS / 2, sec - PAUSE_KEPT_SECONDS / 2]);
			speechMs += k ? DT : 0;
			last = sec;
		}
		const before = turns.heard;
		const over = turns.feed(g[k]!, at);
		if (!before && turns.heard) {
			heardTurns++;
			from = Math.max(0, sec - (at - turns.startedAt) / 1000 - PREFIX_SECONDS);
		}
		if (over) send(ms);
	}
	if (turns.heard) send(g.length * DT);
	return { sends, g, heardTurns };
}

function kept(sends: ReturnType<typeof run>['sends'], ms: number) {
	return sends.some((x) => ms >= x.from && ms <= x.to && !x.cuts.some(([a, b]) => ms > a && ms < b));
}

function evaluate(c: Cfg, set: S[]) {
	const rows = new Map<string, { n: number; lab: number; hit: number; lost: number; extra: number; merged: number; leak: number; min: number; lat: number[]; sends: number; heard: number; onMs: number }>();
	for (const s of set) {
		const key = s.kind === 'speech' ? s.name.split(' ').slice(1).join(' ') : s.name.split(' ')[1]!;
		const r = rows.get(key) ?? { n: 0, lab: 0, hit: 0, lost: 0, extra: 0, merged: 0, leak: 0, min: 0, lat: [], sends: 0, heard: 0, onMs: 0 };
		rows.set(key, r);
		const res = run(s, c);
		r.n++;
		r.min += (s.p.length * DT) / 60000;
		if (s.kind === 'noise') {
			r.sends += res.sends.length;
			r.heard += res.heardTurns;
			r.onMs += res.g.filter((v) => v > VOICE_IN).length * DT;
			continue;
		}
		const oracle = run(s, c, s.label.map((l) => (l ? 0.3 : 0)));
		r.sends += res.sends.length;
		r.extra += Math.max(0, res.sends.length - oracle.sends.length);
		r.merged += Math.max(0, oracle.sends.length - res.sends.length);
		for (let k = 0; k < s.label.length; k++) {
			const on = res.g[k]! > VOICE_IN;
			if (s.label[k]) {
				r.lab++;
				if (on) r.hit++;
				if (!kept(res.sends, k * DT + DT / 2)) r.lost++;
			} else if (on) {
				let near = false;
				for (let j = Math.max(0, k - 10); j <= Math.min(s.label.length - 1, k + 10); j++) if (s.label[j]) near = true;
				if (!near) r.leak++;
			}
			// Onset: a labeled run of ≥ 300 ms after ≥ 1 s without speech.
			if (s.label[k] && (k < 31 || s.label.slice(k - 31, k).every((l) => !l)) && s.label.slice(k, k + 10).every(Boolean)) {
				let j = k;
				while (j < k + 30 && j < s.label.length && !(res.g[j]! > VOICE_IN)) j++;
				r.lat.push((j - k) * DT);
			}
		}
	}
	return rows;
}

const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]! : NaN);
const p90 = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.9)]! : NaN);

function report(c: Cfg, detail = true) {
	const sp = evaluate(c, all.filter((s) => s.kind === 'speech'));
	const nz = evaluate(c, all.filter((s) => s.kind === 'noise'));
	let lab = 0, hit = 0, lost = 0, extra = 0, merged = 0, files = 0, leak = 0, min = 0;
	const lat: number[] = [];
	if (detail) console.log(`\n== ${c.name}: ${JSON.stringify(c)}\nspeech variant           recall  lost%  extraSends mergedTurns leak/min  onset50/90ms (lat>=960 = missed)`);
	for (const [k, r] of sp) {
		lab += r.lab, hit += r.hit, lost += r.lost, extra += r.extra, merged += r.merged, files += r.n, leak += r.leak, min += r.min, lat.push(...r.lat);
		if (detail) console.log(`${k.padEnd(24)} ${((100 * r.hit) / r.lab).toFixed(1).padStart(6)} ${((100 * r.lost) / r.lab).toFixed(2).padStart(6)} ${String(r.extra).padStart(6)}/${r.n} ${String(r.merged).padStart(8)} ${(r.leak / r.min).toFixed(1).padStart(9)}   ${median(r.lat)}/${p90(r.lat)}`);
	}
	let fs = 0, fh = 0, nmin = 0;
	for (const [, r] of nz) (fs += r.sends), (fh += r.heard), (nmin += r.min);
	if (detail) {
		console.log(`noise alone: ${fs} false sends in ${nmin.toFixed(1)} min (${(fs / nmin).toFixed(2)}/min), heard ${fh}`);
	}
	const byCat = new Map<string, { s: number; h: number; on: number; m: number }>();
	for (const s of all.filter((x) => x.kind === 'noise')) {
		const res = run(s, c);
		const k = s.name;
		byCat.set(k, { s: res.sends.length, h: res.heardTurns, on: res.g.filter((v) => v > VOICE_IN).length * DT, m: (s.p.length * DT) / 60000 });
	}
	if (detail) {
		const worst = [...byCat].filter(([, v]) => v.s || v.h).sort((a, b) => b[1].s - a[1].s || b[1].h - a[1].h);
		console.log('  ' + worst.map(([k, v]) => `${k}: ${v.s} sends/${v.h} heard/${v.on}ms`).join('\n  '));
	}
	return { name: c.name, recall: (100 * hit) / lab, lost: (100 * lost) / lab, extra, merged, leak: leak / min, onset50: median(lat), onset90: p90(lat), missedOnsets: lat.filter((l) => l >= 960).length, falseSends: fs, falseHeard: fh, noiseMin: nmin };
}

// The real SpeechGate and this one agree (with Silero, and voicing alone).
for (const silero of [true, false]) {
	const s = all.find((x) => x.kind === 'speech' && x.noise === 'keyboard_typing')!;
	const real = new SpeechGate();
	const mine = makeGate(silero ? BASE : { ...BASE, mode: 'voicing' });
	for (let k = 0; k < s.p.length; k++) {
		const a = real.feed(s.level[k]!, s.voiced[k]!, 1000 + k * DT, silero ? s.p[k]! : NaN);
		const b = mine(s.level[k]!, s.voiced[k]!, s.p[k]!, 1000 + k * DT);
		if (Math.abs(a - b) > 1e-9) throw new Error(`gate mismatch at ${k}: ${a} ${b}`);
	}
}

const configs: Cfg[] = [
	BASE,
	{ ...BASE, name: 'voicing-only', mode: 'voicing' },
	{ ...BASE, name: 'both', mode: 'both' },
	{ ...BASE, name: 'either', mode: 'either' },
];
for (const on of [0.4, 0.5, 0.7, 0.8]) configs.push({ ...BASE, name: `on${on}`, on });
for (const off of [0.25, 0.5]) configs.push({ ...BASE, name: `off${off}`, off });
for (const margin of [1, 1.5, 2, 2.5]) configs.push({ ...BASE, name: `margin${margin}`, margin });
for (const minMs of [100, 300, 400]) configs.push({ ...BASE, name: `min${minMs}`, minMs });
for (const vmin of [0.5, 0.7]) configs.push({ ...BASE, name: `voicing${vmin}`, mode: 'voicing', vmin });

if (process.env.CFGS) {
	configs.length = 0;
	for (const spec of process.env.CFGS.split(';')) configs.push({ ...BASE, ...JSON.parse(spec) });
}
if (process.env.SHOW) {
	const s = all.find((x) => x.name === process.env.SHOW)!;
	const res = run(s, configs[0]!);
	const oracle = run(s, configs[0]!, s.label.map((l) => (l ? 0.3 : 0)));
	console.log('actual', res.sends.map((x) => `${x.at}[${Math.round(x.from)}-${Math.round(x.to)}]`).join(' '));
	console.log('oracle', oracle.sends.map((x) => `${x.at}[${Math.round(x.from)}-${Math.round(x.to)}]`).join(' '));
	process.exit(0);
}
const want = process.argv.slice(3);
const summary = [];
for (const c of configs) if (!want.length || want.includes(c.name)) summary.push(report(c, want.length > 0 || c === BASE));
console.log('\nconfig          recall  lost%  extra merged leak/min onset50/90 missed falseSends(/min) heard');
for (const r of summary) console.log(`${r.name.padEnd(14)} ${r.recall.toFixed(1).padStart(6)} ${r.lost.toFixed(2).padStart(6)} ${String(r.extra).padStart(5)} ${String(r.merged).padStart(6)} ${r.leak.toFixed(1).padStart(8)} ${String(r.onset50).padStart(5)}/${r.onset90} ${String(r.missedOnsets).padStart(6)} ${String(r.falseSends).padStart(5)} (${(r.falseSends / r.noiseMin).toFixed(2)}) ${r.falseHeard}`);
