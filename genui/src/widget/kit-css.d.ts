// src/widget/widget-host.ts imports the sandbox kit stylesheet as text (`with { type: 'text' }`).
declare module '*/widget-kit.css' {
	const css: string;
	export default css;
}
declare module '*/widget-base.css' {
	const css: string;
	export default css;
}
