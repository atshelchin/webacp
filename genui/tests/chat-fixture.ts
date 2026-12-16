// One fixture per test file. Keep the cleanup queue local to that file, including
// any extra tabs a test opens. The browser examples use chat-kit without bun:test.
import { afterEach, expect } from 'bun:test';
import { b64url } from '../../clients/ts/base64url.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { outline } from '../src/chat/record.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { Item, PrefStore } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { memoryBackend } from '../src/storage.ts';
import { World, chatAgent } from './fake-relay.ts';
import { page, setup, until } from './chat-kit.ts';

type Stop = () => void;

export function trackedPage(stops: Stop[], world: World, kv: ReturnType<typeof memoryBackend>, options: Parameters<typeof page>[2] = {}) {
	const p = page(world, kv, options);
	stops.push(() => p.hub.stop());
	return { ...p, kv, c: () => p.hub.current.peek() as ConversationImpl };
}

/** A browser paired with `world`'s computer (its own key, storage and transcripts). */
export async function pairedBrowser(stops: Stop[], world: World, options: Parameters<typeof page>[2] = {}) {
	const kv = memoryBackend();
	await world.paired(kv);
	return trackedPage(stops, world, kv, options);
}

/** One browser tab that can reload: the same local storage, session storage and transcripts each time. */
export async function tab(stops: Stop[], { terminals = false } = {}) {
	const world = await new World({ park: true, terminals }).local();
	if (terminals) world.changesEvery = 10;
	const state = chatAgent(world);
	const kv = memoryBackend();
	await world.paired(kv);
	const store = { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts() };
	const load = (session: PrefStore = store.session) =>
		trackedPage(stops, world, kv, { ...store, session, ...(terminals && { label: 'MacBook' }) });
	const first = load();
	await first.hub.start();
	const c = first.c();
	await until(() => c.phase.peek() === 'ready', 'ready');
	return { world, state, kv, store, load, first, c };
}

export const tool = (name: string, args: unknown) => `!claude ${name} ${JSON.stringify(args)}`;
export const normal = (items: readonly Item[]) => JSON.parse(JSON.stringify(outline(items)).replace(/"ask-\d+"/g, '"ask"'));

export const quizDoc = (id: string, lesson?: { icon: string }) => ({
	version: 1,
	id,
	revision: 1,
	title: 'Quiz',
	state: { answer: '', feedback: '', ...(lesson && { step: 'intro' }) },
	root: {
		id: 'root',
		type: 'card',
		...(lesson && { title: 'Translate' }),
		children: [
			...(lesson ? [{ id: 'icon', type: 'icon', name: lesson.icon }] : []),
			{ id: 'answer', type: 'input', bind: 'answer', label: 'Your answer' },
			{ id: 'check', type: 'button', text: 'Check', action: { type: 'dispatch', name: 'check_answer', label: 'Checked', payload: { answer: { bind: 'answer' } } } },
			{ id: 'feedback', type: 'text', text: { bind: 'feedback' } },
		],
	},
});

export function chatFixture(waitFor: 'prepared' | 'online' = 'prepared') {
	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	async function ready(options: Parameters<typeof setup>[0] = {}) {
		const t = await setup(options);
		stops.push(() => t.hub.stop());
		await t.hub.start();
		const c = t.hub.current.peek() as ConversationImpl;
		if (waitFor === 'online') await until(() => c.status.peek() === 'online' && !!t.hub.info.peek(), 'online');
		else await until(() => c.phase.peek() === 'ready', 'prepared');
		return { ...t, c };
	}

	return { ready, stops };
}

/** A session token as sub3 signs it (EdDSA), issued by `iss` for `aud`. Each suite has its own keys. */
export async function tokenIssuer(days: number) {
	const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
	const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1', alg: 'EdDSA', use: 'sig' };
	const enc = new TextEncoder();
	const part = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
	const header = part({ alg: 'EdDSA', typ: 'JWT', kid: 'k1' });
	async function token(address: string, iss: string, aud: string, o: { exp?: number; key?: CryptoKey } = {}) {
		const iat = Math.floor(Date.now() / 1000);
		const payload = part({ sub: address.toLowerCase(), iss, aud, iat, exp: o.exp ?? iat + days * 86400 });
		const input = `${header}.${payload}`;
		const signature = await crypto.subtle.sign('Ed25519', o.key ?? keys.privateKey, enc.encode(input));
		return `${input}.${b64url(signature)}`;
	}
	return { jwk, token };
}

export function accountFixture() {
	const originalDocument = globalThis.document;
	const stops: (() => void)[] = [];
	afterEach(() => {
		// Last made, first undone: a test that fakes the DOM twice (two accounts) must end with the real
		// `document` back, or every test file after this one runs with a fake one.
		for (const stop of stops.splice(0).reverse()) stop();
		expect(globalThis.document).toBe(originalDocument);
	});
	return stops;
}

/** Just enough DOM for the gate's panels (elements that hold children and attributes). */
export function fakeDom() {
	class El {
		children: unknown[] = [];
		attributes = new Map<string, string>();
		dataset: Record<string, string> = {};
		className = '';
		textContent = '';
		hidden = false;
		type = '';
		disabled = false;
		isConnected = true;
		classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
		append(...c: unknown[]) {
			this.children.push(...c);
		}
		prepend(...c: unknown[]) {
			this.children.unshift(...c);
		}
		replaceChildren(...c: unknown[]) {
			this.children = c;
		}
		replaceWith() {}
		setAttribute(k: string, v: string) {
			this.attributes.set(k, v);
		}
		removeAttribute(k: string) {
			this.attributes.delete(k);
		}
		toggleAttribute() {}
		addEventListener() {}
	}
	const doc = { createElement: () => new El(), createTextNode: (text: string) => ({ textContent: text }) };
	const before = (globalThis as any).document;
	(globalThis as any).document = doc;
	return () => ((globalThis as any).document = before);
}
