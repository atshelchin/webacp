// The optional sub3 account (app.json `account`): wallet sign-in, plans and
// checkout, `$account` for GenUI blocks, the built-in `account.*` capabilities
// and the gate (sign-in / paywall screens) in front of the chat page.
//
// LIMIT: the gate is client-side only (see clients/ts/sub3.ts): anything that must
// really be protected belongs behind a server that checks the session token.
import type { Capability } from '../core/actions.ts';
import { gButton, h, modal } from '../chat-ui/dom.ts';
import { type AccountConfig, SUB3_SANDBOX } from '../app/config.ts';
import { type Strings, t } from '../i18n/i18n.ts';
import type { Json } from '../core/protocol.ts';
import { type ReadonlySignal, signal } from '../signal.ts';
import type { AppStorage } from '../storage.ts';
import { type Entitlement, type ProgramGrant, Sub3Error, type Sub3Deps, type Sub3Session, createSub3 } from '../../../clients/ts/sub3.ts';

/** What the sidebar shows for the account (null until the first answer). */
export interface AccountSummary {
	signedIn: boolean;
	address: string | null;
	/** One line: "Pro · until 3 Jan 2027", "Lifetime access", "No active plan"… */
	plan: string;
	/** The short plan name for the badge. */
	badge: string;
	active: boolean;
	sandbox: boolean;
}

export interface Account {
	capabilities: Record<string, Capability>;
	/** The session token for `auth: true` capabilities. */
	token(): string | null;
	/** Consumes a returning `#sub3=` fragment (synchronously: call it before anything rewrites
	 * the hash) and decides the first screen from what this browser has, without the network
	 * (see `firstGate`); then verifies the session and its entitlement, locking the app again
	 * when that fails. Resolves once the stored session is checked; the first entitlement
	 * answer follows by itself. */
	start(): Promise<void>;
	readonly summary: ReadonlySignal<AccountSummary | null>;
	/** The signed-in wallet (lowercase), known right after `start()`; null when signed out. */
	address(): string | null;
	signIn(): void;
	signOut(): void;
	openPlans(): void;
	/** The verified session (with this browser's key permission when the sign-in carried one), or null. */
	session(): Sub3Session | null;
	/** Where people sign in (the token's issuer), and where the product is read and bought (see config.ts `sub3Sites`). */
	readonly signInSite: string;
	readonly productSite: string;
	/** Sign out without asking `beforeSignOut` (this browser's permission is gone already). */
	signOutNow(): void;
	/** Call from a click: the person's signature for a program's key (clients/ts/sub3.ts `programGrant`); the session stays as it is. */
	programGrant(key: string, days: number, device: string): Promise<ProgramGrant>;
}

export interface AccountHooks {
	s: Strings;
	lang: 'en' | 'zh';
	storage: Pick<AppStorage, 'getPref' | 'setPref'>;
	toast(text: string, tone: string): void;
	/** `$account` for every GenUI block. */
	publish(value: Json): void;
	/** The gate's screen, or null when the app may be used. */
	onGate(panel: HTMLElement | null): void;
	/** Where people sign in, when not in the product's environment: the sub3 the WebACP relay trusts
	 * (`agent.sub3`, see config.ts `sub3Sites`). Absent: the product's environment. */
	signIn?: string;
	/** This browser's key for WebACP accounts, when the sign-in should let it act for the person (WebACP §2.8);
	 * null: sign in without it (connecting by account is off). */
	browserKey?(): string | null | Promise<string | null>;
	/** Before signing out: end this browser's permission (WebACP accounts). Never blocks sign-out for long. */
	beforeSignOut?(): Promise<void>;
}

/** 0x1234…abcd */
export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const RECHECK_MS = 10_000;
/** A gate still deciding after this long says so and offers Retry. */
const SLOW_MS = 8000;

/** The first screen, from this browser alone (no network): with a stored session whose token
 * is not expired by its own claims ("login", or "subscription" with the membership last seen
 * active here) the app opens at once and is verified behind it; without one the sign-in
 * screen shows at once. null: it cannot be told yet (a subscription not seen active here, or
 * a sign-in result arriving in the address): "Checking…" until sub3 answers. */
