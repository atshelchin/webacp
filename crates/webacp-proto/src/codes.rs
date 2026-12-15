//! The codes of the protocol, in one place for the relay, the device and
//! (mirrored in `clients/ts/codes.ts`) pages: why a WebSocket closed
//! (`docs/PROTOCOL.md` §2.4) and why a request was refused (§5). A test in
//! `clients/ts` checks the mirror against both tables of the protocol.

/// WebSocket close codes. The relay sends each one first as
/// `_webacp/closed {code, reason}` (`crate::closed_notification`), then
/// closes with it.
pub mod close {
    /// The device connected again: its older socket is closed (device side
    /// only; a browser never gets it).
    pub const REPLACED: u16 = 4000;
    /// Missing or malformed parameters, or a signature that does not verify.
    pub const BAD_REQUEST: u16 = 4001;
    /// `ts` is more than five minutes from the relay's clock.
    pub const CLOCK_SKEW: u16 = 4002;
    /// Not paired, paired with another website, revoked, or (as an account)
    /// another account's computer.
    pub const NOT_PAIRED: u16 = 4003;
    /// The device closed this channel.
    pub const CLOSED_BY_DEVICE: u16 = 4004;
    /// A page that came in as an account: the free week is over and the
    /// owner is not a member (§2.8); the reason starts with
    /// `upgrade_required:`.
    pub const UPGRADE_REQUIRED: u16 = 4005;
    /// Page-local, never sent by the relay: the page itself gave up on
    /// end-to-end encryption (§2.5).
    pub const E2E_FAILED: u16 = 4095;
    /// Page-local, never sent by the relay: the device refused the owner's
    /// permission the page offered (`_webacp/e2e/refused`, §2.8).
    pub const ACCOUNT_REFUSED: u16 = 4096;
}

/// JSON-RPC error codes the device answers pages with.
pub mod rpc {
    /// Refused by the device's policy (cwd outside the roots, denied mode, …).
    pub const POLICY_DENIED: i64 = -32001;
    /// No agent: not started, failed to start, exited, or over the limit.
    pub const AGENT_UNAVAILABLE: i64 = -32002;
    /// This device requires end-to-end encryption, or the handshake failed.
    pub const E2E_REQUIRED: i64 = -32004;
    /// A page that came in as an account has not shown (or no longer has)
    /// the owner's permission (§14).
    pub const ACCOUNT_REFUSED: i64 = -32005;
    /// Standard JSON-RPC: the method is not known here.
    pub const METHOD_NOT_FOUND: i64 = -32601;
    /// Standard JSON-RPC: the parameters are wrong.
    pub const INVALID_PARAMS: i64 = -32602;
}
