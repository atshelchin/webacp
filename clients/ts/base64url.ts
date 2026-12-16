// base64url without `=` padding: how the protocol writes every key, signature
// and ciphertext (docs/PROTOCOL.md §2.1). Every frame goes through here, so the
// browser's own Uint8Array.toBase64 / fromBase64 are used where it has them,
// and a loop over slices where it does not.

type Alphabet = { alphabet: 'base64' | 'base64url' };
const native = Uint8Array as unknown as { fromBase64?: (text: string, options: Alphabet) => Uint8Array<ArrayBuffer> };
type NativeBytes = { toBase64?: (options: Alphabet & { omitPadding?: boolean }) => string };

export const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const own = view as NativeBytes;
	if (own.toBase64) return own.toBase64({ alphabet: 'base64url', omitPadding: true });
	return btoa(binary(view)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Throws on anything that is not base64url: a key or a frame written
 * otherwise was not made by a webacp peer, so it is refused, not guessed at. */
export const unb64url = (text: string): Uint8Array<ArrayBuffer> => {
	// The browser's decoder would take padding and spaces, and a length no bytes have.
	if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error('not base64url');
	if (native.fromBase64) return native.fromBase64(text, { alphabet: 'base64url' });
	return bytesOf(atob(text.replace(/-/g, '+').replace(/_/g, '/')));
};

/** Plain base64 (RFC 4648 with padding), matching `_webacp/voice/hear` on the computer. */
export const b64 = (bytes: ArrayBuffer | Uint8Array): string => {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const own = view as NativeBytes;
	if (own.toBase64) return own.toBase64({ alphabet: 'base64' });
	return btoa(binary(view));
};

/** Plain base64, as forgiving as atob (padding optional, spaces skipped): how the
 * device sends file parts and audio. */
export const unb64 = (text: string): Uint8Array<ArrayBuffer> => (native.fromBase64 ? native.fromBase64(text, { alphabet: 'base64' }) : bytesOf(atob(text)));

/** The bytes as a string of char codes, a slice at a time: a call per byte is
 * slow, and one call for a megabyte overflows the stack. */
function binary(view: Uint8Array): string {
	let text = '';
	for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000) as unknown as number[]);
	return text;
}

function bytesOf(raw: string): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
	return bytes;
}
