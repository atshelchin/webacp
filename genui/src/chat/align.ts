// Word timings for a spoken clip that came without any: read the clip's energy
// envelope (10 ms frames), find where speech starts and ends, its pauses and the
// dips between syllables, and fit the sentence's units (weighted by syllables, with
// the pauses punctuation predicts) onto them by dynamic programming. Clips are one
// sentence each, so an error never carries into the next sentence. When the
// envelope is unusable (silence, a clip too short for the text) the units are spread
// over the clip by weight.
import { type Timing, type UnitShape, proportionalTimings, type Span } from './speech-text.ts';

export interface Alignment {
	timings: Timing[];
	/** audio: fitted to the envelope; proportional: spread by weight. */
	method: 'audio' | 'proportional';
	/** Where speech starts and ends in the clip (seconds). */
	speech: [number, number];
}

const HOP_S = 0.01;
/** Silence at least this long inside speech is a pause. */
const PAUSE_S = 0.14;

/** Fits `shapes` onto the clip `samples` (mono, at `rate`). */
export function alignUnits(samples: Float32Array, rate: number, shapes: readonly UnitShape[]): Alignment {
	const duration = samples.length / rate;
	const spread = (from = 0, to = duration): Alignment => ({ timings: proportionalTimings(shapes, from, to), method: 'proportional', speech: [from, to] });
	if (!shapes.length) return spread();
	const hop = Math.max(1, Math.round(rate * HOP_S));
	const win = hop * 2;
	const frames = samples.length >= win ? Math.floor((samples.length - win) / hop) + 1 : 0;
	if (frames < 4) return spread();
	const db = new Float32Array(frames);
	let peak = -Infinity;
	for (let f = 0; f < frames; f++) {
		let sum = 0;
		for (let i = f * hop, end = i + win; i < end; i++) {
			const v = samples[i]!;
			sum += v * v;
		}
		const v = 10 * Math.log10(sum / win + 1e-12);
		db[f] = v;
		if (v > peak) peak = v;
	}
	if (!(peak > -60)) return spread();
	const sorted = Float32Array.from(db).sort();
	const floor = sorted[Math.floor(frames * 0.1)]!;
	const threshold = Math.max(floor + 10, peak - 40);
	let a = -1;
	let b = -1;
	for (let f = 0; f < frames; f++) {
		if (db[f]! > threshold) {
			if (a < 0) a = f;
			b = f + 1;
		}
	}
	if (a < 0) return spread();
	const time = (f: number) => (f * hop + hop / 2) / rate;
	const speechFrom = time(a);
	const speechTo = Math.min(duration, time(b) + hop / rate);

	// Pauses: runs of quiet frames inside speech.
	const minPause = Math.round(PAUSE_S / HOP_S);
	const pauses: [number, number][] = [];
	for (let f = a; f < b; ) {
		if (db[f]! > threshold) {
			f++;
			continue;
		}
		let g = f;
		while (g < b && db[g]! <= threshold) g++;
		if (g - f >= minPause) pauses.push([f, g]);
		f = g;
	}
	const quiet = new Uint8Array(frames + 1);
	for (const [s, e] of pauses) quiet.fill(1, s, e);
	// cumulative pause frames, and pause ends, for O(1) range queries
	const cumQuiet = new Float64Array(frames + 2);
	for (let f = 0; f <= frames; f++) cumQuiet[f + 1] = cumQuiet[f]! + (quiet[f] ?? 0);
	const pauseEnds = new Set(pauses.map(([, e]) => e));
	const cumEnds = new Float64Array(frames + 2);
	for (let f = 0; f <= frames; f++) cumEnds[f + 1] = cumEnds[f]! + (pauseEnds.has(f) ? 1 : 0);

	// A 30 ms smoothed envelope; its dips are where syllables (and so words) meet.
	const smooth = new Float32Array(frames);
	for (let f = 0; f < frames; f++) {
		let s = 0;
		let n = 0;
		for (let k = Math.max(0, f - 1); k <= Math.min(frames - 1, f + 1); k++) (s += Math.max(db[k]!, floor)), n++;
		smooth[f] = s / n;
	}
	const score = new Map<number, number>();
	const add = (f: number, s: number) => {
		if (f < a || f >= b || quiet[f]) return;
		score.set(f, Math.max(score.get(f) ?? 0, s));
	};
	add(a, 1);
	for (const [, e] of pauses) add(e, 1);
	const reach = 20;
	for (let f = Math.max(a + 1, 1); f < b - 1; f++) {
		const e = smooth[f]!;
		if (!(e <= smooth[f - 1]! && e < smooth[f + 1]!)) continue;
		let left = e;
		let right = e;
		for (let k = Math.max(a, f - reach); k < f; k++) left = Math.max(left, smooth[k]!);
		for (let k = f + 1; k <= Math.min(b - 1, f + reach); k++) right = Math.max(right, smooth[k]!);
		const depth = Math.min(left, right) - e;
		if (depth < 3) continue;
		// The unit starts where the energy rises out of the dip, not at its bottom.
		let g = f;
		const rise = e + (right - e) * 0.35;
		while (g < b - 1 && smooth[g]! < rise) g++;
		add(g, Math.min(1, depth / 36));
	}
	// A coarse grid, so a unit can start where no dip shows (connected speech).
	for (let f = a; f < b; f += 3) add(f, 0);
	const cand = [...score.keys()].sort((x, y) => x - y);
	// Fitted syllable by syllable: every dip between syllables is then accounted for, inside a word too.
	const slots: UnitShape[] = [];
	const firstSlot: number[] = [];
	for (const u of shapes) {
		const k = Math.max(1, Math.round(u.weight));
		firstSlot.push(slots.length);
		for (let j = 0; j < k; j++) slots.push({ weight: 1, pause: j === k - 1 ? u.pause : 0 });
	}
	const n = slots.length;
	if (cand.length < n || b - a < n * 3) return spread(speechFrom, speechTo);
	const m = cand.length;
	const s = cand.map((f) => score.get(f)!);
	const isPauseEnd = cand.map((f) => pauseEnds.has(f));
	const voiced = b - a - (cumQuiet[b]! - cumQuiet[a]!);
	const expected = slots.map(() => Math.max(3, voiced / n));
	// Skipping a clear dip (leaving it inside a syllable) costs its strength.
	const cumS = new Float64Array(m + 1);
	for (let j = 0; j < m; j++) cumS[j + 1] = cumS[j]! + s[j]!;
	const quietIn = (from: number, to: number) => cumQuiet[to]! - cumQuiet[from]!;
	// pauses that end strictly inside (from, to): the unit would contain a pause
	const endsIn = (from: number, to: number) => (to - 1 > from ? cumEnds[to]! - cumEnds[from + 1]! : 0);
	const ALPHA = 1;
	const BETA = 1;
	const GAMMA = 0.6;
	const fit = (expected: readonly number[]): number[] | null => {
		const step = (u: number, from: number, to: number) => {
			const v = to - from - quietIn(from, to);
			if (v < 1) return Infinity;
			const r = Math.log(v / expected[u]!);
			return ALPHA * r * r + 1.5 * endsIn(from, to);
		};
		let prev = new Float64Array(m).fill(Infinity);
		prev[0] = 0;
		const back: Int32Array[] = [];
		for (let u = 1; u < n; u++) {
			const cur = new Float64Array(m).fill(Infinity);
			const from = new Int32Array(m).fill(-1);
			const limit = expected[u - 1]! * 5 + 40;
			const p0 = slots[u - 1]!.pause;
			for (let q = u; q < m; q++) {
				const cq = cand[q]!;
				const punct = isPauseEnd[q] ? (p0 > 0 ? -0.5 : 0.4) : p0 === 2 ? 0.8 : p0 === 1 ? 0.3 : 0;
				const local = punct - BETA * s[q]!;
				let best = Infinity;
				let arg = -1;
				for (let p = q - 1; p >= u - 1; p--) {
					const cp = cand[p]!;
					if (cq - cp - quietIn(cp, cq) > limit) break;
					const base = prev[p]!;
					if (base === Infinity) continue;
					const c = base + step(u - 1, cp, cq) + GAMMA * (cumS[q]! - cumS[p + 1]!);
					if (c < best) {
						best = c;
						arg = p;
					}
				}
				if (arg >= 0) {
					cur[q] = best + local;
					from[q] = arg;
				}
			}
			back.push(from);
			prev = cur;
		}
		let end = -1;
		let bestEnd = Infinity;
		for (let p = n - 1; p < m; p++) {
			if (prev[p] === Infinity) continue;
			const c = prev[p]! + step(n - 1, cand[p]!, b);
			if (c < bestEnd) {
				bestEnd = c;
				end = p;
			}
		}
		if (end < 0) return null;
		const chosen = new Array<number>(n);
		chosen[n - 1] = end;
		for (let u = n - 1; u > 0; u--) chosen[u - 1] = back[u - 1]![chosen[u]!]!;
		return chosen.some((c) => c < 0) ? null : chosen.map((c) => cand[c]!);
	};
	// Pass one with one speaking rate for the whole clip; pass two with the local rate it
	// found (voices speed up and slow down within a sentence).
	const first = fit(expected);
	if (!first) return spread(speechFrom, speechTo);
	const ratio = first.map((f, u) => {
		const to = u + 1 < n ? first[u + 1]! : b;
		return Math.max(0.25, Math.min(4, (to - f - quietIn(f, to)) / expected[u]!));
	});
	const local = expected.map((e, u) => {
		const near = ratio.slice(Math.max(0, u - 3), u + 4).sort((x, y) => x - y);
		return e * near[Math.floor(near.length / 2)]!;
	});
	const syllableStarts = fit(local) ?? first;
	const starts = firstSlot.map((k) => syllableStarts[k]!);
	const timings = starts.map((f, u) => {
		let to = u + 1 < starts.length ? starts[u + 1]! : b;
		// The unit ends where a pause before the next one begins.
		const pause = pauses.find(([ps, pe]) => ps > f && pe <= to);
		if (pause) to = pause[0];
		return { start: u === 0 ? speechFrom : time(f), end: Math.min(duration, time(to)) };
	});
	return { timings, method: 'audio', speech: [speechFrom, speechTo] };
}

