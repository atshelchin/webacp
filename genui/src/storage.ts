// Persistence: an IndexedDB key-value store per app for structured data (pairings
// with their non-extractable CryptoKeyPair, the browser key) and localStorage for
// small preferences. Any of them may be missing (private mode, sandboxed frames):
// everything falls back to memory and nothing here throws. (Conversations are kept
// by src/chat/transcripts.ts. Databases made before 2026-12-10 also hold an unused
// store "documents", the old shell's last document.)

export type StoreName = 'pairings';

/** Values go in by structured clone (a CryptoKeyPair survives it, spec §2.1). */
export interface KvBackend {
	get(store: StoreName, key: string): Promise<unknown>;
	set(store: StoreName, key: string, value: unknown): Promise<void>;
	delete(store: StoreName, key: string): Promise<void>;
}

export type PrefBackend = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface AppStorage extends KvBackend {
	getPref(key: string): string | null;
	setPref(key: string, value: string | null): void;
}

export function memoryBackend(): KvBackend {
	const data = new Map<string, unknown>();
	return {
		get: async (store, key) => data.get(`${store}\n${key}`),
		set: async (store, key, value) => void data.set(`${store}\n${key}`, value),
		delete: async (store, key) => void data.delete(`${store}\n${key}`),
	};
}

/** One version-1 database, retrying open after a transient failure. All requests
 * in an operation see one snapshot. Publish results only once the transaction commits. */
export function database<S extends string>(name: string, factory: IDBFactory, stores: S[]) {
	let opened: Promise<IDBDatabase> | null = null;
	const db = () =>
		(opened ??= new Promise<IDBDatabase>((resolve, reject) => {
			const request = factory.open(name, 1);
			request.onupgradeneeded = () => {
				for (const store of stores) if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store);
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
			request.onblocked = () => reject(new Error('IndexedDB is blocked'));
		}).catch((error) => {
			opened = null;
			throw error;
		}));
	return async <T>(store: S, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>) => {
		const tx = (await db()).transaction(store, mode);
		return new Promise<T>((resolve, reject) => {
			const request = op(tx.objectStore(store));
			tx.oncomplete = () => resolve(request.result);
			tx.onerror = tx.onabort = () => reject(tx.error ?? request.error);
		});
	};
}

export function indexedDbBackend(name: string, factory: IDBFactory): KvBackend {
	const run = database<StoreName>(name, factory, ['pairings']);
	return {
		get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
		set: async (store, key, value) => void (await run(store, 'readwrite', (s) => s.put(value, key))),
		delete: async (store, key) => void (await run(store, 'readwrite', (s) => s.delete(key))),
	};
}

/** `primary` until its first failure, then memory for the rest of the page's life. */
function resilient(primary: KvBackend | null): KvBackend {
	const memory = memoryBackend();
	let backend = primary ?? memory;
	const call = async <T>(op: (b: KvBackend) => Promise<T>): Promise<T> => {
		if (backend !== memory) {
			try {
				return await op(backend);
			} catch {
				backend = memory;
			}
		}
		return op(memory);
	};
	return {
		get: (store, key) => call((b) => b.get(store, key)),
		set: (store, key, value) => call((b) => b.set(store, key, value)),
		delete: (store, key) => call((b) => b.delete(store, key)),
	};
}

function defaultPrefs(): PrefBackend | null {
	try {
		return globalThis.localStorage ?? null; // the getter itself throws in some sandboxes
	} catch {
		return null;
	}
}

export function createStorage(
	appId: string,
	options: { backend?: KvBackend | null; prefs?: PrefBackend | null } = {},
): AppStorage {
	let primary: KvBackend | null = options.backend ?? null;
	if (options.backend === undefined) {
		try {
			if (globalThis.indexedDB) primary = indexedDbBackend(`genui:${appId}`, globalThis.indexedDB);
		} catch {
			primary = null;
		}
	}
	const kv = resilient(primary);
	const prefs = options.prefs === undefined ? defaultPrefs() : options.prefs;
	const memoryPrefs = new Map<string, string>();
	const prefKey = (key: string) => `genui:${appId}:${key}`;

	return {
		...kv,
		getPref(key) {
			if (memoryPrefs.has(key)) return memoryPrefs.get(key)!;
			try {
				return prefs?.getItem(prefKey(key)) ?? null;
			} catch {
				return null;
			}
		},
		setPref(key, value) {
			try {
				if (!prefs) throw new Error('no localStorage');
				if (value === null) prefs.removeItem(prefKey(key));
				else prefs.setItem(prefKey(key), value);
				memoryPrefs.delete(key);
			} catch {
				// Quota or security error: kept for this page's life only.
				if (value === null) memoryPrefs.delete(key);
				else memoryPrefs.set(key, value);
			}
		},
	};
}
