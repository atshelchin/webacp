// Bundle-time macro for katex.entry.ts: KaTeX's stylesheet with its woff2 fonts inlined
// as data: URLs (the sandbox has no network; font-src allows data:). The woff/ttf
// fallbacks are dropped: every browser that runs the sandbox reads woff2.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function katexCss(): string {
	const dist = dirname(Bun.resolveSync('katex/dist/katex.min.css', import.meta.dir));
	const css = readFileSync(join(dist, 'katex.min.css'), 'utf8');
	return css.replace(/src:\s*url\(fonts\/([\w-]+)\.woff2\)\s*format\("woff2"\)(?:,\s*url\([^)]*\)\s*format\("[^"]*"\))*/g, (_, name: string) => {
		const data = readFileSync(join(dist, 'fonts', `${name}.woff2`)).toString('base64');
		return `src:url(data:font/woff2;base64,${data}) format("woff2")`;
	});
}
