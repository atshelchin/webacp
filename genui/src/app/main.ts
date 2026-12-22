// Startup: app config → theme, title, favicon → storage → account (sign-in /
// paywall gate) → the chat engine → the chat page. The same bundle serves
// every app: everything business-specific comes from ./app.json at run time.
// The engine connects to the person's computer (`hub.start()`) only once the
// gate lets them in.
//
// Local first: nothing the first screen needs waits on the network. The config
// this browser loaded last is used at once (and refreshed behind it), the gate
// is decided from the stored session (verified behind it, see account.ts), and
// the engine shows the tab's last conversation from IndexedDB before it connects.
import { type Account, createAccount } from '../account/account.ts';
import { accountLink } from '../account/account-link.ts';
import { type BrowserKey, loadBrowserKey, rotateBrowserKey } from '../browser-key.ts';
import type { Capability } from '../core/actions.ts';
import { createHub } from '../chat/index.ts';
import { NEW_CHAT, newChatCapability } from '../chat/new-chat.ts';
import { APP_API, appApiCapability } from '../chat/app-api.ts';
import type { AccountLink, Hub } from '../chat/types.ts';
import { blockMounter, createApp } from '../chat-ui/app.ts';
import type { LanguagePref } from '../chat-ui/context.ts';
import { h } from '../chat-ui/dom.ts';
import { createToaster } from '../components/feedback.ts';
import { type LoadedApp, httpCapability, loadApp, localized, sub3Sites, validateConfig } from './config.ts';
import { langOf, loadLanguage, pickStrings, t } from '../i18n/i18n.ts';
import type { Json } from '../core/protocol.ts';
import { loadMarkdown, setRichLabels } from '../rich/rich.ts';
import { createScanCapability } from '../scan/scan.ts';
import { effect, signal } from '../signal.ts';
import { createStorage } from '../storage.ts';
import { type AppearanceMode, applyTheme, setAppearance } from '../styles/theme.ts';
import { useWidgetPrefs } from '../widget/consent.ts';
import { browserLabel } from '../../../clients/ts/accounts.ts';
import { PUBLIC_RELAY } from '../../../clients/ts/pairing.ts';

// Already on its way (index.html preloads it next to this script): a restored conversation's
// first paint has its Markdown. Should it come late, messages show as plain text until it does.
void loadMarkdown().catch(() => {});


/** What index.html's boot script reads before the first paint (see src/app/boot.ts): the
 * appearance, and the language (Chinese: its strings are preloaded with the entry). */
const BOOT_KEY = 'genui:boot';

function readBoot(): { theme?: string; lang?: string } {
	try {
		return JSON.parse(localStorage.getItem(BOOT_KEY) ?? 'null') ?? {};
	} catch {
		return {};
	}
}

function rememberBoot(boot: { theme?: AppearanceMode; lang?: 'zh' | 'en' }) {
	try {
		localStorage.setItem(BOOT_KEY, JSON.stringify({ ...readBoot(), ...boot }));
	} catch {
		// no storage: the first paint follows the system scheme
	}
}

// A page likely to be in Chinese starts loading its strings now, beside the config.
if (readBoot().lang === 'zh' || langOf('auto') === 'zh') void loadLanguage('zh').catch(() => {});

/** The site's copy of the app's package (`agent.package`): its manifest and files, fetched when a
 * computer needs them (chat/package.ts). */
function packageSource(base: URL) {
	const get = async (path: string) => {
		const res = await fetch(new URL(path.split('/').map(encodeURIComponent).join('/'), base), { cache: 'no-cache' });
		if (!res.ok) throw new Error(`${path}: the server answered ${res.status}`);
		return res;
	};
	return { manifest: async () => (await get('MANIFEST.json')).json() as Promise<unknown>, file: async (path: string) => (await get(path)).text() };
}

/** The config and the instructions file, as the built page preloads them (build.ts configPreloads:
 * their URLs with the content's hash, on boot.js's tag): asking for the same URL takes that download
 * instead of a second one. Anything else (the dev server has no such links) is asked fresh. */
