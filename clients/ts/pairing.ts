// Pairing a page with devices and signing what it asks the relay
// (docs/PROTOCOL.md §2.2, §2.3, §2.7). One key pair per relay, for any number
// of devices. Where a pairing is kept is the app's business: these functions
// only make and use one. `fetch` is passed in so a test or a program can
// stand in for the browser's.

import { b64url } from './base64url.ts';
import { checkCode, commitment, deviceIdOf, newNonce, newPageKey, validNonce } from './keys.ts';

export const PUBLIC_RELAY = 'wss://relay.webacp.dev';

/** Only the canonical code returned by the relay may enter a terminal command. */
export function pairingCode(value: unknown): string {
	if (typeof value !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(value)) {
		throw new Error('The relay returned an invalid pairing code');
	}
	return value;
}

export interface Device {
	id: string;
	/** The computer's name, as the device gave it. */
	name?: string;
	/** The device's Ed25519 public key, base64url: needed for end-to-end
	 * encryption (§2.5); checked against `id` before it is kept. */
	pub?: string;
}

/** What a page keeps per relay: one key pair for any number of devices. */
export interface Pairing {
	relay: string;
	keys: CryptoKeyPair;
	/** The public key, base64url (43 characters). */
	key: string;
	devices: Device[];
	/** The device the page uses now. */
	current?: string;
}

/** A pairing being made (§2.2): its code, and what the page keeps for the
 * check until the person approved. Kept in memory only: after a reload the
 * page asks for a new code. */
export interface PairingRequest {
	code: string;
	expires: number;
	/** The origin the relay records for this page (`''`: a program). */
	origin: string;
	/** The page's secret nonce: committed to, revealed once the computer answered. */
	nonce: string;
	/** Fixed before the reveal: the computer's key and nonce, and the six digits. */
	check?: { device: string; devicePub: string; nonce: string; code: string };
	/** The nonce went out (`POST /v1/pair/reveal`). */
	revealed?: boolean;
}

/** Why a pairing ended without a computer: the computer said no; its
 * webacp, or the relay, is older than the pairing check (`device_outdated`);
 * the relay changed the computer's key or nonce during the check (`changed`). */
export type RejectReason = 'declined' | 'device_outdated' | 'page_outdated' | 'changed';

export type PairingStatus =
	| { status: 'pending' }
	/** The computer answered: show `checkCode`; the person compares it there and approves. */
	| { status: 'check'; device: string; devicePub: string; deviceName?: string; checkCode: string }
	| { status: 'approved'; device: string; devicePub?: string; deviceName?: string; checkCode?: string }
	| { status: 'rejected'; reason?: RejectReason }
	| { status: 'expired' };

/** What to tell the person when a pairing ended with `reason`. */
export function rejectionText(reason: RejectReason | undefined): string {
	switch (reason) {
		case 'device_outdated':
			return "That computer's webacp is older than this page's pairing check. Update it (`webacp update`), then pair again with a new code.";
		case 'page_outdated':
			return 'The computer refused this page: it pairs only with pages that use the current pairing check.';
		case 'changed':
			return "Something between this page and the computer changed the computer's key during the check. Nothing was added; try again, and if it happens again, do not use this relay.";
		default:
			return 'The computer declined the pairing.';
	}
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A single pairing attempt. Only status reads are retried, at the caller's normal polling interval. */
export function pairingFetch(fetch: Fetch, signal: AbortSignal): Fetch {
	let failures = 0;
	return async (url, init) => {
		signal.throwIfAborted();
		const timeout = AbortSignal.timeout(15_000);
		try {
			const response = await fetch(url, { ...init, signal: AbortSignal.any([signal, timeout]) });
			if (response.status < 500 && response.status !== 429) {
				failures = 0;
				return response;
			}
			throw new Error(`The relay answered ${response.status}`);
		} catch (error) {
			if (signal.aborted || init?.method === 'POST' || ++failures >= 3) throw error;
			return Response.json({ status: 'pending' });
		}
	};
}

/** `wss://host/` → `https://host`. */
export const httpBase = (relay: string) => relay.replace(/\/+$/, '').replace(/^ws/, 'http');

/** A page key for `relay`, paired with no device yet. */
export async function newPairing(relay: string): Promise<Pairing> {
	return { relay, ...(await newPageKey()), devices: [] };
}

/** The body as JSON, or null: a relay error page is not JSON. */
async function json(response: Response): Promise<any> {
	try {
		return await response.json();
	} catch {
		return null;
	}
}

/** The origin a browser's requests carry, which the relay records: `''`
 * where there is none (a program). */
const ownOrigin = () => (typeof location !== 'undefined' && typeof location.origin === 'string' ? location.origin : '');

/** `POST /v1/pair`: a pairing code for this page's key (§2.2), with the
 * commitment to a fresh secret nonce. `invite` comes from a device's QR code
 * (§2.2.1); that device then picks up the code by itself. `origin`: the
 * `Origin` the relay will record, the page's own by default. */
export async function requestPairing(fetch: Fetch, pairing: Pairing, name: string, invite?: string, origin: string = ownOrigin()): Promise<PairingRequest> {
	const nonce = newNonce();
	const response = await fetch(`${httpBase(pairing.relay)}/v1/pair`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ key: pairing.key, name: name.slice(0, 80), commit: await commitment(pairing.key, nonce), ...(invite ? { invite } : {}) }),
	});
	const body = await json(response);
	if (!response.ok || typeof body?.code !== 'string') {
		throw new Error(typeof body?.error === 'string' ? body.error : `The relay answered ${response.status}`);
	}
	return { code: pairingCode(body.code), expires: Math.min(Date.now() + 600_000, Number.isFinite(body.expires) ? body.expires : Infinity), origin, nonce };
}

