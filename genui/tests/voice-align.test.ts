// Read-along without the DOM: sentences and units for en / zh / ja / mixed text, the
// language per sentence, syllables, the timing model, and fitting units onto audio
// (src/chat/align.ts) — against WAV clips generated here with known word onsets.
import { describe, expect, test } from 'bun:test';
import { alignUnits, readWords, timingsFromWords } from '../src/chat/align.ts';
import { estimateSeconds, languageFor, languagesIn, proportionalTimings, speechTimings, splitSentences, syllables, unitShapes, wordUnits } from '../src/chat/speech-text.ts';
import { encodeWav } from '../src/chat/voice.ts';
import { base64 } from '../src/chat/voice-base.ts';
import { peaksOf, wavPeaks } from '../src/chat-ui/items/voice.ts';
import { hitTest } from '../src/chat-ui/read-along.ts';

const pieces = (text: string, spans: { start: number; end: number }[]) => spans.map((s) => text.slice(s.start, s.end));

test('same-length recordings with identical quiet ends keep their own waveforms', () => {
	const clip = (at: number) => {
		const frames = new Float32Array(3200);
		frames[at] = 1;
		return { seconds: 0.2, url: 'blob:' + at, data: base64(encodeWav(frames, 16000)) };
	};
	const first = clip(400), second = clip(2400);
	expect(peaksOf(first)?.indexOf(1)).toBe(4);
	expect(peaksOf(second)?.indexOf(1)).toBe(24);
	expect(peaksOf(first)).toBe(peaksOf(first));
});

test('a truncated format chunk falls back to the decorative waveform', () => {
	const wav = encodeWav(new Float32Array(100), 16000);
	new DataView(wav.buffer).setUint32(16, wav.length - 28, true);
	wav.set(new TextEncoder().encode('fmt '), wav.length - 8);
	expect(wavPeaks(wav)).toBeNull();
});

