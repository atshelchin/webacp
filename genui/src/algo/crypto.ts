// The `crypto` sandbox library: noble curves + hashes (the same 1.x versions viem uses)
// and @scure/base encodings, under their own names. The few helpers at the end are
// one-liners over noble for what passkey work needs most (DER ↔ raw, P-256 recovery).
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { p256, p384, p521 } from '@noble/curves/nist';
import { secp256k1 } from '@noble/curves/secp256k1';
import { equalBytes } from '@noble/curves/abstract/utils';
import { blake2b, blake2s } from '@noble/hashes/blake2';
import { blake3 } from '@noble/hashes/blake3';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { ripemd160, sha1 } from '@noble/hashes/legacy';
import { pbkdf2, pbkdf2Async } from '@noble/hashes/pbkdf2';
import { scrypt, scryptAsync } from '@noble/hashes/scrypt';
import { sha224, sha256, sha384, sha512, sha512_256 } from '@noble/hashes/sha2';
import { keccak_256, keccak_512, sha3_224, sha3_256, sha3_384, sha3_512, shake128, shake256 } from '@noble/hashes/sha3';
import { bytesToHex, bytesToUtf8, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils';
import { base58, createBase58check, base64, base64nopad, base64url, base64urlnopad, bech32, bech32m, hex, utf8 } from '@scure/base';

type Bytes = Uint8Array;
type Hexish = Uint8Array | string;

/** ECDSA DER signature → 64-byte r‖s (P-256 / secp256k1 sizes). Throws on malformed DER. */
function derToRaw(der: Hexish): Bytes {
	return p256.Signature.fromDER(der).toCompactRawBytes();
}

/** 64-byte r‖s → ECDSA DER. */
function rawToDer(raw: Hexish): Bytes {
	return p256.Signature.fromCompact(raw).toDERRawBytes();
}

/** Both P-256 public keys (uncompressed, 65 bytes) that a signature over `msgHash` can
 * come from, index = recovery bit; null where none exists. WebAuthn gives no recovery
 * bit, so pick the candidate with a second signature or a known key/address. Accepts
 * raw r‖s (64 bytes) or DER. */
function p256RecoverPublicKeys(signature: Hexish, msgHash: Hexish): [Bytes | null, Bytes | null] {
	const bytes = typeof signature === 'string' ? hexToBytes(signature.replace(/^0x/, '')) : signature;
	const sig = bytes.length === 64 ? p256.Signature.fromCompact(bytes) : p256.Signature.fromDER(bytes);
	const one = (bit: number) => {
		try {
			return sig.addRecoveryBit(bit).recoverPublicKey(msgHash).toRawBytes(false);
		} catch {
			return null;
		}
	};
	return [one(0), one(1)];
}

export const crypto = {
	// curves (noble-curves 1.x API: sign(msgHash, priv), verify(sig, msgHash, pub), Signature, ProjectivePoint, utils)
	p256,
	p384,
	p521,
	secp256k1,
	ed25519,
	x25519,
	// hashes: fn(bytes | string) → bytes; fn.create() for streaming
	sha256,
	sha224,
	sha384,
	sha512,
	sha512_256,
	sha3_224,
	sha3_256,
	sha3_384,
	sha3_512,
	keccak_256,
	keccak_512,
	shake128,
	shake256,
	ripemd160,
	sha1,
	blake2b,
	blake2s,
	blake3,
	// MAC / KDF
	hmac,
	hkdf,
	pbkdf2,
	pbkdf2Async,
	scrypt,
	scryptAsync,
	// bytes
	randomBytes,
	bytesToHex,
	hexToBytes,
	utf8ToBytes,
	bytesToUtf8,
	concatBytes,
	equalBytes,
	// encodings (@scure/base coders: .encode(bytes) → string, .decode(string) → bytes; strict)
	base64,
	base64nopad,
	base64url,
	base64urlnopad,
	base58,
	base58check: createBase58check(sha256),
	bech32,
	bech32m,
	hex,
	utf8,
	// helpers
	derToRaw,
	rawToDer,
	p256RecoverPublicKeys,
};
