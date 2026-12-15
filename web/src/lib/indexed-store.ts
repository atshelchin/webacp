/** A single-store IndexedDB database. A successful request can still be
 * rolled back, so resolve only once its transaction commits. */
export function indexedStore(database: string, store: string) {
	return async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const open = indexedDB.open(database, 1);
			open.onupgradeneeded = () => open.result.createObjectStore(store);
			open.onsuccess = () => resolve(open.result);
			open.onerror = () => reject(open.error);
		});
		try {
			return await new Promise<T>((resolve, reject) => {
				const transaction = db.transaction(store, mode);
				const request = work(transaction.objectStore(store));
				transaction.oncomplete = () => resolve(request.result);
				transaction.onabort = () => reject(transaction.error ?? request.error);
			});
		} finally {
			db.close();
		}
	};
}
