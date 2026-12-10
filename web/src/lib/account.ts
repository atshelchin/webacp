// Signing in with a wallet (sub3.dev), webacp PROTOCOL.md §2.8: a computer
// that signed in with the same wallet (`webacp login`) is found without a
// pairing code. The person signs one message in their wallet that lets this
// browser's key (the same non-extractable key pairing uses) act for them on
// this site for 30 days; each computer checks that signature itself before
// it lets this page near an agent.

import { deviceIdOf } from './e2e.ts';
import { httpBase } from './pairing.ts';

/** What a sign-in gives this page, kept per relay. */
export interface Account {
	/** The wallet address as sub3 gives it (checksummed). */
	address: string;
	/** The sub3 session token: the relay's proof of who signed in (7 days). */
	token: string;
	/** Unix seconds. */
	expiresAt: number;
	/** The signed message and signature: each computer's proof (30 days). */
	grant: { message: string; signature: string };
	/** The browser key it was signed for. */
	key: string;
	/** Unix seconds. */
	keyExpiresAt: number;
}

export interface AccountDevice {
	id: string;
	pub: string;
	name: string;
	since: number;
	online: boolean;
}

export interface AccountState {
	first?: number;
	trialEnds?: number | null;
	member?: boolean | null;
	memberEnds?: number | null;
	allowed?: boolean;
	upgrade?: string;
}

/** Where sign-in happens: sub3.dev, or another sub3 for development
 * (`localStorage['webacp.sub3']`, e.g. https://sub3.dev/sandbox). */
export const sub3Base = () => (localStorage.getItem('webacp.sub3') ?? 'https://sub3.dev').replace(/\/$/, '');

const storeKey = (relay: string) => `webacp.account.${relay}`;

export function loadAccount(relay: string): Account | null {
	try {
		return JSON.parse(localStorage.getItem(storeKey(relay)) ?? 'null');
	} catch {
		return null;
	}
}
export const saveAccount = (relay: string, account: Account) => localStorage.setItem(storeKey(relay), JSON.stringify(account));
export const forgetAccount = (relay: string) => localStorage.removeItem(storeKey(relay));

/** Whether the sign-in still works for `key`: the relay's token and the
 * computers' permission both a minute from ending, or more. */
export function usable(account: Account | null, key: string | undefined): account is Account {
	const soon = Date.now() / 1000 + 60;
	return !!account && account.key === key && account.expiresAt > soon && account.keyExpiresAt > soon;
}

/** Open sub3's sign-in (a pop-up, sub3 spec §3.1) asking that `key` may act
 * for the person here; resolves with the checked result. */
export function signIn(key: string): Promise<Account> {
	const base = sub3Base();
	const sub3 = new URL(base).origin;
	const lang = navigator.language || 'en';
	const url = `${base}/login?key=ed25519:${key}&lang=${encodeURIComponent(lang)}`;
	const popup = window.open(url, 'sub3', 'popup,width=460,height=760');
	if (!popup) return Promise.reject(new Error('The browser blocked the sign-in window: allow pop-ups for this site and try again'));
	return new Promise((resolve, reject) => {
		const done = () => {
			removeEventListener('message', onMessage);
			clearInterval(watch);
		};
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== sub3 || event.source !== popup) return;
			const data = event.data;
			if (data?.type === 'sub3:ready') popup.postMessage({ type: 'sub3:hello' }, sub3);
			else if (data?.type === 'sub3:cancel') {
				done();
				reject(new Error(data.reason === 'cancelled' ? 'Sign-in cancelled' : `Sign-in stopped: ${data.reason}`));
			} else if (data?.type === 'sub3:result') {
				done();
				try {
					resolve(checked(data.result, key));
				} catch (error) {
					reject(error);
				}
			}
		};
		// Closed without an answer.
		const watch = setInterval(() => {
			if (popup.closed) {
				done();
				reject(new Error('The sign-in window was closed'));
			}
		}, 500);
		addEventListener('message', onMessage);
	});
}

/** The result, if it is what this page asked for: this site, this key. The
 * computers check the signature; this only catches a mix-up early. */
function checked(result: any, key: string): Account {
	const message: string = result?.siwe?.message ?? '';
	const lines = message.split('\n');
	const resources = lines.slice(lines.indexOf('Resources:') + 1);
	if (resources[0] !== `- ${location.origin}` || resources[1] !== `- urn:sub3:key:ed25519:${key}`) {
		throw new Error('The sign-in was not for this site and this browser');
	}
	return {
		address: result.address,
		token: result.token,
		expiresAt: result.expiresAt,
		grant: { message, signature: result.siwe.signature },
		key,
		keyExpiresAt: result.keyExpiresAt
	};
}

export class SignInExpired extends Error {}

/** The signed-in wallet's computers (each checked: its key is its id), and
 * its free week or membership. */
export async function accountDevices(relay: string, account: Account): Promise<{ devices: AccountDevice[]; account: AccountState }> {
	const response = await fetch(`${httpBase(relay)}/v1/devices`, { headers: { Authorization: `Bearer ${account.token}` } });
	const body = await response.json().catch(() => ({}));
	if (response.status === 401) throw new SignInExpired(body.error ?? 'Sign in again');
	if (!response.ok) throw new Error(body.error ?? `The relay answered ${response.status}`);
	const devices: AccountDevice[] = [];
	for (const d of body.devices ?? []) {
		// A relay cannot slip in a device whose key is not its id.
		if (d.pub && (await deviceIdOf(d.pub)) === d.id) devices.push(d);
	}
	return { devices, account: body.account ?? {} };
}

/** Tell the relay too, so computers that are off refuse it as well. */
export async function revokeAtRelay(relay: string, account: Account, what: { key: string } | { before: number }) {
	await fetch(`${httpBase(relay)}/v1/account/revoke`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${account.token}`, 'content-type': 'application/json' },
		body: JSON.stringify(what)
	}).catch(() => {});
}

/** The payment page in a relay's `upgrade_required: …` reason. */
export const upgradeUrl = (reason: string) => /https?:\/\/\S+/.exec(reason)?.[0] ?? '';

/** "Chrome on macOS": how this browser shows in a computer's list. */
export function browserLabel(): string {
	const ua = navigator.userAgent;
	const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
	const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
	return os ? `${browser} on ${os}` : browser;
}
