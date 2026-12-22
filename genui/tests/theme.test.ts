import { describe, expect, test } from 'bun:test';
import { contrast, deriveTokens } from '../src/styles/theme.ts';

const SCHEMES = ['light', 'dark'] as const;
const HEX = /^#[0-9a-f]{6}$/;

describe('contrast', () => {
	test('WCAG ratios', () => {
		expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
		expect(contrast('#ffffff', '#ffffff')).toBe(1);
		expect(contrast('#fff', '#000')).toBeCloseTo(21, 5);
		expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
		expect(contrast('#2563eb', '#ffffff')).toBe(contrast('#ffffff', '#2563eb'));
	});
	test('invalid colors give 1', () => {
		expect(contrast('red', '#ffffff')).toBe(1);
		expect(contrast('#12345', '#ffffff')).toBe(1);
	});
});

describe('deriveTokens', () => {
	test('every value is a #rrggbb color', () => {
		for (const s of SCHEMES) for (const v of Object.values(deriveTokens({ primaryColor: '#e11d48' }, s))) expect(v).toMatch(HEX);
	});

	test('valid brand colors are used as given when they already meet the targets', () => {
		expect(deriveTokens({ primaryColor: '#2563EB' }, 'light')['--color-primary']).toBe('#2563eb');
		expect(deriveTokens({ primaryColor: '#15f' }, 'light')['--color-primary']).toBe('#1155ff');
		expect(deriveTokens({ primaryColor: '#7c3aed', accentColor: '#0e7490' }, 'light')['--color-accent']).toBe('#0e7490');
	});

	test('invalid colors fall back to the default brand', () => {
		const def = deriveTokens({}, 'light');
		for (const bad of ['blue', 'rgb(0,0,255)', '#12', '#1234567', 'url(x)', '#ff0000;background:red', '', 42 as unknown as string, null as unknown as string]) {
			expect(deriveTokens({ primaryColor: bad }, 'light')['--color-primary']).toBe(def['--color-primary']);
			expect(deriveTokens({ primaryColor: bad, accentColor: bad }, 'dark')).toEqual(deriveTokens({}, 'dark'));
		}
	});

	test('awkward brand colors are adjusted to meet contrast in both schemes', () => {
		for (const brand of ['#ffff00', '#fafafa', '#ffffff', '#050505', '#000000', '#808080', '#00ff00', '#00ffff', '#ff00ff', '#e11d48', '#ffd700', '#1e1b4b']) {
			for (const s of SCHEMES) {
				const t = deriveTokens({ primaryColor: brand, accentColor: brand }, s);
				const where = `${brand} ${s}`;
				for (const k of ['primary', 'accent']) {
					const c = t[`--color-${k}`];
					expect([where, k, contrast(c, t[`--color-${k}-foreground`]) >= 4.5]).toEqual([where, k, true]);
					expect([where, k, contrast(c, t['--color-background']) >= 3]).toEqual([where, k, true]);
					expect([where, k, contrast(c, t['--color-surface']) >= 3]).toEqual([where, k, true]);
				}
				for (const k of ['--color-link', '--color-focus']) {
					expect([where, k, contrast(t[k], t['--color-background']) >= 4.5 && contrast(t[k], t['--color-surface']) >= 4.5]).toEqual([where, k, true]);
				}
				for (let i = 1; i <= 6; i++) expect([where, i, contrast(t[`--color-chart-${i}`], t['--color-background']) >= 3]).toEqual([where, i, true]);
				// Text on hover / selected backgrounds stays readable.
				expect(contrast(t['--color-foreground'], t['--color-selected'])).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	test('a red brand fills buttons; focus rings and link words are in ink, not in the color of an error', () => {
		for (const s of SCHEMES) {
			for (const red of ['#b4232a', '#e11d48', '#dc2626']) {
				const t = deriveTokens({ primaryColor: red }, s);
				expect([red, t['--color-link'], t['--color-focus']]).toEqual([red, t['--color-foreground'], t['--color-foreground']]);
				expect(t['--color-primary']).not.toBe(t['--color-foreground']);
			}
			// Orange, pink and brown are not taken for one.
			for (const other of ['#ea580c', '#db2777', '#17603f', '#2563eb']) expect(deriveTokens({ primaryColor: other }, s)['--color-link']).not.toBe(deriveTokens({}, s)['--color-foreground']);
		}
	});

	test('fixed text colors are readable on background and surface', () => {
		for (const s of SCHEMES) {
			const t = deriveTokens({}, s);
			for (const k of ['--color-foreground', '--color-muted', '--color-success', '--color-warning', '--color-error']) {
				expect([s, k, contrast(t[k], t['--color-background']) >= 4.5 && contrast(t[k], t['--color-surface']) >= 4.5]).toEqual([s, k, true]);
			}
		}
	});

	test('the chart palette has six distinct colors', () => {
		for (const s of SCHEMES) {
			const t = deriveTokens({ primaryColor: '#0f766e' }, s);
			expect(new Set([1, 2, 3, 4, 5, 6].map((i) => t[`--color-chart-${i}`])).size).toBe(6);
		}
	});
});

test('theme.css defaults equal deriveTokens({}) for each scheme block', async () => {
	const css = await Bun.file(new URL('../src/styles/theme.css', import.meta.url)).text();
	const blocks = [...css.matchAll(/\/\* @tokens (light|dark) \*\/([\s\S]*?)\/\* @end \*\//g)];
	expect(blocks.map((b) => b[1])).toEqual(['light', 'dark', 'dark']);
	for (const [, scheme, body] of blocks) {
		const declared = Object.fromEntries([...body.matchAll(/(--color-[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
		expect(declared).toEqual(deriveTokens({}, scheme as 'light' | 'dark'));
	}
});
