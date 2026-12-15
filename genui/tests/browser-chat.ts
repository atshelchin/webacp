// Real-browser checks of the chat core (src/chat): IndexedDB transcripts,
// BroadcastChannel history sync between two same-origin documents (this page
// and an iframe of it), WAV conversion of a generated tone, image re-encoding,
// and GenUI blocks mounted and restored through surfaces.ts with the engine
// running against the fake device (tests/fake-relay.ts, in-process: no relay
// server is needed).
import { browserCodec, readAttachment } from '../src/chat/attachments.ts';
import { browserEnv } from '../src/chat/env.ts';
import { HistorySync } from '../src/chat/history.ts';
import { createHub } from '../src/chat/hub.ts';
import { indexedDbTranscripts } from '../src/chat/transcripts.ts';
import type { ChatEnv, Hub, HistoryEntry } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { encodeWav, toWav } from '../src/chat/voice.ts';
import { memoryBackend } from '../src/storage.ts';
import { World, chatAgent } from './fake-relay.ts';
import { assert, equal, test, until } from './harness.ts';

// The fake agent paces its updates with Bun.sleep.
(globalThis as any).Bun ??= { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };

const params = new URLSearchParams(location.search);
const entry = (sessionId: string, updated: number, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ sessionId, agent: 'claude', agentName: 'Claude', cwd: '/w', title: sessionId, updated, ...extra });
const channel = (name: string) => new BroadcastChannel(name) as unknown as ConstructorParameters<typeof HistorySync>[0]['channel'];
const onStorage = (l: (key: string | null) => void) => {
	const h = (e: StorageEvent) => l(e.key);
	addEventListener('storage', h);
	return () => removeEventListener('storage', h);
};

