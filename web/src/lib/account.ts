// Signing in with a wallet (sub3.dev), webacp PROTOCOL.md §2.8: a computer
// that signed in with the same wallet (`webacp login`) is found without a
// pairing code. The person signs one message in their wallet that lets this
// browser's key (the same non-extractable key pairing uses) act for them on
// this site for 30 days; each computer checks that signature itself before
// it lets this page near an agent. Keeping the sign-in (per relay) is this
// site's; the sign-in itself (clients/ts/sub3.ts) and asking the relay
// (clients/ts/accounts.ts) are the shared browser client's.

import { relayTimeout } from './pairing.ts';
import { type OwnedDevice, type WebAcpAccount, ownedDevices, revokeAtRelay as revokeAt } from '../../../clients/ts/accounts.ts';
import { type Sub3Session, Sub3Error, createSub3 } from '../../../clients/ts/sub3.ts';

/** What a sign-in gives this page, kept per relay. */
export interface Account {
	/** The wallet address, lowercase (sign-ins before the shared client kept it checksummed). */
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
 * for the person here; resolves with the checked result. The pop-up, its
 * handshake and the checks (the session token's signature, issuer, audience
 * and address; the grant's site, signer and key) are the shared sub3 client's
 * (clients/ts/sub3.ts); this site keeps no product and stores nothing there. */
export async function signIn(key: string): Promise<Account> {
	const sub3 = createSub3({ site: sub3Base(), lang: navigator.language || 'en' }, { prefs: null });
	let session: Sub3Session;
	try {
		session = await sub3.login({ key, mode: 'popup-only' });
	} catch (error) {
		throw new Error(signInError(error));
	}
	const grant = session.grant;
	if (!grant || grant.key !== key) throw new Error(NOT_OURS);
	return { address: session.address, token: session.token, expiresAt: session.expiresAt, grant: { message: grant.message, signature: grant.signature }, key, keyExpiresAt: grant.expiresAt };
}

const NOT_OURS = 'The sign-in was not for this site and this browser';

function signInError(error: unknown): string {
	if (!(error instanceof Sub3Error)) return error instanceof Error ? error.message : String(error);
	switch (error.code) {
		case 'blocked':
			return 'The browser blocked the sign-in window: allow pop-ups for this site and try again';
		case 'cancelled':
			return error.reason === 'cancelled' ? 'Sign-in cancelled' : `Sign-in stopped: ${error.reason}`;
		case 'closed':
			return 'The sign-in window was closed';
		case 'timeout':
			return 'The sign-in window was left open too long: try again';
		case 'invalid':
			return NOT_OURS;
		default:
			return `Sign-in failed: ${error.message}`;
	}
}

export class SignInExpired extends Error {}

/** The signed-in wallet's computers (each checked: its key is its id), and
 * its free week or membership. */
export async function accountDevices(relay: string, account: Account, signal?: AbortSignal): Promise<{ devices: OwnedDevice[]; account: WebAcpAccount }> {
	const deadline = relayTimeout(signal);
	const answer = await ownedDevices((url, init) => fetch(url, { ...init, signal: deadline }), relay, account.token);
	if (answer.kind === 'ok') return { devices: answer.devices, account: answer.account };
	if (answer.kind === 'refused' && answer.status === 401) throw new SignInExpired(answer.reason);
	throw new Error(answer.kind === 'unsupported' ? 'This relay has no wallet sign-in (it is older than 0.4)' : answer.reason);
}

/** Tell the relay too, so computers that are off refuse it as well. */
export async function revokeAtRelay(relay: string, account: Account, what: { key: string } | { before: number }) {
	await revokeAt(fetch, relay, account.token, what);
}
