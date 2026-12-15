// The signed-in account as the chat engine sees it for WebACP accounts (§2.8 of webacp): the session
// token and this browser's key permission, read whenever the engine needs them. Kept out of main.ts so
// the tests can join a real account (src/account/account.ts) to the engine.
//
// The token goes to the relay only when its issuer is the sub3 the relay trusts (`agent.sub3`). Since
// people sign in exactly there whenever connecting by account is on (config.ts `sub3Sites`), that holds
// by construction; `mismatch()` stays as the guard (and names the one fix: sign in again).
import type { Account } from './account.ts';
import type { AccountLink } from '../chat/types.ts';
import { unb64url } from '../../../clients/ts/base64url.ts';

export interface AccountLinkOptions {
	account: Account;
	/** The sub3 the relay trusts (`agent.sub3`). */
	relaySub3: string;
	browserKey(relay: string): Promise<{ keys: CryptoKeyPair; key: string }>;
	label: string;
	/** "Sign in again" text for a session from another issuer ({app}: its issuer, {relay}: `relaySub3`). */
	mismatchText(issuer: string, relay: string): string;
	/** This browser's permission was revoked: a new key, and the person signs in again. */
	revoked(): void;
}

/** The token's `iss`, without checking anything else ("" when unreadable). */
export function issuerOf(token: string): string {
	try {
		const iss = JSON.parse(new TextDecoder().decode(unb64url(token.split('.')[1] ?? ''))).iss;
		return typeof iss === 'string' ? iss : '';
	} catch {
		return '';
	}
}

export function accountLink(o: AccountLinkOptions): AccountLink {
	const { account } = o;
	return {
		session() {
			const now = account.session();
			if (!now) return null;
			const g = now.grant;
			return { address: now.address, token: now.token, grant: g ? { message: g.message, signature: g.signature, expires: g.expiresAt, key: g.key } : null };
		},
		mismatch() {
			const token = account.session()?.token;
			if (!token) return null;
			const iss = issuerOf(token);
			return iss === o.relaySub3 ? null : o.mismatchText(iss || account.signInSite, o.relaySub3);
		},
		browserKey: (relay) => o.browserKey(relay),
		label: o.label,
		signIn: () => account.signIn(),
		revoked: () => o.revoked(),
		// Called from a click: sub3's popup opens before anything is awaited.
		programGrant: (key, days, device) => account.programGrant(key, days, device).then((g) => ({ address: g.address, message: g.message, signature: g.signature, expires: g.expiresAt })),
	};
}
