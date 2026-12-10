// The Worker's bindings (wrangler.jsonc), as `cloudflare:workers` gives them.
declare module 'cloudflare:workers' {
	export const env: {
		/** The demo's Worker (hooks.server.ts). */
		DEMO: { fetch(request: Request): Promise<Response> };
	};
}
