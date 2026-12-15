// This page's pairings, kept in IndexedDB (docs/PROTOCOL.md §2.1): one
// non-extractable key pair per relay, for any number of devices. The protocol
// itself (pairing, signing, connecting) is the shared browser client in
// clients/ts/; this file only keeps what it makes, and asks with the
// browser's own fetch.

import {
	type Device as PairedDevice,
	type Pairing as SharedPairing,
	type PairingRequest,
	type PairingStatus,
	newPairing,
	type Fetch,
	pairingStatus as askStatus,
	presence as askPresence,
	requestPairing
} from '../../../clients/ts/pairing.ts';

export interface Device extends PairedDevice {
	/** Found through the wallet sign-in (account.ts), not paired. */
	via?: 'account';
	/** Paired, and reached, through this relay rather than the page's: a join link named it and
	 * the person agreed. It is this device's alone; the page's relay stays what it was. */
	relay?: string;
}

export interface Pairing extends SharedPairing {
	devices: Device[];
}

const DB = 'webacp';
const STORE = 'pairings';

function db(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open(DB, 1);
		open.onupgradeneeded = () => open.result.createObjectStore(STORE);
		open.onsuccess = () => resolve(open.result);
		open.onerror = () => reject(open.error);
	});
}

async function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
	const conn = await db();
	try {
		return await new Promise<T>((resolve, reject) => {
			const transaction = conn.transaction(STORE, mode);
			const request = run(transaction.objectStore(STORE));
			transaction.oncomplete = () => resolve(request.result as T);
			transaction.onabort = () => reject(transaction.error ?? request.error);
		});
	} finally {
		conn.close();
	}
}

export async function loadPairing(relay: string): Promise<Pairing | undefined> {
	const stored = await tx<(Pairing & { device?: string }) | undefined>('readonly', (s) => s.get(relay));
	if (!stored) return undefined;
	// Stored before pages could pair with several devices.
	if (!stored.devices) {
		stored.devices = stored.device ? [{ id: stored.device }] : [];
		stored.current = stored.device;
		delete stored.device;
	}
	return stored;
}
export const savePairing = (pairing: Pairing) => tx('readwrite', (s) => s.put(pairing, pairing.relay));
export const forgetPairing = (relay: string) => tx('readwrite', (s) => s.delete(relay));

/** Ask the relay for a pairing code, with this page's key (made if new).
 * `invite`: from a device's QR code (`webacp link`); that device then
 * picks up the code by itself. `through`: another relay than the page's,
 * for this one device (`via` is the pairing as that relay sees it: ask it
 * for the status). `request` holds the check's secret until it is done. */
export async function startPairing(relay: string, appName: string, existing?: Pairing, invite?: string, through?: string, ask: Fetch = fetch) {
	const pairing: Pairing = existing ?? (await newPairing(relay));
	const via = through ? relayFor(pairing, { id: '', relay: through }) : pairing;
	const request = await requestPairing(ask, via, appName, invite);
	return { pairing, via, request, code: request.code, expires: request.expires };
}

/** The pairing as seen by the relay `device` is reached through: the same key, its own relay if it has one. */
export const relayFor = (pairing: Pairing, device: Device): Pairing => (device.relay ? { ...pairing, relay: device.relay } : pairing);

export const pairingStatus = (pairing: Pairing, request: PairingRequest, ask: Fetch = fetch): Promise<PairingStatus> => askStatus(ask, pairing, request);

/** Whether `device` is online (`undefined`: the relay would not say). */
export const presence = (pairing: Pairing, device: string, signal?: AbortSignal) =>
	askPresence((url, init) => fetch(url, { ...init, signal: relayTimeout(signal) }), pairing, device);

export function relayTimeout(signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(15_000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
