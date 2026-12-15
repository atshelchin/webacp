// The `identicon` library (src/algo/identicon.ts): its output must be the upstream
// package's. Reference = upstream's NodeJS build (CJS + dom-parser, as its README
// documents for Node), here live and as recorded hashes (tests/algo-vectors.ts, which
// the real-browser test checks against Chrome's DOMParser too).
import { describe, expect, test } from 'bun:test';
import { IDENTICON_VECTORS, normaliseIdenticon } from './algo-vectors.ts';

// Upstream's Node path: `global.DOMParser = require("dom-parser")` (what its CJS build does
// on first use; done up front so the ESM build we bundle finds it too).
(globalThis as any).DOMParser ??= require('dom-parser');
const upstream = require('@nimiq/identicons/dist/identicons.bundle.cjs.js');
const { identicon } = await import('../src/algo/identicon.ts');

const sha256 = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');

describe('identicon', () => {
	test(`${IDENTICON_VECTORS.length} inputs: identical to upstream, live and recorded`, async () => {
		expect(IDENTICON_VECTORS.length).toBeGreaterThanOrEqual(20);
		for (const [input, hash] of IDENTICON_VECTORS) {
			const ours = await identicon.svg(input);
			expect(normaliseIdenticon(ours), input).toBe(normaliseIdenticon(await upstream.default.svg(input)));
			expect(sha256(normaliseIdenticon(ours)), input).toBe(hash);
		}
	});

	test('deterministic: the clip-path id comes from the input, not Math.random()', async () => {
		const a = await identicon.svg('alice');
		expect(await identicon.svg('alice')).toBe(a);
		expect(a).toMatch(/hexagon-clip-\d+"/);
		expect((await identicon.svg('bob')).match(/hexagon-clip-\d+/)![0]).not.toBe(a.match(/hexagon-clip-\d+/)![0]);
	});

	test('params agree with the drawing and with upstream helpers', async () => {
		for (const [input] of IDENTICON_VECTORS.slice(0, 10)) {
			const p = identicon.params(input);
			expect(p.hash).toBe(upstream.makeHash(input));
			const svg = await identicon.svg(input);
			expect(svg).toContain(`<g color="${p.main.color}" fill="${p.accent.color}">`);
			expect(svg).toContain(`<rect fill="${p.background.color}"`);
			expect(p.background.name).toBe(upstream.getBackgroundColorName(input));
			for (const n of Object.values(p.parts)) expect(n >= 1 && n <= 21).toBe(true);
		}
	});

	test('dataUrl is the base64 of svg; bad input is refused', async () => {
		const url = await identicon.dataUrl('carol');
		expect(url.startsWith('data:image/svg+xml;base64,')).toBe(true);
		expect(atob(url.slice(26))).toBe(await identicon.svg('carol'));
		await expect(identicon.svg(42 as any)).rejects.toThrow(TypeError);
		await expect(identicon.svg('x'.repeat(1025))).rejects.toThrow(RangeError);
		expect(identicon.placeholder()).toContain('<svg');
	});
});