export function firstGate(gate: 'none' | 'login' | 'subscription', session: { address: string } | null, rememberedActive: (address: string) => boolean, returning: boolean): 'open' | 'signin' | null {
	if (gate === 'none') return 'open';
	if (returning) return null;
	if (!session) return 'signin';
	return gate === 'login' || rememberedActive(session.address) ? 'open' : null;
}

/** `deps`: the browser behind sub3 (tests give their own). */
export function createAccount(config: AccountConfig, o: AccountHooks, deps: Sub3Deps = {}): Account {
	const { s } = o;
	const sub3 = createSub3(
		{
			product: config.product,
			sandbox: config.sandbox,
			site: config.site,
			lang: config.lang === 'auto' ? (o.lang === 'zh' ? 'zh-CN' : 'en') : config.lang,
			...(o.signIn ? { signIn: { site: o.signIn } } : {}),
		},
		deps,
	);
	/** The sign-in screen is about the sign-in's environment: "Sandbox" there only when people sign in at the
	 * sandbox. The plans and checkout are the product's: their badge follows `config.sandbox`. */
	const signInSandbox = sub3.signInSite === sub3.productSite ? config.sandbox : sub3.signInSite === SUB3_SANDBOX;
	/** A session from before the sign-in moved to another environment was dropped: the sign-in says why, once. */
	let moved = false;
	let current: Entitlement | null = null;
	/** Paid, waiting for the chain: rechecked every 10 s. */
	let pending = false;
	let recheck: ReturnType<typeof setInterval> | undefined;
	let gate: string | null = null;
	/** The first screen until sub3 has answered (`firstGate`), and the session it assumed. */
	let first: 'open' | 'signin' | null = null;
	let assumed: { address: string; token: string } | null = null;
	let slow: ReturnType<typeof setTimeout> | undefined;
	let plansDialog: ReturnType<typeof modal> | null = null;
	const summary = signal<AccountSummary | null>(null);

	const date = (unix: number) => new Intl.DateTimeFormat(o.lang === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium' }).format(unix * 1000);
	const signedIn = (e: Entitlement | null) => !!e && e.status !== 'signed_out';
	const active = (e: Entitlement | null) => e?.status === 'active' || (e?.status === 'unknown' && e.last?.status === 'active');
	/** While sub3 cannot be reached: the last good answer. */
	const shown = (e: Entitlement | null) => (e?.status === 'unknown' ? (e.last ?? e) : e);

	function planLine(): string {
		const e = shown(current);
		if (e?.tier && e.end) return t(s.planUntil, { tier: e.tier, date: date(e.end) });
		return e?.lifetime.length ? s.lifetime : e?.status === 'unknown' ? s.unknown : s.noPlan;
	}

	function showSummary() {
		const e = shown(current);
		summary.set({
			signedIn: signedIn(current),
			address: current?.address ?? null,
			plan: planLine(),
			badge: e?.tier ?? (e?.lifetime.length ? s.lifetime : s.free),
			active: active(current),
			sandbox: config.sandbox,
		});
	}

	/** The last known good membership of this address in this product's environment (kept for when sub3 is
	 * unreachable; a record without `site` is from before environments were told apart). */
	const remembered = (address = current?.address) => {
		try {
			const r = JSON.parse(o.storage.getPref('account.active') ?? 'null');
			return !!r && !!address && r.address === address && (r.site === undefined || r.site === sub3.productSite) && (r.lifetime || r.end * 1000 > Date.now()) && (r.lifetime || r.level >= config.minLevel);
		} catch {
			return false;
		}
	};
	const meets = (e: Entitlement | null | undefined) => e?.status === 'active' && (e.lifetime.length > 0 || (e.level ?? 0) >= config.minLevel);

	function take(e: Entitlement) {
		current = e;
		if (e.status === 'active') o.storage.setPref('account.active', JSON.stringify({ address: e.address, site: sub3.productSite, level: e.level ?? 0, end: e.end ?? 0, lifetime: e.lifetime.length > 0 }));
		else if (e.status !== 'unknown') o.storage.setPref('account.active', null);
		if (pending && e.status === 'active') {
			pending = false;
			clearInterval(recheck);
			o.toast(s.paid, 'success');
			plansDialog?.close();
		}
		o.publish({
			signedIn: signedIn(e),
			address: e.address ?? null,
			status: e.status,
			tier: e.tier ?? null,
			level: e.level ?? null,
			end: e.end ?? null,
			lifetime: e.lifetime,
		});
		showSummary();
		updateGate();
	}

	function updateGate() {
		let next: string;
		if (config.gate === 'none') next = 'open';
		else if (!current) next = first ?? 'loading';
		else if (!signedIn(current)) next = 'signin';
		else if (config.gate === 'login') next = 'open';
		else if (pending) next = 'pending';
		else if (current.status === 'unknown') next = meets(current.last) || remembered() ? 'open' : 'unknown';
		else next = meets(current) ? 'open' : 'plans';
		if (next === gate) return;
		gate = next;
		clearTimeout(slow);
		if (next === 'open') return o.onGate(null);
		const panel = h('section', 'c-gate-card');
		if (next === 'loading') {
			panel.setAttribute('aria-busy', 'true');
			panel.append(busyLine(sub3.stored() ? s.gateChecking : s.gateCheckingSignIn));
			// Never a spinner without end: after a while it says so, with Retry.
			slow = setTimeout(() => {
				if (gate !== 'loading' || !panel.isConnected) return;
				panel.removeAttribute('aria-busy');
				panel.append(alertBox(s.gateSlow, s.gateSlowText, 'warning'), gButton(s.retry, 'secondary', () => void sub3.entitlement({ fresh: true })));
			}, SLOW_MS);
		} else if (next === 'signin') {
			const go = gButton(s.signIn, 'primary', () => void signIn());
			go.classList.add('c-gate-go');
			panel.classList.add('c-gate-signin');
			const title = h('h1', 'c-gate-title', s.gateSignIn);
			panel.append(title, h('p', 'c-gate-lead', s.gateSignInText));
			if (moved) panel.append(h('p', 'c-gate-lead c-gate-moved', s.signInMoved));
			panel.append(go);
			if (signInSandbox) {
				const badge = h('span', 'g-badge c-gate-badge', s.sandbox);
				badge.title = s.ruleSandbox;
				panel.prepend(badge);
			}
		} else if (next === 'pending') panel.append(busyLine(s.pending));
		else if (next === 'unknown') panel.append(alertBox(s.unknown, s.unknownText, 'warning'), gButton(s.retry, 'primary', () => void sub3.entitlement({ fresh: true })));
		else {
			if (current?.status === 'active') panel.append(alertBox(s.tooLow, planLine(), 'info'));
			panel.append(plans());
		}
		o.onGate(panel);
	}

	const quiet = (e: unknown) => e instanceof Sub3Error && (e.code === 'cancelled' || e.code === 'closed') && e.reason !== 'already_owned';
	const report = (e: unknown) => quiet(e) || o.toast(e instanceof Error ? e.message : String(e), 'error');

	/** This browser's key for the sign-in; still loading at the click: waited for briefly (the popup may open a moment later). */
	async function keyForSignIn(): Promise<string | undefined> {
		const k = o.browserKey?.();
		const key = k instanceof Promise ? await Promise.race([k.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1500))]) : k;
		return key ?? undefined;
	}

	async function signIn() {
		try {
			await sub3.login({ key: await keyForSignIn() });
		} catch (e) {
			report(e);
		}
	}

	async function signOut() {
		if (sub3.session() && o.beforeSignOut) await Promise.race([o.beforeSignOut().catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
		sub3.logout();
	}

	function waitForChain() {
		pending = true;
		clearInterval(recheck);
		recheck = setInterval(() => void sub3.entitlement({ fresh: true }), RECHECK_MS);
		o.toast(s.pending, 'info');
		updateGate();
	}

	async function buy(item: string, units?: number) {
		try {
			if (!sub3.session()) await sub3.login({ key: await keyForSignIn() });
			if ((await sub3.checkout(item, { units })).status === 'active') o.toast(s.paid, 'success');
			plansDialog?.close();
		} catch (e) {
			if (e instanceof Sub3Error && e.code === 'pending') waitForChain();
			else report(e);
		}
	}

	function openPlans() {
		if (plansDialog) return;
		plansDialog = modal(s.plans, { size: 'lg', closeLabel: s.close, onClose: () => (plansDialog = null), cls: 'c-plans-dialog' });
		plansDialog.body.append(plans());
		plansDialog.show();
	}

	/** The paywall (./account-plans.ts, a chunk): a busy line until its code is there. Live: follows the entitlement. */
	function plans(): HTMLElement {
		const root = h('div', 'c-plans');
		root.append(busyLine(''));
		import('./account-plans.ts').then(
			(m) => m.fillPlans(root, { s, config, sub3, shown: () => shown(current), pending: () => pending, planLine, date, buy }, plans),
			() => root.replaceChildren(alertBox(s.plansUnavailable, '', 'warning'), gButton(s.retry, 'secondary', () => root.replaceWith(plans()))),
		);
		return root;
	}

	const none = async () => ({});
	const capabilities: Record<string, Capability> = {
		'account.sign_in': { description: 'Opens the wallet sign-in.', handler: () => signIn().then(none) },
		'account.sign_out': { description: 'Signs the person out.', handler: async () => (await signOut(), {}) },
		'account.plans': { description: 'Shows the plans and prices (paywall).', handler: async () => (openPlans(), {}) },
		'account.checkout': {
			description: 'Starts paying for an item: params {"item":"<item key>","units"?:months 1–120 for a tier}.',
			async handler(params) {
				const units = params.units === undefined || params.units === null ? undefined : Number(params.units);
				if (typeof params.item !== 'string' || (units !== undefined && !(Number.isInteger(units) && units >= 1 && units <= 120))) throw new Error('needs {"item": key, "units"?: 1–120}');
				await buy(params.item, units);
				return {};
			},
		},
	};

	sub3.subscribe(take);
	updateGate();

	return {
		capabilities,
		// Until sub3 has answered: the stored session the first screen assumed (servers check the token anyway).
		token: () => sub3.session()?.token ?? (current ? null : (assumed?.token ?? null)),
		address: () => sub3.session()?.address ?? (current ? null : (assumed?.address ?? null)),
		summary,
		signIn: () => void signIn(),
		signOut: () => void signOut(),
		signOutNow: () => sub3.logout(),
		programGrant: (key, days, device) => sub3.programGrant(key, days, device),
		// Until sub3 has answered: the stored session the first screen assumed (the relay and the computer check it anyway).
		session: () => sub3.session() ?? (current ? null : assumed ? sub3.stored() : null),
		signInSite: sub3.signInSite,
		productSite: sub3.productSite,
		openPlans,
		async start() {
			const href = (deps.location ?? globalThis.location)?.href ?? '';
			const returning = /#(?:.*&)?sub3(?:_error)?=/.test(href);
			const initialized = sub3.init(); // takes the fragment now, before anything rewrites the hash
			const stored = returning ? null : sub3.stored();
			first = firstGate(config.gate, stored, (address) => remembered(address), returning);
			assumed = stored && { address: stored.address, token: stored.token };
			updateGate();
			const back = await initialized;
			if (back.signInAgain) {
				// A session from before the sign-in moved: the sign-in screen says why (no error, no loop: it is gone now).
				moved = true;
				if (gate === 'signin') (gate = null), updateGate();
				else if (config.gate === 'none') o.toast(s.signInMoved, 'info');
			}
			if (back.returned === 'checkout') back.confirmation!.then(take, (e) => (e instanceof Sub3Error && e.code === 'pending' ? waitForChain() : report(e)));
			else if (back.returned === 'error' && back.error !== 'cancelled') o.toast(`sub3: ${back.error}`, 'error');
			void sub3.entitlement().then(take, () => {});
		},
	};
}

function busyLine(label: string): HTMLElement {
	const s = h('span', 'g-spinner');
	s.setAttribute('role', 'status');
	const ring = h('span', 'g-spinner-ring');
	ring.setAttribute('aria-hidden', 'true');
	s.append(ring, h('span', 'g-spinner-label', label));
	return s;
}

export type AlertTone = 'info' | 'warning' | 'error';

export function alertBox(title: string, body: string, tone: AlertTone): HTMLElement {
	const a = h('div', 'g-alert');
	a.dataset.tone = tone;
	a.setAttribute('role', tone === 'info' ? 'status' : 'alert');
	const mark = h('span', 'g-alert-icon');
	mark.setAttribute('aria-hidden', 'true');
	const inner = h('div', 'g-alert-body', h('div', 'g-alert-title', title));
	if (body) inner.append(h('div', 'g-alert-text', body));
	a.append(mark, inner);
	return a;
}
