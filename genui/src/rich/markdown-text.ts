// The parts of markdown.ts web/ uses too: local files, lazy math detection and cutting
// a parse into top-level blocks for incremental rendering. web/ imports this file by
// relative path, and its checks run without genui's node_modules: so no package
// imports here, not even types.

export const WINDOWS_PATH = /^[A-Za-z]:[\\/]/;

/** An href that names a file on the person's computer rather than a web page: an
 * absolute POSIX path, a Windows path, `~/…`, `file://…`, or a relative path such as
 * `src/app.ts:12` (relative to the agent's working directory). */
export function isLocalPath(href: string): boolean {
	if (!href || href.startsWith('//') || href.startsWith('#') || href.startsWith('?')) return false;
	if (href.startsWith('/') || href.startsWith('~/') || WINDOWS_PATH.test(href) || /^file:\/\//i.test(href)) return true;
	return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href); // no scheme: relative path
}

/** Can texmath find a formula here? Used to decide whether to load KaTeX and which
 * blocks to redraw when it arrives. An inline formula can itself contain a dollar.
 * Try the first possible opener on each line: any close for a later opener works
 * for this one too. Retrying the whole suffix at every price would be quadratic. */
export function mayHaveMath(text: string): boolean {
	if (!text.includes('$') && !text.includes('\\')) return false;
	const open = /(?:^|[^\\\d])\$(?=\S)/g;
	const end = /\n|[^\s\\]\$(?!\d)/g;
	while (open.test(text)) {
		end.lastIndex = open.lastIndex;
		if (!end.test(text)) break;
		if (text[end.lastIndex - 1] === '$') return true;
		open.lastIndex = end.lastIndex - 1; // the newline may precede the next opener
	}
	return /\\\(|\\\[|\$\$[^$]*?[^\\]\$\$/.test(text);
}

// ---- Top-level blocks ------------------------------------------------------------

/** What parseBlocks reads of a markdown-it token. */
export interface BlockToken {
	nesting: number;
	level: number;
	map: [number, number] | null;
}

export interface ParsedBlock<T extends BlockToken = BlockToken> {
	/** The tokens of one top-level block (an open…close run, or a single token). */
	tokens: T[];
	/** Offsets in the full text: the block's first line start … its end (exclusive). */
	start: number;
	end: number;
	/** Offset of the newline ending the block's first line, -1 when that line is unterminated. */
	firstLineEnd: number;
	source: string;
}

/** Parses `src` (which starts at offset `base` of the whole text) and cuts the token
 * stream into top-level blocks with their source ranges. */
export function parseBlocks<T extends BlockToken>(md: { parse(src: string, env: object): T[] }, src: string, base: number, env: object): { blocks: ParsedBlock<T>[]; lines: string[] } {
	const tokens = md.parse(src, env);
	const lines = src.split('\n');
	const starts: number[] = new Array(lines.length + 1);
	starts[0] = 0;
	for (let i = 0; i < lines.length; i++) starts[i + 1] = starts[i] + lines[i].length + 1;
	const at = (line: number) => Math.min(starts[Math.min(line, lines.length)], src.length);
	const blocks: ParsedBlock<T>[] = [];
	for (let i = 0; i < tokens.length; ) {
		let j = i;
		if (tokens[i].nesting === 1) while (j + 1 < tokens.length && !(tokens[j].level === 0 && tokens[j].nesting === -1)) j++;
		const map = tokens[i].map ?? [0, lines.length];
		const start = at(map[0]);
		const end = at(map[1]);
		const nl = src.indexOf('\n', start);
		blocks.push({ tokens: tokens.slice(i, j + 1), start: base + start, end: base + end, firstLineEnd: nl < 0 ? -1 : base + nl, source: src.slice(start, end) });
		i = j + 1;
	}
	return { blocks, lines };
}

/** Index of the first block that must be parsed again when the text changed after
 * offset `unchanged`: a block is final once the first line of the block after it is
 * complete (newline included) and unchanged, since only that line could still have
 * continued it (lazy paragraph lines, setext underlines, list items…). */
export function reparseFrom(blocks: readonly Pick<ParsedBlock, 'firstLineEnd'>[], unchanged: number): number {
	let m = 0;
	for (let i = 1; i < blocks.length; i++) {
		const nl = blocks[i].firstLineEnd;
		if (nl >= 0 && nl < unchanged) m = i;
		else break;
	}
	return m;
}