const REASONS: RejectReason[] = ['device_outdated', 'page_outdated'];

/** `GET /v1/pair/status`, polled every 2 seconds while the person decides
 * (§2.2). Once the computer answered with its key and nonce, they are fixed
 * in `request` (with the six digits) and only then is the page's nonce
 * revealed: from then on the relay can change neither. The status says
 * `check` while the person compares, then `approved` with the same key. */
export async function pairingStatus(fetch: Fetch, pairing: Pairing, request: PairingRequest): Promise<PairingStatus> {
	const base = httpBase(pairing.relay);
	const response = await fetch(`${base}/v1/pair/status?code=${encodeURIComponent(request.code)}&key=${pairing.key}`);
	if (response.status === 404) return { status: 'expired' };
	if (!response.ok) throw new Error(`The relay answered ${response.status}`);
	const body = await json(response);
	const deviceName = typeof body?.deviceName === 'string' ? body.deviceName : undefined;
	if (body?.status === 'approved' && typeof body.device === 'string') {
		const { check } = request;
		// Approved without a check: a computer (or relay) older than it.
		if (!check) return { status: 'rejected', reason: 'device_outdated' };
		if (body.device !== check.device || body.devicePub !== check.devicePub) return { status: 'rejected', reason: 'changed' };
		return { status: 'approved', device: check.device, devicePub: check.devicePub, ...(deviceName ? { deviceName } : {}), checkCode: check.code };
	}
	if (body?.status === 'rejected') return { status: 'rejected', ...(REASONS.includes(body.reason) ? { reason: body.reason } : {}) };
	if (body?.status !== 'check') return { status: 'pending' };

	const { device, devicePub, nonce } = body;
	if (typeof device !== 'string' || typeof devicePub !== 'string' || !validNonce(nonce) || (await deviceIdOf(devicePub).catch(() => '')) !== device) {
		return { status: 'rejected', reason: 'changed' };
	}
	if (!request.check) {
		request.check = { device, devicePub, nonce, code: await checkCode(request.origin, pairing.key, devicePub, request.nonce, nonce) };
	} else if (request.check.device !== device || request.check.devicePub !== devicePub || request.check.nonce !== nonce) {
		return { status: 'rejected', reason: 'changed' };
	}
	if (!request.revealed) {
		const revealed = await fetch(`${base}/v1/pair/reveal`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ code: request.code, key: pairing.key, nonce: request.nonce }),
		});
		if (revealed.ok) request.revealed = true;
		else if (revealed.status === 404) return { status: 'expired' };
		else if (revealed.status !== 409) {
			const refused = await json(revealed);
			throw new Error(typeof refused?.error === 'string' ? refused.error : `The relay answered ${revealed.status}`);
		}
	}
	return { status: 'check', device, devicePub, ...(deviceName ? { deviceName } : {}), checkCode: request.check.code };
}

/** The device an approved pairing names, once its key is known to be its own: the relay
 * must give `devicePub`, and the device id must be that key's hash (§2.2). Without the key a
 * page could not encrypt (§2.5), which every device requires: so such a pairing is refused. */
export async function approvedDevice(answer: Extract<PairingStatus, { status: 'approved' }>): Promise<Device> {
	if (!answer.devicePub) throw new Error("The relay did not send the computer's key, so nothing could be encrypted or checked. The computer was not added.");
	if ((await deviceIdOf(answer.devicePub).catch(() => '')) !== answer.device) {
		throw new Error("The key the relay sent is not this computer's (it does not match its id). The computer was not added.");
	}
	return { id: answer.device, ...(answer.deviceName ? { name: answer.deviceName } : {}), pub: answer.devicePub };
}

/** `device=…&key=…&ts=…&sig=…`, signed now (§2.3): valid for a few minutes,
 * so it is made afresh for each connection. */
export async function signedQuery(pairing: Pick<Pairing, 'keys' | 'key'>, device: string, now = Date.now()): Promise<string> {
	const text = `webacp/connect/v1\n${device}\n${now}`;
	const sig = b64url(await crypto.subtle.sign('Ed25519', pairing.keys.privateKey, new TextEncoder().encode(text)));
	return `device=${encodeURIComponent(device)}&key=${pairing.key}&ts=${now}&sig=${sig}`;
}

/** The address to open a connection to `device` (§2.3). `token`: a sub3
 * session token, for a page that connects as the computer's owner (§2.8). */
export async function connectUrl(pairing: Pick<Pairing, 'relay' | 'keys' | 'key'>, device: string, token?: string): Promise<string> {
	return `${pairing.relay.replace(/\/+$/, '')}/v1/connect?${await signedQuery(pairing, device)}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
}

/** Whether `device` is online, without connecting (§2.7); undefined when the
 * relay would not say (offline, not paired, an older relay). */
export async function presence(fetch: Fetch, pairing: Pairing, device: string): Promise<boolean | undefined> {
	try {
		const response = await fetch(`${httpBase(pairing.relay)}/v1/presence?${await signedQuery(pairing, device)}`);
		const body = response.ok ? await json(response) : null;
		return typeof body?.online === 'boolean' ? body.online : undefined;
	} catch {
		return undefined;
	}
}
