import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { type Plugin, defineConfig } from 'vite';
import { JSQR_FILE, patchJsqr } from '../genui/src/scan/jsqr-patch.ts';

/** jsQR 1.4.0's version-23 alignment table, corrected as jsQR is loaded (../genui/src/scan/jsqr-patch.ts):
 * in the build, and in the dev server's pre-bundling. */
const jsqrFix = {
	name: 'jsqr-version-23-fix',
	transform(code: string, id: string) {
		const file = id.split('?')[0];
		return JSQR_FILE.test(file) ? { code: patchJsqr(code, file), map: null } : null;
	}
} satisfies Plugin;

export default defineConfig({
	// ../scripts holds the installers that /install.sh and /install.ps1 serve.
	server: { port: 5280, strictPort: true, fs: { allow: ['..'] } },
	// The QR scanner is GenUI's (../genui/src/scan/qr-detect.ts): its jsQR is this site's.
	resolve: { dedupe: ['jsqr'] },
	optimizeDeps: { rolldownOptions: { plugins: [jsqrFix] } },
	plugins: [
		jsqrFix,
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			// A Cloudflare Worker with static assets, on webacp.dev (wrangler.jsonc).
			// Every page is prerendered: the home page, the app (/app), and the
			// legacy redirects (/demo, /console), talking to the relay from the browser.
			adapter: adapter(),
			// Only the file viewer (/f/) registers it, for its own scope (src/lib/files/link.ts).
			serviceWorker: { register: false }
		})
	]
});
