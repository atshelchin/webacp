// KaTeX for the widget sandbox: `await genui.lib('katex')`. Its stylesheet (fonts
// inlined) is added to the sandbox document once, when the bundle runs.
import katex from 'katex';
import { katexCss } from './katex-css.ts' with { type: 'macro' };

const g = globalThis as any;
if (typeof document !== 'undefined' && !document.getElementById('genui-katex-css')) {
	const style = document.createElement('style');
	style.id = 'genui-katex-css';
	style.textContent = katexCss();
	document.head.append(style);
}
g.GenUILib = { ...g.GenUILib, katex: { render: katex.render, renderToString: katex.renderToString, version: katex.version } };
