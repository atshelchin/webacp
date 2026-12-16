/** A single-store IndexedDB database. Reuses one open connection per IDBFactory
 * (reopening automatically if closed, version-changed, or aborted) and resolves
 * only once each transaction commits. */
export function indexedStore(database: string, store: string) {
	const connections = new WeakMap<IDBFactory, Promise<IDBDatabase>>();
	const connect = (factory: IDBFactory): Promise<IDBDatabase> => {
		const existing = connections.get(factory);
		if (existing) return existing;
		const opening = new Promise<IDBDatabase>((resolve, reject) => {
			const open = factory.open(database, 1);
			open.onupgradeneeded = () => open.result.createObjectStore(store);
			open.onsuccess = () => {
				const db = open.result;
				db.onversionchange = () => {
					connections.delete(factory);
					db.close();
				};
				db.onclose = () => {
					connections.delete(factory);
				};
				resolve(db);
			};
			open.onerror = () => {
				connections.delete(factory);
				reject(open.error);
			};
		});
		connections.set(factory, opening);
		return opening;
	};
	return async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
		const factory = indexedDB;
		let db = await connect(factory);
		const exec = (conn: IDBDatabase) =>
			new Promise<T>((resolve, reject) => {
				const transaction = conn.transaction(store, mode);
				const request = work(transaction.objectStore(store));
				transaction.oncomplete = () => resolve(request.result);
				transaction.onabort = () => {
					connections.delete(factory);
					conn.close();
					reject(transaction.error ?? request.error);
				};
			});
		try {
			return await exec(db);
		} catch (e) {
			if (e instanceof DOMException && e.name === 'InvalidStateError') {
				connections.delete(factory);
				db = await connect(factory);
				return await exec(db);
			}
			throw e;
		}
	};
}
