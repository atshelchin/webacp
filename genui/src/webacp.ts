// The WebACP wire level (docs/PROTOCOL.md of webacp 0.8.0): pairing, accounts
// (the owner's computers, §2.8), signed connection URLs, end-to-end encryption
// and a JSON-RPC 2.0 connection. Knows nothing about GenUI or the page's UI. Ported from the
// webacp reference client (MIT). The connection itself (JSON-RPC over the relay, end-to-end
// encryption) is ./webacp-connection.ts: a chunk the page preloads, needed once it connects.

const enc = new TextEncoder();

export const PUBLIC_RELAY = 'wss://relay.webacp.dev';
/** Relay limit is 32 MiB per frame; e2e base64 costs a third (§2.5, §7). */
export const MAX_MESSAGE = 24 * 1024 * 1024;

// ---- Encoding and identities ------------------------------------------------

export const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let text = '';
	for (const b of view) text += String.fromCharCode(b);
	return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Throws on anything that is not base64url. */
export const unb64url = (text: string): Uint8Array<ArrayBuffer> => {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
	const base = text.replace(/-/g, '+').replace(/_/g, '/');
	const raw = atob(base + '='.repeat((4 - (base.length % 4)) % 4));
	return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));

/** SHA-256 of the raw key, first 15 bytes, lowercase base32 (§2.2). */
export async function deviceIdOf(devicePub: string): Promise<string> {
	const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
	let out = '';
	let buffer = 0;
	let bits = 0;
	for (const byte of (await sha256(unb64url(devicePub))).slice(0, 15)) {
		buffer = ((buffer << 8) | byte) & 0xffff;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			out += alphabet[(buffer >> bits) & 31];
		}
	}
	return out;
}

/** The six digits both sides show after pairing, `"123 456"` (§2.2). */
export async function checkCode(pageKey: string, devicePub: string): Promise<string> {
	const digest = await sha256(enc.encode(`webacp/pair-check/v1\n${pageKey}\n${devicePub}`));
	const n = new DataView(digest.buffer).getUint32(0) % 1_000_000;
	const six = String(n).padStart(6, '0');
	return `${six.slice(0, 3)} ${six.slice(3)}`;
}

// ---- Pairing (HTTP) ---------------------------------------------------------

export interface Device {
	id: string;
	name?: string;
	/** Ed25519 public key, base64url; checked against `id` when stored. */
	pub?: string;
}

/** What a page keeps per relay: one key pair for any number of devices. */
export interface Pairing {
	relay: string;
	keys: CryptoKeyPair;
	/** The public key, base64url (43 characters). */
	key: string;
	devices: Device[];
	current?: string;
}

export type PairingStatus =
	| { status: 'pending' }
	| { status: 'approved'; device: string; devicePub?: string; deviceName?: string }
	| { status: 'rejected' }
	| { status: 'expired' };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** `wss://host/` → `https://host`. */
export const httpBase = (relay: string) => relay.replace(/\/+$/, '').replace(/^ws/, 'http');

/** A fresh Ed25519 pair whose private key cannot be exported (§2.1). */
export async function newPairing(relay: string): Promise<Pairing> {
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	return { relay, keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)), devices: [] };
}

async function json(response: Response): Promise<any> {
	try {
		return await response.json();
	} catch {
		return null;
	}
}

/** `POST /v1/pair`; `invite` comes from a device's QR code (§2.2.1). */
export async function requestPairing(fetch: Fetch, pairing: Pairing, name: string, invite?: string) {
	const response = await fetch(`${httpBase(pairing.relay)}/v1/pair`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ key: pairing.key, name: name.slice(0, 80), ...(invite ? { invite } : {}) }),
	});
	const body = await json(response);
	if (!response.ok || typeof body?.code !== 'string') {
		throw new Error(typeof body?.error === 'string' ? body.error : `The relay answered ${response.status}`);
	}
	return { code: body.code as string, expires: typeof body.expires === 'number' ? body.expires : Date.now() + 600_000 };
}

export async function pairingStatus(fetch: Fetch, pairing: Pairing, code: string): Promise<PairingStatus> {
	const response = await fetch(`${httpBase(pairing.relay)}/v1/pair/status?code=${encodeURIComponent(code)}&key=${pairing.key}`);
	if (response.status === 404) return { status: 'expired' };
	if (!response.ok) throw new Error(`The relay answered ${response.status}`);
	const body = await json(response);
	if (body?.status === 'approved' && typeof body.device === 'string') {
		return {
			status: 'approved',
			device: body.device,
			devicePub: typeof body.devicePub === 'string' ? body.devicePub : undefined,
			deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
		};
	}
	if (body?.status === 'rejected') return { status: 'rejected' };
	return { status: 'pending' };
}

