// Nimiq identicons from the upstream package (@nimiq/identicons), used by both the
// `identicon` sandbox library and the `identicon` component (lazily). The input string
// is hashed exactly as given (upstream hashes UTF-16 code units through JS number →
// string formatting); normalise it first if several spellings should share an avatar.
import Identicons, { backgroundColors, colorNames, colors, hashToIndices, makeHash } from '@nimiq/identicons/dist/identicons.bundle.min.js';

const MAX_INPUT = 1024;

function text(input: unknown): string {
	if (typeof input !== 'string') throw new TypeError('identicon: input must be a string');
	if (input.length > MAX_INPUT) throw new RangeError(`identicon: input longer than ${MAX_INPUT} characters`);
	return input;
}

/** FNV-1a over UTF-16 code units, as a decimal string. */
function fnv(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
	return String(h >>> 0);
}

/** The identicon SVG markup. Upstream names its clip path with Math.random(); here the
 * id comes from the input, so the output is deterministic (and two different avatars
 * inlined in one page practically never share an id). */
async function svg(input: string): Promise<string> {
	const s = text(input);
	return (await Identicons.svg(s)).replace(/hexagon-clip-\d+/g, `hexagon-clip-${fnv(s)}`);
}

/** `data:image/svg+xml;base64,…` for an <img src> (inert: no scripts, isolated ids). */
async function dataUrl(input: string): Promise<string> {
	return `data:image/svg+xml;base64,${btoa(await svg(input))}`;
}

/** What the avatar is made of: colour indices/hex/names and the part numbers (1–21). */
function params(input: string) {
	const h = makeHash(text(input));
	const c = hashToIndices(h[0], h[2], h[11]);
	const part = (digits: string) => (Number(digits) % 21) + 1;
	return {
		hash: h,
		main: { index: c.main, color: colors[c.main], name: colorNames[c.main] },
		background: { index: c.background, color: backgroundColors[c.background], name: colorNames[c.background] },
		accent: { index: c.accent, color: colors[c.accent], name: colorNames[c.accent] },
		parts: { face: part(h[3] + h[4]), top: part(h[5] + h[6]), side: part(h[7] + h[8]), bottom: part(h[9] + h[10]) },
	};
}

/** The empty hexagon outline upstream shows while loading. */
function placeholder(color = '#bbb', strokeWidth = 1): string {
	return Identicons.placeholder(color, strokeWidth);
}

export const identicon = {
	svg,
	dataUrl,
	params,
	placeholder,
	makeHash,
	colors: [...colors],
	backgroundColors: [...backgroundColors],
	colorNames: [...colorNames],
};
