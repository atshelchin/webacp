// The invitation of `webacp link` (PROTOCOL.md §2.2.1) as an app reads it: from
// a scanned QR code or the address of a link, and the relays an app may be sent
// to. Text only: the scanning (camera, photos) is each app's.

const INVITE = /^[A-Za-z0-9_-]{16,64}$/;
const RELAY = /^wss?:\/\/[^\s/?#@]+\/?$/;

/** The relay of an invitation: a bare `wss://host[:port]` (or loopback `ws://`) origin, without the trailing slash; else undefined. */
const relayOf = (relay: string | null | undefined) => (relay ? validRelay(relay) ?? undefined : undefined);

/** The invitation in a scanned text: `webacp:join?invite=…&relay=…`, or a link with `#join=…` (`webacp link --app`). */
export function parseInvitation(text: string): { invite: string; relay?: string } | null {
	const trimmed = text.trim();
	let params: URLSearchParams | null = null;
	if (trimmed.startsWith('webacp:join?')) params = new URLSearchParams(trimmed.slice('webacp:join?'.length));
	else {
		try {
			const url = new URL(trimmed);
			params = new URLSearchParams(url.hash.slice(1) || url.search.slice(1));
			if (params.has('join')) params.set('invite', params.get('join')!);
		} catch {
			return null;
		}
	}
	const invite = params.get('invite');
	if (!invite || !INVITE.test(invite)) return null;
	return { invite, relay: relayOf(params.get('relay')) };
}

/** What an app's address names: `#join=…[&relay=…]` (an invitation, used once and dropped) and `#c=<session>` (a conversation). */
export function parseHash(hash: string): { invite?: string; relay?: string; open?: string } {
	const params = new URLSearchParams(hash.replace(/^#/, ''));
	const invite = params.get('join') ?? undefined;
	const relay = relayOf(params.get('relay'));
	const open = params.get('c') ?? undefined;
	return {
		...(invite && INVITE.test(invite) ? { invite } : {}),
		...(relay ? { relay } : {}),
		...(open && open.length <= 200 ? { open } : {}),
	};
}

/** A relay the person may choose: wss://, or ws:// on this machine. */
export function validRelay(url: string): string | null {
	const trimmed = url.trim().replace(/\/+$/, '');
	if (!RELAY.test(trimmed)) return null;
	if (trimmed.startsWith('ws://') && !/^ws:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(trimmed)) return null;
	return trimmed;
}
