// The protocol's codes, mirrored from crates/webacp-proto/src/codes.rs (the
// relay's and the device's): why a socket closed (docs/PROTOCOL.md §2.4) and
// why a request was refused (§5). codes.test.ts checks them against both
// tables of the protocol.

/** WebSocket close codes. The relay sends each as `_webacp/closed {code,
 * reason}` first, then closes with it (§2.4). */
export const CLOSE = {
	/** The device connected again and its older socket was closed (device
	 * side only; a page never gets it). */
	REPLACED: 4000,
	/** Missing or malformed parameters, or a signature that does not verify. */
	BAD_REQUEST: 4001,
	/** `ts` is more than five minutes from the relay's clock. */
	CLOCK_SKEW: 4002,
	/** Not paired, paired with another website, or revoked. */
	NOT_PAIRED: 4003,
	/** The device closed this channel. */
	CLOSED_BY_DEVICE: 4004,
	/** Connected as an account: the free week is over and the owner is not a
	 * member (§2.8). */
	UPGRADE_REQUIRED: 4005,
	/** Page-local, never from the relay: the page gave up on end-to-end
	 * encryption (§2.5). */
	E2E_FAILED: 4095,
	/** Page-local, never from the relay: the device refused the owner's
	 * permission in the offer (`_webacp/e2e/refused`, §2.8). */
	ACCOUNT_REFUSED: 4096,
} as const;

/** JSON-RPC error codes the device answers with (§5). */
export const RPC = {
	/** Refused by the device's rules. */
	POLICY_DENIED: -32001,
	/** No agent available. */
	AGENT_UNAVAILABLE: -32002,
	/** The device takes only end-to-end encrypted connections, or the
	 * handshake failed. */
	E2E_REQUIRED: -32004,
	/** Connected as an account without (or no longer with) the owner's
	 * permission (§2.8). */
	ACCOUNT_REFUSED: -32005,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
} as const;
