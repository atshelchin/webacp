// The Bun plugins that correct jsQR's version-23 alignment table (./jsqr-patch.ts says why) wherever
// jsQR is loaded: by every bundle for the browser (build.ts, dev.ts through bunfig.toml
// [serve.static], the test runners) and by `bun test` (tests/preload.ts).
// Not imported by the app (build tooling only).
import { readFileSync } from 'node:fs';
import type { BunPlugin } from 'bun';
import { JSQR_FILE, patchJsqr } from './jsqr-patch.ts';

export { JSQR_FILE, JSQR_V23_FIXED, JSQR_V23_SHIPPED, patchJsqr } from './jsqr-patch.ts';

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
