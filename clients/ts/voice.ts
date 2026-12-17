// Pure audio and speech helpers shared by the demo and GenUI.

/** Samples (−1…1, already at `rate`) → a mono 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, rate = 16_000): Uint8Array<ArrayBuffer> {
	const bytes = new ArrayBuffer(44 + samples.length * 2);
	const view = new DataView(bytes);
	const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
	text(0, 'RIFF');
	view.setUint32(4, 36 + samples.length * 2, true);
	text(8, 'WAVE');
	text(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, rate, true);
	view.setUint32(28, rate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	text(36, 'data');
	view.setUint32(40, samples.length * 2, true);
	for (let i = 0; i < samples.length; i++) {
		const s = Math.max(-1, Math.min(1, samples[i]!));
		view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
	}
	return new Uint8Array(bytes);
}

/** The language of a text by its script, as a BCP 47 tag for the browser. */
export function languageOf(text: string): string | undefined {
	const kana = (text.match(/[぀-ヿ]/g) ?? []).length;
	const hangul = (text.match(/[가-힯]/g) ?? []).length;
	const han = (text.match(/[一-鿿]/g) ?? []).length;
	const latinWords = (text.match(/[a-z]/gi) ?? []).length / 5;
	if (kana && kana + han > latinWords) return 'ja-JP';
	if (hangul && hangul > latinWords) return 'ko-KR';
	if (han && han > latinWords) return 'zh-CN';
	return undefined;
}

/** Markdown as it should sound: no code, no rich blocks, no symbols, links as their text. */
export function speechText(markdown: string, hideFigures: boolean): string {
	let text = markdown.replace(/```[\s\S]*?```/g, ' ');
	if (hideFigures) text = text.replace(/\{\{fig-\d+\}\}/g, ' ');
	return text
		.replace(/`([^`]*)`/g, '$1')
		.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
		.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
		.replace(/^\s*\|.*\|\s*$/gm, ' ')
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
		.replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, '$2')
		.replace(/\$\$?[^$]*\$\$?/g, ' ')
		.replace(/https?:\/\/\S+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Cuts a reply that is still streaming into sentences to speak, as soon as each
 * is complete. Code and rich blocks are skipped: an open fence holds everything
 * after it back until it closes.
 */
export class SentenceStream {
	readonly #clean: (text: string) => string;

	constructor(clean: (text: string) => string) {
		this.#clean = clean;
	}

	#taken = 0;

	/** One append-only reply. Reset before changing items. Boundaries are always
	 * outside fences, so only the unfinished suffix needs masking and scanning. */
	take(full: string, final = false): string[] {
		let text = full.slice(this.#taken);
		if (text.includes('```')) {
			text = text.replace(/```[\s\S]*?```/g, block => ' '.repeat(block.length));
			const open = text.indexOf('```');
			if (open >= 0) text = text.slice(0, open);
		}
		let end = final ? text.length : 0;
		if (!final) {
			const stop = /[。！？!?；;\n]|[.:](?=\s)/g;
			while (stop.test(text)) end = stop.lastIndex;
		}
		const out: string[] = [];
		let start = 0;
		if (!this.#taken) {
			// Start early at a substantial opening clause, excluding decimal numbers.
			for (const m of text.matchAll(/[，,、：:](?=\D)/g)) {
				const at = m.index! + 1;
				if (end && at >= end) break;
				const first = this.#clean(text.slice(0, at));
				if (first.length >= 8) {
					out.push(first);
					start = at;
					break;
				}
			}
		}
		this.#taken += Math.max(start, end);
		if (end <= start) return out;
		// Short pieces join the next one, so the voice does not stutter.
		const parts = text.slice(start, end).split(/(?<=[。！？!?；;\n]|[.:](?=\s))/);
		let carry = '';
		let spoken = '';
		for (const part of parts) {
			carry += part;
			spoken = this.#clean(carry);
			if (spoken.length >= 24) {
				out.push(spoken);
				carry = spoken = '';
			}
		}
		if (spoken) out.push(spoken);
		return out;
	}

	reset() {
		this.#taken = 0;
	}
}