export interface WordTiming {
	text: string;
	start: number;
	end: number;
	/** UTF-16 offset of the word in the text that was spoken, when the engine knows it. */
	offset?: number;
}

/** Validated word timings from a speech result (`words: [{text, start, end, offset?}]`), at most 2000; null when absent or unusable. */
export function readWords(value: unknown, duration = Infinity): WordTiming[] | null {
	if (!Array.isArray(value) || !value.length) return null;
	const out: WordTiming[] = [];
	let last = 0;
	for (const w of value.slice(0, 2000)) {
		if (!w || typeof w !== 'object') return null;
		const { text, start, end, offset } = w as Record<string, unknown>;
		if (typeof text !== 'string' || typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)) return null;
		if (start < 0 || end < start || start + 1e-3 < last || start > duration + 1) return null;
		last = start;
		out.push({ text: text.slice(0, 200), start, end, ...(typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 ? { offset } : {}) });
	}
	return out;
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase();

/**
 * Unit timings from the engine's word timings: each word is placed in the text (by
 * its offset, else found in order), and a unit takes the start of the first word that
 * overlaps it. Units no word covers are interpolated. Null when fewer than half match.
 */
export function timingsFromWords(text: string, units: readonly Span[], words: readonly WordTiming[]): Timing[] | null {
	if (!units.length) return [];
	const lower = fold(text);
	const placed: { from: number; to: number; start: number; end: number }[] = [];
	let cursor = 0;
	for (const w of words) {
		const token = fold(w.text.trim());
		if (!token) continue;
		let at = w.offset !== undefined && lower.startsWith(token, w.offset) ? w.offset : lower.indexOf(token, cursor);
		if (at < 0) continue;
		placed.push({ from: at, to: at + token.length, start: w.start, end: w.end });
		cursor = at + token.length;
	}
	const out: (Timing | null)[] = units.map((u) => {
		const hit = placed.filter((p) => p.from < u.end && p.to > u.start);
		if (!hit.length) return null;
		return { start: Math.min(...hit.map((h) => h.start)), end: Math.max(...hit.map((h) => h.end)) };
	});
	const known = out.filter(Boolean).length;
	if (known < Math.ceil(units.length / 2)) return null;
	// Fill gaps between known neighbours.
	for (let i = 0; i < out.length; i++) {
		if (out[i]) continue;
		let j = i;
		while (j < out.length && !out[j]) j++;
		const from = i > 0 ? out[i - 1]!.end : (out[j]?.start ?? 0);
		const to = j < out.length ? out[j]!.start : from + 0.3 * (j - i);
		const step = (to - from) / (j - i);
		for (let k = i; k < j; k++) out[k] = { start: from + step * (k - i), end: from + step * (k - i + 1) };
		i = j - 1;
	}
	// Monotonic starts.
	for (let i = 1; i < out.length; i++) if (out[i]!.start < out[i - 1]!.start) out[i] = { start: out[i - 1]!.start, end: Math.max(out[i - 1]!.start, out[i]!.end) };
	return out as Timing[];
}

/** Decodes a clip to mono samples at 16 kHz (an offline context: no device, no autoplay policy). */
export async function decodeClip(bytes: Uint8Array, rate = 16_000): Promise<Float32Array | null> {
	if (typeof OfflineAudioContext === 'undefined') return null;
	try {
		const ctx = new OfflineAudioContext(1, 1, rate);
		const copy = bytes.slice().buffer as ArrayBuffer;
		const decoded = await ctx.decodeAudioData(copy);
		if (decoded.numberOfChannels === 1) return decoded.getChannelData(0);
		const out = new Float32Array(decoded.length);
		for (let c = 0; c < decoded.numberOfChannels; c++) {
			const ch = decoded.getChannelData(c);
			for (let i = 0; i < out.length; i++) out[i]! += ch[i]! / decoded.numberOfChannels;
		}
		return out;
	} catch {
		return null;
	}
}
