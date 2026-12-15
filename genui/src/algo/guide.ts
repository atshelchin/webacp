// The `libs` guide topic: what the sandbox libraries offer and how to call them. The
// API lines are hand-written signatures; tests/algo-guide.test.ts checks that their
// names are exactly the keys of each library's API object, so the list cannot drift.
import { VENDOR_LIBS } from '../vendor/index.ts';

/** Per library: groups of "name(signature) → result" lines. */
export const LIB_API: Record<string, [string, string[]][]> = {
	eth: [
		['addresses', [
			'getAddress(addr) → EIP-55 checksummed (any case in; throws if not an address)', 'isAddress(addr, {strict?=true})', 'isAddressEqual(a, b)', 'checksumAddress(addr)',
			'getContractAddress({from, nonce} | {opcode:"CREATE2", from, salt, bytecode})', 'getCreateAddress({from, nonce})', 'getCreate2Address({from, salt, bytecode | bytecodeHash})',
			'publicKeyToAddress(pubHex)', 'privateKeyToAddress(privHex)', 'zeroAddress', 'zeroHash', 'maxUint256',
		]],
		['hex / bytes / numbers (Hex = "0x…" string, bytes = Uint8Array, big numbers = bigint)', [
			'toHex(value, {size?})', 'toBytes(value, {size?})', 'fromHex(hex, "string"|"number"|"bigint"|"boolean"|"bytes")', 'fromBytes(bytes, to)',
			'bytesToHex(bytes)', 'hexToBytes(hex)', 'hexToBigInt(hex, {signed?})', 'hexToNumber(hex)', 'hexToString(hex)', 'hexToBool(hex)',
			'numberToHex(n, {size?, signed?})', 'stringToHex(s)', 'stringToBytes(s)', 'bytesToString(bytes)', 'bytesToBigInt(bytes)', 'bytesToNumber(bytes)', 'boolToHex(b)',
			'isHex(v, {strict?})', 'isBytes(v)', 'size(v)', 'pad(v, {size?=32, dir?})', 'trim(v)', 'slice(v, start?, end?)', 'concat([a, b…])', 'toRlp(value)', 'fromRlp(hex, to?)',
		]],
		['hashing', ['keccak256(hexOrBytes) → Hex', 'sha256(hexOrBytes)', 'ripemd160(hexOrBytes)', 'namehash("vitalik.eth")', 'labelhash(label)']],
		['ABI (JSON ABI arrays or parseAbi output)', [
			'parseAbi(["function transfer(address to, uint256 amount) returns (bool)", …])', 'parseAbiItem(signature)', 'parseAbiParameters("address, uint256")', 'parseAbiParameter(s)',
			'formatAbiItem(item) → "transfer(address,uint256)"', 'getAbiItem({abi, name, args?})',
			'toFunctionSelector(sigOrItem) → "0xa9059cbb"', 'toFunctionSignature(item)', 'toEventSelector(sigOrItem) → topic0', 'toEventSignature(item)',
			'encodeAbiParameters(params, values) → Hex', 'decodeAbiParameters(params, data) → values', 'encodePacked(types, values)',
			'encodeFunctionData({abi, functionName, args})', 'decodeFunctionData({abi, data}) → {functionName, args}',
			'encodeFunctionResult({abi, functionName, result})', 'decodeFunctionResult({abi, functionName, data})',
			'encodeEventTopics({abi, eventName, args})', 'decodeEventLog({abi, data, topics}) → {eventName, args}', 'parseEventLogs({abi, logs, eventName?})',
			'encodeErrorResult({abi, errorName, args})', 'decodeErrorResult({abi, data})', 'encodeDeployData({abi, bytecode, args})', 'decodeDeployData({abi, bytecode, data})',
			'erc20Abi', 'erc721Abi', 'erc1155Abi',
		]],
		['EIP-712 / EIP-191', [
			'hashTypedData({domain, types, primaryType, message}) → Hex', 'hashDomain({domain, types})', 'hashStruct({data, primaryType, types})', 'domainSeparator({domain})',
			'getTypesForEIP712Domain({domain})', 'serializeTypedData(typedData) → JSON', 'validateTypedData(typedData) (throws)',
			'hashMessage(message | {raw}) → EIP-191 hash', 'toPrefixedMessage(message)',
		]],
		['units', ['parseEther("1.5") → wei bigint', 'parseGwei(s)', 'parseUnits(s, decimals)', 'formatEther(wei) → "1.5"', 'formatGwei(n)', 'formatUnits(n, decimals)']],
		['signatures (secp256k1; the async ones return Promises)', [
			'parseSignature(hex) → {r, s, v?, yParity}', 'serializeSignature({r, s, yParity})', 'parseCompactSignature(hex)', 'serializeCompactSignature(c)',
			'signatureToCompactSignature(sig)', 'compactSignatureToSignature(c)',
			'recoverAddress({hash, signature}) async', 'recoverPublicKey({hash, signature}) async', 'recoverMessageAddress({message, signature}) async',
			'recoverTypedDataAddress({...typedData, signature}) async', 'recoverTransactionAddress({serializedTransaction}) async',
			'verifyHash({address, hash, signature}) async', 'verifyMessage({address, message, signature}) async', 'verifyTypedData({address, ...typedData, signature}) async — EOA only (no ERC-1271: needs RPC)',
			'isErc6492Signature(sig)', 'parseErc6492Signature(sig)',
		]],
		['transactions / EIP-7702', [
			'serializeTransaction(tx, signature?) → Hex (keccak256 of it = tx hash)', 'parseTransaction(hex)',
			'hashAuthorization({chainId, address, nonce})', 'recoverAuthorizationAddress({authorization, signature?}) async', 'verifyAuthorization({address, authorization, signature?}) async',
		]],
		['local keys (lost when the widget closes)', [
			'generatePrivateKey() → Hex', 'privateKeyToAccount(pk) → {address, publicKey, signMessage, signTypedData, signTransaction, sign}',
			'sign({hash, privateKey}) async', 'signMessage({message, privateKey}) async', 'signTypedData({...typedData, privateKey}) async', 'signTransaction({transaction, privateKey}) async',
		]],
		['ERC-4337 user operations', [
			'getUserOperationHash({userOperation, entryPointAddress, entryPointVersion: "0.6"|"0.7"|"0.8"|"0.9", chainId})', 'getUserOperationTypedData({chainId, entryPointAddress, userOperation}) (0.8+)',
			'toPackedUserOperation(userOperation)', 'entryPoint06Address', 'entryPoint07Address', 'entryPoint08Address', 'entryPoint09Address',
		]],
	],
	crypto: [
		['curves (noble-curves 1.x API; msgHash = 32 bytes you hashed; p256 accepts high-S, secp256k1 requires low-S by default)', [
			'p256: getPublicKey(priv, compressed?=true), sign(msgHash, priv, {lowS?, prehash?}) → Signature {r, s, recovery}, verify(sig, msgHash, pub, {lowS?, prehash?}), getSharedSecret(priv, pub), utils.randomPrivateKey(), Signature.fromDER/fromCompact(…).toDERRawBytes()/toCompactRawBytes()/addRecoveryBit(b).recoverPublicKey(msgHash)/hasHighS()/normalizeS(), ProjectivePoint.fromHex(pub).toRawBytes(compressed)',
			'p384', 'p521', 'secp256k1 (same interface as p256)',
			'ed25519: getPublicKey(priv32), sign(msg, priv), verify(sig, msg, pub), utils.randomPrivateKey()', 'x25519: getPublicKey(priv), getSharedSecret(priv, pub)',
		]],
		['hashes: h(bytes | utf-8 string) → Uint8Array; h.create().update(…).digest() streams', [
			'sha256', 'sha224', 'sha384', 'sha512', 'sha512_256', 'sha3_224', 'sha3_256', 'sha3_384', 'sha3_512', 'keccak_256', 'keccak_512',
			'shake128(msg, {dkLen})', 'shake256(msg, {dkLen})', 'ripemd160', 'sha1 (legacy)', 'blake2b(msg, {dkLen?, key?})', 'blake2s', 'blake3(msg, {dkLen?})',
		]],
		['MAC / KDF', ['hmac(hash, key, msg)', 'hkdf(hash, ikm, salt, info, length)', 'pbkdf2(hash, password, salt, {c, dkLen})', 'pbkdf2Async(…) → Promise', 'scrypt(password, salt, {N, r, p, dkLen})', 'scryptAsync(…)']],
		['bytes', ['randomBytes(n) (crypto.getRandomValues)', 'bytesToHex(b) (no 0x)', 'hexToBytes(hex) (no 0x)', 'utf8ToBytes(s)', 'bytesToUtf8(b)', 'concatBytes(a, b…)', 'equalBytes(a, b)']],
		['encodings (@scure/base: x.encode(bytes) → string, x.decode(string) → bytes; strict, throws on bad input)', [
			'base64', 'base64nopad', 'base64url', 'base64urlnopad', 'base58', 'base58check', 'bech32: encode(prefix, toWords(bytes)), decode(str) → {prefix, words}, fromWords(words)', 'bech32m', 'hex', 'utf8',
		]],
		['helpers', ['derToRaw(der) → 64-byte r‖s', 'rawToDer(raw64) → DER', 'p256RecoverPublicKeys(sig (raw or DER), msgHash) → [pubForBit0 | null, pubForBit1 | null] (uncompressed)']],
	],
	pq: [
		['ML-DSA, FIPS 204 (sizes 44/65/87: pk 1312/1952/2592, sig 2420/3309/4627 bytes)', [
			'ml_dsa44: keygen(seed32?) → {publicKey, secretKey}; sign(msg, secretKey, {context?, extraEntropy?}) → sig; verify(sig, msg, publicKey, {context?}) → boolean', 'ml_dsa65', 'ml_dsa87',
		]],
		['SLH-DSA, FIPS 205 (same interface; f = faster signing, s = smaller signatures; signing takes 0.1–several s)', [
			'slh_dsa_sha2_128f', 'slh_dsa_sha2_128s', 'slh_dsa_sha2_192f', 'slh_dsa_sha2_192s', 'slh_dsa_sha2_256f', 'slh_dsa_sha2_256s',
			'slh_dsa_shake_128f', 'slh_dsa_shake_128s', 'slh_dsa_shake_192f', 'slh_dsa_shake_192s', 'slh_dsa_shake_256f', 'slh_dsa_shake_256s',
		]],
		['ML-KEM, FIPS 203', ['ml_kem768: keygen(seed64?) → {publicKey, secretKey}; encapsulate(publicKey) → {cipherText, sharedSecret}; decapsulate(cipherText, secretKey) → sharedSecret', 'ml_kem512', 'ml_kem1024']],
		['EXPERIMENTAL — Falcon Round 3, not the final FN-DSA; interop with future FN-DSA not guaranteed', ['falcon512 (same interface as ML-DSA)', 'falcon1024', 'falcon512padded (fixed-length signatures)', 'falcon1024padded']],
		['misc', ['randomBytes(n)', 'equalBytes(a, b)', 'experimental (names above)', 'audited (false)']],
	],
	webauthn: [
		['parse (inputs: Uint8Array, ArrayBuffer, 0x-hex or base64url; throws WebAuthnError on malformed input)', [
			'parseAttestationObject(bytes) → {fmt, attStmt, authData, authenticatorData}',
			'parseAuthenticatorData(bytes) → {rpIdHash, flags {up, uv, be, bs, at, ed}, signCount, attestedCredential? {aaguid, credentialId, credentialIdBase64url, key {kty, alg, crv, publicKey (65-byte P-256 point), cose}}, extensions?}',
			'parseClientDataJSON(bytesOrString) → {type, challenge, origin, crossOrigin?}', 'parseCoseKey(bytes) → {kty, alg, crv?, publicKey?, cose}',
		]],
		['verify', [
			'verifyAssertion({publicKey (COSE or SEC1 point), authenticatorData, clientDataJSON, signature (DER or r‖s), challenge?, origin?, rpId?, requireUserVerification?}) → {ok, reason?, signCount, flags, clientData} (never throws; accepts high-S like browsers do)',
		]],
		['bytes', ['derToRaw(der)', 'rawToDer(raw64)', 'decodeCbor(bytes) (strict: one item, no trailing bytes; map keys become strings)', 'encodeCbor(value)', 'fromBase64url(s)', 'toBase64url(bytes)', 'sha256(bytes)']],
		['ox 0.14 namespaces', [
			'Registration (Registration.verify({credential, challenge, origin, rpId, attestation?}) — "none"/self attestation only)', 'Authentication (its verify enforces low-S: prefer verifyAssertion)',
			'Cbor', 'CoseKey', 'Signature', 'PublicKey', 'P256', 'Base64', 'WebAuthnError',
		]],
	],
	zip: [
		['streams (async; reject with ZipError beyond maxSize, default 64 MiB)', [
			'inflateRaw(bytes, {maxSize?}) → Promise<Uint8Array>', 'deflateRaw(bytes)', 'inflate(bytes, {maxSize?}) (zlib)', 'deflate(bytes)', 'gunzip(bytes, {maxSize?})', 'gzip(bytes)',
		]],
		['archives', [
			'unzip(bytes, {maxEntries?=10000, maxEntrySize?=64 MiB, maxTotalSize?=256 MiB}) → [{name, size, compressedSize, method, crc32, directory, encrypted, unsafe, modified, comment, bytes() → Promise<Uint8Array>, text() → Promise<string>}]',
			'crc32(bytes, seed?) → number', 'ZipError',
		]],
	],
	identicon: [
		['Nimiq identicons (the string is hashed exactly as given)', [
			'svg(text) → Promise<string>', 'dataUrl(text) → Promise<"data:image/svg+xml;base64,…">', 'params(text) → {hash, main, background, accent: {index, color, name}, parts: {face, top, side, bottom}}',
			'placeholder(color?, strokeWidth?) → svg string', 'makeHash(text)', 'colors', 'backgroundColors', 'colorNames',
		]],
	],
};

