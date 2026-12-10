import { building } from '$app/env';
import type { Handle } from '@sveltejs/kit/hooks';
import { env } from 'cloudflare:workers';

// The demo and the console are their own Workers (the webacp-demo and
// webacp-console repositories, DESIGN.md §13, §16); /demo and /console stay
// their addresses: pairings, browser keys, sign-ins and app folders are all
// bound to this origin.
const under = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

export const handle: Handle = ({ event, resolve }) => {
	const { pathname } = event.url;
	for (const [base, worker] of [
		['/demo', 'DEMO'],
		['/console', 'CONSOLE']
	] as const) {
		if (!under(pathname, base)) continue;
		// Prerendering follows links here: nothing to write (vite.config.ts skips it).
		if (building) return new Response(`served by the ${worker.toLowerCase()} Worker`, { status: 404 });
		return env[worker].fetch(event.request);
	}
	return resolve(event);
};