/** `device=…&key=…&ts=…&sig=…`, signed now (§2.3). */
export async function signedQuery(pairing: Pairing, device: string, now = Date.now()): Promise<string> {
	const text = `webacp/connect/v1\n${device}\n${now}`;
	const sig = b64url(await crypto.subtle.sign('Ed25519', pairing.keys.privateKey, enc.encode(text)));
	return `device=${encodeURIComponent(device)}&key=${pairing.key}&ts=${now}&sig=${sig}`;
}

/** `token`: a sub3 session token, for a page that connects as the computer's owner (§2.8). */
export async function connectUrl(pairing: Pick<Pairing, 'relay' | 'keys' | 'key'>, device: string, token?: string): Promise<string> {
	return `${pairing.relay.replace(/\/+$/, '')}/v1/connect?${await signedQuery(pairing as Pairing, device)}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
}

// ---- Accounts (§2.8) ------------------------------------------------------------

/** A computer of the signed-in owner, as the relay lists it (its id checked against its key). */
export interface OwnedDevice {
	id: string;
	pub: string;
	name: string;
	/** Unix ms: when it signed in. */
	since: number;
	online: boolean;
}

/** WebACP's own account of the owner (not the app's subscription): the free week, the membership. */
export interface WebAcpAccount {
	/** Unix ms; null when the relay asks for no membership. */
	trialEnds: number | null;
	member: boolean | null;
	/** Unix ms: when the membership ends (null: none, or a lifetime one). */
	memberEnds: number | null;
	/** Whether pages may connect to the owner's computers now. */
	allowed: boolean;
	/** Where to become a member (https, or http on this machine). Absent when the relay asks for none. */
	upgrade: string | null;
}

export type DevicesAnswer =
	| { kind: 'ok'; owner: string; devices: OwnedDevice[]; account: WebAcpAccount }
	/** The relay has no accounts: an older relay (its 404 has no CORS headers, so a browser sees a network error). */
	| { kind: 'unsupported' }
	/** The relay refused the sign-in (401): expired, another site's, or another sub3 environment. */
	| { kind: 'refused'; reason: string }
	| { kind: 'error'; reason: string };

const safeLink = (v: unknown): string | null =>
	typeof v === 'string' && v.length <= 2000 && (/^https:\/\/[^\s]+$/.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/[^\s]*$/.test(v)) ? v : null;

/** Whether the relay is there: every version answers OPTIONS on any path with 204 and CORS headers (its preflight). */
async function relayAnswers(fetch: Fetch, relay: string): Promise<boolean> {
	try {
		await fetch(`${httpBase(relay)}/v1/devices`, { method: 'OPTIONS' });
		return true;
	} catch {
		return false;
	}
}

/** `GET /v1/devices` with the owner's token: their computers (only those whose id matches their key) and WebACP account. */
export async function ownedDevices(fetch: Fetch, relay: string, token: string): Promise<DevicesAnswer> {
	const ask = () => fetch(`${httpBase(relay)}/v1/devices`, { headers: { authorization: `Bearer ${token}` } });
	let response: Response;
	try {
		response = await ask();
	} catch (error) {
		// Offline, or a relay before 0.4: its 404 carries no CORS headers. A relay that is there (it
		// answers OPTIONS) has no /v1/devices (asked once more, for a passing failure in between).
		if (!(await relayAnswers(fetch, relay))) return { kind: 'error', reason: errorText(error) };
		try {
			response = await ask();
		} catch {
			return { kind: 'unsupported' };
		}
	}
	const body = await json(response);
	if (response.status === 404) return { kind: 'unsupported' };
	if (response.status === 401 || response.status === 403) return { kind: 'refused', reason: typeof body?.error === 'string' ? body.error.slice(0, 200) : `The relay answered ${response.status}` };
	if (!response.ok || !body || typeof body !== 'object' || !Array.isArray(body.devices)) return { kind: 'error', reason: `The relay answered ${response.status}` };
	const devices: OwnedDevice[] = [];
	for (const d of body.devices.slice(0, 50)) {
		if (!d || typeof d.id !== 'string' || typeof d.pub !== 'string' || !/^[a-z2-7]{24}$/.test(d.id)) continue;
		// A relay could slip in a device that is not the one it names: never use one whose key is not its id.
		if ((await deviceIdOf(d.pub).catch(() => '')) !== d.id) continue;
		devices.push({ id: d.id, pub: d.pub, name: typeof d.name === 'string' ? d.name.slice(0, 80) : '', since: typeof d.since === 'number' ? d.since : 0, online: d.online === true });
	}
	const a = body.account && typeof body.account === 'object' ? body.account : {};
	return {
		kind: 'ok',
		owner: typeof body.owner === 'string' ? body.owner.toLowerCase() : '',
		devices,
		account: {
			trialEnds: typeof a.trialEnds === 'number' ? a.trialEnds : null,
			member: typeof a.member === 'boolean' ? a.member : null,
			memberEnds: typeof a.memberEnds === 'number' ? a.memberEnds : null,
			allowed: a.allowed !== false,
			upgrade: safeLink(a.upgrade),
		},
	};
}

/** `POST /v1/account/revoke`: the relay refuses `key` (or every sign-in before `before`) on all the owner's computers. */
export async function revokeAtRelay(fetch: Fetch, relay: string, token: string, what: { key: string } | { before: number }): Promise<boolean> {
	try {
		const response = await fetch(`${httpBase(relay)}/v1/account/revoke`, {
			method: 'POST',
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: JSON.stringify(what),
		});
		return response.ok;
	} catch {
		return false;
	}
}

/** The upgrade link in a 4005 reason (`upgrade_required: … at <url>`). */
export const upgradeLink = (reason: string): string | null => safeLink(/(https?:\/\/\S+?)[.)]?$/.exec(reason.trim())?.[1]);

/** Whether `device` is online, without connecting (§2.7); undefined when unknown. */
export async function presence(fetch: Fetch, pairing: Pairing, device: string): Promise<boolean | undefined> {
	try {
		const response = await fetch(`${httpBase(pairing.relay)}/v1/presence?${await signedQuery(pairing, device)}`);
		const body = response.ok ? await json(response) : null;
		return typeof body?.online === 'boolean' ? body.online : undefined;
	} catch {
		return undefined;
	}
}

const isLocal = (relay: string) => /^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(relay);

/** The commands to show the person: install + pair, or pair only (§2.2). */
export function installCommands(relay: string, code: string) {
	relay = relay.replace(/\/+$/, '');
	const http = isLocal(relay) ? httpBase(relay) : 'https://webacp.dev';
	const other = relay !== PUBLIC_RELAY && !isLocal(relay);
	const query = `pair=${encodeURIComponent(code)}${other ? `&relay=${encodeURIComponent(relay)}` : ''}`;
	return {
		unix: `curl -fsSL "${http}/install.sh?${query}" | sh`,
		windows: `irm "${http}/install.ps1?${query}" | iex`,
		installed: relay === PUBLIC_RELAY ? `webacp pair ${code}` : `webacp pair ${code} --relay ${relay}`,
	};
}

// ---- End-to-end encryption (§2.5) -------------------------------------------

export interface Offer {
	secret: CryptoKey;
	pub: string;
	params: { pub: string; sig: string; grant?: AccountGrant; label?: string };
}

/** The owner's permission for this browser's key (the signed sub3 sign-in, §2.8). */
export interface AccountGrant {
	message: string;
	signature: string;
}

export class RpcError extends Error {
	constructor(
		public code: number,
		message: string,
		public data?: unknown,
	) {
		super(message);
	}
}

/** Returned by an `onRequest` handler: the request is answered elsewhere (or no longer needs an answer). */
export const NO_REPLY = Symbol('no reply');

export type RpcId = number | string;
export type WebSocketLike = Pick<WebSocket, 'readyState' | 'send' | 'close'> & {
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number; reason: string }) => void) | null;
};
export type WebSocketFactory = (url: string) => WebSocketLike;

export interface ConnectionOptions {
	url: string;
	/** Encrypt end to end (§2.5). `account`: a page that came in as the computer's owner shows the
	 * owner's permission in its offer (§2.8); `send: false` leaves it out while the device is
	 * believed to remember this key (offered again, once, if the device refuses). */
	e2e?: { signingKey: CryptoKey; device: string; devicePub: string; account?: { grant: AccountGrant | null; label: string; send: boolean; onAccepted?(withGrant: boolean): void } };
	socket?: WebSocketFactory;
	/** How long the device has to answer an e2e offer. */
	handshakeTimeout?: number;
	/** `online` comes after the e2e handshake when encrypting. */
	onStatus(status: 'online' | 'offline' | 'closed', detail?: { code: number; reason: string }): void;
	/** A request from the agent or the device; resolve with the result, or throw (an RpcError keeps its code). */
	onRequest(method: string, params: unknown, id: RpcId): Promise<unknown>;
	onNotification(method: string, params: unknown): void;
	/** A response to a request this connection did not send (an earlier connection's, after a resume, §3.7). */
	onStrayResponse?(id: RpcId, outcome: { result?: unknown; error?: RpcError }): void;
}

/** E2e failures, decided by the page. (The relay's 4005 is "upgrade required", §2.8: only
 * from `_webacp/closed`, so the two are told apart by where they come from.) */
export const CLOSE_E2E_FAILED = 4095;
/** The device refused the owner's permission in the offer (`_webacp/e2e/refused`, §2.8); the reason is the device's. */
export const CLOSE_ACCOUNT_REFUSED = 4096;
/** The relay's: the WebACP free week is over and the owner is not a member (§2.8). */
export const CLOSE_UPGRADE_REQUIRED = 4005;

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
