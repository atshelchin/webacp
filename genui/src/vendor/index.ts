// The libraries the sandbox can ask for with `await genui.lib(name)`. Each has a
// bundle built from `src/vendor/<name>.entry.ts`, which must assign its API to
// `globalThis.GenUILib[name]`. `summary` is one line for the agent.
export const VENDOR_LIBS: Record<string, { summary: string }> = {
	// name: { summary },
	three: { summary: 'three.js 0.187 — { THREE, OrbitControls, GLTFLoader, RoomEnvironment }; usually through genui.three()' },
	matter: { summary: 'matter-js 0.20 — the Matter namespace (Engine, Bodies, Composite, Runner…); usually through genui.physics()' },
	d3: { summary: 'd3 7.9 — the whole d3 namespace (select, scales, axes, shapes, force, geo…), for custom data drawings' },
	katex: { summary: 'KaTeX 0.19 with its CSS and fonts — { render, renderToString }; genui.tex() renders every .tex element' },
	eth: { summary: 'viem 2.58 offline utilities — addresses/EIP-55, hex, keccak256, ABI encode/decode, EIP-712, EIP-191, units, signatures, tx, ERC-4337 hashes (no RPC)' },
	crypto: { summary: 'noble curves+hashes 1.x — p256 (DER, recovery), secp256k1, ed25519/x25519, sha2/sha3/keccak/ripemd160/blake, hmac/hkdf/pbkdf2/scrypt, base64/base58/bech32' },
	pq: { summary: '@noble/post-quantum 0.8 (not independently audited) — ML-DSA, SLH-DSA, ML-KEM; Falcon (experimental, Round 3)' },
	webauthn: { summary: 'passkeys — parse attestationObject/authenticatorData/clientDataJSON, COSE keys, CBOR, DER↔raw, verifyAssertion (P-256)' },
	zip: { summary: 'inflate/deflate/gzip with output caps; unzip(bytes) → entries with bytes()/text() (reads .zip/.xlsx/.docx), crc32' },
	identicon: { summary: 'Nimiq identicons — svg(text), dataUrl(text), params(text): the avatar for any string or address' },
};
