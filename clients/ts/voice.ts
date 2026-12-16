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
const GREETINGS = ['hello', 'okay', 'hey', 'hi', 'ok', 'yo', '请问', '你好', '嘿', '嗨', '喂'];

/**
 * If `text` begins with one of the comma-separated `wakeWord` aliases (after an optional
 * short greeting like `Hey` / `嘿` / `你好`), returns the trailing query (`""` if only
 * the wake word was spoken), otherwise `null`.
 */
export function matchWakeWord(text: string, wakeWord: string): string | null {
	const words = wakeWord
		.split(/[,|，/]/)
		.map((w) => w.replace(EDGE_RE, ''))
		.filter(Boolean)
		.sort((a, b) => b.length - a.length);
	if (!words.length) return null;
	let s = text.replace(EDGE_RE, '');
	if (!s) return null;
	const lower = s.toLowerCase();
	for (const g of GREETINGS) {
		if (!lower.startsWith(g)) continue;
		const rest = s.slice(g.length);
		const asciiWord = /^[a-z0-9]+$/i.test(g);
		if (!asciiWord || !rest || !/^[a-z0-9]/i.test(rest[0]!)) {
			const trimmed = rest.replace(EDGE_RE, '');
			if (trimmed) s = trimmed;
			break;
		}
	}
	const sLower = s.toLowerCase();
	for (const w of words) {
		const wLower = w.toLowerCase();
		if (!sLower.startsWith(wLower)) continue;
		const rest = s.slice(w.length);
		const endsAscii = /[a-z0-9]$/i.test(w);
		if (endsAscii && rest && /^[a-z0-9]/i.test(rest[0]!)) continue;
		return rest.replace(EDGE_RE, '');
	}
	return null;
}
