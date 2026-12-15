// What code around a connection needs without the connection itself: errors,
// ids, limits and close codes. Small on purpose: an app can show and handle
// these before it loads ./connection.ts.

import { CLOSE } from './codes.ts';

export class RpcError extends Error {
	code: number;
	data?: unknown;
	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.code = code;
		this.data = data;
	}
}

export type RpcId = number | string;

/** Returned by an `onRequest` handler: the request is answered elsewhere
 * (`respond`), or no longer needs an answer. */
export const NO_REPLY = Symbol('no reply');

/** The relay's limit is 32 MiB per frame and end-to-end encryption costs a
 * third (base64): the largest message a page sends (§2.5, §7). */
// Keep in sync with pages/e2e.rs. Reserve 128 bytes for both envelopes
// and 16 bytes for the authentication tag before base64url encoding.
export const MAX_MESSAGE = ((32 * 1024 * 1024 - 128) / 4) * 3 - 16;

/** End-to-end encryption failed, as the page decided (§2.5). Not 4005: that
 * is the relay's "upgrade required" (§2.8), and the two must stay apart. */
export const CLOSE_E2E_FAILED = CLOSE.E2E_FAILED;
/** The device refused the owner's permission in the offer
 * (`_webacp/e2e/refused`, §2.8); the reason is the device's. */
export const CLOSE_ACCOUNT_REFUSED = CLOSE.ACCOUNT_REFUSED;
/** The relay's: the free week is over and the owner is not a member (§2.8);
 * only ever from `_webacp/closed`. */
export const CLOSE_UPGRADE_REQUIRED = CLOSE.UPGRADE_REQUIRED;

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