const EDGE_RE = /^[\s.,!?。，！？:：;；"'“”‘’、]+|[\s.,!?。，！？:：;；"'“”‘’、]+$/g;
const GREETINGS = ['excuse me', 'hi there', 'hello', 'okay', 'hey', 'hi', 'ok', 'yo', '打扰一下', '请问', '你好', '那个', '嘿', '嗨', '喂', '嗯'];
const GENERIC_WAKE_PARTS = new Set(['code', 'cli', 'agent', 'assistant', 'bot', 'ai', 'app']);
const ZH_HOMOPHONE_MAP: Record<string, string> = {
	'晓': '小', '筱': '小', '肖': '小',
	'志': '智', '治': '智', '知': '智', '至': '智', '致': '智',
	'注': '助', '住': '助', '主': '助',
	'李': '理', '里': '理',
	'黑': '嘿',
	'喂': '维', '为': '维', '微': '维',
	'客': '克', '可': '克',
	'老': '劳',
	'得': '德',
	'爱': '艾',
	'力': '丽', '莉': '丽',
	'澳': '奥'
};

function charsWakeEq(a: string, b: string): boolean {
	if (a === b) return true;
	const al = a.toLowerCase();
	const bl = b.toLowerCase();
	if (al === bl) return true;
	return (ZH_HOMOPHONE_MAP[a] ?? al) === (ZH_HOMOPHONE_MAP[b] ?? bl);
}

function stripRelaxedWake(s: string, wake: string): string | null {
	const wchars = [...wake].filter((c) => c !== ' ' && c !== '-' && c !== '_');
	if (!wchars.length) return null;
	const schars = [...s];
	let si = 0;
	let wi = 0;
	while (wi < wchars.length) {
		if (si >= schars.length) return null;
		const sc = schars[si]!;
		if (wi > 0 && (sc === ' ' || sc === '-' || sc === '_')) {
			si++;
			continue;
		}
		if (!charsWakeEq(sc, wchars[wi]!)) return null;
		si++;
		wi++;
	}
	const rest = schars.slice(si).join('');
	const endsAscii = /[a-z0-9]$/i.test(wchars[wchars.length - 1]!);
	if (endsAscii && rest && /^[a-z0-9]/i.test(rest[0]!)) return null;
	return rest;
}

function editDistanceAtMost1(a: string, b: string): boolean {
	if (Math.abs(a.length - b.length) > 1) return false;
	let i = 0;
	let j = 0;
	let edits = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			i++;
			j++;
			continue;
		}
		edits++;
		if (edits > 1) return false;
		if (a.length > b.length) i++;
		else if (b.length > a.length) j++;
		else {
			i++;
			j++;
		}
	}
	if (i < a.length || j < b.length) edits++;
	return edits <= 1;
}

function stripFuzzyLatinWake(s: string, wake: string): string | null {
	if (!/^[a-z0-9 _-]+$/i.test(wake)) return null;
	const wCompact = wake.replace(/[^a-z0-9]/gi, '').toLowerCase();
	if (wCompact.length < 6) return null;
	const maxWords = wake.trim().split(/[\s_-]+/).length + 1;
	let wordsSeen = 0;
	let cand = '';
	let inWord = false;
	let lastEnd = 0;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i]!;
		if (/[a-z0-9]/i.test(ch)) {
			if (!inWord) {
				if (wordsSeen >= maxWords) break;
				wordsSeen++;
				inWord = true;
			}
			cand += ch.toLowerCase();
			lastEnd = i + 1;
		} else if (inWord && (ch === ' ' || ch === '-' || ch === '_')) {
			inWord = false;
			if (
				cand.length + 1 >= wCompact.length &&
				editDistanceAtMost1(cand, wCompact) &&
				!(cand.length === wCompact.length + 1 && cand.startsWith(wCompact))
			) {
				return s.slice(lastEnd);
			}
		} else {
			break;
		}
	}
	if (
		cand &&
		editDistanceAtMost1(cand, wCompact) &&
		!(cand.length === wCompact.length + 1 && cand.startsWith(wCompact)) &&
		!/^[a-z0-9]/i.test(s[lastEnd] ?? '')
	) {
		return s.slice(lastEnd);
	}
	return null;
}

/**
 * If `text` begins with one of the comma-separated `wakeWord` aliases (after optional
 * greetings like `Hey` / `嘿` / `你好`), returns the trailing query (`""` if only
 * the wake word was spoken), otherwise `null`.
 */
export function matchWakeWord(text: string, wakeWord: string): string | null {
	const words: string[] = [];
	const pushWord = (w: string) => {
		const clean = w.replace(EDGE_RE, '');
		if (clean && !words.some((x) => x.toLowerCase() === clean.toLowerCase())) words.push(clean);
	};
	for (const raw of wakeWord.split(/[,|，/]/)) {
		const clean = raw.replace(EDGE_RE, '');
		if (!clean) continue;
		pushWord(clean);
		const first = clean.split(/[\s-]+/)[0] ?? '';
		if (first && first.length < clean.length && [...first].length >= 4 && !GENERIC_WAKE_PARTS.has(first.toLowerCase())) {
			pushWord(first);
		}
	}
	words.sort((a, b) => b.length - a.length);
	if (!words.length) return null;
	let s = text.replace(EDGE_RE, '');
	if (!s) return null;
	for (let pass = 0; pass < 2; pass++) {
		const lower = s.toLowerCase();
		let stripped = false;
		for (const g of GREETINGS) {
			if (!lower.startsWith(g)) continue;
			const rest = s.slice(g.length);
			const asciiWord = /^[a-z0-9 ]+$/i.test(g);
			if (!asciiWord || !rest || !/^[a-z0-9]/i.test(rest[0]!)) {
				const trimmed = rest.replace(EDGE_RE, '');
				if (trimmed) {
					s = trimmed;
					stripped = true;
				}
				break;
			}
		}
		if (!stripped) break;
	}
	for (const w of words) {
		const rest = stripRelaxedWake(s, w);
		if (rest !== null) return rest.replace(EDGE_RE, '');
	}
	for (const w of words) {
		const rest = stripFuzzyLatinWake(s, w);
		if (rest !== null) return rest.replace(EDGE_RE, '');
	}
	return null;
}
