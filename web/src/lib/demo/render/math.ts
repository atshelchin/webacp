// KaTeX, the markdown-it plugin that finds formulas, and KaTeX's stylesheet: a chunk
// of their own, loaded the first time a text may have math (markdown.ts loadMath).
import 'katex/dist/katex.min.css';
// The CommonJS build, the one markdown-it-texmath requires itself: `katex` here would be
// the ES build, and the chunk would carry KaTeX twice.
// @ts-expect-error: the file has no declarations of its own (the package's are for `katex`)
export { default as katex } from 'katex/dist/katex.js';
// @ts-expect-error: no types are published for markdown-it-texmath
export { default as texmath } from 'markdown-it-texmath';
