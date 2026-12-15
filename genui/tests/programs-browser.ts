// The chat page for tests/programs-run.ts: the whole app, signed in as the computer's owner, against
// the fake relay + device the runner serves (a real WebSocket from this page, with its Origin).
// sub3's popup is a stand-in here: the program grant opens a real window (so a popup blocker would
// stop it) and records whether that happened inside the click, then signs sub3's "key with a use
// label" message with the test wallet (src/account/sub3.ts's own popup handling is unit-tested). The runner
// drives everything with real CDP input and reads window.T.
import type { AccountLink, ChatEnv, Conversation, Hub } from '../src/chat/types.ts';
import { createHub } from '../src/chat/hub.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { blockMounter, createApp } from '../src/chat-ui/app.ts';
import { validateConfig } from '../src/app/config.ts';
import { loadLanguage, pickStrings } from '../src/i18n/i18n.ts';
import { signal } from '../src/signal.ts';
import { memoryBackend } from '../src/storage.ts';
import { b64url } from '../../clients/ts/base64url.ts';
import { fakeToken, signGrant, signKeyGrant } from './fake-relay.ts';

/** A test key, no funds anywhere (the same as tests/program-kit.ts). */
const WALLET = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;

const params = new URLSearchParams(location.search);
const lang = params.get('lang') === 'zh' ? 'zh' : 'en';
const relay = params.get('relay')!;
const issuer = params.get('sub3') ?? 'https://sub3.test';
const chainId = Number(params.get('chain') ?? 5042);

const checked = validateConfig({ id: 'programs-browser', brand: { name: 'Programs test' }, chat: { greeting: 'Hello there' } });
if (!checked.ok) throw new Error(checked.errors.join('; '));
await loadLanguage(lang);
const { s } = pickStrings(lang);

// The click → sub3 popup path: whether the window opened, and whether it opened in the click's task.
let inClick = false;
addEventListener(
	'click',
	(e) => {
		if (!e.isTrusted) return;
		inClick = true;
		setTimeout(() => (inClick = false), 0);
	},
	true,
);
const popups: { opened: boolean; inClick: boolean; days: number; device: string }[] = [];

const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
const browser = { keys, key: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)) };
const g = await signGrant({ privateKey: WALLET, origin: location.origin, key: browser.key, sub3: issuer, chainId });
const token = fakeToken({ address: g.address, iss: issuer, aud: location.origin });
const link: AccountLink = {
	session: () => ({ address: g.address, token, grant: { message: g.message, signature: g.signature, expires: g.keyExpiresAt, key: browser.key } }),
	mismatch: () => null,
	browserKey: async () => browser,
	label: 'Chrome (test)',
	signIn() {},
	revoked() {},
	async programGrant(key, days, device) {
		const popup = window.open('about:blank', 'sub3', 'popup,width=440,height=760');
		popups.push({ opened: !!popup, inClick, days, device });
		popup?.close();
		if (!popup) throw Object.assign(new Error('blocked'), { code: 'blocked' });
		const k = await signKeyGrant({ privateKey: WALLET, origin: location.origin, key, sub3: issuer, chainId, use: `program-${device}`, days });
		return { address: k.address, message: k.message, signature: k.signature, expires: k.keyExpiresAt };
	},
};

const prefs = memoryPrefs();
const session = memoryPrefs();
const kv = memoryBackend();
const kvData = new Map<string, unknown>();
const recordingKv = { get: kv.get, set: (st: any, k: string, v: unknown) => (kvData.set(`${st}\n${k}`, v), kv.set(st, k, v)), delete: (st: any, k: string) => (kvData.delete(`${st}\n${k}`), kv.delete(st, k)) };
const transcripts = memoryTranscripts();
const blocks = blockMounter();
const toasts: string[] = [];
const hub: Hub = createHub({
	appId: 'programs-browser',
	appName: 'Programs test',
	relay,
	lang,
	account: link,
	label: 'Chrome (test)',
	instructions: 'APP RULES',
	mountUi: blocks.mountUi,
	env: { prefs, session, kv: recordingKv, transcripts, location: { hash: () => '', replaceHash() {} } } as Partial<ChatEnv>,
	timing: { save: 10, onlineStep: 10 },
});
const started = signal(false);
const ui = createApp({
	hub,
	s,
	lang,
	app: checked.value,
	account: null,
	capabilities: {},
	uiMounts: blocks.uiMounts,
	started,
	appearance: signal(params.get('dark') ? 'dark' : 'light'),
	setAppearance() {},
	language: lang,
	setLanguage() {},
	prefs: (() => {
		const m = new Map<string, string>();
		return { getPref: (k: string) => m.get(k) ?? null, setPref: (k: string, v: string | null) => void (v === null ? m.delete(k) : m.set(k, v)) };
	})(),
	toast: (text) => void toasts.push(text),
});
document.body.append(ui.el);
void hub.start().finally(() => started.set(true));

const c = (): Conversation => hub.current.peek();
const visible = (el: Element | null): el is HTMLElement => !!el && (el as HTMLElement).getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

(window as any).T = {
	hub,
	c,
	s,
	address: g.address,
	popups: () => popups.slice(),
	toasts: () => toasts.slice(),
	ready: () => c().status.peek() === 'online' && c().phase.peek() === 'ready',
	send: (text: string) => c().send(text).then(() => c().sessionId.peek()),
	box(selector: string) {
		const el = [...document.querySelectorAll(selector)].find(visible);
		if (!el) return null;
		el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		const r = el.getBoundingClientRect();
		return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, left: r.left, top: r.top } : null;
	},
	visible: (selector: string) => [...document.querySelectorAll(selector)].filter(visible).length,
	texts: (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter(visible).map((e) => e.textContent?.trim() ?? ''),
	text: (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find(visible)?.textContent?.trim() ?? null,
	value: (selector: string) => (document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null)?.value ?? null,
	attr: (selector: string, name: string) => document.querySelector(selector)?.getAttribute(name) ?? null,
	active: () => {
		const el = document.activeElement as HTMLElement | null;
		return el ? `${el.tagName.toLowerCase()}.${[...el.classList].join('.')}|${el.textContent?.trim() ?? ''}` : '';
	},
	/** Whether `part` of a secret is anywhere this page keeps things or shows them. */
	kept(part: string) {
		const where: string[] = [];
		if ([...prefs.data.values(), ...prefs.data.keys()].some((v) => v.includes(part))) where.push('prefs');
		if ([...session.data.values(), ...session.data.keys()].some((v) => v.includes(part))) where.push('session');
		if ([...kvData.values()].some((v) => JSON.stringify(v ?? null).includes(part))) where.push('kv');
		if ([...transcripts.data.values()].some((v) => JSON.stringify(v).includes(part))) where.push('transcripts');
		for (const store of [localStorage, sessionStorage]) for (let i = 0; i < store.length; i++) if ((store.getItem(store.key(i)!) ?? '').includes(part)) where.push('web storage');
		if (document.documentElement.outerHTML.includes(part)) where.push('DOM');
		for (const el of document.querySelectorAll('input, textarea')) if ((el as HTMLInputElement).value.includes(part)) where.push('a field');
		return where;
	},
	async listed(sessionId: string) {
		await (hub as any).loadRecorded(c());
		return hub.history.peek().some((h) => h.sessionId === sessionId);
	},
};
