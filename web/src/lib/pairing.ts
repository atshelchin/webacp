// Pairing this page with devices, and signing requests (docs/PROTOCOL.md §2).
// One Ed25519 key pair per relay, non-extractable and kept in IndexedDB:
// scripts on this page can use it, nobody can copy the private key. The
// same key pairs with any number of devices.

import { b64url } from './e2e.ts';

export interface Device {
	id: string;
	/** The computer's name, as the device gave it. */
	name?: string;
	/** The device's Ed25519 public key: needed for end-to-end encryption. */
	pub?: string;
	/** Found through the wallet sign-in (account.ts), not paired. */
	via?: 'account';
}

export interface Pairing {
	relay: string;
	keys: CryptoKeyPair;
	/** The public key, base64url (32 bytes). */
	key: string;
	devices: Device[];
	/** The device this page uses now. */
	current?: string;
}

export type PairingStatus =
	| { status: 'pending'; expires: number }
	| { status: 'approved'; device: string; devicePub?: string; deviceName?: string }
	| { status: 'rejected' }
	| { status: 'expired' };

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
	return new Promise((resolve, reject) => {
		const request = run(conn.transaction(STORE, mode).objectStore(STORE));
		request.onsuccess = () => resolve(request.result as T);
		request.onerror = () => reject(request.error);
	});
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

/** `ws://host` → `http://host`, `wss://host` → `https://host`. */
export const httpBase = (relay: string) => relay.replace(/\/$/, '').replace(/^ws/, 'http');

/** Ask the relay for a pairing code, with this page's key (made if new).
 * `invite`: from a device's QR code (`webacp link`); that device then
 * picks up the code by itself. */
export async function startPairing(relay: string, appName: string, existing?: Pairing, invite?: string) {
	const pairing = existing ?? (await newPairing(relay));
	const response = await fetch(`${httpBase(relay)}/v1/pair`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ key: pairing.key, name: appName, ...(invite ? { invite } : {}) })
	});
	const body = await response.json();
	if (!response.ok) throw new Error(body.error ?? `The relay answered ${response.status}`);
	return { pairing, code: body.code as string, expires: body.expires as number };
}

export async function pairingStatus(pairing: Pairing, code: string): Promise<PairingStatus> {
	const url = `${httpBase(pairing.relay)}/v1/pair/status?code=${encodeURIComponent(code)}&key=${pairing.key}`;
	const response = await fetch(url);
	if (response.status === 404) return { status: 'expired' };
	if (!response.ok) throw new Error(`The relay answered ${response.status}`);
	return response.json();
}

/** This page's key for `relay`, new (no devices yet). */
export async function newPairing(relay: string): Promise<Pairing> {
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	return { relay, keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)), devices: [] };
}

/** `device=…&key=…&ts=…&sig=…`, signed now (valid for a few minutes). */
async function signedQuery(pairing: Pairing, device: string): Promise<string> {
	const ts = Date.now();
	const text = `webacp/connect/v1\n${device}\n${ts}`;
	const sig = b64url(await crypto.subtle.sign('Ed25519', pairing.keys.privateKey, new TextEncoder().encode(text)));
	return `device=${device}&key=${pairing.key}&ts=${ts}&sig=${sig}`;
}

/** With `token` (a wallet sign-in, PROTOCOL.md §2.8) instead of a pairing. */
export async function connectUrl(pairing: Pairing, device: string, token?: string): Promise<string> {
	const signed = await signedQuery(pairing, device);
	return `${pairing.relay.replace(/\/$/, '')}/v1/connect?${signed}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
}

/** Whether `device` is online (`undefined`: the relay would not say). */
export async function presence(pairing: Pairing, device: string): Promise<boolean | undefined> {
	try {
		const response = await fetch(`${httpBase(pairing.relay)}/v1/presence?${await signedQuery(pairing, device)}`);
		return response.ok ? (await response.json()).online : undefined;
	} catch {
		return undefined;
	}
}

/** Where the installers are: webacp.dev for the public relay; a
 * self-hosted relay serves them itself. */
const PUBLIC_RELAY = 'wss://relay.webacp.dev';
const isLocal = (relay: string) => /^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(relay);

/** Where the installers come from: webacp.dev, or a relay on this machine
 * while developing (it serves them too). */
export const installBase = (relay: string) => (isLocal(relay) ? httpBase(relay) : 'https://webacp.dev');

/** The commands that update an installed webacp (its settings stay). */
export function updateCommands(relay: string) {
	const http = installBase(relay.replace(/\/$/, ''));
	return { unix: `curl -fsSL ${http}/install.sh | sh`, windows: `irm ${http}/install.ps1 | iex` };
}

/** The commands that install webacp and pair, for each platform. */
export function installCommands(relay: string, code: string) {
	relay = relay.replace(/\/$/, '');
	const http = installBase(relay);
	// Another relay than the public one travels with the command.
	const other = relay !== PUBLIC_RELAY && !isLocal(relay);
	const query = `pair=${code}${other ? `&relay=${encodeURIComponent(relay)}` : ''}`;
	return {
		unix: `curl -fsSL "${http}/install.sh?${query}" | sh`,
		windows: `irm "${http}/install.ps1?${query}" | iex`,
		installed: relay === PUBLIC_RELAY ? `webacp pair ${code}` : `webacp pair ${code} --relay ${relay}`
	};
}