if (params.has('peer')) {
	// The other tab: publishes on request and reports what it sees.
	const prefix = params.get('peer')!;
	const sync = new HistorySync({ prefs: localStorage, prefix, channel: channel(`${prefix}history`), onStorage });
	sync.watch('dev', (state) => parent.postMessage({ peer: state.entries.map((e) => `${e.sessionId}:${e.title}`) }, location.origin));
	addEventListener('message', (e) => {
		if (e.origin === location.origin && e.data?.publish) sync.publish('dev', e.data.publish);
	});
	parent.postMessage({ ready: true }, location.origin);
} else {
	test('IndexedDB transcripts: put / get / list by device prefix / delete', async () => {
		const db = indexedDbTranscripts(`genui-chat-test-${Date.now()}`, indexedDB);
		const value = { v: 1 as const, items: [{ kind: 'user', id: 1, text: 'hi' }], documents: [{ version: 1, id: 'd', revision: 1, root: { id: 'r', type: 'text', text: 'x' } }], saved: 5 };
		await db.put('devA:s1', value);
		await db.put('devA:s2', { ...value, saved: 6 });
		await db.put('devB:s1', value);
		equal(await db.get('devA:s1'), value, 'round trip');
		// Insert a row between any separate reads of the keys and values.
		const getKeys = IDBObjectStore.prototype.getAllKeys;
		let insert: Promise<void> | undefined;
		try {
			IDBObjectStore.prototype.getAllKeys = function (...args) {
				const keys = getKeys.apply(this, args);
				const tx = this.transaction.db.transaction(this.name, 'readwrite');
				tx.objectStore(this.name).put({ ...value, saved: 4 }, 'devA:s0');
				insert = new Promise((done) => { tx.oncomplete = () => done(); });
				return keys;
			};
			equal((await db.list('devA:')).map(([k, v]) => [k, v.saved]), [['devA:s1', 5], ['devA:s2', 6]], 'one snapshot by prefix');
		} finally {
			IDBObjectStore.prototype.getAllKeys = getKeys;
			await insert;
		}
		await db.delete('devA:s1');
		equal(await db.get('devA:s1'), undefined, 'deleted');
		await db.put('devC:\ufffftail', value);
		for (const prefix of ['devC:', 'devC:\uffff', '']) {
			assert((await db.list(prefix)).some(([key]) => key === 'devC:\ufffftail'), 'no upper sentinel excludes a suffix');
		}
	});

	test('a quota error saving one chat keeps older history accessible and permits a later durable write', async () => {
		const name = 'quota-' + Date.now();
		const store = browserEnv(name).transcripts;
		const disk = indexedDbTranscripts('genui-chat:' + name, indexedDB);
		const saved = { v: 1 as const, items: [], documents: [], saved: 1 };
		await store.put('d:old', saved);
		await store.put('d:new', saved);
		const put = IDBObjectStore.prototype.put;
		try {
			IDBObjectStore.prototype.put = () => { throw new DOMException('full', 'QuotaExceededError'); };
			await store.put('d:new', { ...saved, saved: 2 });
		} finally {
			IDBObjectStore.prototype.put = put;
		}
		equal((await store.get('d:old'))?.saved, 1, 'unrelated history remains on disk');
		equal((await store.get('d:new'))?.saved, 2, 'latest copy available');
		equal((await store.list('d:')).map(([key, value]) => [key, value.saved]).sort(), [['d:new', 2], ['d:old', 1]], 'no duplicate or missing keys');
		await store.delete('d:old');
		equal(await disk.get('d:old'), undefined, 'delete still reaches disk');
		await store.put('d:new', { ...saved, saved: 3 });
		equal((await disk.get('d:new'))?.saved, 3, 'write reaches disk after recovery');
		equal((await store.get('d:new'))?.saved, 3, 'old fallback retired');
	});

	test('BroadcastChannel: a list change in one document shows in another, the person\'s title wins', async () => {
		const prefix = `genui:bc${Date.now()}:chat.`;
		const sync = new HistorySync({ prefs: localStorage, prefix, channel: channel(`${prefix}history`), onStorage });
		let mine: string[] = [];
		sync.watch('dev', (s) => (mine = s.entries.map((e) => `${e.sessionId}:${e.title}`)));
		let peer: string[] = [];
		let ready = false;
		addEventListener('message', (e) => {
			if (e.origin !== location.origin) return;
			if (e.data?.ready) ready = true;
			if (e.data?.peer) peer = e.data.peer;
		});
		const frame = document.createElement('iframe');
		frame.src = `${location.pathname}?peer=${encodeURIComponent(prefix)}`;
		document.body.append(frame);
		await until(() => ready, 'peer ready', 10_000);
		frame.contentWindow!.postMessage({ publish: [entry('a', 1, { title: 'from the peer' })] }, location.origin);
		await until(() => mine.join() === 'a:from the peer', 'peer → page');
		sync.publish('dev', [entry('a', 2, { title: 'renamed', titleBy: 'user', titleAt: 2 })]);
		frame.contentWindow!.postMessage({ publish: [entry('a', 3, { title: 'agent later', titleBy: 'agent', titleAt: 3 })] }, location.origin);
		await until(() => peer.join() === 'a:renamed' && mine.join() === 'a:renamed', 'both converge on the person\'s title');
		frame.remove();
		sync.close();
	});

	test('WAV: a 44.1 kHz tone becomes 16 kHz mono 16-bit, same length, not silent', async () => {
		const rate = 44_100;
		const tone = new Float32Array(rate / 2).map((_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / rate));
		const recording = await toWav(new Blob([encodeWav(tone, rate) as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }));
		const bytes = Uint8Array.from(atob(recording.data), (c) => c.charCodeAt(0));
		const v = new DataView(bytes.buffer);
		equal([v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true)], [1, 16_000, 16], 'mono 16 kHz 16-bit');
		assert(Math.abs(recording.seconds - 0.5) < 0.01, `0.5 s, got ${recording.seconds}`);
		const samples = v.getUint32(40, true) / 2;
		assert(Math.abs(samples - 8000) <= 2, `8000 samples, got ${samples}`);
		let sum = 0;
		for (let i = 0; i < samples; i++) sum += (v.getInt16(44 + i * 2, true) / 32768) ** 2;
		const rms = Math.sqrt(sum / samples);
		assert(rms > 0.3 && rms < 0.4, `a 0.5 sine has RMS ≈ 0.354, got ${rms}`);
		assert(recording.url.startsWith('blob:'), 'playable');
	});

	test('attachments: a large image is re-encoded as JPEG ≤ 2000 px; a small PNG is kept', async () => {
		const png = async (w: number, h: number) => {
			const canvas = document.createElement('canvas');
			canvas.width = w;
			canvas.height = h;
			const ctx = canvas.getContext('2d')!;
			ctx.fillStyle = '#e11d48';
			ctx.fillRect(0, 0, w, h);
			return new File([await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'))], `${w}x${h}.png`, { type: 'image/png' });
		};
		const big = await readAttachment(await png(3000, 1000), browserCodec);
		equal([big.kind, big.mime, big.dataUrl!.slice(0, 23)], ['image', 'image/jpeg', 'data:image/jpeg;base64,'], 'big');
		const decoded = await createImageBitmap(await (await fetch(big.dataUrl!)).blob());
		equal([decoded.width, decoded.height], [2000, 667], 'shrunk to 2000 px');
		const small = await readAttachment(await png(100, 50), browserCodec);
		equal([small.mime, small.dataUrl!.slice(0, 22)], ['image/png', 'data:image/png;base64,'], 'kept');
		const text = await readAttachment(new File(['# hi'], 'n.md', { type: '' }), browserCodec);
		equal([text.kind, text.text], ['text', '# hi'], 'text by extension');
	});

	test('a GenUI block: mounted through surfaces into the element the view gives, kept in IndexedDB, restored after a "reload"', async () => {
		const world = await new World().local();
		chatAgent(world, { delay: 0 });
		const kv = memoryBackend();
		await world.paired(kv);
		const prefs = memoryPrefs();
		const transcripts = indexedDbTranscripts(`genui-chat-blocks-${Date.now()}`, indexedDB);
		const blocks = new Map<string, HTMLElement>();
		const hubFor = () =>
			createHub({
				appId: 'browser-chat',
				appName: 'Browser chat test',
				relay: world.relay,
				mountUi(_c, id) {
					const el = document.createElement('section');
					el.dataset.block = id;
					document.body.append(el);
					blocks.set(id, el);
					return el;
				},
				unmountUi: (_c, id) => blocks.get(id)?.remove(),
				env: { prefs, session: memoryPrefs(), kv, transcripts, fetch: world.fetch, socket: world.socket, location: { hash: () => '', replaceHash() {} } } as Partial<ChatEnv>,
				timing: { save: 10, onlineStep: 10 },
			});
		let hub: Hub = hubFor();
		await hub.start();
		let c = hub.current.peek();
		await until(() => c.phase.peek() === 'ready', 'session ready', 5000);
		const doc = {
			version: 1,
			id: 'counter',
			revision: 1,
			state: { n: 1 },
			root: { id: 'root', type: 'column', children: [{ id: 'shown', type: 'text', text: { text: 'n = {n}' } }, { id: 'more', type: 'button', text: 'More', action: { type: 'increment', path: 'n' } }] },
		};
		await c.send(`!tool ui_render ${JSON.stringify({ document: doc })}`);
		const item = c.items.peek().find((i) => i.kind === 'ui');
		equal(item && { kind: item.kind, documentId: (item as any).documentId }, { kind: 'ui', documentId: 'counter' }, 'ui item');
		const el = c.uiElement('counter')!;
		assert(el === blocks.get('counter') && el.isConnected, 'the view\'s element');
		const shown = () => blocks.get('counter')?.querySelector('[data-id="shown"]')?.textContent;
		await until(() => shown() === 'n = 1', 'rendered');
		blocks.get('counter')!.querySelector<HTMLButtonElement>('[data-id="more"]')!.click();
		await until(() => shown() === 'n = 2', 'local action');
		await until(async () => (await transcripts.list(''))[0]?.[1].documents.some((d: any) => d.state?.n === 2), 'saved with its state', 3000);
		hub.stop();
		equal(blocks.get('counter')?.isConnected, false, 'unmounted on stop');
		// The page reloads: the same storage, a new hub.
		hub = hubFor();
		await hub.start();
		c = hub.current.peek();
		await until(() => c.items.peek().some((i) => i.kind === 'ui'), 'restored', 5000);
		await until(() => shown() === 'n = 2', 'restored with its state');
		assert(c.uiElement('counter')?.isConnected, 'mounted again');
		hub.stop();
	});
}
