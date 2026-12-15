// The two Content-Security-Policy layers of the widget sandbox, in one place.
//
// 1. widget.html carries the BASE policy as a static <meta> (csp.ts, kind 'widget'):
//    the widest any widget may ever get. `'self'` is there only for the host's own
//    bootstrap script; in an opaque-origin sandboxed document Chrome matches 'self'
//    against the URL's (precursor) origin, i.e. our own.
// 2. Before any agent content exists, the bootstrap adds the NARROWING policy as a
//    second <meta>: only the origins the person approved for this widget (none by
//    default, so no https: at all, and no 'self' either). Policies intersect and stay
//    in force when the element is removed, so agent code cannot widen them.
// connect-src stays 'none' in both: approval lets a widget LOAD scripts, styles,
// fonts, images and media from an origin, never fetch/XHR/WebSocket/beacon.

/** `https://host[:port]`, lower case, no path; loopback http only as test-build origins. */
export const ORIGIN_RE = /^https:\/\/(?=[a-z0-9.-]{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
export const LOOPBACK_RE = /^http:\/\/127\.0\.0\.1:\d{2,5}$/;

/** A policy whose loadable sources are `sources` ('https:' or origins). */
export function widgetPolicy(sources: readonly string[], self = false): string {
	const extra = sources.map((s) => ` ${s}`).join('');
	return [
		"default-src 'none'",
		`script-src ${self ? "'self' " : ''}'unsafe-inline' 'unsafe-eval' blob:${extra}`,
		`style-src 'unsafe-inline' blob:${extra}`,
		`img-src data: blob:${extra}`,
		`font-src data: blob:${extra}`,
		`media-src data: blob:${extra}`,
		"connect-src 'none'",
		'worker-src blob:',
		"frame-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
	].join('; ');
}

/** The narrowing policy for a widget the person approved `origins` for (validated here
 * again: an origin is pasted into the policy text, so it must be exactly an origin). */
export function narrowingPolicy(origins: readonly string[]): string {
	return widgetPolicy(origins.filter((o) => ORIGIN_RE.test(o) || LOOPBACK_RE.test(o)));
}
