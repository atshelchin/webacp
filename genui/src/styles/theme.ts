// Brand → design tokens. Brand colors are validated (#rgb / #rrggbb) and nudged
// in HSL lightness until they meet contrast targets in each scheme; everything
// else (neutrals, status colors, spacing, type) is fixed by the runtime.
// Applied through CSSOM only (a constructed stylesheet), so it works under
// `style-src 'self'`.

export interface BrandConfig {
	name: string;
	logo?: string;
	favicon?: string;
	primaryColor?: string;
	accentColor?: string;
}
export type AppearanceMode = 'system' | 'light' | 'dark';
type Scheme = 'light' | 'dark';
type RGB = [number, number, number];

const DEFAULT_PRIMARY = '#2563eb';
const WHITE = '#ffffff';
const INK = '#111114';

/** Fixed per-scheme tokens; theme.css carries the same values (tests keep them in sync). */
const NEUTRAL: Record<Scheme, Record<string, string>> = {
	light: {
		'--color-background': '#f7f7f8',
		'--color-foreground': '#18181b',
		'--color-surface': '#ffffff',
		'--color-field': '#ffffff',
		'--color-border': '#e4e4e7',
		'--color-muted': '#63636e',
		'--color-disabled': '#a1a1aa',
		'--color-success': '#15803d',
		'--color-warning': '#b45309',
		'--color-error': '#c81e1e',
	},
	dark: {
		'--color-background': '#0e0e10',
		'--color-foreground': '#ededf0',
		'--color-surface': '#18181b',
		'--color-field': '#111113',
		'--color-border': '#2c2c32',
		'--color-muted': '#a1a1aa',
		'--color-disabled': '#5f5f69',
		'--color-success': '#4ade80',
		'--color-warning': '#fbbf24',
		'--color-error': '#f87171',
	},
};

// ---- Color math -------------------------------------------------------------

function parse(hex: unknown): RGB | null {
	if (typeof hex !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return null;
	let s = hex.slice(1);
	if (s.length === 3) s = [...s].map((c) => c + c).join('');
	return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)) as RGB;
}

function hex(c: RGB): string {
	return '#' + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
}

