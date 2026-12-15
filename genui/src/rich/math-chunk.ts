// The lazy math chunk: markdown-it-texmath (as tokenizer only) and KaTeX, with
// KaTeX's stylesheet and fonts. markdown-it-texmath `require`s katex, so importing
// it anywhere pulls KaTeX into that chunk: both stay here, out of the main bundle.
//
// KaTeX's CSS is installed through CSSOM (a constructed stylesheet) and its fonts
// through the FontFace API, so neither needs inline styles, and fonts are bundled
// files (font-src 'self') that load only when a formula uses them. Importing the
// .css file normally would make Bun inline every font as a data: URL (≈1.4 MB).
import type KatexModule from 'katex';
import css from 'katex/dist/katex.min.css' with { type: 'text' };
import AMS from 'katex/dist/fonts/KaTeX_AMS-Regular.woff2';
import CaligraphicBold from 'katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2';
import Caligraphic from 'katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2';
import FrakturBold from 'katex/dist/fonts/KaTeX_Fraktur-Bold.woff2';
import Fraktur from 'katex/dist/fonts/KaTeX_Fraktur-Regular.woff2';
import MainBold from 'katex/dist/fonts/KaTeX_Main-Bold.woff2';
import MainBoldItalic from 'katex/dist/fonts/KaTeX_Main-BoldItalic.woff2';
import MainItalic from 'katex/dist/fonts/KaTeX_Main-Italic.woff2';
import Main from 'katex/dist/fonts/KaTeX_Main-Regular.woff2';
import MathBoldItalic from 'katex/dist/fonts/KaTeX_Math-BoldItalic.woff2';
import MathItalic from 'katex/dist/fonts/KaTeX_Math-Italic.woff2';
import SansBold from 'katex/dist/fonts/KaTeX_SansSerif-Bold.woff2';
import SansItalic from 'katex/dist/fonts/KaTeX_SansSerif-Italic.woff2';
import Sans from 'katex/dist/fonts/KaTeX_SansSerif-Regular.woff2';
import Script from 'katex/dist/fonts/KaTeX_Script-Regular.woff2';
import Size1 from 'katex/dist/fonts/KaTeX_Size1-Regular.woff2';
import Size2 from 'katex/dist/fonts/KaTeX_Size2-Regular.woff2';
import Size3 from 'katex/dist/fonts/KaTeX_Size3-Regular.woff2';
import Size4 from 'katex/dist/fonts/KaTeX_Size4-Regular.woff2';
import Typewriter from 'katex/dist/fonts/KaTeX_Typewriter-Regular.woff2';
import texmath from 'markdown-it-texmath';

// markdown-it-texmath `require`s KaTeX's CommonJS build; use that same copy (an ESM import
// would bundle a second one).
const katex = require('katex') as typeof KatexModule;

export { katex, texmath };

type Face = [family: string, url: string, weight?: 'bold', style?: 'italic'];
const FACES: Face[] = [
	['KaTeX_AMS', AMS],
	['KaTeX_Caligraphic', CaligraphicBold, 'bold'],
	['KaTeX_Caligraphic', Caligraphic],
	['KaTeX_Fraktur', FrakturBold, 'bold'],
	['KaTeX_Fraktur', Fraktur],
	['KaTeX_Main', MainBold, 'bold'],
	['KaTeX_Main', MainBoldItalic, 'bold', 'italic'],
	['KaTeX_Main', MainItalic, undefined, 'italic'],
	['KaTeX_Main', Main],
	['KaTeX_Math', MathBoldItalic, 'bold', 'italic'],
	['KaTeX_Math', MathItalic, undefined, 'italic'],
	['KaTeX_SansSerif', SansBold, 'bold'],
	['KaTeX_SansSerif', SansItalic, undefined, 'italic'],
	['KaTeX_SansSerif', Sans],
	['KaTeX_Script', Script],
	['KaTeX_Size1', Size1],
	['KaTeX_Size2', Size2],
	['KaTeX_Size3', Size3],
	['KaTeX_Size4', Size4],
	['KaTeX_Typewriter', Typewriter],
];

let installed = false;

/** Adds KaTeX's stylesheet and font faces to the document (once). */
export function install(doc: Document = document): void {
	if (installed) return;
	installed = true;
	const rules = css.replace(/@font-face\{[^}]*\}/g, '');
	if ('adoptedStyleSheets' in doc && typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(rules);
		doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
	} else {
		// Engines without constructed stylesheets: a <style> element (needs style-src 'unsafe-inline').
		const style = doc.createElement('style');
		style.textContent = rules;
		doc.head.append(style);
	}
	if (typeof FontFace !== 'function' || !doc.fonts) return;
	for (const [family, url, weight, style] of FACES) {
		const face = new FontFace(family, `url(${JSON.stringify(new URL(url, doc.baseURI).href)}) format("woff2")`, { weight: weight ?? 'normal', style: style ?? 'normal', display: 'block' });
		doc.fonts.add(face);
	}
}
