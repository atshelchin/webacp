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
			// The home page is prerendered; /demo is another Worker's (hooks.server.ts).
			adapter: adapter(),
			prerender: {
				handleHttpError: ({ path, message }) => {
					// Links to /demo are followed while prerendering: never write a file
					// for it, which would be served instead of the demo's Worker.
					if (['/demo', '/console'].some((base) => path === base || path.startsWith(`${base}/`))) return;
					throw new Error(message);
				}
			}
		})
	]
});
