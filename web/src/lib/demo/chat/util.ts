// Small helpers the chat's parts share: item ids, versions, titles, errors,
// and reading what this browser kept.

let nextItemId = 1;
/** A new id for a transcript item, a queued message or a toast (one counter for the page). */
export const nextId = () => nextItemId++;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

export const atLeast = (version: string | undefined, min: string) => {
	const parts = (v: string) => v.split('.').map((n) => parseInt(n, 10) || 0);
	const [a, b] = [parts(version ?? '0'), parts(min)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return true;
};

/** A conversation title without the notes webacp and the page put around what was said (records of older webacp
 * kept them): "(Voice conversation: …)", "[Voice message, transcribed on this computer] …". */
export function said(title: string): string {
	const t = title.trim();
	if (/^\[The person sent a voice message/.test(t)) return 'Voice message';
	const words = t.replace(/^\[Voice message, transcribed on this computer\]\s*/, '').replace(/^\([^)]*\)\s*/, '');
	return words.trim() || (t.startsWith('(') ? 'Voice conversation' : t);
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The file the device records a session in (`.webacp/conversations/`). */
export const recordFile = (sessionId: string) => `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')}.jsonl`;

export function loadJson<T>(key: string, fallback: T): T {
	try {
		return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
	} catch {
		return fallback;
	}
}

export function loadSessionJson<T>(key: string, fallback: T): T {
	try {
		return JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? fallback;
	} catch {
		return fallback;
	}
}
