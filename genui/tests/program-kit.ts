// Test kit for program keys (docs/programs.md): a fake relay + device with accounts and program keys
// (tests/fake-relay.ts), a page signed in as the computer's owner whose sub3 is played here (the
// owner's real signature over sub3's "key with a use label" message), and helpers to make a key.
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { AccountLink, ProgramKeys } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import type { KvBackend } from '../src/storage.ts';
import { b64url } from '../../clients/ts/base64url.ts';
import { page, until } from './chat-kit.ts';
import { World, chatAgent, fakeToken, signGrant, signKeyGrant } from './fake-relay.ts';

export const WALLET = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const; // a test key, no funds anywhere
export const OTHER = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' as const;

export interface Sub3Play {
	/** What the next program grant does: sign it (default), answer the browser form (a sub3 without `use`), be blocked, be cancelled, sign with another wallet, or use another label. */
	mode: 'sign' | 'browser-form' | 'blocked' | 'cancelled' | 'other-wallet' | 'other-label' | 'plain-program' | 'other-device';
	calls: { key: string; days: number; device: string }[];
}

/** The label a misbehaving sub3 (or page) would sign instead of `program-<this computer>`. */
const LABELS: Partial<Record<Sub3Play['mode'], (device: string) => string>> = {
	'other-label': () => 'backup',
	'plain-program': () => 'program',
	'other-device': () => `program-${'a'.repeat(24)}`,
};

/** An in-memory KvBackend whose contents a test can read (IndexedDB stand-in). */
export function recordingBackend(): KvBackend & { data: Map<string, unknown> } {
	const data = new Map<string, unknown>();
	return {
		data,
		get: async (store, key) => data.get(`${store}\n${key}`),
		set: async (store, key, value) => void data.set(`${store}\n${key}`, value),
		delete: async (store, key) => void data.delete(`${store}\n${key}`),
	};
}

export async function world(o: { programKeys?: boolean; server?: boolean; terminals?: boolean; version?: string } = {}) {
	const w = new World({ accounts: true, programKeys: o.programKeys ?? true, park: true, terminals: o.terminals ?? false });
	await (o.server ? w.start() : w.local());
	const state = chatAgent(w, o.version ? { version: o.version } : {});
	return { world: w, state };
}

/** A page signed in with `wallet` (its sub3 played by `play`), connected by account to the world's computer. */
export async function ownerPage(w: World, o: { wallet?: `0x${string}`; programKeys?: boolean; noGrantFn?: boolean; prefs?: ReturnType<typeof memoryPrefs>; kv?: ReturnType<typeof recordingBackend> } = {}) {
	const wallet = o.wallet ?? WALLET;
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
	const browser = { keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)) };
	const g = await signGrant({ privateKey: wallet, origin: w.pageOrigin, key: browser.key, sub3: w.sub3Issuer, chainId: w.sub3Chain });
	const token = fakeToken({ address: g.address, iss: w.sub3Issuer, aud: w.pageOrigin });
	const play: Sub3Play = { mode: 'sign', calls: [] };
	let signedIn = true;
	const link: AccountLink = {
		session: () => (signedIn ? { address: g.address, token, grant: { message: g.message, signature: g.signature, expires: g.keyExpiresAt, key: browser.key } } : null),
		mismatch: () => null,
		browserKey: async () => browser,
		label: 'Chrome on macOS',
		signIn: () => {},
		revoked: () => {},
		...(o.noGrantFn
			? {}
			: {
					programGrant: async (key: string, days: number, device: string) => {
						play.calls.push({ key, days, device });
						const fail = (code: string) => Object.assign(new Error(code), { code });
						if (play.mode === 'blocked') throw fail('blocked');
						if (play.mode === 'cancelled') throw fail('cancelled');
						if (play.mode === 'browser-form') throw fail('unsupported'); // clients/ts/sub3.ts tells this form apart (clients/ts/sub3.test.ts)
						const signer = play.mode === 'other-wallet' ? OTHER : wallet;
						const k = await signKeyGrant({ privateKey: signer, origin: w.pageOrigin, key, sub3: w.sub3Issuer, chainId: w.sub3Chain, use: LABELS[play.mode]?.(device) ?? `program-${device}`, days });
						return { address: k.address, message: k.message, signature: k.signature, expires: k.keyExpiresAt };
					},
				}),
	};
	const prefs = o.prefs ?? memoryPrefs();
	const kv = o.kv ?? recordingBackend();
	const transcripts = memoryTranscripts();
	// Blocks mount nowhere (no DOM in `bun test`).
	const p = page(w, kv, { prefs, session: memoryPrefs(), transcripts, account: link, label: 'Chrome on macOS', mountUi: () => ({}) as HTMLElement, ...(o.programKeys === false ? { programKeys: false } : {}) });
	return { ...p, play, address: g.address, prefs, kv, transcripts, link, signOut: () => (signedIn = false), c: () => p.hub.current.peek() as ConversationImpl };
}

/** The page online and ready, and its program keys' engine. */
export async function ready(p: Awaited<ReturnType<typeof ownerPage>>): Promise<ProgramKeys> {
	await p.hub.start();
	await until(() => p.c().status.peek() === 'online' && p.c().phase.peek() === 'ready', 'the page online');
	const keys = await p.hub.programKeys();
	if (!keys) throw new Error('program keys are off');
	return keys;
}

export { until };
