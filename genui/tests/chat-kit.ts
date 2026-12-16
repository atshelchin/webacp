// Test kit for the chat core (tests/chat*.test.ts): the engine against the fake
// relay + device + scripted chat agent of tests/fake-relay.ts, in-process (no
// ports, no DOM). GenUI blocks run on a DOM-free stand-in for surfaces.ts built
// from the same validation and document model.
import { buildModel, patchModel, toDocument, type Model } from '../src/core/document.ts';
import { type Json, type JsonObject, type UIEvent, isPlainObject, validateDocument, validatePatch } from '../src/core/protocol.ts';
import { getComponent } from '../src/core/registry.ts';
import { Store } from '../src/core/store.ts';
import type { Surfaces, SurfacesOptions } from '../src/core/surfaces.ts';
import type { DocumentSnapshot, TransportStatus } from '../src/core/transport.ts';
import { memoryBackend, type KvBackend } from '../src/storage.ts';
import { readAttachment, type ImageCodec } from '../src/chat/attachments.ts';
import { createHub, type HubImpl } from '../src/chat/hub.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { BroadcastLike, ChatEnv, HubOptions, MicLike, PrefStore, Recording } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { type ChatAgentState, World, chatAgent } from './fake-relay.ts';

export async function until(check: () => unknown, what = 'condition', ms = 3000) {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(3);
	}
}

// ---- Surfaces without a DOM ------------------------------------------------------------

export interface FakeSurfaces extends Surfaces {
	snapshotOf(id: string): (DocumentSnapshot & { state: JsonObject }) | null;
	statuses: TransportStatus[];
	runtimeState: Map<string, Json>;
	mounted: string[];
	/** What the conversation created them with. */
	options: SurfacesOptions;
	/** The person sets a value in a block. */
	set(id: string, path: string, value: Json): void;
	/** The person runs a dispatch action in a block (`label` as the action gives it). */
	dispatch(id: string, name: string, payload?: Json, label?: string): boolean;
	destroyed: boolean;
}

export function fakeSurfaces(o: SurfacesOptions): FakeSurfaces {
	const docs = new Map<string, { model: Model; store: Store }>();
	const vopts = { lookup: getComponent, allowedOrigins: o.allowedOrigins };
	const statuses: TransportStatus[] = [];
	const runtimeState = new Map<string, Json>();
	const mounted: string[] = [];
	let clock = 0;
	const used = new Map<string, number>();
	const self: FakeSurfaces = {
		statuses,
		runtimeState,
		mounted,
		options: o,
		destroyed: false,
		host: {
			applyDocument(doc) {
				const v = validateDocument(doc, vopts);
				if (!v.ok) return { ok: false, errors: v.errors };
				if (!docs.has(v.value.id)) {
					o.mount(v.value.id, v.value.title);
					mounted.push(v.value.id);
				}
				const store = new Store(v.value.state ?? {}, (f) => f());
				docs.set(v.value.id, { model: buildModel(v.value), store });
				used.set(v.value.id, ++clock);
				o.onChange?.(v.value.id);
				return { ok: true, document: v.value.id, revision: v.value.revision };
			},
			applyPatch(patch) {
				const v = validatePatch(patch);
				if (!v.ok) return { ok: false, errors: v.errors };
				const d = docs.get(v.value.document);
				if (!d) return { ok: false, errors: [`unknown document "${v.value.document}"`] };
				const r = patchModel(d.model, d.store.snapshot(), v.value, vopts);
				if (!r.ok) return { ok: false, errors: r.errors, document: d.model.id, revision: d.model.revision };
				for (const c of r.changes) if (c.kind === 'state') d.store.set(c.path, c.value);
				d.model = r.model;
				used.set(d.model.id, ++clock);
				o.onChange?.(d.model.id);
				return { ok: true, document: d.model.id, revision: d.model.revision };
			},
			snapshot(id) {
				const documents = [...docs.values()].map((d) => ({ id: d.model.id, revision: d.model.revision }));
				let pick: string | undefined = id;
				if (pick === undefined) pick = [...used].sort((a, b) => b[1] - a[1])[0]?.[0];
				const d = pick === undefined ? undefined : docs.get(pick);
				if (!d) return { document: null, revision: 0, state: id === undefined ? {} : null, documents };
				const state = d.store.snapshot();
				return { document: toDocument(d.model, state), revision: d.model.revision, state, documents };
			},
			guide: () => 'GUIDE',
		},
		// From no document (an inline block in a message): its name, payload and label.
		send(name, payload, documentId, label) {
			if (documentId !== undefined) return false;
			const event: UIEvent = { type: 'event', name, document: null, revision: 0 };
			if (label) event.label = label;
			if (payload !== undefined) event.payload = payload;
			return o.transport!.send(event) !== false;
		},
		setStatus: (s) => void statuses.push(s),
		setRuntimeState: (k, v) => void runtimeState.set(k, v),
		ids: () => [...docs.keys()],
		snapshotOf(id) {
			const d = docs.get(id);
			if (!d) return null;
			const state = d.store.snapshot();
			return { document: toDocument(d.model, state), revision: d.model.revision, state };
		},
		restore(list) {
			for (const doc of list) self.host.applyDocument(doc);
		},
		remove(id) {
			if (docs.delete(id)) o.unmount?.(id);
		},
		clear() {
			for (const id of [...docs.keys()]) self.remove(id);
		},
		destroy() {
			self.clear();
			self.destroyed = true;
		},
		delivered() {},
		set(id, path, value) {
			docs.get(id)!.store.set(path, value);
		},
		dispatch(id, name, payload, label) {
			const d = docs.get(id)!;
			const event: UIEvent = { type: 'event', name, document: id, revision: d.model.revision, state: d.store.snapshot() };
			if (label) event.label = label;
			if (payload !== undefined) event.payload = payload;
			return o.transport!.send(event) !== false;
		},
	};
	return self;
}

