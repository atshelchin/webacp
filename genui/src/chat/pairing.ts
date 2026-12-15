// The page's pairing with its computers (one key pair per relay, any number of
// devices, §2.2), kept where the old shell keeps it (store "pairings", key =
// relay). The invitation formats of `webacp link` (§2.2.1) are the shared
// client's (clients/ts/invitation.ts).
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
