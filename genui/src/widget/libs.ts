// Built-in sandbox libraries: the page fetches /vendor/<name>.js from its own origin
// (never a CDN) once, keeps the text in a bounded in-memory cache and hands it to the
// frame over the bridge; the frame runs it as an inline script, with no network.
import { VENDOR_LIBS } from '../vendor/index.ts';

const MAX_BYTES = 6 * 1024 * 1024; // one library
const BUDGET = 16 * 1024 * 1024; // all cached text (UTF-16 code units, roughly)
const cache = new Map<string, Promise<string>>();
const sizes = new Map<string, number>();

export function libNames(): string[] {
	return Object.keys(VENDOR_LIBS).sort();
}

/** The library's source text; rejects for names not in VENDOR_LIBS. */
export function loadLib(name: string): Promise<string> {
	if (!Object.hasOwn(VENDOR_LIBS, name)) return Promise.reject(new Error(`unknown library "${name}"; built in: ${libNames().join(', ')}`));
	let p = cache.get(name);
	if (p) {
		cache.delete(name); // most recently used last
		cache.set(name, p);
		return p;
	}
	p = (async () => {
		const res = await fetch(`/vendor/${name}.js`, { credentials: 'same-origin' });
		if (!res.ok) throw new Error(`library "${name}" could not be loaded (${res.status})`);
		const text = await res.text();
		if (text.length > MAX_BYTES) throw new Error(`library "${name}" is too large`);
		sizes.set(name, text.length);
		let total = [...sizes.values()].reduce((a, b) => a + b, 0);
		for (const old of cache.keys()) {
			if (total <= BUDGET) break;
			if (old === name) continue;
			total -= sizes.get(old) ?? 0;
			cache.delete(old);
			sizes.delete(old);
		}
		return text;
	})();
	p.catch(() => (cache.delete(name), sizes.delete(name)));
	cache.set(name, p);
	return p;
}