// ---- Fake browser bits ----------------------------------------------------------------------

export const fakeCodec: ImageCodec = {
	async decode(blob) {
		const text = await blob.text();
		const m = /^IMG (\d+)x(\d+)/.exec(text);
		return m ? { width: Number(m[1]), height: Number(m[2]), source: blob as unknown as CanvasImageSource } : null;
	},
	shrink: async (_s, maxSide, quality) => `data:image/jpeg;base64,${btoa(`shrunk ${maxSide} ${quality}`)}`,
	dataUrl: async (blob) => `data:${blob.type};base64,${btoa(await blob.text())}`,
};

/** A microphone that plays back a script of levels, then silence. */
export function fakeMic(levels: number[] = [], seconds = 1): MicLike & { closed: boolean; recordings: number } {
	let i = 0;
	const mic = {
		closed: false,
		recordings: 0,
		level: () => levels[i++] ?? 0,
		record() {
			mic.recordings++;
			const started = Date.now();
			let cancelled = false;
			return {
				get seconds() {
					return seconds + (Date.now() - started) / 1000;
				},
				async finish(): Promise<Recording> {
					if (cancelled) throw new Error('cancelled');
					return { data: 'UklGRg==', mime: 'audio/wav', seconds, url: 'blob:fake' };
				},
				cancel() {
					cancelled = true;
				},
			};
		},
		close() {
			mic.closed = true;
		},
	};
	return mic;
}

/** BroadcastChannels between hubs of one test (same-origin tabs). */
export function bus() {
	const channels = new Map<string, Set<BroadcastLike>>();
	return (name: string): BroadcastLike => {
		const set = channels.get(name) ?? new Set();
		channels.set(name, set);
		const ch: BroadcastLike = {
			onmessage: null,
			postMessage(message) {
				const copy = structuredClone(message);
				for (const other of set) if (other !== ch) setTimeout(() => other.onmessage?.({ data: copy }), 0);
			},
			close: () => void set.delete(ch),
		};
		set.add(ch);
		return ch;
	};
}

export interface TestPage {
	hub: HubImpl;
	env: ChatEnv & { hashes: string[]; downloads: string[]; downloaded: (string | Blob)[]; opened: string[]; notes: { title: string; body?: string; tag?: string; closed: boolean }[]; spoken: string[]; played: string[]; window: Map<string, Set<() => void>>; fire(event: string): void };
	surfaces(i?: number): FakeSurfaces;
}