describe('sentences and units', () => {
	test('a tap near the end of a rich paragraph checks each text node only once', () => {
		const nodes = Array.from({ length: 256 }, () => ({} as Text));
		let reads = 0;
		const pieces = nodes.map((node, i) => ({ at: i * 3, get node() { reads++; return node; } }));
		const run = { pieces, text: '今天。'.repeat(nodes.length) };
		const segments = nodes.map((_, index) => ({ run, start: index * 3, end: index * 3 + 3, seg: { text: '今天。', lang: 'zh-CN', index } }));
		const last = nodes.at(-1)!;
		expect(hitTest(segments, last, 1)).toEqual({ index: 255, unit: 0 });
		expect(reads).toBeLessThanOrEqual(nodes.length);
		expect(hitTest(segments, last, 0)).toEqual({ index: 255, unit: 0 });
		expect(hitTest(segments, last, 3)).toEqual({ index: 255, unit: -1 });
	});

	test('English: sentences, abbreviations, words', () => {
		const text = 'Hello there, Mr. Smith. It costs 3.5 dollars!  Is that right?';
		expect(pieces(text, splitSentences(text, 'en-US'))).toEqual(['Hello there, Mr. Smith.', 'It costs 3.5 dollars!', 'Is that right?']);
		expect(pieces('Don’t stop, well-known U.S. 2024', wordUnits('Don’t stop, well-known U.S. 2024', 'en'))).toEqual(['Don’t', 'stop', 'well', 'known', 'U.S', '2024']);
	});

	test('Chinese: sentence marks, words from the segmenter (characters count as syllables)', () => {
		const text = '你好，世界。今天我们学习中文的声调！你会说几种语言？';
		expect(pieces(text, splitSentences(text, 'zh-CN'))).toEqual(['你好，世界。', '今天我们学习中文的声调！', '你会说几种语言？']);
		const s = '今天我们学习中文的声调！';
		const units = wordUnits(s, 'zh-CN');
		expect(pieces(s, units).join('|')).toBe('今天|我们|学习|中文|的|声调');
		expect(unitShapes(s, units, 'zh-CN').map((u) => u.weight)).toEqual([2, 2, 2, 2, 1, 2]);
		expect(unitShapes(s, units, 'zh-CN').at(-1)!.pause).toBe(2);
	});

	test('Japanese: kana and kanji words; morae', () => {
		const text = '今日は良い天気ですね。散歩に行きましょう。';
		expect(pieces(text, splitSentences(text, 'ja-JP'))).toEqual(['今日は良い天気ですね。', '散歩に行きましょう。']);
		expect(pieces('今日は良い天気ですね。', wordUnits('今日は良い天気ですね。', 'ja'))).toEqual(['今日', 'は', '良い', '天気', 'です', 'ね']);
		expect(syllables('です', 'ja')).toBe(2);
		expect(syllables('しょう', 'ja')).toBe(2); // ょ joins the mora before
	});

	test('mixed lesson text: one sentence each, a language per sentence', () => {
		const text = '“Apple” 的意思是苹果。Repeat after me: I eat an apple every day. 很好！';
		const spans = splitSentences(text, 'zh-CN');
		expect(pieces(text, spans)).toEqual(['“Apple” 的意思是苹果。', 'Repeat after me: I eat an apple every day.', '很好！']);
		expect(pieces(text, spans).map((s) => languageFor(s, 'zh-CN'))).toEqual(['zh-CN', 'en-US', 'zh-CN']);
		// The page's language decides ambiguous Latin text; Chinese keeps the page's region.
		expect(languageFor('Guten Morgen, wie geht es dir?', 'de-DE')).toBe('de-DE');
		expect(languageFor('Good morning.', 'zh-TW')).toBe('en-US');
		expect(languageFor('早安，你好嗎？', 'zh-TW')).toBe('zh-TW');
		expect(languageFor('早上好', 'en-GB')).toBe('zh-CN');
		expect(languageFor('こんにちは、元気ですか？', 'en-US')).toBe('ja-JP');
		expect(languageFor('안녕하세요', 'en-US')).toBe('ko-KR');
		expect(languageFor('The word 苹果 means apple.', 'zh-CN')).toBe('en-US');
		expect(languageFor('我喜欢吃 apple pie 和蛋糕。', 'en-US')).toBe('zh-CN');
		expect(languageFor('42 + 7', 'en-GB')).toBe('en-GB');
		expect(languagesIn(['你好！今天学习英语。', 'Say: good morning. Then say: good night.'], 'zh-CN')).toEqual(['en-US', 'zh-CN']);
	});

	test('long sentences are cut at clauses so no utterance runs past Chrome’s ~15 s', () => {
		const long = 'When you practise every morning, and you listen carefully to the native speakers around you, and you repeat what they say, slowly at first and then faster, your pronunciation improves, your vocabulary grows, and your confidence follows.';
		const spans = splitSentences(long, 'en-US');
		expect(spans.length).toBeGreaterThan(1);
		for (const s of spans) expect(estimateSeconds(long.slice(s.start, s.end), 'en-US')).toBeLessThanOrEqual(9.5);
		expect(pieces(long, spans).join(' ')).toBe(long);
	});

	test('syllables by rule (English vowel groups, silent e; digits)', () => {
		expect(['make', 'table', 'beautiful', 'the', 'garden', 'wanted', 'planted', 'jumped', 'TV', 'sunflowers'].map((w) => syllables(w, 'en'))).toEqual([1, 2, 3, 1, 2, 2, 2, 1, 1, 3]);
		expect(syllables('2024', 'zh-CN')).toBe(4);
		expect(syllables('Straße', 'de')).toBe(2);
	});

	test('timing models: speech estimate grows with syllables and pauses; proportional fills the span in order', () => {
		const text = 'Hello, my friend. How are you?';
		const units = wordUnits(text, 'en');
		const t = speechTimings(text, units, 'en');
		expect(t.length).toBe(6);
		for (let i = 1; i < t.length; i++) expect(t[i]!.start).toBeGreaterThanOrEqual(t[i - 1]!.end);
		expect(t[1]!.start - t[0]!.end).toBeCloseTo(0.25, 5); // the comma
		const p = proportionalTimings(unitShapes(text, units, 'en'), 1, 3);
		expect(p[0]!.start).toBe(1);
		expect(p.at(-1)!.end).toBeCloseTo(3, 6);
		for (let i = 1; i < p.length; i++) expect(p[i]!.start).toBeGreaterThanOrEqual(p[i - 1]!.end - 1e-9);
	});
});

// ---- audio --------------------------------------------------------------------------------

const RATE = 16_000;
function rng(seed: number) {
	return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}