function early(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : String(input), location.href);
	const tag = document.querySelector<HTMLScriptElement>('script[src="/app/boot.js"]');
	for (const versioned of [tag?.dataset.app, tag?.dataset.instructions]) {
		if (versioned && new URL(versioned, location.href).pathname === url.pathname) return fetch(new URL(versioned, location.href));
	}
	return fetch(input, init);
}

/** The app config: the copy this browser loaded last when it has one (no network before the
 * first screen), refreshed behind it; a changed config reloads the page once. Without a copy,
 * or when the server now answers with an error, it is fetched first. */
async function loadConfig(base: URL): Promise<Awaited<ReturnType<typeof loadApp>>> {
	const key = `genui:app-config:${base.pathname}`;
	let kept: string | null = null;
	try {
		kept = localStorage.getItem(key);
	} catch {
		// no storage
	}
	let unreachable = false;
	const spy = ((input: RequestInfo | URL, init?: RequestInit) => early(input, init).catch((e) => ((unreachable = true), Promise.reject(e)))) as typeof fetch;
	const fresh = loadApp(base, spy).then((r) => {
		const text = r.ok ? JSON.stringify(r.value) : null;
		try {
			if (text) localStorage.setItem(key, text);
			else if (!unreachable) localStorage.removeItem(key);
		} catch {
			// no storage
		}
		return { r, text };
	});
	const cached = kept ? validateConfig(safeParse(kept)) : null;
	if (!cached?.ok) return (await fresh).r;
	void fresh.then(({ text }) => {
		if (text && text !== kept) location.reload();
	});
	return { ok: true, value: cached.value as LoadedApp };
}

function safeParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

