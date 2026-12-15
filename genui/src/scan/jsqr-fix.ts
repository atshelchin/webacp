// jsQR 1.4.0 lists version 23's alignment-pattern centres as 6, 30, 54, 74, 102; ISO/IEC 18004
// Table E.1 has 6, 30, 54, 78, 102. With the wrong table jsQR reads the alignment modules as data
// and skips real data, which uses up error correction (a clean version-23 code at level L does not
// decode at all). The table is private to jsQR's bundle, so this Bun plugin corrects that one entry
// in jsQR's source as it is loaded: by every bundle for the browser (build.ts, dev.ts through
// bunfig.toml [serve.static], the test runners) and by `bun test` (tests/preload.ts).
//
// The original text must be found exactly once, or loading jsQR throws (the build fails): a later
// jsQR release is never patched blindly; check its table, then update or drop this plugin.
// Not imported by the app (build tooling only).
import { readFileSync } from 'node:fs';
import type { BunPlugin } from 'bun';

/** jsQR's own file (its package `main`), whichever node_modules it is installed in. */
export const JSQR_FILE = /[\\/]node_modules[\\/]jsqr[\\/]dist[\\/]jsQR\.js$/;
export const JSQR_V23_SHIPPED = 'versionNumber: 23,\n        alignmentPatternCenters: [6, 30, 54, 74, 102],';
export const JSQR_V23_FIXED = 'versionNumber: 23,\n        alignmentPatternCenters: [6, 30, 54, 78, 102],';

/** jsQR's source with the version-23 entry corrected; throws unless the shipped entry occurs exactly once. */
export function patchJsqr(source: string, file = 'jsQR.js'): string {
	const found = source.split(JSQR_V23_SHIPPED).length - 1;
	if (found !== 1) {
		throw new Error(
			`jsqr-fix: expected jsQR's version-23 alignment table (${JSON.stringify(JSQR_V23_SHIPPED)}) exactly once in ${file}, found it ${found} times. ` +
				'jsQR changed: check its table against ISO/IEC 18004 Table E.1, then update or remove src/scan/jsqr-fix.ts.',
		);
	}
	return source.replace(JSQR_V23_SHIPPED, JSQR_V23_FIXED);
}

export const jsqrFix: BunPlugin = {
	name: 'jsqr-version-23-fix',
	setup(build) {
		build.onLoad({ filter: JSQR_FILE }, async ({ path }) => ({ contents: patchJsqr(await Bun.file(path).text(), path), loader: 'js' }));
	},
};

/** The same fix for `Bun.plugin` (code run by Bun itself: `bun test`). Bun's runtime treats text
 * from a plugin as an ES module, not CommonJS, so jsQR's UMD wrapper gets a `module` to fill and
 * its export becomes the default export. Synchronous, so `require('jsqr')` keeps working too. */
export const jsqrFixRuntime: BunPlugin = {
	name: 'jsqr-version-23-fix (runtime)',
	setup(build) {
		build.onLoad({ filter: JSQR_FILE }, ({ path }) => ({
			contents: `var module = { exports: {} }, exports = module.exports;\n${patchJsqr(readFileSync(path, 'utf8'), path)}\nexport default module.exports;\n`,
			loader: 'js',
		}));
	},
};

// bunfig.toml `[serve.static] plugins` loads a module's default export.
export default jsqrFix;