interface Syl {
	dur: number;
	gap: number;
	/** Amplitude between this syllable and the next (0: silence). */
	level: number;
}
/** A voiced-sounding burst per syllable (harmonics, attack and release), quiet gaps: → WAV bytes and true onsets. */
function clip(sylls: Syl[], o: { lead?: number; tail?: number; gain?: number; seed?: number } = {}) {
	const r = rng(o.seed ?? 1);
	const lead = o.lead ?? 0.25;
	const total = lead + (o.tail ?? 0.3) + sylls.reduce((t, s) => t + s.dur + s.gap, 0);
	const out = new Float32Array(Math.ceil(total * RATE));
	for (let i = 0; i < out.length; i++) out[i] = (r() * 2 - 1) * 0.0005;
	let t = lead;
	const onsets: number[] = [];
	for (const s of sylls) {
		onsets.push(t);
		const n0 = Math.round(t * RATE);
		const n = Math.round(s.dur * RATE);
		const f0 = 110 + r() * 80;
		for (let i = 0; i < n; i++) {
			const x = i / RATE;
			const env = Math.min(1, x / 0.02) * Math.min(1, (s.dur - x) / 0.04);
			let v = 0;
			for (let k = 1; k <= 5; k++) v += Math.sin(2 * Math.PI * f0 * k * x) / k;
			out[n0 + i]! += 0.3 * (o.gain ?? 1) * env * v;
		}
		const g0 = n0 + n;
		for (let i = 0; i < Math.round(s.gap * RATE); i++) out[g0 + i]! += s.level * 0.3 * (o.gain ?? 1) * Math.sin((2 * Math.PI * 150 * i) / RATE);
		t += s.dur + s.gap;
	}
	return { wav: encodeWav(out, RATE), onsets };
}
/** Reads the PCM back out of a WAV (as a decoder would). */
function samplesOf(wav: Uint8Array): Float32Array {
	const v = new DataView(wav.buffer, wav.byteOffset);
	const n = v.getUint32(40, true) / 2;
	const out = new Float32Array(n);
	for (let i = 0; i < n; i++) out[i] = v.getInt16(44 + i * 2, true) / 0x8000;
	return out;
}
/** Builds a clip for `text`: each unit gets as many bursts as its weight; returns the error of each unit start. */
function fit(text: string, lang: string, make: (weight: number, unit: number, pause: number, r: () => number) => Syl[], o: { gain?: number; seed?: number; truth?: (w: number, u: number) => number } = {}) {
	const units = wordUnits(text, lang);
	const shapes = unitShapes(text, units, lang);
	const r = rng(o.seed ?? 7);
	const sylls: Syl[] = [];
	const first: number[] = [];
	shapes.forEach((u, i) => {
		first.push(sylls.length);
		sylls.push(...make(o.truth ? o.truth(Math.round(u.weight), i) : Math.round(u.weight), i, u.pause, r));
	});
	const { wav, onsets } = clip(sylls, { gain: o.gain, seed: o.seed });
	const result = alignUnits(samplesOf(wav), RATE, shapes);
	const errors = result.timings.map((t, i) => Math.abs(t.start - onsets[first[i]!]!));
	return { result, errors, mean: errors.reduce((a, b) => a + b, 0) / errors.length, max: Math.max(...errors), units };
}
const pauseGap = (pause: number, inner: number) => (pause === 2 ? 0.42 : pause === 1 ? 0.28 : inner);
const ZH = '我们今天学习中文的声调，声调很有意思。你会说几种语言？';
const EN = 'My little sister wanted a beautiful garden, so we planted tomatoes and sunflowers. Everyone was happy.';
const stats: string[] = [];

