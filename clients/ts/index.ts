// The browser side of the webacp protocol (docs/PROTOCOL.md §2–3), shared by
// webacp.dev (web/) and GenUI (genui/), imported by path: not a published
// package. Everything in one import, for scripts and tests. An app that splits
// its bundle imports the modules themselves instead, so that ./connection.ts
// and ./e2e.ts can stay out of its first load.
//
//   base64url.ts  the encoding of every key, signature and frame
//   keys.ts       the page's key, device ids, the check code (§2.1, §2.2)
//   pairing.ts    pairing, signed connect and presence URLs (§2.2, §2.3, §2.7)
//   invitation.ts the invitation of `webacp link`, from a QR code or a link (§2.2.1)
//   install.ts    the commands that install webacp and pair (§2.2)
//   agent-words.ts the agents' own words (permission answers, modes) in the person's language
//   accounts.ts   the owner's computers, revoking, labels (§2.8)
//   codes.ts      the protocol's close and error codes (§2.4, §5)
//   rpc.ts        errors, ids, limits, close codes
//   e2e.ts        the handshake and AES-GCM frames (§2.5)
//   connection.ts the JSON-RPC connection (§2.3–2.5, §3)
//   sub3.ts       the sub3 wallet sign-in accounts rest on (§2.8); plans and checkout
//   context.ts    what went into a conversation's context, and how to list it (§3.16)

export * from './base64url.ts';
export * from './keys.ts';
export * from './pairing.ts';
export * from './invitation.ts';
export * from './install.ts';
export * from './agent-words.ts';
export * from './accounts.ts';
export * from './codes.ts';
export * from './rpc.ts';
export * from './e2e.ts';
export * from './connection.ts';
export * from './sub3.ts';
export * from './context.ts';
