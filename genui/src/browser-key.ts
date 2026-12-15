// This browser's key for WebACP (docs/PROTOCOL.md §2.1, §2.8 of webacp): one non-exportable
// Ed25519 key per origin, made before anyone signs in, because the sign-in itself names it
// (`/login?key=…`). It is shared by every wallet that signs in on this browser; what each wallet
// has (its paired computers, its permission for this key) stays in that wallet's own storage.
//
// Kept in the app's own (not per-wallet) IndexedDB, store "pairings", key "browser-key". A browser
// that paired before this existed already has a key: the first one found is adopted (a computer
// paired with it then also recognizes the account connection's key). Paired computers keep the
// key they were paired with (each pairing record carries its own copy).
import type { KvBackend } from './storage.ts';
import { b64url } from './webacp.ts';

export interface BrowserKey {
	keys: CryptoKeyPair;
	/** The public key, base64url (43 characters). */
	key: string;
}

const SLOT = 'browser-key';

const valid = (v: any): v is BrowserKey => !!v && typeof v.key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v.key) && !!v.keys?.privateKey && !!v.keys?.publicKey;

/** The key kept for this origin; else one adopted from an existing pairing (`adopt`, in order); else a new one. */
export async function loadBrowserKey(kv: KvBackend, adopt: () => Promise<unknown[]>): Promise<BrowserKey> {
	const kept = await kv.get('pairings', SLOT).catch(() => null);
	if (valid(kept)) return { keys: kept.keys, key: kept.key };
	for (const candidate of await adopt().catch(() => [])) {
		if (!valid(candidate)) continue;
		const key = { keys: candidate.keys, key: candidate.key };
		await kv.set('pairings', SLOT, key).catch(() => {});
		return key;
	}
	return rotateBrowserKey(kv);
}

/** A new key (this browser's permission was revoked, or it signed out): the old one is never used for accounts again. */
export async function rotateBrowserKey(kv: KvBackend): Promise<BrowserKey> {
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	const key = { keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)) };
	await kv.set('pairings', SLOT, key).catch(() => {});
	return key;
}

/** How this browser names itself to the computer and the other browsers: its family and platform,
 * nothing more ("Chrome on macOS", "iPhone 上的 Safari"). */
export function browserLabel(ua: string, lang: 'en' | 'zh'): string {
	const family = /Edg\//.test(ua)
		? 'Edge'
		: /OPR\/|Opera/.test(ua)
			? 'Opera'
			: /Firefox\/|FxiOS/.test(ua)
				? 'Firefox'
				: /Chrome\/|CriOS/.test(ua)
					? 'Chrome'
					: /Safari\//.test(ua)
						? 'Safari'
						: lang === 'zh'
							? '浏览器'
							: 'Browser';
	const platform = /iPhone/.test(ua)
		? 'iPhone'
		: /iPad/.test(ua)
			? 'iPad'
			: /Android/.test(ua)
				? 'Android'
				: /CrOS/.test(ua)
					? 'ChromeOS'
					: /Mac OS X|Macintosh/.test(ua)
						? 'macOS'
						: /Windows/.test(ua)
							? 'Windows'
							: /Linux/.test(ua)
								? 'Linux'
								: '';
	if (!platform) return family;
	return lang === 'zh' ? `${platform} 上的 ${family}` : `${family} on ${platform}`;
}
