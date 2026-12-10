import { building } from '$app/env';
import type { Handle } from '@sveltejs/kit/hooks';
import { env } from 'cloudflare:workers';

// The demo is its own Worker (the webacp-demo repository, DESIGN.md §13);
// webacp.dev/demo stays its address: pairings, browser keys, history and the
// app folder's name are all bound to this origin.
export const handle: Handle = ({ event, resolve }) => {
	const { pathname } = event.url;
	if (pathname === '/demo' || pathname.startsWith('/demo/')) {
		// Prerendering follows links here: nothing to write (vite.config.ts skips it).
		if (building) return new Response('served by the demo Worker', { status: 404 });
		return env.DEMO.fetch(event.request);
	}
	return resolve(event);
};
