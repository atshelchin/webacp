import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	// ../scripts holds the installers that /install.sh and /install.ps1 serve.
	server: { port: 5280, strictPort: true, fs: { allow: ['..'] } },
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			// A Cloudflare Worker with static assets, on webacp.dev (wrangler.jsonc).
			// Every page is prerendered: the home page, the demo (/demo) and the console
			// (/console), which talk to the relay from the browser.
			adapter: adapter(),
			// Only the file viewer (/f/) registers it, for its own scope (src/lib/files/link.ts).
			serviceWorker: { register: false }
		})
	]
});