describe('fitting units to a clip', () => {
	test('Chinese-like: equal syllables, short gaps, pauses at punctuation → within 30 ms', () => {
		const r = fit(ZH, 'zh-CN', (w, _u, pause) => Array.from({ length: w }, (_, k) => ({ dur: 0.2, gap: k === w - 1 ? pauseGap(pause, 0.04) : 0.04, level: 0.02 })));
		stats.push(`zh equal: mean ${(r.mean * 1000).toFixed(1)} ms, max ${(r.max * 1000).toFixed(1)} ms over ${r.units.length} units`);
		expect(r.result.method).toBe('audio');
		expect(r.mean).toBeLessThan(0.03);
		expect(r.max).toBeLessThan(0.06);
	});

	test('Chinese-like with varied syllable lengths and gaps → within 40 ms', () => {
		const r = fit(ZH, 'zh-CN', (w, _u, pause, rnd) => Array.from({ length: w }, (_, k) => ({ dur: 0.15 + rnd() * 0.12, gap: k === w - 1 ? pauseGap(pause, 0.02 + rnd() * 0.04) : 0.02 + rnd() * 0.04, level: 0.03 })));
		stats.push(`zh varied: mean ${(r.mean * 1000).toFixed(1)} ms, max ${(r.max * 1000).toFixed(1)} ms`);
		expect(r.mean).toBeLessThan(0.03);
		expect(r.max).toBeLessThan(0.08);
	});

	test('English-like: words of 1–3 syllables, dips not silences between them → within 60 ms', () => {
		const r = fit(EN, 'en-US', (w, _u, pause, rnd) => Array.from({ length: w }, (_, k) => ({ dur: 0.12 + rnd() * 0.1, gap: k === w - 1 ? pauseGap(pause, 0.035) : 0.03, level: k === w - 1 ? 0.04 : 0.12 })));
		stats.push(`en dips: mean ${(r.mean * 1000).toFixed(1)} ms, max ${(r.max * 1000).toFixed(1)} ms over ${r.units.length} units`);
		expect(r.mean).toBeLessThan(0.04);
		expect(r.max).toBeLessThan(0.1);
	});

	test('English-like, connected speech (shallow dips) and a voice that speeds up → still close', () => {
		const a = fit(EN, 'en-US', (w, _u, pause, rnd) => Array.from({ length: w }, (_, k) => ({ dur: 0.12 + rnd() * 0.1, gap: k === w - 1 ? pauseGap(pause, 0.02) : 0.02, level: 0.2 })));
		const b = fit(EN, 'en-US', (w, u, pause) => Array.from({ length: w }, (_, k) => ({ dur: u < 6 ? 0.25 : 0.12, gap: k === w - 1 ? pauseGap(pause, 0.03) : 0.03, level: 0.08 })));
		stats.push(`en connected: mean ${(a.mean * 1000).toFixed(1)} ms, max ${(a.max * 1000).toFixed(1)} ms; en speeding up: mean ${(b.mean * 1000).toFixed(1)} ms, max ${(b.max * 1000).toFixed(1)} ms`);
		expect(a.mean).toBeLessThan(0.05);
		expect(b.mean).toBeLessThan(0.05);
		expect(b.max).toBeLessThan(0.12);
	});

	test('syllable counts that are off by one for some words: errors stay about one syllable', () => {
		const r = fit(EN, 'en-US', (w, _u, pause, rnd) => Array.from({ length: w }, (_, k) => ({ dur: 0.12 + rnd() * 0.1, gap: k === w - 1 ? pauseGap(pause, 0.035) : 0.03, level: k === w - 1 ? 0.04 : 0.12 })), { truth: (w, u) => Math.max(1, w + (u % 4 === 1 ? 1 : u % 4 === 3 ? -1 : 0)) });
		stats.push(`en miscounted: mean ${(r.mean * 1000).toFixed(1)} ms, max ${(r.max * 1000).toFixed(1)} ms`);
		expect(r.mean).toBeLessThan(0.1);
		expect(r.max).toBeLessThan(0.3);
	});

	test('clipping (gain ×20, hard-limited) does not break it', () => {
		const r = fit(ZH, 'zh-CN', (w, _u, pause) => Array.from({ length: w }, (_, k) => ({ dur: 0.2, gap: k === w - 1 ? pauseGap(pause, 0.05) : 0.05, level: 0.002 })), { gain: 20 });
		stats.push(`zh clipped: mean ${(r.mean * 1000).toFixed(1)} ms, max ${(r.max * 1000).toFixed(1)} ms`);
		expect(r.result.method).toBe('audio');
		expect(r.mean).toBeLessThan(0.04);
	});

	test('degenerate clips: silence and a clip too short for the text are spread by weight, in order, inside the clip', () => {
		const text = '我们今天学习中文的声调，声调很有意思。';
		const shapes = unitShapes(text, wordUnits(text, 'zh-CN'), 'zh-CN');
		const silent = alignUnits(new Float32Array(RATE * 2), RATE, shapes);
		expect(silent.method).toBe('proportional');
		expect(silent.timings[0]!.start).toBe(0);
		expect(silent.timings.at(-1)!.end).toBeCloseTo(2, 5);
		const { wav } = clip([{ dur: 0.15, gap: 0, level: 0 }], { lead: 0.05, tail: 0.05 });
		const short = alignUnits(samplesOf(wav), RATE, shapes);
		expect(short.method).toBe('proportional');
		expect(short.timings.length).toBe(shapes.length);
		for (let i = 1; i < short.timings.length; i++) expect(short.timings[i]!.start).toBeGreaterThanOrEqual(short.timings[i - 1]!.start);
		expect(short.timings.at(-1)!.end).toBeLessThanOrEqual(0.25 + 1e-6);
		expect(alignUnits(new Float32Array(10), RATE, shapes).method).toBe('proportional');
		expect(alignUnits(new Float32Array(RATE), RATE, []).timings).toEqual([]);
	});

	test('a 6-second sentence fits in well under a frame budget', () => {
		const shapes = unitShapes(EN + ' ' + EN, wordUnits(EN + ' ' + EN, 'en'), 'en');
		const { wav } = clip(
			shapes.flatMap((u) => Array.from({ length: Math.round(u.weight) }, () => ({ dur: 0.14, gap: 0.03, level: 0.05 }))),
			{ seed: 3 },
		);
		const samples = samplesOf(wav);
		alignUnits(samples, RATE, shapes);
		const t0 = performance.now();
		alignUnits(samples, RATE, shapes);
		const ms = performance.now() - t0;
		stats.push(`${(samples.length / RATE).toFixed(1)} s clip, ${shapes.length} units: ${ms.toFixed(1)} ms`);
		expect(ms).toBeLessThan(150);
		console.log(`alignment on synthetic clips:\n  ${stats.join('\n  ')}`);
	});
});

