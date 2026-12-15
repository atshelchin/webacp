// Text as it is read aloud, without the DOM: sentences, the words (units) a
// read-along highlights, their weight in syllables, the language of each
// sentence, and a timing model for voices that report no word boundaries.

/** [start, end) UTF-16 offsets into a text. */
export interface Span {
	start: number;
	end: number;
}

/** Seconds from the start of a clip / utterance. */
export interface Timing {
	start: number;
	end: number;
}

/** A unit as the aligner sees it: its weight (≈ syllables) and the pause that follows (0 none, 1 clause, 2 sentence). */
export interface UnitShape {
	weight: number;
	pause: number;
}

const SEGMENTER = typeof Intl !== 'undefined' && typeof (Intl as any).Segmenter === 'function';
const segmenters = new Map<string, Intl.Segmenter>();
function segmenter(lang: string | undefined, granularity: 'word' | 'sentence'): Intl.Segmenter | null {
	if (!SEGMENTER) return null;
	const key = `${lang ?? ''}|${granularity}`;
	let s = segmenters.get(key);
	if (!s) {
		try {
			s = new Intl.Segmenter(lang || undefined, { granularity });
		} catch {
			s = new Intl.Segmenter(undefined, { granularity });
		}
		segmenters.set(key, s);
	}
	return s;
}

const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯ᄀ-ᇿ]/;
const WORDY = /[\p{L}\p{N}]/u;
const ABBREVIATION = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|No|Fig|approx)\.\s*$/i;

/** Seconds of speech a segment may hold: Chrome's remote voices stop after ~15 s of one utterance. */
export const MAX_SEGMENT_SECONDS = 9;

