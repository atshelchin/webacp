// Types for imports the rich package makes that ship without declarations.

declare module 'markdown-it-texmath' {
	const texmath: (md: unknown, options: unknown) => void;
	export default texmath;
}

/** Bundled as a file; the import is its URL. */
declare module '*.woff2' {
	const url: string;
	export default url;
}

/** Imported `with { type: 'text' }`: the stylesheet's source. */
declare module 'katex/dist/katex.min.css' {
	const css: string;
	export default css;
}
