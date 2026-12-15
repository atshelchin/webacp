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
	/** Nothing said yet: the first piece may end at a comma, so the voice starts sooner. */
	#first = true;

	/** The new complete sentences in `full` (the whole reply so far). */
	take(full: string, final = false): string[] {
		let text = full.replace(/```[\s\S]*?```/g, (block) => ' '.repeat(block.length));
		const open = text.indexOf('```');
		if (open >= 0) text = text.slice(0, open);
		let end = text.length;
		if (!final) {
			// Up to the last sentence end (or line break) we have.
			const re = /[。！？!?；;\n]|[.:](?=\s)/g;
			let last = -1;
			for (const m of text.matchAll(re)) last = m.index! + m[0].length;
			end = last;
		}
		if (this.#first) {
			// The first clause, as soon as it is there.
			const comma = /[，,、：:](?=\s|[^\d])/g;
			comma.lastIndex = this.#taken;
			for (const m of text.matchAll(comma)) {
				const at = m.index! + m[0].length;
				if (m.index! < this.#taken || (end > this.#taken && at >= end)) break;
				const first = this.#clean(text.slice(this.#taken, at));
				if (first.length >= 8) {
					this.#taken = at;
					this.#first = false;
					return [first, ...this.take(full, final)];
				}
			}
		}
		if (end <= this.#taken) return [];
		const chunk = text.slice(this.#taken, end);
		this.#taken = end;
		this.#first = false;
		// Short pieces join the next one, so the voice does not stutter.
		const parts = chunk.split(/(?<=[。！？!?；;\n]|[.:](?=\s))/);
		const out: string[] = [];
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
		this.#first = true;
	}
}
