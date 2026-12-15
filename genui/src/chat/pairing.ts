// The page's pairing with its computers (one key pair per relay, any number of
// devices, §2.2), kept where the old shell keeps it (store "pairings", key =
// relay), and the invitation formats of `webacp link` (§2.2.1).
import type { KvBackend } from '../storage.ts';
import type { Pairing } from '../../../clients/ts/pairing.ts';
import { isObject } from './util.ts';

export async function loadPairing(kv: KvBackend, relay: string): Promise<Pairing | null> {
	try {
		const stored: any = await kv.get('pairings', relay);
		const valid = isObject(stored) && typeof stored.key === 'string' && isObject(stored.keys) && Array.isArray(stored.devices);
		if (!valid) return null;
		const devices = stored.devices.filter((d: unknown) => isObject(d) && typeof d.id === 'string');
		return { ...stored, devices } as Pairing;
	} catch {
		return null;
	}
}

export const savePairing = (kv: KvBackend, pairing: Pairing) => kv.set('pairings', pairing.relay, pairing).catch(() => {});
export const forgetPairing = (kv: KvBackend, relay: string) => kv.delete('pairings', relay).catch(() => {});

const INVITE = /^[A-Za-z0-9_-]{16,64}$/;
const RELAY = /^wss?:\/\/[^\s/?#]+\/?$/;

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
	const relay = params.get('relay') ?? undefined;
	return { invite, relay: relay && RELAY.test(relay) ? relay.replace(/\/$/, '') : undefined };
}

/** What the address names: `#join=…[&relay=…]` (an invitation, used once and dropped) and `#c=<session>` (a conversation). */
export function parseHash(hash: string): { invite?: string; relay?: string; open?: string } {
	const params = new URLSearchParams(hash.replace(/^#/, ''));
	const invite = params.get('join') ?? undefined;
	const relay = params.get('relay') ?? undefined;
	const open = params.get('c') ?? undefined;
	return {
		...(invite && INVITE.test(invite) ? { invite } : {}),
		...(relay && RELAY.test(relay) ? { relay: relay.replace(/\/$/, '') } : {}),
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
