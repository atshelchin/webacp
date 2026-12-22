// Conversations kept in this browser, as the page showed them: text, tool rows
// and GenUI blocks with their state, which an agent's replay (`session/load`)
// cannot bring back. Keyed `{device}:{session}` in an IndexedDB of its own
// (`genui-chat:<app>`; the app's `genui:<app>` database holds the pairing keys
// and is left alone).
import { database } from '../storage.ts';
import type { Item, SavedTranscript, TranscriptStore } from './types.ts';
import type { ChatStrings } from './strings.ts';
import { STOPPED, unfinished } from './record.ts';
import { MAX_KEPT_BINARY_BYTES, safeBlobMime } from './attachments.ts';
import { isObject, newId, num, str } from './util.ts';

export const transcriptKey = (device: string, session: string) => `${device}:${session}`;

/** Keep v1 JSON semantics (including omitted fields and non-finite numbers).
 * Flat text rows need only a shallow copy. Never share a live row with a store. */
export function snapshotItems(items: readonly Item[]): unknown[] {
	return items.map((item) => {
		for (const key in item) {
			const value = item[key as keyof Item];
			if (typeof value === 'string' || typeof value === 'boolean' || value === null || (Number.isFinite(value) && !Object.is(value, -0))) continue;
			return JSON.parse(JSON.stringify(item));
		}
		return { ...item };
	});
}

export function memoryTranscripts(): TranscriptStore & { data: Map<string, SavedTranscript> } {
	const data = new Map<string, SavedTranscript>();
	const copy = <T>(v: T): T => structuredClone(v);
	return {
		data,
		get: async (key) => (data.has(key) ? copy(data.get(key)) : undefined),
		put: async (key, value, transfer) =>
			void data.set(key, transfer === 'items' ? { ...value, documents: copy(value.documents) } : copy(value)),
		delete: async (key) => void data.delete(key),
		list: async (prefix) => [...data].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, copy(v)] as [string, SavedTranscript]),
	};
}

export function indexedDbTranscripts(name: string, factory: IDBFactory): TranscriptStore {
	const STORE = 'transcripts';
	const run = database(name, factory, [STORE]);
	// A quota error on one large recording must not hide all older chats.
	// Keep only failed changes in this tab. A later commit retires its override.
	const pending = new Map<string, Promise<unknown>>();
	const local = new Map<string, SavedTranscript | undefined>();
	const write = async (key: string, value: SavedTranscript | undefined, op: Promise<unknown>) => {
		pending.set(key, op);
		try {
			await op;
			if (pending.get(key) === op) local.delete(key);
		} catch {
			if (pending.get(key) === op) local.set(key, structuredClone(value));
		} finally {
			if (pending.get(key) === op) pending.delete(key);
		}
	};
	return {
		get: async (key) => local.has(key) ? structuredClone(local.get(key)) : run(STORE, 'readonly', (s) => s.get(key)).catch(() => undefined),
		put: (key, value) => write(key, value, run(STORE, 'readwrite', (s) => s.put(value, key))),
		delete: (key) => write(key, undefined, run(STORE, 'readwrite', (s) => s.delete(key))),
		async list(prefix) {
			// Read keys and values in one transaction. A concurrent insert could
			// otherwise shift every body onto a different conversation.
			// Exclude the next prefix. U+FFFF is a valid first unit of a suffix.
			let i = prefix.length - 1;
			while (i >= 0 && prefix.charCodeAt(i) === 0xffff) i--;
			const range = i < 0 ? IDBKeyRange.lowerBound(prefix) :
				IDBKeyRange.bound(prefix, prefix.slice(0, i) + String.fromCharCode(prefix.charCodeAt(i) + 1), false, true);
			let keys: IDBRequest<IDBValidKey[]>;
			const values = await run(STORE, 'readonly', (s) => {
				keys = s.getAllKeys(range);
				return s.getAll(range);
			}).catch(() => null);
			const rows = new Map<string, SavedTranscript>();
			if (values) keys!.result.forEach((k, i) => rows.set(String(k), values[i]));
			for (const [key, value] of local) {
				if (!key.startsWith(prefix)) continue;
				if (value) rows.set(key, structuredClone(value));
				else rows.delete(key);
			}
			return [...rows];
		},
	};
}

/** The items a kept transcript brings back, with what can no longer be answered closed:
 * fresh ids, waiting cards closed, kept audio as blob URLs. Anything malformed is dropped.
 * `keepWaiting`: permission cards still waiting stay open (their run may be taken back). */
export function sanitizeItems(raw: unknown, s: ChatStrings, blobUrl: (data: string, mime: string) => string | null, keepWaiting = false): Item[] {
	if (!Array.isArray(raw)) return [];
	const out: Item[] = [];
	for (const value of raw) {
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
				if (Array.isArray(item.attachments)) {
					item.attachments = item.attachments
						.filter((att: any) => isObject(att) && typeof att.name === 'string')
						.slice(0, 50)
						.map((att: any) => {
							const name = str(att.name, 300) || 'file';
							const kind = att.kind === 'image' || att.kind === 'text' ? att.kind : 'other';
							const src = typeof att.src === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(att.src) ? att.src : undefined;
							const pasted = typeof att.pasted === 'string' ? str(att.pasted, 300_000) : undefined;
							const text = typeof att.text === 'string' ? str(att.text, 300_000) : undefined;
							const mime = typeof att.mime === 'string' ? str(att.mime, 120) : undefined;
							const size = typeof att.size === 'number' && Number.isFinite(att.size) && att.size >= 0 ? att.size : undefined;
							const path = typeof att.path === 'string' ? str(att.path, 1000) : undefined;
							const data = typeof att.data === 'string' && att.data.length <= MAX_KEPT_BINARY_BYTES * 2 ? att.data : undefined;
							const url = data ? blobUrl(data, safeBlobMime(mime ?? '', name)) ?? undefined : undefined;
							return {
								name,
								kind,
								...(src ? { src } : {}),
								...(pasted !== undefined ? { pasted } : {}),
								...(text !== undefined ? { text } : {}),
								...(mime ? { mime } : {}),
								...(size !== undefined ? { size } : {}),
								...(path ? { path } : {}),
								...(data ? { data } : {}),
								...(url ? { url } : {}),
							};
						});
				} else delete item.attachments;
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
				if (!Number.isInteger(item.line)) delete item.line;
				break;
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
export function transcriptText(saved: SavedTranscript | undefined): string {
	if (!Array.isArray(saved?.items)) return '';
	const parts: string[] = [];
	for (const item of saved.items) {
		if (!isObject(item)) continue;
		if ((item.kind === 'user' || item.kind === 'agent') && typeof item.text === 'string') parts.push(item.text);
		else if (item.kind === 'action' && typeof item.label === 'string') parts.push(item.label);
	}
	return parts.join('\n');
}
