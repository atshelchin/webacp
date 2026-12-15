// One IndexedDB request per transaction, as used by the demo and the standalone example.
// The request can succeed even if the transaction later aborts.
export function pairingStore(rows, writeError) {
	function transaction(_name, mode) {
		const tx = {};
		function request(result, commit) {
			const req = { result };
			queueMicrotask(() => {
				req.onsuccess?.();
				queueMicrotask(() => {
					if (mode === 'readwrite' && writeError) {
						tx.error = writeError;
						tx.onabort?.();
					} else {
						commit?.();
						tx.oncomplete?.();
					}
				});
			});
			return req;
		}
		tx.objectStore = () => ({
			get: (key) => request(structuredClone(rows.get(key))),
			put(value, key) {
				const copy = structuredClone(value);
				return request(key, () => rows.set(key, copy));
			},
			delete: (key) => request(undefined, () => rows.delete(key))
		});
		return tx;
	}
	return {
		closed: 0,
		open() {
			const open = { result: { transaction, close: () => this.closed++ } };
			queueMicrotask(() => open.onsuccess());
			return open;
		}
	};
}
