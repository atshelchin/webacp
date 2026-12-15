// Conversations kept in this browser, as the page showed them: text, tool rows
// and GenUI blocks with their state, which an agent's replay (`session/load`)
// cannot bring back. Keyed `{device}:{session}` in an IndexedDB of its own
// (`genui-chat:<app>`; the app's `genui:<app>` database holds the pairing keys
// and is left alone).
import type { Item, SavedTranscript, TranscriptStore } from './types.ts';
import type { ChatStrings } from './strings.ts';
import { STOPPED, unfinished } from './record.ts';
import { isObject, newId, num, str } from './util.ts';

export const transcriptKey = (device: string, session: string) => `${device}:${session}`;

export function memoryTranscripts(): TranscriptStore & { data: Map<string, SavedTranscript> } {
	const data = new Map<string, SavedTranscript>();
	const copy = <T>(v: T): T => structuredClone(v);
	return {
		data,
		get: async (key) => (data.has(key) ? copy(data.get(key)) : undefined),
		put: async (key, value) => void data.set(key, copy(value)),
		delete: async (key) => void data.delete(key),
		list: async (prefix) => [...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, copy(v)] as [string, SavedTranscript]),
	};
}

export function indexedDbTranscripts(name: string, factory: IDBFactory): TranscriptStore {
	const STORE = 'transcripts';
	let opened: Promise<IDBDatabase> | null = null;
	const db = (): Promise<IDBDatabase> =>
		(opened ??= new Promise<IDBDatabase>((resolve, reject) => {
			const request = factory.open(name, 1);
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
			request.onblocked = () => reject(new Error('IndexedDB is blocked'));
		}).catch((error) => {
			opened = null;
			throw error;
		}));
	const run = async <T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
		const tx = (await db()).transaction(STORE, mode);
		return new Promise<T>((resolve, reject) => {
			const request = op(tx.objectStore(STORE));
			tx.oncomplete = () => resolve(request.result);
			tx.onerror = tx.onabort = () => reject(tx.error ?? request.error);
		});
	};
	return {
		get: (key) => run('readonly', (s) => s.get(key) as IDBRequest<SavedTranscript | undefined>).catch(() => undefined),
		put: (key, value) => run('readwrite', (s) => s.put(value, key)).then(() => {}),
		delete: (key) => run('readwrite', (s) => s.delete(key)).then(() => {}).catch(() => {}),
		async list(prefix) {
			// Keys from `prefix` up to the next possible string after it.
			const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
			const [keys, values] = await Promise.all([run('readonly', (s) => s.getAllKeys(range)), run('readonly', (s) => s.getAll(range))]).catch(() => [[], []] as [IDBValidKey[], unknown[]]);
			return keys.map((k, i) => [String(k), values[i] as SavedTranscript]);
		},
	};
}

/** The items a kept transcript brings back, with what can no longer be answered closed:
 * fresh ids, waiting cards closed, kept audio as blob URLs. Anything malformed is dropped.
 * `keepWaiting`: permission cards still waiting stay open (their run may be taken back). */
export function sanitizeItems(raw: unknown, s: ChatStrings, blobUrl: (data: string, mime: string) => string | null, keepWaiting = false): Item[] {
	if (!Array.isArray(raw)) return [];
	const out: Item[] = [];
	for (const value of raw.slice(0, 5000)) {
		if (!isObject(value) || typeof value.kind !== 'string') continue;
		const item: any = { ...value, id: newId() };
		switch (item.kind) {
			case 'user':
				item.text = str(item.text, 1_000_000);
				if (isObject(item.audio)) {
					const audio = item.audio;
					const data = typeof audio.data === 'string' ? audio.data : '';
					const mime = typeof audio.mime === 'string' && /^audio\/[\w.+-]+$/.test(audio.mime) ? audio.mime : 'audio/wav';
					const url = data ? blobUrl(data, mime) : null;
					item.audio = { url: url ?? '', seconds: num(audio.seconds), ...(data ? { data, mime } : {}) };
				} else delete item.audio;
				break;
			case 'agent':
			case 'thought':
				item.text = str(item.text, 2_000_000);
				if (item.kind === 'thought') {
					item.started = num(item.started);
					item.ended = num(item.ended, item.started);
				}
				break;
			case 'permission': {
				const rpcId = typeof item.rpcId === 'string' ? str(item.rpcId, 100) : '';
				const open = keepWaiting && !item.answer && !!rpcId;
				if (!open && (typeof item.answer !== 'string' || !item.answer)) item.answer = s.noAnswerReload;
				if (!Array.isArray(item.options)) item.options = [];
				item.options = item.options
					.filter((o: any) => isObject(o) && typeof o.optionId === 'string' && typeof o.kind === 'string')
					.slice(0, 10)
					.map((o: any) => ({ optionId: str(o.optionId, 200), name: str(o.name, 120) || str(o.optionId, 120), kind: str(o.kind, 40) }));
				item.title = str(item.title, 500);
				item.rpcId = open ? rpcId : '';
				item.expiresAt = num(item.expiresAt);
				break;
			}
			case 'form':
				if (typeof item.documentId !== 'string') continue;
				if (item.values === undefined) item.values = null;
				break;
			case 'device':
				if (!isObject(item.request)) continue;
				if (typeof item.outcome !== 'string' || !item.outcome) item.outcome = s.deviceExpired;
				delete item.rpcId;
				break;
			case 'ui':
				if (typeof item.documentId !== 'string') continue;
				break;
			case 'image':
				if (typeof item.src !== 'string' || !/^data:image\/(png|jpeg|gif|webp);base64,/.test(item.src)) continue;
				break;
			case 'tool':
				item.title = str(item.title, 500);
				// Nothing runs in a kept conversation: a call left running is shown stopped.
				item.status = str(item.status, 40);
				if (unfinished(item.status)) item.status = STOPPED;
				if (!Array.isArray(item.content)) item.content = [];
				break;
			case 'plan':
				if (!Array.isArray(item.entries)) item.entries = [];
				break;
			case 'notice':
				item.text = str(item.text, 4000);
				item.tone = item.tone === 'error' ? 'error' : 'info';
				break;
			case 'file':
			case 'update':
			case 'action':
				break;
			default:
				continue;
		}
		out.push(item as Item);
	}
	return out;
}

/** The documents a kept transcript brings back (validated again by `surfaces.restore`). */
export function savedDocuments(saved: SavedTranscript | undefined): unknown[] {
	return Array.isArray(saved?.documents) ? saved.documents.filter(isObject) : [];
}

/** The text of a transcript, for search. */
export function transcriptText(saved: SavedTranscript): string {
	if (!Array.isArray(saved?.items)) return '';
	const parts: string[] = [];
	for (const item of saved.items) {
		if (!isObject(item)) continue;
		if ((item.kind === 'user' || item.kind === 'agent') && typeof item.text === 'string') parts.push(item.text);
		else if (item.kind === 'action' && typeof item.label === 'string') parts.push(item.label);
	}
	return parts.join('\n');
}