/** The name each API line documents. */
export const apiName = (line: string) => /^[A-Za-z_$][\w$]*/.exec(line)![0];

const EXAMPLES = `Examples
• ABI-encode a call:
  const eth = await genui.lib('eth');
  const data = eth.encodeFunctionData({ abi: eth.erc20Abi, functionName: 'transfer', args: [eth.getAddress(to), eth.parseUnits('12.5', 6)] });
• EIP-712 hash: eth.hashTypedData({ domain, types, primaryType: 'Mail', message })
• Passkey assertion (P-256): const wa = await genui.lib('webauthn');
  const key = wa.parseAttestationObject(attestationObject).authenticatorData.attestedCredential.key.publicKey;
  const r = wa.verifyAssertion({ publicKey: key, authenticatorData, clientDataJSON, signature, challenge, origin: 'https://example.com', rpId: 'example.com' }); // r.ok, r.reason
• ML-DSA: const pq = await genui.lib('pq'); const k = pq.ml_dsa65.keygen();
  const sig = pq.ml_dsa65.sign(msg, k.secretKey); pq.ml_dsa65.verify(sig, msg, k.publicKey) // true
• Read an .xlsx: const z = await genui.lib('zip'); const files = z.unzip(new Uint8Array(buffer));
  const xml = await files.find((f) => f.name === 'xl/sharedStrings.xml').text(); // then DOMParser
• Avatar: const ic = await genui.lib('identicon'); img.src = await ic.dataUrl(address); (in a document, use the identicon component)`;

const CAVEATS = `Rules
• No network in the sandbox: no RPC, no fetch. Read chain data yourself on the computer and pass it in through the widget's data.
• Never put real private keys or seed phrases into a widget unless the person asked for exactly that. Keys generated in a widget are gone when it closes.
• pq (@noble/post-quantum 0.8) has NOT been independently audited (self-audit only); Falcon is experimental (Round 3, not FN-DSA). Not constant-time.
• Bytes are Uint8Array; viem (eth) speaks 0x-hex strings and bigint; noble (crypto, pq) speaks Uint8Array.`;

/** The topic's text (registered in src/components/identity.ts, loaded when asked for). */
export function libsGuide(): string {
	const out = [
		"Sandbox libraries: inside a widget, `const x = await genui.lib('<name>')` returns the API object (loaded once, offline). Original library names and signatures, so viem/noble knowledge applies.",
		CAVEATS,
	];
	for (const [name, groups] of Object.entries(LIB_API)) {
		out.push(`${name} — ${VENDOR_LIBS[name]?.summary ?? ''}\n${groups.map(([title, lines]) => `  ${title}: ${lines.join(' · ')}`).join('\n')}`);
	}
	out.push(EXAMPLES);
	return out.join('\n\n');
}

