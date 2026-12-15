// base64url without `=` padding: how the protocol writes every key, signature
// and ciphertext (docs/PROTOCOL.md §2.1).

export const b64url = (bytes: ArrayBuffer | Uint8Array): string => {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let text = '';
	for (const b of view) text += String.fromCharCode(b);
	return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Throws on anything that is not base64url: a key or a frame written
 * otherwise was not made by a webacp peer, so it is refused, not guessed at. */
export const unb64url = (text: string): Uint8Array<ArrayBuffer> => {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
	const base = text.replace(/-/g, '+').replace(/_/g, '/');
	const raw = atob(base + '='.repeat((4 - (base.length % 4)) % 4));
	return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};
