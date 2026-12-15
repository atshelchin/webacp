// A page that connects as the computer's owner (docs/PROTOCOL.md §2.8): the
// owner's computers as the relay lists them, revoking at the relay, the
// relay's "upgrade required", and the label a page shows in a computer's list.
// Signing in itself (sub3's pop-up) and where the sign-in is kept are the app's.

import { deviceIdOf } from './keys.ts';
import { type Fetch, httpBase } from './pairing.ts';
import { errorText } from './rpc.ts';

/** The owner's permission for this browser's key: the signed sub3 sign-in,
 * which each computer checks for itself before it accepts the offer (§2.8). */
export interface AccountGrant {
	message: string;
	signature: string;
}

/** A computer of the signed-in owner, as the relay lists it (its id checked against its key). */
export interface OwnedDevice {
	id: string;
	pub: string;
	name: string;
	/** Unix ms: when it signed in. */
	since: number;
	online: boolean;
}

/** WebACP's own account of the owner (not an app's subscription): the free week, the membership. */
export interface WebAcpAccount {
	/** Unix ms; null when the relay asks for no membership. */
	trialEnds: number | null;
	member: boolean | null;
	/** Unix ms: when the membership ends (null: none, or a lifetime one). */
	memberEnds: number | null;
	/** Whether pages may connect to the owner's computers now. */
	allowed: boolean;
	/** Where to become a member (https, or http on this machine). Null when the relay asks for none. */
	upgrade: string | null;
}

export type DevicesAnswer =
	| { kind: 'ok'; owner: string; devices: OwnedDevice[]; account: WebAcpAccount }
	/** The relay has no accounts: an older relay (its 404 has no CORS headers, so a browser sees a network error). */
	| { kind: 'unsupported' }
	/** The relay refused the sign-in (401: expired, another site's, another sub3 environment; or 403). */
	| { kind: 'refused'; status: number; reason: string }
	| { kind: 'error'; reason: string };

/** A link the page may show: https, or http on this machine. Anything else
 * from the relay is dropped rather than put in front of the person. */
const safeLink = (v: unknown): string | null =>
	typeof v === 'string' && v.length <= 2000 && (/^https:\/\/[^\s]+$/.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/[^\s]*$/.test(v)) ? v : null;

async function json(response: Response): Promise<any> {
	try {
		return await response.json();
	} catch {
		return null;
	}
}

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
	if (response.status === 401 || response.status === 403) {
		return { kind: 'refused', status: response.status, reason: typeof body?.error === 'string' ? body.error.slice(0, 200) : `The relay answered ${response.status}` };
	}
	if (!response.ok || !body || typeof body !== 'object' || !Array.isArray(body.devices)) {
		return { kind: 'error', reason: typeof body?.error === 'string' ? body.error.slice(0, 200) : `The relay answered ${response.status}` };
	}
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

/** `POST /v1/account/revoke`: the relay refuses `key` (or every sign-in before
 * `before`) too, so it holds while a computer is off (§2.8). */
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

/** The payment page in a relay's close reason (`upgrade_required: … at <url>`, §2.8). */
export const upgradeLink = (reason: string): string | null => safeLink(/(https?:\/\/\S+?)[.)]?$/.exec(reason.trim())?.[1]);

/** How this browser names itself in a computer's list (the offer's `label`,
 * §2.8): its family and platform, nothing more ("Chrome on macOS",
 * "iPhone 上的 Safari"). */
export function browserLabel(ua: string = navigator.userAgent, lang: 'en' | 'zh' = 'en'): string {
	const family = /Edg\//.test(ua)
		? 'Edge'
		: /OPR\/|Opera/.test(ua)
			? 'Opera'
			: /Firefox\/|FxiOS/.test(ua)
				? 'Firefox'
				: /Chrome\/|CriOS/.test(ua)
					? 'Chrome'
					: /Safari\//.test(ua)
						? 'Safari'
						: lang === 'zh'
							? '浏览器'
							: 'Browser';
	const platform = /iPhone/.test(ua)
		? 'iPhone'
		: /iPad/.test(ua)
			? 'iPad'
			: /Android/.test(ua)
				? 'Android'
				: /CrOS/.test(ua)
					? 'ChromeOS'
					: /Mac OS X|Macintosh/.test(ua)
						? 'macOS'
						: /Windows/.test(ua)
							? 'Windows'
							: /Linux/.test(ua)
								? 'Linux'
								: '';
	if (!platform) return family;
	return lang === 'zh' ? `${platform} 上的 ${family}` : `${family} on ${platform}`;
}
