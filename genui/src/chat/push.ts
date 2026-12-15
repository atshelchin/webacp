// Notifications while the page is closed: Web Push, sent by the person's own computer.
//
// No server of the app's and no relay takes part. This browser makes a signing key of its own
// (P-256, the "VAPID" key of RFC 8292), subscribes to its push service with the public half, and
// hands the subscription and the private half to the computer over the encrypted channel
// (`_webacp/push/subscribe`, the unreleased `tasks-push` device patch). The computer then signs
// and encrypts each message itself (RFC 8291) and posts it to the push service, which sees only
// ciphertext. The key authorises pushes to this one browser and nothing else, so it is right for
// the person's computers to hold it, and for no one else.
//
// A chunk of its own (HubImpl.push loads it). The service worker that shows the messages is
// src/app/sw.ts.
import { computed, signal } from '../signal.ts';
import { b64url, unb64url } from '../../../clients/ts/base64url.ts';
import type { HubImpl } from './hub.ts';
import type { Push, PushState, PushSubscriptionInfo } from './types.ts';
import { isObject, readText, writeText } from './util.ts';

/** Where the browser's signing key is kept (IndexedDB, with the pairings). */
const KEY_AT = 'push-vapid';

interface VapidKey {
	/** base64url, 65 bytes: the uncompressed public point. */
	publicKey: string;
	/** base64url, 32 bytes: the private scalar. */
	privateKey: string;
}

/** A fresh P-256 signing pair in the form the computer takes. */
export async function makeVapidKey(): Promise<VapidKey> {
	const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
	if (typeof jwk.d !== 'string') throw new Error('the browser did not export the key');
	return { publicKey: b64url(await crypto.subtle.exportKey('raw', pair.publicKey)), privateKey: jwk.d };
}

const validKey = (v: unknown): v is VapidKey => {
	if (!isObject(v) || typeof v.publicKey !== 'string' || typeof v.privateKey !== 'string') return false;
	try {
		return unb64url(v.publicKey).length === 65 && unb64url(v.privateKey).length === 32;
	} catch {
		return false;
	}
};

export function createPush(hub: HubImpl): Push {
	const env = hub.env;
	const prefKey = hub.key('push');
	/** The person turned it on in this browser. */
	const wanted = signal(readText(env.prefs, prefKey) === 'on');
	const permission = signal(env.notifications.permission());
	/** Computers given this subscription since the page loaded (`device:endpoint`). */
	const given = new Set<string>();

	const state = computed<PushState>(() => {
		if (!env.push?.supported()) return 'unsupported';
		const info = hub.info.get();
		if (hub.device.get() && hub.current.get().status.get() === 'online' && info && !info.features.includes('push')) return 'old-device';
		if (permission.get() === 'denied') return 'blocked';
		return wanted.get() && permission.get() === 'granted' ? 'on' : 'off';
	});

	async function vapid(): Promise<VapidKey> {
		const kept = await env.kv.get('pairings', KEY_AT).catch(() => null);
		if (validKey(kept)) return kept;
		const made = await makeVapidKey();
		await env.kv.set('pairings', KEY_AT, made);
		return made;
	}

	/** This browser's subscription, made with its own key (one made with another key is replaced). */
	async function subscription(): Promise<{ sub: PushSubscriptionInfo; key: VapidKey }> {
		const push = env.push!;
		const key = await vapid();
		let sub = await push.current();
		if (sub && sub.key !== key.publicKey) {
			// Another key's (this browser's storage was cleared), or the browser does not say whose: the
			// computer could not sign for it.
			await push.unsubscribe().catch(() => {});
			sub = null;
		}
		sub ??= await push.subscribe(unb64url(key.publicKey));
		return { sub, key };
	}

	/** Give the computer on screen this browser's subscription (making the subscription when there
	 * is none). False when no computer that pushes is connected: nothing was given. */
	async function give(): Promise<boolean> {
		const conn = hub.onlineConnection();
		const device = hub.deviceNow()?.id;
		if (!conn || !device || !hub.info.peek()?.features.includes('push')) return false;
		const { sub, key } = await subscription();
		const mark = `${device}:${sub.endpoint}`;
		// Once per page load and computer: it replaces what the computer has, so a computer that
		// lost it (set up again) gets it back without anything being remembered here.
		if (given.has(mark)) return true;
		const origin = env.push!.origin;
		await conn.request('_webacp/push/subscribe', {
			endpoint: sub.endpoint,
			keys: { p256dh: sub.p256dh, auth: sub.auth },
			vapid: key,
			...(origin?.startsWith('https://') ? { subject: origin } : {}),
			lang: hub.options.lang === 'zh' ? 'zh' : 'en',
		});
		given.add(mark);
		return true;
	}

	async function sync(): Promise<void> {
		if (state.peek() !== 'on') return;
		await give();
	}

	async function enable(): Promise<PushState> {
		if (!env.push?.supported()) return 'unsupported';
		// First, while the click still counts: the browser's question.
		const answer = await env.notifications.ask();
		permission.set(answer);
		if (answer !== 'granted') return state.peek();
		// It is on only once the browser has subscribed and a computer holds the subscription: a
		// push service that refuses (private browsing, no network to it) leaves it off, with the
		// reason thrown to the caller.
		if (!(await give())) return state.peek();
		wanted.set(true);
		writeText(env.prefs, prefKey, 'on');
		// The same permission lets the open page tell results too.
		hub.notificationsGranted();
		return state.peek();
	}

	async function disable(): Promise<void> {
		wanted.set(false);
		writeText(env.prefs, prefKey, null);
		given.clear();
		const push = env.push;
		if (!push?.supported()) return;
		const sub = await push.current().catch(() => null);
		const conn = hub.onlineConnection();
		// The computer on screen forgets it now; the person's other computers drop it when the push
		// service answers "gone" to their next message.
		if (sub && conn && hub.info.peek()?.features.includes('push')) await conn.request('_webacp/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
		await push.unsubscribe().catch(() => {});
	}

	async function test(): Promise<{ sent: number; failed: number }> {
		const conn = hub.onlineConnection();
		if (!conn || state.peek() !== 'on') return { sent: 0, failed: 0 };
		await sync();
		const sub = await env.push!.current();
		const r = (await conn.request('_webacp/push/test', sub ? { endpoint: sub.endpoint } : {})) as { sent?: unknown; failed?: unknown };
		return { sent: Number.isInteger(r?.sent) ? (r.sent as number) : 0, failed: Array.isArray(r?.failed) ? r.failed.length : 0 };
	}

	return { state, enable, disable, sync, test };
}
