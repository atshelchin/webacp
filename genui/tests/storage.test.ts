import { expect, test } from 'bun:test';
import { createStorage, memoryBackend, type KvBackend, type PrefBackend } from '../src/storage.ts';

test('an unavailable backend falls back to memory without throwing', async () => {
	let calls = 0;
	const broken: KvBackend = {
		get: async () => (calls++, Promise.reject(new Error('SecurityError'))),
		set: async () => (calls++, Promise.reject(new Error('QuotaExceeded'))),
		delete: async () => (calls++, Promise.reject(new Error('gone'))),
	};
	const storage = createStorage('app', { backend: broken, prefs: null });
	await storage.set('pairings', 'wss://r', { key: 'k' });
	expect(await storage.get('pairings', 'wss://r')).toEqual({ key: 'k' });
	expect(calls).toBe(1); // after the first failure the broken backend is left alone
});

test('no IndexedDB at all (Bun, private mode): memory', async () => {
	const storage = createStorage('app', { prefs: null });
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	await storage.set('pairings', 'wss://r', { keys });
	const back = (await storage.get('pairings', 'wss://r')) as { keys: CryptoKeyPair };
	expect(back.keys.privateKey.extractable).toBe(false);
});

test('preferences: localStorage, namespaced per app', () => {
	const map = new Map<string, string>();
	const prefs: PrefBackend = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
	const storage = createStorage('app', { backend: memoryBackend(), prefs });
	expect(storage.getPref('appearance')).toBeNull();
	storage.setPref('appearance', 'dark');
	expect(storage.getPref('appearance')).toBe('dark');
	expect(map.get('genui:app:appearance')).toBe('dark');
	storage.setPref('appearance', null);
	expect(storage.getPref('appearance')).toBeNull();
});

test('preferences: a throwing or missing localStorage keeps values in memory', () => {
	const throwing: PrefBackend = {
		getItem: () => {
			throw new Error('SecurityError');
		},
		setItem: () => {
			throw new Error('QuotaExceeded');
		},
		removeItem: () => {
			throw new Error('SecurityError');
		},
	};
	for (const prefs of [throwing, null]) {
		const storage = createStorage('app', { backend: memoryBackend(), prefs });
		expect(storage.getPref('appearance')).toBeNull();
		storage.setPref('appearance', 'light');
		expect(storage.getPref('appearance')).toBe('light');
		storage.setPref('appearance', null);
		expect(storage.getPref('appearance')).toBeNull();
	}
});