async function start() {
	const loaded = await loadConfig(new URL('./', location.href));
	if (!loaded.ok) {
		const { s } = pickStrings('auto');
		applyTheme({}, 'system');
		return showFatal(s.startFailed, s.configProblems, loaded.errors);
	}
	const app = loaded.value;
	const storage = createStorage(app.id);
	const langPref = storage.getPref('language');
	const language: LanguagePref = langPref === 'en' || langPref === 'zh' ? langPref : 'auto';
	const wanted = langOf(language === 'auto' ? app.locale : language);
	// Chinese strings are a chunk (normally preloaded already); should it not load, the page is in English.
	const zh = await loadLanguage(wanted).catch(() => null);
	const lang = zh ? 'zh' : 'en';
	const { s } = pickStrings(lang);
	document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
	document.title = app.brand.name;
	const favicon = document.querySelector<HTMLLinkElement>('link[rel=icon]');
	if (favicon && app.brand.favicon) favicon.href = app.brand.favicon;
	const pref = storage.getPref('appearance');
	const appearance = signal<AppearanceMode>(pref === 'system' || pref === 'light' || pref === 'dark' ? pref : app.appearance.mode);
	applyTheme(app.brand, appearance.peek());
	rememberBoot({ theme: appearance.peek(), lang });
	if (zh) setRichLabels(zh.ZH_RICH);

	const toasts = h('div');
	document.body.append(toasts);
	const toaster = createToaster(toasts);
	const toast = (text: string, tone = 'info') => toaster(text, tone);

	// ---- WebACP accounts (§2.8): the person's computers without a pairing code ----
	// While connecting by account is on (`agent.sub3` not "off"), people sign in at the sub3 the relay
	// trusts (production by default), with this browser's key in the sign-in: that one signature is
	// the token and the permission the relay and the computers accept. The app's own product is read
	// and bought in its environment by the signed-in address (config.ts `sub3Sites`, clients/ts/sub3.ts).
	const label = browserLabel(navigator.userAgent, lang);
	const sites = sub3Sites(app);
	const accounts = !!sites?.accounts;
	let browserKey: BrowserKey | null = null;
	let keyLoad: Promise<BrowserKey> | null = null;
	const keyNow = () => (keyLoad ??= loadBrowserKey(storage, adoptable).then((k) => (browserKey = k)));
	/** Pairings this browser has from before (the signed-in wallet's, then the app's): their key is adopted. */
	async function adoptable(): Promise<unknown[]> {
		const relay = app.agent.relay ?? PUBLIC_RELAY;
		const address = account?.address() ?? null;
		const stores = [...(address ? [createStorage(scopeOf(address))] : []), storage];
		return Promise.all(stores.map((st) => st.get('pairings', relay).catch(() => null)));
	}

	// The account publishes `$account` into the engine of the signed-in session.
	let session: Session | null = null;
	let accountValue: Json | null = null;
	let gatePanel: HTMLElement | null = null;
	let gateChanged = () => {};
	const account: Account | null = app.account
		? createAccount(app.account, {
				s,
				lang,
				storage,
				toast,
				publish: (value) => ((accountValue = value), session?.hub.setAccount(value)),
				onGate: (panel) => ((gatePanel = panel), gateChanged()),
				...(accounts ? { signIn: sites!.signIn } : {}),
				// The sign-in lets this browser's key act for the person wherever accounts are on.
				browserKey: () => (accounts ? (browserKey?.key ?? keyNow().then((k) => k.key)) : null),
				// Signing out ends this browser's permission at once (relay and computer), and the key is not used again.
				beforeSignOut: async () => {
					if (!accounts || !session) return;
					await session.hub.revokeThisBrowser();
					browserKey = await rotateBrowserKey(storage);
					keyLoad = Promise.resolve(browserKey);
				},
			})
		: null;
	const link: AccountLink | undefined =
		account && accounts
			? accountLink({
					account,
					relaySub3: sites!.signIn,
					browserKey: () => keyNow(),
					label,
					mismatchText: (issuer, relay) => t(s.accountMismatch, { app: issuer, relay }),
					revoked() {
						void (async () => {
							browserKey = await rotateBrowserKey(storage);
							keyLoad = Promise.resolve(browserKey);
							toast(s.accountRevoked, 'info');
							account.signOutNow();
						})();
					},
				})
			: undefined;

	const capabilities: Record<string, Capability> = { ...account?.capabilities };
	for (const [name, c] of Object.entries(app.capabilities)) {
		capabilities[name] = httpCapability(name, c, {
			token: () => account?.token() ?? null,
			// The block used last in the conversation on screen.
			current: () => {
				const snap = session?.hub.current.peek().surfaces.host.snapshot();
				return { document: (snap?.document as { id?: string } | null)?.id ?? null, revision: snap?.revision ?? 0 };
			},
			signInFirst: s.signInFirst,
		});
	}
	capabilities[NEW_CHAT] = newChatCapability(() => session?.hub ?? null);
	capabilities[APP_API] = appApiCapability(() => session?.hub ?? null);
	capabilities.scan = createScanCapability({ onFile: (f) => void session?.hub.current.peek().addFiles([new File([f.bytes as Uint8Array<ArrayBuffer>], f.name)]) });

	// Local data is kept per account: pairings, history and transcripts of one wallet are not
	// shown to another wallet signing in on this browser. This separates accounts sharing a
	// browser profile; it is not a security boundary (same origin, same disk).
	const scopeOf = (address: string | null) => (address ? `${app.id}.${address.slice(2, 10).toLowerCase()}` : app.id);

	/** One signed-in (or anonymous) use of the page: its engine and its view. */
	function open(scope: string): Session {
		const scoped = scope === app.id ? storage : createStorage(scope);
		useWidgetPrefs(scoped);
		const blocks = blockMounter();
		const started = signal(false);
		let ui: ReturnType<typeof createApp> | null = null;
		const hub = createHub({
			appId: scope,
			appName: app.brand.name,
			relay: app.agent.relay,
			relays: app.agent.relays,
			agent: app.agent.agent,
			instructions: app.agent.instructions,
			package: app.agent.package ? packageSource(new URL(`./${app.agent.package}/`, location.href)) : undefined,
			taskTemplates: app.tasks.map((t) => ({ id: t.id, title: localized(t.title, lang) ?? t.id, prompt: t.prompt, schedule: t.schedule, ...(t.description !== undefined ? { description: localized(t.description, lang) } : {}) })),
			lang,
			tools: app.chat?.tools,
			widgets: app.chat?.widgets,
			context: app.chat?.context,
			projectFolder: app.chat?.folder === 'project',
			capabilities,
			allowedOrigins: app.allowedOrigins,
			confirm: (message) => ui?.ctx.confirm(message) ?? Promise.resolve(false),
			mountUi: blocks.mountUi,
			onUiError: (_c, message) => toast(message, 'error'),
			label,
			programKeys: app.chat?.programKeys !== false,
			...(link && scope !== app.id ? { account: link } : {}),
		});
		if (accountValue !== null) hub.setAccount(accountValue);
		ui = createApp({
			hub,
			s,
			lang,
			app,
			account,
			capabilities,
			uiMounts: blocks.uiMounts,
			started,
			appearance,
			setAppearance(mode) {
				appearance.set(mode);
				setAppearance(mode);
				storage.setPref('appearance', mode);
				rememberBoot({ theme: mode });
			},
			language,
			setLanguage(next) {
				storage.setPref('language', next === 'auto' ? null : next);
				location.reload();
			},
			prefs: storage,
			toast,
		});
		document.body.append(ui.el);
		dropBoot();
		void hub.start().finally(() => started.set(true));
		// The tab says which conversation it is, and "●" while the agent waits for an answer
		// (seen from another tab). Only this page's own title: an app embedding the chat keeps its.
		const stopTitle = effect(() => {
			const cv = hub.current.get();
			const title = cv.title.get();
			const waits = cv.waitingItem.get() !== undefined;
			document.title = `${waits ? '● ' : ''}${title ? `${title} · ` : ''}${app.brand.name}`;
		});
		return {
			scope,
			hub,
			close() {
				stopTitle();
				document.title = app.brand.name;
				hub.stop();
				ui?.dispose();
				ui?.el.remove();
			},
		};
	}

	const gate = h('div', 'c-gate');
	gate.hidden = true;
	document.body.prepend(gate);

	/** Shows the gate, or the chat page of the account signed in now (connecting only then). */
	function showGate() {
		const panel = gatePanel;
		if (panel) {
			const brand = h('div', 'c-gate-brand');
			if (app.brand.logo) {
				const logo = h('img', 'c-gate-logo');
				logo.src = app.brand.logo;
				logo.alt = '';
				brand.append(logo);
			}
			brand.append(h('span', 'c-gate-name', app.brand.name));
			gate.replaceChildren(h('div', 'c-gate-inner', brand, panel));
		}
		gate.hidden = !panel;
		document.body.toggleAttribute('data-gated', !!panel);
		if (panel) dropBoot();
		const wanted = panel ? null : scopeOf(account?.address() ?? null);
		if (session && session.scope !== wanted) {
			session.close();
			session = null;
			// The conversation in the address belongs to the account that left.
			history.replaceState(history.state, '', location.pathname + location.search);
		}
		if (wanted && !session) session = open(wanted);
	}
	gateChanged = showGate;
	// sub3 first: it consumes a returning `#sub3=` fragment (synchronously) before the engine
	// rewrites the hash, and decides the first screen from this browser alone; the session is
	// verified behind it (a failure locks the app again through onGate).
	void account?.start().catch((e) => toast(e instanceof Error ? e.message : String(e), 'error'));
	// Ready before the first click on "Sign in" (a popup must open in the click).
	if (accounts) void keyNow().catch(() => {});
	// Signing in or out with the gate open (gate "none") switches the account's data too; a new
	// sign-in of the same wallet (a fresh permission for this browser) reaches its engine.
	let lastToken = '';
	if (account)
		effect(() => {
			account.summary.get();
			queueMicrotask(() => {
				showGate();
				const token = account.session()?.token ?? '';
				if (token && token !== lastToken && session) session.hub.accountChanged();
				lastToken = token;
			});
		});
	showGate();
}

/** index.html's frame skeleton (shown before this script ran) gives way to the real page. */
function dropBoot() {
	document.getElementById('boot')?.remove();
}

interface Session {
	scope: string;
	hub: Hub;
	close(): void;
}

/** A readable full-page error when the app cannot start (never a blank page). */
function showFatal(title: string, lead: string, errors: string[]): void {
	const main = h('main', 'c-fatal');
	const list = h('ul');
	for (const e of errors) list.append(h('li', '', e));
	main.append(h('h1', '', title), h('p', '', lead), list);
	document.body.replaceChildren(main);
	dropBoot();
}

void start().catch((e) => {
	const { s } = pickStrings('auto');
	showFatal(s.startFailed, '', [e instanceof Error ? e.message : String(e)]);
});