function luminance([r, g, b]: RGB): number {
	const lin = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio of two #rrggbb colors (1 when either is invalid). */
export function contrast(a: string, b: string): number {
	const x = parse(a);
	const y = parse(b);
	if (!x || !y) return 1;
	const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
	return (hi + 0.05) / (lo + 0.05);
}

function toHsl([r, g, b]: RGB): [number, number, number] {
	r /= 255;
	g /= 255;
	b /= 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const l = (max + min) / 2;
	const d = max - min;
	if (!d) return [0, 0, l];
	const s = d / (1 - Math.abs(2 * l - 1));
	const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
	return [h * 60, s, l];
}

function fromHsl(h: number, s: number, l: number): RGB {
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const hp = (((h % 360) + 360) % 360) / 60;
	const x = c * (1 - Math.abs((hp % 2) - 1));
	const m = l - c / 2;
	const [r, g, b] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
	return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

function mix(a: string, b: string, t: number): string {
	const x = parse(a)!;
	const y = parse(b)!;
	return hex(x.map((v, i) => v + (y[i] - v) * t) as RGB);
}

/** The color closest in lightness to `base` (same hue and saturation) that passes `ok`;
 * on a tie the darker one in light scheme, the lighter one in dark scheme. */
function nearest(base: string, scheme: Scheme, ok: (c: string) => boolean): string | null {
	const [h, s, l] = toHsl(parse(base)!);
	const dirs = scheme === 'light' ? [-1, 1] : [1, -1];
	for (let d = 0; d <= 100; d++) {
		for (const dir of dirs) {
			const L = Math.round(l * 100) + dir * d;
			if (L < 0 || L > 100 || (d === 0 && dir !== dirs[0])) continue;
			const c = d === 0 ? hex(parse(base)!) : hex(fromHsl(h, s, L / 100));
			if (ok(c)) return c;
		}
	}
	return null;
}

const onColor = (c: string) => (contrast(c, WHITE) >= contrast(c, INK) ? WHITE : INK);

/** A fill color with readable text on it (≥ 4.5:1) that stands out from the page (≥ 3:1). */
function fill(base: string, scheme: Scheme): string | null {
	const n = NEUTRAL[scheme];
	// A black or dark grey brand, in the dark: the light ink. The nearest passing grey looks switched off.
	const [, s, l] = toHsl(parse(base)!);
	if (scheme === 'dark' && s < 0.1 && l < 0.35) return n['--color-foreground'];
	return nearest(base, scheme, (c) => contrast(c, onColor(c)) >= 4.5 && contrast(c, n['--color-background']) >= 3 && contrast(c, n['--color-surface']) >= 3);
}

/** A color readable as text on background and surface (≥ 4.5:1). */
function ink(base: string, scheme: Scheme, min = 4.5): string {
	const n = NEUTRAL[scheme];
	return nearest(base, scheme, (c) => contrast(c, n['--color-background']) >= min && contrast(c, n['--color-surface']) >= min) ?? n['--color-foreground'];
}

/** A red brand: around a field or on a word its color reads as an error, not as the brand. */
function alarming(c: string): boolean {
	const [h, s] = toHsl(parse(c)!);
	return s >= 0.4 && (h >= 342 || h <= 16);
}

/** Hue rotation with saturation and lightness kept in a range where hues stay distinguishable. */
function rotate(base: string, deg: number): string {
	const [h, s, l] = toHsl(parse(base)!);
	return hex(fromHsl(h + deg, Math.min(0.75, Math.max(0.5, s)), Math.min(0.58, Math.max(0.42, l))));
}

// ---- Public API -------------------------------------------------------------

/** Derives the token values for one scheme from the brand colors (pure, testable). */
export function deriveTokens(brand: Pick<BrandConfig, 'primaryColor' | 'accentColor'>, scheme: 'light' | 'dark'): Record<string, string> {
	const n = NEUTRAL[scheme];
	const primary = (parse(brand?.primaryColor) && fill(hex(parse(brand.primaryColor)!), scheme)) || fill(DEFAULT_PRIMARY, scheme)!;
	const accentBase = parse(brand?.accentColor) ? hex(parse(brand.accentColor)!) : rotate(primary, 40);
	const accent = fill(accentBase, scheme) ?? fill(rotate(primary, 40), scheme) ?? primary;
	// A red brand keeps its color for what it fills; words and focus rings are in ink.
	const link = alarming(primary) ? n['--color-foreground'] : ink(primary, scheme);
	const tokens: Record<string, string> = {
		...n,
		'--color-primary': primary,
		'--color-primary-foreground': onColor(primary),
		'--color-accent': accent,
		'--color-accent-foreground': onColor(accent),
		'--color-link': link,
		'--color-focus': link,
		'--color-hover': mix(n['--color-surface'], primary, scheme === 'light' ? 0.06 : 0.1),
		'--color-selected': mix(n['--color-surface'], primary, scheme === 'light' ? 0.12 : 0.22),
	};
	// Categorical chart palette: primary, accent, then hues spread around the primary;
	// every color stands out from the page (≥ 3:1, WCAG non-text contrast).
	const chart = [primary, accent, ...[180, 300, 120, 240].map((d) => rotate(primary, d))];
	chart.forEach((c, i) => (tokens[`--color-chart-${i + 1}`] = ink(c, scheme, 3)));
	return tokens;
}

const BRAND_KEYS = (t: Record<string, string>) => Object.keys(t).filter((k) => !Object.hasOwn(NEUTRAL.light, k));
const decls = (t: Record<string, string>) => BRAND_KEYS(t).map((k) => `${k}:${t[k]};`).join('');
let sheet: CSSStyleSheet | null = null;

function normalize(mode: unknown): AppearanceMode {
	return mode === 'light' || mode === 'dark' ? mode : 'system';
}

/** Applies brand tokens for both schemes and the appearance mode (CSSOM only: a
 * constructed stylesheet, so no inline <style> or style attributes). Does not touch
 * title, favicon or logo. */
export function applyTheme(brand: Pick<BrandConfig, 'primaryColor' | 'accentColor'>, mode: AppearanceMode, root: HTMLElement = document.documentElement): void {
	const light = deriveTokens(brand, 'light');
	const dark = deriveTokens(brand, 'dark');
	const css =
		`:root,[data-theme='light']{${decls(light)}}` +
		`@media (prefers-color-scheme: dark){:root:not([data-theme='light']){${decls(dark)}}}` +
		`[data-theme='dark']{${decls(dark)}}`;
	const doc = root.ownerDocument;
	if ('adoptedStyleSheets' in doc && typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
		sheet ??= new CSSStyleSheet();
		sheet.replaceSync(css);
		if (!doc.adoptedStyleSheets.includes(sheet)) doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
	} else {
		// Older engines: pin the tokens of the scheme in effect now.
		const dk = normalize(mode) === 'dark' || (normalize(mode) === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
		const t = dk ? dark : light;
		for (const k of BRAND_KEYS(t)) root.style.setProperty(k, t[k]);
	}
	setAppearance(mode, root);
}

/** 'light' / 'dark' force a scheme; 'system' follows prefers-color-scheme. */
export function setAppearance(mode: AppearanceMode, root: HTMLElement = document.documentElement): void {
	root.dataset.theme = normalize(mode);
	paintBrowserBar(normalize(mode), root.ownerDocument);
}

/** The page's background in each scheme (chat.css --c-bg): the browser's bar and an installed app's status bar match it. */
export const PAGE_BACKGROUND = { light: '#f9f8f6', dark: '#121214' } as const;

/** The two `theme-color` metas (index.html): each for its scheme, or both the forced one's. */
function paintBrowserBar(mode: string, doc: Document): void {
	for (const meta of doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
		const scheme = /dark/.test(meta.media) ? 'dark' : 'light';
		const color = PAGE_BACKGROUND[mode === 'light' || mode === 'dark' ? mode : scheme];
		if (meta.content !== color) meta.content = color;
	}
}
