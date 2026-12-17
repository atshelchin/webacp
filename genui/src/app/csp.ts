// The Content-Security-Policy of every page the build writes, in one place.
// build.ts injects it as a <meta> into each HTML file; page renderers never
// write their own. A package that needs a change asks for it here.
import { type AppConfig, sub3Sites } from './config.ts';
import { LOOPBACK_RE, widgetPolicy } from '../widget/policy.ts';
import { PUBLIC_RELAY } from '../../../clients/ts/pairing.ts';

export type PageKind = 'app' | 'site' | 'widget';
export type CspApp = Pick<AppConfig, 'brand' | 'agent' | 'allowedOrigins' | 'account' | 'capabilities'>;

const origin = (url: string) => new URL(url).origin;

/** `app`: the chat app, from what its config names (see APP_STYLES for styles); scripts
 * are 'self' only, never inline or eval.
 * `site`: the prerendered landing and docs pages.
 * `widget`: the sandbox host page. Agent-written code runs there, in an opaque origin
 * (iframe sandbox="allow-scripts"), so inline code and eval are allowed but no network
 * (connect-src 'none'); loading from https: is narrowed per widget at run time. */
export function contentSecurityPolicy(kind: 'app', app: CspApp): string;
export function contentSecurityPolicy(kind: 'site' | 'widget'): string;
export function contentSecurityPolicy(kind: PageKind, app?: CspApp): string {
	if (kind === 'site') {
		return "default-src 'none'; style-src 'self'; img-src 'self' data:; script-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'";
	}
	if (kind === 'widget') {
		// The base layer (src/widget/policy.ts): https: is the most a widget can ever load
		// from, and only after the person approved that origin (the narrowing layer).
		return widgetPolicy(['https:', ...widgetTestOrigins()], true);
	}
	if (!app) throw new TypeError('contentSecurityPolicy("app") needs the app config');
	const media = app.allowedOrigins.length ? app.allowedOrigins : ['https:'];
	// data: identicons, pasted and agent images; no blob: images.
	const images = new Set(["'self'", 'data:', ...media]);
	for (const src of [app.brand.logo, app.brand.favicon]) if (src?.startsWith('https://') && !media.includes('https:')) images.add(origin(src));
	// Every relay the app allows (`agent.relay`, `agent.relays`): the page connects to no other (src/chat/hub.ts).
	const connect = new Set(["'self'"]);
	for (const relay of [app.agent.relay ?? PUBLIC_RELAY, ...(app.agent.relays ?? [])]) connect.add(relay.replace(/^ws/, 'http')).add(relay);
	// sub3: the environment people sign in at (its JWKS) and the product's (access, products,
	// orders); two origins when `account.site` or a self-hosted `agent.sub3` names another host.
	const sub3 = sub3Sites(app);
	if (sub3) connect.add(origin(sub3.signIn)).add(origin(sub3.product));
	for (const c of Object.values(app.capabilities)) if (/^https?:/.test(c.url)) connect.add(origin(c.url));
	return [
		"default-src 'none'",
		"script-src 'self'",
		...APP_STYLES,
		"font-src 'self'",
		`img-src ${[...images].join(' ')}`,
		// blob: spoken clips and recorded voice messages (src/chat/voice.ts plays data: clips through blob: URLs).
		`media-src 'self' blob: ${media.join(' ')}`,
		`connect-src ${[...connect].join(' ')}`,
		"frame-src 'self'",
		"worker-src 'self'",
		"manifest-src 'self'",
		"base-uri 'none'",
		"form-action 'none'",
	].join('; ');
}

/** The app's styles: its stylesheet, plus inline <style> ELEMENTS for Mermaid (the <style> in
 * each diagram's SVG, and while it measures). No style attributes: components, KaTeX and the
 * Mermaid output set styles through CSSOM (el.style…, constructed stylesheets), which CSP does
 * not restrict; tests/browser-csp.ts renders every advertised diagram type under this. */
export const APP_STYLES = ["style-src 'self'", "style-src-elem 'self' 'unsafe-inline'", "style-src-attr 'none'"];

/** TEST BUILDS ONLY: extra loopback origins for the widget base policy, from the
 * environment variable GENUI_WIDGET_TEST_ORIGINS ("http://127.0.0.1:48741 …"), so the
 * browser tests can stand up local "external" servers. Anything but http://127.0.0.1:<port>
 * is refused; a production build runs without the variable and gets https: only. */
export function widgetTestOrigins(): string[] {
	const raw = typeof process === 'undefined' ? undefined : process.env?.GENUI_WIDGET_TEST_ORIGINS;
	if (!raw?.trim()) return [];
	const list = raw.trim().split(/\s+/);
	const bad = list.filter((o) => !LOOPBACK_RE.test(o));
	if (bad.length) throw new Error(`GENUI_WIDGET_TEST_ORIGINS: only http://127.0.0.1:<port> origins are allowed, not ${bad.join(' ')}`);
	console.warn(`[csp] TEST BUILD: widget.html also loads from ${list.join(' ')} (GENUI_WIDGET_TEST_ORIGINS); never deploy this build`);
	return list;
}

/** The response headers a static host sends with the pages (`_headers`, the format Cloudflare and
 * Netlify read; scripts/preview.ts serves it too). frame-ancestors cannot be set by a <meta>, and
 * without it any site can frame the app (clickjacking) or widget.html; widget-host.ts refuses to
 * boot outside a sandbox anyway, this keeps other sites from framing it at all. Hosts that
 * redirect /widget.html to /widget and /app/index.html to /app/ are covered too. */
export function hostHeaders(): string {
	const framed = ['/app/*', '/widget.html', '/widget'];
	return [
		'# Written by genui/scripts/build.ts (src/app/csp.ts hostHeaders): only this origin may frame the app and the widget host.',
		...framed.map((path) => `${path}\n  Content-Security-Policy: frame-ancestors 'self'\n  X-Content-Type-Options: nosniff`),
		// The app's chunks are named by their content (a change is a new name): kept a year, never asked again.
		// A second visit then starts from the browser's copy instead of the network.
		'/app/assets/*\n  Cache-Control: public, max-age=31536000, immutable',
		'',
	].join('\n');
}

/** `html` with the policy as a <meta> right after its charset declaration (or <head>). */
export function withCsp(html: string, policy: string): string {
	const meta = `<meta http-equiv="Content-Security-Policy" content="${policy.replace(/"/g, '&quot;')}" />`;
	if (/<meta[^>]+http-equiv=["']?content-security-policy/i.test(html)) throw new Error('the page sets its own Content-Security-Policy; the build adds it');
	const at = /<meta\s+charset[^>]*>/i.exec(html) ?? /<head[^>]*>/i.exec(html);
	if (!at) throw new Error('the page has no <head>');
	const end = at.index + at[0].length;
	return `${html.slice(0, end)}\n\t\t${meta}${html.slice(end)}`;
}
