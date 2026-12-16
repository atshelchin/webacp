/** Share one load, including concurrent callers. Keep successes available
 * synchronously (e.g. during a tap), and let the next caller retry any failure. */
export function loadOnce<T>(start: () => Promise<T>) {
	let ready: T | null = null;
	let promise: Promise<T> | undefined;
	// Begin in the caller's task. A synchronous throw is a failed load too.
	const attempt = async () => start();
	const load = () => promise ??= attempt().then(
		value => (ready = value),
		error => {
			promise = undefined;
			throw error;
		},
	);
	load.now = () => ready;
	load.started = () => promise;
	return load;
}