describe('the engine’s own word timings', () => {
	test('words → unit timings by offset or in order; gaps interpolated; too few: null', () => {
		const text = 'I eat an apple every day.';
		const units = wordUnits(text, 'en');
		const words = [
			{ text: 'I', start: 0.1, end: 0.2 },
			{ text: 'eat', start: 0.25, end: 0.45 },
			{ text: 'an', start: 0.5, end: 0.58 },
			{ text: 'apple', start: 0.6, end: 0.95 },
			{ text: 'every', start: 1.0, end: 1.3, offset: 15 },
			{ text: 'day', start: 1.35, end: 1.6 },
		];
		expect(timingsFromWords(text, units, words)!.map((t) => t.start)).toEqual([0.1, 0.25, 0.5, 0.6, 1.0, 1.35]);
		const gappy = timingsFromWords(text, units, [words[0]!, words[1]!, words[3]!, words[5]!])!;
		expect(gappy[2]!.start).toBeGreaterThanOrEqual(0.45);
		expect(gappy[2]!.start).toBeLessThan(0.6);
		expect(timingsFromWords(text, units, [words[0]!])).toBeNull();
		// CJK: the engine may time single characters; a unit takes its first character.
		const zh = '我们学习中文';
		expect(timingsFromWords(zh, wordUnits(zh, 'zh'), [...zh].map((c, i) => ({ text: c, start: i * 0.2, end: i * 0.2 + 0.18 })))!.map((t) => +t.start.toFixed(2))).toEqual([0, 0.4, 0.8]);
	});

	test('readWords validates and bounds what the computer sends', () => {
		expect(readWords([{ text: 'a', start: 0, end: 0.1 }, { text: 'b', start: 0.1, end: 0.2, offset: 2 }])).toEqual([
			{ text: 'a', start: 0, end: 0.1 },
			{ text: 'b', start: 0.1, end: 0.2, offset: 2 },
		]);
		expect(readWords(undefined)).toBeNull();
		expect(readWords([])).toBeNull();
		expect(readWords([{ text: 'a', start: 1, end: 0.5 }])).toBeNull();
		expect(readWords([{ text: 'a', start: 1, end: 2 }, { text: 'b', start: 0.5, end: 0.6 }])).toBeNull();
		expect(readWords([{ text: 1, start: 0, end: 1 }])).toBeNull();
		expect(readWords(Array.from({ length: 5000 }, (_, i) => ({ text: 'w', start: i, end: i + 0.5 })))!.length).toBe(2000);
	});
});
