// `GET /install.sh` and `GET /install.ps1` on webacp.dev: the installers in
// ../scripts with the download repository, the public relay and (from
// `?pair=`) the pairing code filled in, so one pasted line installs and
// pairs. `?relay=wss://…` pairs through another relay (a self-hosted one)
// while the binaries still come from here. A self-hosted relay also serves
// the same files itself.
import sh from '../../../../scripts/install.sh?raw';
import ps1 from '../../../../scripts/install.ps1?raw';

const REPO = 'atshelchin/webacp';
const RELAY = 'wss://relay.webacp.dev';
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A pairing code as `XXXX-XXXX`, or '' when `typed` is not one (case and
 * dashes ignored; O reads as 0, I and L as 1, as in Crockford base32). */
export function pairingCode(typed: string | null): string {
	if (!typed) return '';
	const code = typed
		.toUpperCase()
		.replace(/[-\s]/g, '')
		.replace(/O/g, '0')
		.replace(/[IL]/g, '1');
	if (code.length !== 8 || [...code].some((c) => !ALPHABET.includes(c))) return '';
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A relay address safe to put into the scripts, or the public relay.
 * Plaintext `ws://` is allowed only for loopback addresses. */
export function relayAddress(given: string | null): string {
	if (!given || given.length > 200) return RELAY;
	const ok =
		/^(wss:\/\/[A-Za-z0-9.-]+|ws:\/\/(127\.0\.0\.1|localhost|\[::1\]))(:\d{1,5})?(\/[A-Za-z0-9.~/-]*)?$/.test(given);
	return ok ? given.replace(/\/$/, '') : RELAY;
}

export function installer(kind: 'sh' | 'ps1', url: URL): Response {
	const values: Record<string, string> = {
		__WEBACP_REPO__: REPO,
		__WEBACP_RELAY__: relayAddress(url.searchParams.get('relay')),
		__WEBACP_PAIR__: pairingCode(url.searchParams.get('pair'))
	};
	const body = (kind === 'sh' ? sh : ps1).replace(
		/__WEBACP_(?:REPO|RELAY|PAIR)__/g,
		(token) => values[token] ?? ''
	);
	return new Response(body, {
		headers: {
			'content-type': kind === 'sh' ? 'text/x-shellscript; charset=utf-8' : 'text/plain; charset=utf-8',
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff'
		}
	});
}
