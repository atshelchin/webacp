// jsQR 1.4.0 lists version 23's alignment-pattern centres as 6, 30, 54, 74, 102; ISO/IEC 18004
// Table E.1 has 6, 30, 54, 78, 102. With the wrong table jsQR reads the alignment modules as data
// and skips real data, which uses up error correction (a clean version-23 code at level L does not
// decode at all). The table is private to jsQR's bundle, so the bundlers correct that one entry in
// jsQR's source as they load it: Bun through ./jsqr-fix.ts (GenUI), Vite through web/vite.config.ts
// (webacp.dev, whose scanner is ./qr-detect.ts too).
//
// The original text must be found exactly once, or loading jsQR throws (the build fails): a later
// jsQR release is never patched blindly; check its table, then update or drop this patch.
// No Bun or Node imports: build tooling of both apps, never the app itself.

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
				'jsQR changed: check its table against ISO/IEC 18004 Table E.1, then update or remove genui/src/scan/jsqr-patch.ts.',
		);
	}
	return source.replace(JSQR_V23_SHIPPED, JSQR_V23_FIXED);
}
