// The `pq` sandbox library: @noble/post-quantum under its own names. Not independently
// audited (self-audited by its author); Falcon is Round 3, not the final FN-DSA standard.
import { falcon512, falcon512padded, falcon1024, falcon1024padded } from '@noble/post-quantum/falcon.js';
import { ml_dsa44, ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem512, ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import {
	slh_dsa_sha2_128f,
	slh_dsa_sha2_128s,
	slh_dsa_sha2_192f,
	slh_dsa_sha2_192s,
	slh_dsa_sha2_256f,
	slh_dsa_sha2_256s,
	slh_dsa_shake_128f,
	slh_dsa_shake_128s,
	slh_dsa_shake_192f,
	slh_dsa_shake_192s,
	slh_dsa_shake_256f,
	slh_dsa_shake_256s,
} from '@noble/post-quantum/slh-dsa.js';
import { equalBytes, randomBytes } from '@noble/post-quantum/utils.js';

export const pq = {
	// ML-DSA (FIPS 204): keygen(seed32?) → {publicKey, secretKey}; sign(msg, secretKey, {context?, extraEntropy?}); verify(sig, msg, publicKey, {context?})
	ml_dsa44,
	ml_dsa65,
	ml_dsa87,
	// SLH-DSA (FIPS 205), same interface; "f" = fast signing, "s" = small signatures (slow)
	slh_dsa_sha2_128f,
	slh_dsa_sha2_128s,
	slh_dsa_sha2_192f,
	slh_dsa_sha2_192s,
	slh_dsa_sha2_256f,
	slh_dsa_sha2_256s,
	slh_dsa_shake_128f,
	slh_dsa_shake_128s,
	slh_dsa_shake_192f,
	slh_dsa_shake_192s,
	slh_dsa_shake_256f,
	slh_dsa_shake_256s,
	// ML-KEM (FIPS 203): keygen(seed64?); encapsulate(publicKey) → {cipherText, sharedSecret}; decapsulate(cipherText, secretKey)
	ml_kem512,
	ml_kem768,
	ml_kem1024,
	// EXPERIMENTAL: Falcon Round 3, not FN-DSA (not final); same interface as ML-DSA
	falcon512,
	falcon1024,
	falcon512padded,
	falcon1024padded,
	randomBytes,
	equalBytes,
	experimental: ['falcon512', 'falcon1024', 'falcon512padded', 'falcon1024padded'] as readonly string[],
	audited: false,
};