/** The sentences of `text` (trimmed spans; pieces with no letter or digit are dropped; long ones split at clauses). */
export function splitSentences(text: string, lang?: string): Span[] {
	const raw: Span[] = [];
	const seg = segmenter(lang, 'sentence');
	if (seg) {
		for (const s of seg.segment(text)) raw.push({ start: s.index, end: s.index + s.segment.length });
	} else {
		const re = /[^。！？!?；;\n.]*(?:[。！？!?；;\n]+|\.(?=\s|$)|$)[」』"'”’）)]*\s*/g;
		for (const m of text.matchAll(re)) if (m[0]) raw.push({ start: m.index!, end: m.index! + m[0].length });
	}
	// "Mr. Smith": a break after an abbreviation is not a sentence end.
	const merged: Span[] = [];
	for (const s of raw) {
		const prev = merged.at(-1);
		if (prev && ABBREVIATION.test(text.slice(prev.start, prev.end))) prev.end = s.end;
		else merged.push({ ...s });
	}
	const out: Span[] = [];
	for (const s of merged) {
		const t = trim(text, s);
		if (t.end > t.start && WORDY.test(text.slice(t.start, t.end))) out.push(...splitLong(text, t, lang));
	}
	return out;
}

function trim(text: string, s: Span): Span {
	let { start, end } = s;
	while (start < end && /\s/.test(text[start]!)) start++;
	while (end > start && /\s/.test(text[end - 1]!)) end--;
	return { start, end };
}

/** A sentence longer than MAX_SEGMENT_SECONDS, cut at the clause marks (else spaces, else anywhere) nearest the middle. */
function splitLong(text: string, s: Span, lang?: string): Span[] {
	const piece = text.slice(s.start, s.end);
	if (estimateSeconds(piece, lang) <= MAX_SEGMENT_SECONDS || piece.length < 8) return [s];
	const mid = piece.length / 2;
	const best = (re: RegExp) => {
		let at = -1;
		for (const m of piece.matchAll(re)) {
			const end = m.index! + m[0].length;
			if (end <= 2 || end >= piece.length - 2) continue;
			if (at < 0 || Math.abs(end - mid) < Math.abs(at - mid)) at = end;
		}
		return at;
	};
	let cut = best(/[,，、;；:：—–]\s*/g);
	if (cut < 0) cut = best(/\s+/g);
	if (cut < 0) cut = Math.round(mid);
	const a = trim(text, { start: s.start, end: s.start + cut });
	const b = trim(text, { start: s.start + cut, end: s.end });
	return [...(a.end > a.start ? splitLong(text, a, lang) : []), ...(b.end > b.start ? splitLong(text, b, lang) : [])];
}

/** The highlight units of a sentence: words (Intl.Segmenter), CJK by segmenter word or, without it, by character. */
export function wordUnits(text: string, lang?: string): Span[] {
	const out: Span[] = [];
	const seg = segmenter(lang, 'word');
	if (seg) {
		for (const s of seg.segment(text)) if (s.isWordLike) out.push({ start: s.index, end: s.index + s.segment.length });
		if (out.length || !WORDY.test(text)) return out;
	}
	for (const m of text.matchAll(/[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]|[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}'’.-]*[\p{L}\p{N}\p{M}])?/gu)) {
		out.push({ start: m.index!, end: m.index! + m[0].length });
	}
	return out;
}

/** Syllables (Japanese: morae) in a word, by rule: vowel groups for Latin script, one per CJK character / kana / hangul block. */
export function syllables(word: string, lang = 'en'): number {
	let n = 0;
	let latin = '';
	const flush = () => {
		if (latin) n += latinSyllables(latin, lang);
		latin = '';
	};
	for (const ch of word) {
		if (/[ぁぃぅぇぉゃゅょゎァィゥェォャュョヮー]/.test(ch)) {
			flush();
			continue; // small kana and the long mark lengthen the mora before
		}
		if (/[぀-ヿ]/.test(ch)) (flush(), (n += 1));
		else if (/[㐀-䶿一-鿿豈-﫿]/.test(ch)) (flush(), (n += lang.startsWith('ja') ? 1.6 : 1));
		else if (/[가-힯]/.test(ch)) (flush(), (n += 1));
		else if (/\p{N}/u.test(ch)) (flush(), (n += lang.startsWith('zh') ? 1 : 1.3));
		else latin += ch;
	}
	flush();
	return Math.max(n, 1);
}

function latinSyllables(word: string, lang: string): number {
	const w = word.toLowerCase().replace(/[^\p{L}]/gu, '');
	if (!w) return 0;
	const groups = w.match(/[aeiouyàáâãäåæèéêëìíîïòóôõöøùúûüýÿœ]+/g)?.length ?? 0;
	let n = groups;
	if (lang.startsWith('en')) {
		// A silent final "e" ("make"), but not "-le" ("table") or a lone vowel ("the").
		if (/[^aeiouy]e$/.test(w) && !/[^aeiouy]le$/.test(w) && groups > 1) n--;
		if (/[^aeiouy]ed$/.test(w) && !/[td]ed$/.test(w) && groups > 1) n--;
		if (/^[^aeiouy]*$/.test(w)) n = Math.max(1, Math.ceil(w.length / 2)); // "HTML", "TV"
	} else if (lang.startsWith('fr')) {
		if (/[^aeiouy]es?$/.test(w) && groups > 1) n--;
	}
	return Math.max(1, n);
}

/** The weight of each unit and the pause after it (from the punctuation up to the next unit). */
export function unitShapes(text: string, units: readonly Span[], lang = 'en'): UnitShape[] {
	return units.map((u, i) => {
		const gap = text.slice(u.end, units[i + 1]?.start ?? text.length);
		const pause = /[.!?。！？…]/.test(gap) ? 2 : /[,，、;；:：—–()（）]/.test(gap) ? 1 : 0;
		return { weight: syllables(text.slice(u.start, u.end), lang), pause };
	});
}

/** Seconds per syllable at 1× (typical synthetic voices), and pause lengths. */
function pace(lang = 'en') {
	const l = lang.toLowerCase();
	if (l.startsWith('ja')) return { syllable: 0.125, clause: 0.25, sentence: 0.35 };
	if (l.startsWith('zh') || l.startsWith('yue') || l.startsWith('cmn')) return { syllable: 0.22, clause: 0.22, sentence: 0.35 };
	if (l.startsWith('ko')) return { syllable: 0.16, clause: 0.25, sentence: 0.35 };
	return { syllable: 0.235, clause: 0.25, sentence: 0.4 };
}

/** Rough seconds to say `text` at 1×. */
export function estimateSeconds(text: string, lang?: string): number {
	const units = wordUnits(text, lang);
	const p = pace(lang);
	return unitShapes(text, units, lang).reduce((t, u) => t + u.weight * p.syllable + (u.pause === 2 ? p.sentence : u.pause === 1 ? p.clause : 0), 0);
}

/** Timings at 1× for a voice that reports no boundaries (a remote voice): syllables × pace, pauses at punctuation. */
export function speechTimings(text: string, units: readonly Span[], lang?: string): Timing[] {
	const p = pace(lang);
	let t = 0;
	return unitShapes(text, units, lang).map((u) => {
		const start = t;
		const end = start + u.weight * p.syllable;
		t = end + (u.pause === 2 ? p.sentence : u.pause === 1 ? p.clause : 0);
		return { start, end };
	});
}

/** Spreads `shapes` over [from, to] by weight, with room for the pauses (when the audio cannot be read). */
export function proportionalTimings(shapes: readonly UnitShape[], from: number, to: number): Timing[] {
	const slot = (u: UnitShape) => (u.pause === 2 ? 1.4 : u.pause === 1 ? 0.9 : 0);
	const total = shapes.reduce((s, u, i) => s + u.weight + (i < shapes.length - 1 ? slot(u) : 0), 0) || 1;
	const scale = Math.max(0, to - from) / total;
	let t = from;
	return shapes.map((u, i) => {
		const start = t;
		const end = start + u.weight * scale;
		t = end + (i < shapes.length - 1 ? slot(u) * scale : 0);
		return { start, end };
	});
}

// ---- languages --------------------------------------------------------------------------

const NON_LATIN = new Set(['zh', 'ja', 'ko', 'ru', 'uk', 'bg', 'sr', 'el', 'ar', 'he', 'fa', 'hi', 'th', 'bn', 'ta', 'te', 'kn', 'ml', 'yue', 'cmn']);

/**
 * The language to speak one sentence in. Counted by what it would sound like: a
 * CJK character ≈ one syllable, three Latin letters ≈ one. Han text keeps the
 * default's region when the default is Chinese (zh-TW, zh-HK); Latin text takes the
 * default when that is written in Latin script, else English.
 */
export function languageFor(text: string, fallback: string): string {
	const kana = (text.match(/[぀-ヿ]/g) ?? []).length;
	const hangul = (text.match(/[가-힯]/g) ?? []).length;
	const han = (text.match(/[㐀-䶿一-鿿豈-﫿]/g) ?? []).length;
	const cyrillic = (text.match(/[Ѐ-ӿ]/g) ?? []).length / 3;
	const latin = (text.match(/[a-zà-ÿ]/gi) ?? []).length / 3;
	const base = fallback.toLowerCase().split(/[-_]/)[0]!;
	const cjk = kana + hangul + han;
	if (cjk === 0 && latin === 0 && cyrillic === 0) return fallback;
	if (cjk >= Math.max(latin, cyrillic)) {
		if (kana && kana + han >= hangul) return base === 'ja' ? fallback : 'ja-JP';
		if (hangul > han) return base === 'ko' ? fallback : 'ko-KR';
		return base === 'zh' || base === 'yue' || base === 'cmn' ? fallback : 'zh-CN';
	}
	if (cyrillic > latin) return ['ru', 'uk', 'bg', 'sr'].includes(base) ? fallback : 'ru-RU';
	return NON_LATIN.has(base) ? 'en-US' : fallback;
}

/** The languages a set of texts is read in (by sentence), most used first. */
export function languagesIn(texts: readonly string[], fallback: string, max = 6): string[] {
	const count = new Map<string, number>();
	for (const text of texts) {
		for (const s of splitSentences(text.slice(0, 4000))) {
			const piece = text.slice(s.start, s.end);
			const lang = languageFor(piece, fallback);
			count.set(lang, (count.get(lang) ?? 0) + piece.length);
		}
	}
	return [...count.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, max)
		.map(([l]) => l);
}

export const hasCjk = (text: string) => CJK.test(text);