/** One page (tab) of the app against `world`. */
export function page(world: World, kv: KvBackend, o: Partial<HubOptions> & { prefs?: PrefStore; session?: PrefStore; transcripts?: ChatEnv['transcripts']; broadcast?: ChatEnv['broadcast']; hash?: string; mic?: () => MicLike } = {}): TestPage {
	const made: FakeSurfaces[] = [];
	const windowListeners = new Map<string, Set<() => void>>();
	let hash = o.hash ?? '';
	const env = {
		prefs: o.prefs ?? memoryPrefs(),
		session: o.session ?? memoryPrefs(),
		kv,
		transcripts: o.transcripts ?? memoryTranscripts(),
		fetch: world.fetch,
		socket: world.socket,
		broadcast: o.broadcast ?? (() => null),
		onStorage: () => () => {},
		hashes: [] as string[],
		location: {
			hash: () => hash,
			replaceHash(next: string) {
				hash = next;
				env.hashes.push(next);
			},
		},
		window: windowListeners,
		onWindow(event: string, listener: () => void) {
			const set = windowListeners.get(event) ?? new Set();
			windowListeners.set(event, set);
			set.add(listener);
			return () => set.delete(listener);
		},
		fire(event: string) {
			for (const l of windowListeners.get(event) ?? []) l();
		},
		visible: () => true,
		focused: () => true,
		now: () => Date.now(),
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
		setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
		clearInterval: (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>),
		frame: (fn: () => void) => {
			const t = setTimeout(fn, 2);
			return () => clearTimeout(t);
		},
		notes: [] as { title: string; body?: string; tag?: string; closed: boolean }[],
		notifications: {
			permission: () => 'granted' as const,
			ask: async () => 'granted' as const,
			show(note: { title: string; body?: string; tag?: string }) {
				const n = { ...note, closed: false };
				env.notes.push(n);
				return { close: () => void (n.closed = true) };
			},
		},
		createSurfaces: (so: SurfacesOptions) => {
			const s = fakeSurfaces(so);
			made.push(s);
			return s;
		},
		readAttachment: (file: File) => readAttachment(file, fakeCodec),
		shrinkImage: fakeCodec.shrink,
		openMic: async () => (o.mic ? o.mic() : fakeMic()),
		spoken: [] as string[],
		played: [] as string[],
		audio: {
			play: async (src: string) => void env.played.push(src),
			speak: async (text: string) => void env.spoken.push(text),
			stop() {},
			unlock() {},
		},
		downloads: [] as string[],
		/** What each download held (base64, or a Blob read in parts). */
		downloaded: [] as (string | Blob)[],
		download: (name: string, _mime: string, data: string | Blob) => void (env.downloads.push(name), env.downloaded.push(data)),
		opened: [] as string[],
		openUrl: (url: string) => void env.opened.push(url),
		device: {
			info: async () => ({ languages: ['en'], timeZone: 'UTC' }) as Record<string, Json>,
			location: async (precise: boolean) => ({ latitude: 1, longitude: 2, precise }),
			clipboardRead: async () => 'clip text',
			clipboardWrite: async () => {},
		},
		scan: { available: () => true, open: async () => ({ kind: 'qr' as const, text: 'hello qr' }) },
		language: () => 'en-US',
	};
	const hub = createHub({
		appId: 'test',
		appName: 'Test app',
		appVersion: '1.0.0',
		relay: world.relay,
		instructions: 'DOMAIN RULES',
		...o,
		env: env as unknown as ChatEnv,
		timing: { save: 5, pairPoll: 5, presence: 60_000, backoff: () => 15, handshake: 1000, notifyGrace: 20, toast: 60_000, onlineStep: 5, onlineTries: 400, updateStep: 5, updateTries: 20, ...o.timing },
	}) as HubImpl;
	return { hub, env: env as unknown as TestPage['env'], surfaces: (i = 0) => made[i]! };
}

/** A world with the chat agent and one page paired with its device. `released`: a released device
 * (no `terminals` patch) even under WEBACP_DEVICE=0.4, for a test of what the page itself does where
 * the patch makes the device do it (the queue: on the device, one turn per message, `send` settles
 * when its turn ends; page tool calls: routed and cancelled by the device). tests/chat-terminals.test.ts
 * covers the patch's side of these. */
export async function setup(o: Parameters<typeof chatAgent>[1] & { park?: boolean; page?: Parameters<typeof page>[2]; second?: boolean; released?: boolean } = {}) {
	// WEBACP_DEVICE=0.4: the same scenarios with the unreleased `terminals` patch (several pages per agent, §3.13; in no release, the name is historical).
	const world = await new World({ park: o.park, terminals: !o.released && process.env.WEBACP_DEVICE === '0.4' }).local();
	const state: ChatAgentState = chatAgent(world, o);
	const kv = memoryBackend();
	const devices = [world.device];
	if (o.second) devices.push(await world.addDevice('second-pc'));
	await world.paired(kv, devices);
	const p = page(world, kv, o.page);
	return { world, state, kv, ...p };
}

export const isObject = (v: unknown): v is Record<string, any> => isPlainObject(v);
