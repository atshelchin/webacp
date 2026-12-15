// The app config (`app.json`): the only thing a business system provides. It is
// trusted (served by the business from the page's own origin) but still checked
// strictly, so a mistake shows a readable error instead of a broken page.
import type { Capability } from '../core/actions.ts';
import { TOOL_GROUPS, TOOL_NAMES } from '../chat/tool-names.ts';
import { ICON_NAMES, type IconName } from '../icons/icons.ts';
import { CAPABILITY_RE, type Result, isPlainObject } from '../core/protocol.ts';
import type { AppearanceMode, BrandConfig } from '../styles/theme.ts';

export interface CapabilityConfig {
	url: string;
	confirm?: string;
	auth: boolean;
	description?: string;
}

export interface AccountConfig {
	provider: 'sub3';
	product: string;
	sandbox: boolean;
	/** Overrides sub3's site (tests, a self-hosted sub3). */
	site?: string;
	gate: 'none' | 'login' | 'subscription';
	minLevel: number;
	lang: string;
}

export interface AppConfig {
	id: string;
	brand: BrandConfig;
	appearance: { mode: AppearanceMode };
	locale: 'auto' | 'zh' | 'en';
	/** `sub3`: the sub3 the relay and the person's computers trust for WebACP accounts, as a base URL
	 * ("production" → https://sub3.dev by default, as webacp and the public relay; "sandbox" →
	 * https://sub3.dev/sandbox; a URL for a self-hosted one; null for "off": pairing only). While it
	 * is set, people sign in THERE, whatever environment the app's product lives in (see `sub3Sites`). */
	/** `relay`: the app's WebACP relay (an origin); `relays`: more relays it allows (settings offer the choice,
	 * invitations may name them); the page connects to no other, and the build's CSP lists exactly these. */
	/** `package`: the folder of the app directory with the agent's reference files (its name, no `./`):
	 * installed in `package/` of the app's folder on the person's computer (src/app/package.ts). */
	agent: { relay?: string; relays: string[]; agent?: string; instructions?: string; package?: string; sub3: string | null };
	allowedOrigins: string[];
	capabilities: Record<string, CapabilityConfig>;
	account?: AccountConfig;
	/** Absent when app.json has no `chat` (then: no greeting, no suggestions, every tool on, widgets on). */
	chat?: ChatConfig;
	/** Tasks the app offers to run by the clock on the person's computer (at most 8). Nothing runs
	 * until the person turns one on in settings (src/chat/tasks.ts). */
	tasks: TaskOffer[];
}

/** A scheduled task the app offers: a daily time or an interval (a single run is not an offer). */
export interface TaskOffer {
	id: string;
	title: Localized;
	description?: Localized;
	/** What the agent is asked on each run (≤ 8000 characters), in one language: the agent's. */
	prompt: string;
	schedule: { kind: 'daily'; time: string; days?: number[] } | { kind: 'interval'; minutes: number };
}

/** One text for every language, or one per language (at least one of them). */
export type Localized = string | { en?: string; zh?: string };

/** The text for `lang`; when that language is missing, the other one. */
export function localized(v: Localized | undefined, lang: 'en' | 'zh'): string | undefined {
	if (v === undefined || typeof v === 'string') return v;
	return lang === 'zh' ? (v.zh ?? v.en) : (v.en ?? v.zh);
}

export interface Suggestion {
	icon?: IconName;
	text: Localized;
	prompt?: Localized;
}

/** What a suggestion puts in the composer: its prompt, else its text, in `lang` before any other language. */
export function suggestionPrompt(item: Suggestion, lang: 'en' | 'zh'): string {
	const exact = (v: Localized | undefined) => (typeof v === 'string' ? v : v?.[lang]);
	return exact(item.prompt) ?? exact(item.text) ?? localized(item.prompt, lang) ?? localized(item.text, lang) ?? '';
}

/** The chat page (`chat` in app.json). */
export interface ChatConfig {
	/** The empty conversation's greeting (≤ 300 characters per language). */
	greeting?: Localized;
	/** The composer's placeholder (≤ 200 characters per language). */
	placeholder?: Localized;
	/** Starter prompts on the empty conversation (≤ 6): `text` (≤ 120) is shown, `prompt` (≤ 2000, default `text`) is sent. */
	suggestions: Suggestion[];
	/** Default on/off per page tool name or group ("interface", "device"); the person's own switches win. */
	tools: Record<string, boolean>;
	/** Whether the agent is told about sandboxed widget blocks (default true). */
	widgets: boolean;
	/** The context meter and automatic tidy-up (absent: the meter from 60 %, never tidies by itself). */
	context?: { warnAt: number; tidyAt: number | null };
	/** Whether people can make keys for their own programs in settings (default true; docs/programs.md). */
	programKeys: boolean;
}

/** The config with its referenced files loaded (instructions as text). */
export type LoadedApp = AppConfig;

/** Names of the capabilities the shell provides when `account` is configured. */
export const ACCOUNT_CAPABILITIES = ['account.sign_in', 'account.sign_out', 'account.plans', 'account.checkout'] as const;

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const AGENT = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const PRODUCT = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const LOCAL = /^(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;
/** A file beside app.json: a relative path without scheme, `..`, query or whitespace. */
const FILE = /^(?:\.\/|\/)?(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/;
const PACKAGE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/;

/** `https://host[:port]` (or a local http/ws origin when `local`), exactly an origin. */
function origin(v: unknown, schemes: string[], local = false): string | null {
	if (typeof v !== 'string') return null;
	let u: URL;
	try {
		u = new URL(v);
	} catch {
		return null;
	}
	const base = `${u.protocol}//${u.host}`;
	const ok = schemes.includes(u.protocol) || (local && LOCAL.test(base));
	return ok && !u.username && !u.password ? base : null;
}

/** A relay: `wss://host[:port]` (or `ws://` on this machine), nothing after the host. The page
 * talks to fixed paths under it (`/v1/connect`, `/v1/pair`, `/v1/devices`…, webacp §2): a path
 * here would be dropped, and a relay served under one would not be reached, so it is an error. */
function relayOrigin(v: unknown): { relay?: string; error?: string } {
	const shape = 'must be a wss:// origin, e.g. "wss://relay.webacp.dev" (ws:// only on this machine)';
	if (typeof v !== 'string' || /\s/.test(v)) return { error: shape };
	let u: URL;
	try {
		u = new URL(v);
	} catch {
		return { error: shape };
	}
	const relay = origin(v, ['wss:'], true);
	if (!relay || relay.startsWith('http')) return { error: shape };
	if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return { error: `must be only an origin, without a path, query or "#" (the page connects to ${relay}/v1/…): "${relay}"` };
	return { relay };
}

/** An https URL, or an http(s) one on this machine (development). */
function remoteUrl(v: unknown): string | null {
	if (typeof v !== 'string' || /\s/.test(v)) return null;
	try {
		const u = new URL(v);
		return origin(u.origin, ['https:'], true) && !u.username && !u.password ? u.href : null;
	} catch {
		return null;
	}
}

export function validateConfig(raw: unknown): Result<AppConfig> {
	const errs: string[] = [];
	const err = (at: string, msg: string) => void errs.push(`${at}: ${msg}`);
	const obj = (v: unknown, at: string, keys: string[]): Record<string, unknown> => {
		if (v === undefined) return {};
		if (!isPlainObject(v)) return err(at, 'must be an object'), {};
		for (const k of Object.keys(v)) if (!keys.includes(k)) err(at, `unknown field "${k}" (expected ${keys.join(', ')})`);
		return v;
	};
	const str = (v: unknown, at: string, max: number, re?: RegExp, hint?: string): string | undefined => {
		if (v === undefined) return undefined;
		if (typeof v !== 'string' || !v || v.length > max || (re && !re.test(v))) return err(at, hint ?? `must be a non-empty string of at most ${max} characters`), undefined;
		return v;
	};
	const oneOf = <T extends string>(v: unknown, at: string, values: readonly T[], fallback: T): T => {
		if (v === undefined) return fallback;
		if (!values.includes(v as T)) return err(at, `must be one of ${values.map((x) => JSON.stringify(x)).join(', ')}`), fallback;
		return v as T;
	};
	const bool = (v: unknown, at: string, fallback: boolean): boolean => {
		if (v === undefined) return fallback;
		if (typeof v !== 'boolean') return err(at, 'must be true or false'), fallback;
		return v;
	};
	const file = (v: unknown, at: string) => str(v, at, 200, FILE, 'must be a path to a file beside app.json, e.g. "./logo.svg"');
	const image = (v: unknown, at: string) =>
		typeof v === 'string' && v.startsWith('https://') ? (remoteUrl(v) ?? (err(at, 'is not a valid https URL'), undefined)) : file(v, at);

	const top = obj(raw, 'app.json', ['$schema', 'id', 'brand', 'appearance', 'locale', 'agent', 'home', 'shell', 'allowedOrigins', 'capabilities', 'account', 'chat', 'tasks']);
	if (!isPlainObject(raw)) return { ok: false, errors: errs };
	const id = str(top.id, 'id', 63, ID, 'is required: lowercase letters, digits and "-" (it names the app\'s local storage)');
	if (top.id === undefined) err('id', 'is required');

	const b = obj(top.brand, 'brand', ['name', 'logo', 'favicon', 'primaryColor', 'accentColor']);
	if (top.brand === undefined) err('brand', 'is required');
	const brand: BrandConfig = {
		name: str(b.name, 'brand.name', 60) ?? '',
		logo: image(b.logo, 'brand.logo'),
		favicon: image(b.favicon, 'brand.favicon'),
		primaryColor: str(b.primaryColor, 'brand.primaryColor', 7, COLOR, 'must be a color like "#2563EB"'),
		accentColor: str(b.accentColor, 'brand.accentColor', 7, COLOR, 'must be a color like "#60A5FA"'),
	};
	if (b.name === undefined) err('brand.name', 'is required');

	const ap = obj(top.appearance, 'appearance', ['mode']);
	const a = obj(top.agent, 'agent', ['relay', 'relays', 'agent', 'e2e', 'instructions', 'package', 'sub3']);
	// Every webacp computer requires end-to-end encryption: `true` is the only value left (kept for older app.json files).
	if (!bool(a.e2e, 'agent.e2e', true)) err('agent.e2e', 'cannot be false: every computer requires end-to-end encryption (remove the field)');
	let relay: string | undefined;
	if (a.relay !== undefined) {
		const r = relayOrigin(a.relay);
		if (r.error) err('agent.relay', r.error);
		relay = r.relay;
	}
	const relays: string[] = [];
	if (a.relays !== undefined) {
		if (!Array.isArray(a.relays) || a.relays.length > 8) err('agent.relays', 'must be a list of at most 8 more relays (wss:// origins) the app allows');
		else
			for (const [i, v] of a.relays.entries()) {
				const r = relayOrigin(v);
				if (r.error) err(`agent.relays[${i}]`, r.error);
				else if (r.relay === (relay ?? PUBLIC_RELAY_ORIGIN) || relays.includes(r.relay!)) err(`agent.relays[${i}]`, `"${r.relay}" is listed already (agent.relay, default ${PUBLIC_RELAY_ORIGIN}, is always allowed)`);
				else relays.push(r.relay!);
			}
	}
	let sub3: string | null = SUB3_PRODUCTION;
	if (a.sub3 === 'off') sub3 = null;
	else if (a.sub3 === 'sandbox') sub3 = SUB3_SANDBOX;
	else if (a.sub3 !== undefined && a.sub3 !== 'production') {
		const url = typeof a.sub3 === 'string' ? (() => { try { return new URL(a.sub3); } catch { return null; } })() : null;
		const base = url && !url.search && !url.hash ? `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '') : '';
		if (url && (url.protocol === 'https:' || LOCAL.test(`${url.protocol}//${url.host}`))) sub3 = base;
		else err('agent.sub3', 'must be "production", "sandbox", "off" or the https URL of the sub3 the relay trusts');
	}
	const instructions = a.instructions;
	if (instructions !== undefined && (typeof instructions !== 'string' || !instructions.trim() || instructions.length > 8000)) {
		err('agent.instructions', 'must be a path to a text file (e.g. "./instructions.md") or the text itself (at most 8000 characters)');
	}

	// A folder of the app directory, by its name: the build writes its manifest and the page fetches
	// under it. Not one the build keeps out of app/ (docs, og*, hero*: the site's).
	let pkg: string | undefined;
	if (a.package !== undefined) {
		const name = typeof a.package === 'string' ? a.package.replace(/^\.\//, '').replace(/\/$/, '') : '';
		if (!PACKAGE.test(name) || /^(?:docs|(?:og|hero)(?:[.-].*)?)$/.test(name)) err('agent.package', 'must name a folder of the app directory (e.g. "./package"; letters, digits, "-" and "_"; not docs, og… or hero…)');
		else pkg = name;
	}

	// The old stage shell's options: the chat page replaced them.
	if (top.home !== undefined) err('home', 'is no longer supported: the static home document was replaced by the chat page; put the greeting and starter prompts in "chat" (greeting, suggestions)');
	if (top.shell !== undefined) err('shell', 'is no longer supported: it was replaced by the chat page; see "chat" (placeholder, suggestions)');

	const allowed = top.allowedOrigins === undefined ? [] : top.allowedOrigins;
	const allowedOrigins: string[] = [];
	if (!Array.isArray(allowed)) err('allowedOrigins', 'must be a list of origins like "https://cdn.example.com"');
	else
		for (const [i, o] of allowed.entries()) {
			const ok = origin(o, ['https:']);
			if (ok && ok === o) allowedOrigins.push(ok);
			else err(`allowedOrigins[${i}]`, `${JSON.stringify(o)} is not an https origin (scheme and host only, no path or trailing slash)`);
		}

	const capabilities: Record<string, CapabilityConfig> = {};
	if (top.capabilities !== undefined && !isPlainObject(top.capabilities)) err('capabilities', 'must be an object of name → {url, confirm?, auth?, description?}');
	for (const [name, v] of Object.entries(isPlainObject(top.capabilities) ? top.capabilities : {})) {
		const at = `capabilities.${name}`;
		if (!CAPABILITY_RE.test(name) || name.startsWith('account.') || name === 'chat.new' || name === 'scan') err(at, 'invalid name (letters, digits, _ . -; "account.", "chat.new" and "scan" are built in)');
		const c = obj(v, at, ['url', 'confirm', 'auth', 'description']);
		const url = typeof c.url === 'string' && /^\/(?!\/)\S*$/.test(c.url) ? c.url : remoteUrl(c.url);
		if (!url) err(`${at}.url`, 'must be an https URL or a path on this origin starting with "/"');
		capabilities[name] = {
			url: url ?? '',
			confirm: str(c.confirm, `${at}.confirm`, 300),
			auth: bool(c.auth, `${at}.auth`, false),
			description: str(c.description, `${at}.description`, 300),
		};
		if (capabilities[name].auth && top.account === undefined) err(`${at}.auth`, 'needs "account" to be configured');
	}

	let account: AccountConfig | undefined;
	if (top.account !== undefined) {
		const ac = obj(top.account, 'account', ['provider', 'product', 'sandbox', 'site', 'gate', 'minLevel', 'lang']);
		if (ac.provider !== 'sub3') err('account.provider', 'must be "sub3"');
		const product = str(ac.product, 'account.product', 70, PRODUCT, 'must be your sub3 "handle/key", e.g. "acme/app"');
		if (ac.product === undefined) err('account.product', 'is required');
		const site = ac.site === undefined ? undefined : (origin(ac.site, ['https:'], true) ?? undefined);
		if (ac.site !== undefined && !site) err('account.site', 'must be an https origin');
		const minLevel = ac.minLevel === undefined ? 0 : ac.minLevel;
		if (!Number.isInteger(minLevel) || (minLevel as number) < 0) err('account.minLevel', 'must be an integer ≥ 0');
		account = {
			provider: 'sub3',
			product: product ?? '',
			sandbox: bool(ac.sandbox, 'account.sandbox', false),
			site,
			// Sign in first by default: nothing connects to the person's computer while signed out.
			gate: oneOf(ac.gate, 'account.gate', ['none', 'login', 'subscription'] as const, 'login'),
			minLevel: minLevel as number,
			lang: str(ac.lang, 'account.lang', 20, /^(?:auto|[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8}){0,3})$/, 'must be "auto" or a language tag like "zh-CN"') ?? 'auto',
		};
	}

	const value: AppConfig = {
		id: id!,
		brand,
		appearance: { mode: oneOf(ap.mode, 'appearance.mode', ['system', 'light', 'dark'] as const, 'system') },
		locale: oneOf(top.locale, 'locale', ['auto', 'zh', 'en'] as const, 'auto'),
		agent: { relay, relays, agent: str(a.agent, 'agent.agent', 32, AGENT), instructions: instructions as string | undefined, ...(pkg ? { package: pkg } : {}), sub3 },
		allowedOrigins,
		capabilities,
		account,
		chat: top.chat === undefined ? undefined : validateChat(top.chat, obj, str, bool, err),
		tasks: validateTasks(top.tasks, obj, str, err),
	};
	return errs.length ? { ok: false, errors: errs } : { ok: true, value };
}

/** A text, or {"en": …, "zh": …} with at least one of them; `max` applies to each language. */
function localizedText(
	v: unknown,
	at: string,
	max: number,
	obj: (v: unknown, at: string, keys: string[]) => Record<string, unknown>,
	str: (v: unknown, at: string, max: number, re?: RegExp, hint?: string) => string | undefined,
	err: (at: string, msg: string) => void,
): Localized | undefined {
	if (v === undefined || typeof v === 'string') return str(v, at, max);
	const shape = 'must be a text, or {"en": …, "zh": …} with at least one of them';
	if (!isPlainObject(v)) return err(at, shape), undefined;
	const o = obj(v, at, ['en', 'zh']);
	const en = str(o.en, `${at}.en`, max);
	const zh = str(o.zh, `${at}.zh`, max);
	if (en === undefined && zh === undefined) return err(at, shape), undefined;
	return { ...(en !== undefined ? { en } : {}), ...(zh !== undefined ? { zh } : {}) };
}

/** `tasks`: what the app offers to schedule (the same bounds as the computer's, src/chat/tasks.ts). */
function validateTasks(
	raw: unknown,
	obj: (v: unknown, at: string, keys: string[]) => Record<string, unknown>,
	str: (v: unknown, at: string, max: number, re?: RegExp, hint?: string) => string | undefined,
	err: (at: string, msg: string) => void,
): TaskOffer[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.length > 8) return err('tasks', 'must be a list of at most 8 tasks the app offers to schedule'), [];
	const out: TaskOffer[] = [];
	for (const [i, item] of raw.entries()) {
		const at = `tasks[${i}]`;
		const t = obj(item, at, ['id', 'title', 'description', 'prompt', 'schedule']);
		const id = str(t.id, `${at}.id`, 63, ID, 'is required: lowercase letters, digits and "-"');
		if (t.id === undefined) err(`${at}.id`, 'is required');
		else if (id && out.some((o) => o.id === id)) err(`${at}.id`, `"${id}" is used twice`);
		if (t.title === undefined) err(`${at}.title`, 'is required (≤ 80 characters)');
		const title = localizedText(t.title, `${at}.title`, 80, obj, str, err);
		const description = localizedText(t.description, `${at}.description`, 300, obj, str, err);
		if (t.prompt === undefined) err(`${at}.prompt`, 'is required: what the agent is asked on each run (≤ 8000 characters)');
		const prompt = str(t.prompt, `${at}.prompt`, 8000);
		const sc = obj(t.schedule, `${at}.schedule`, ['kind', 'time', 'days', 'minutes']);
		let schedule: TaskOffer['schedule'] | undefined;
		if (sc.kind === 'daily') {
			const days = sc.days;
			const daysOk = days === undefined || (Array.isArray(days) && days.length <= 7 && days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) && new Set(days).size === days.length);
			if (typeof sc.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sc.time)) err(`${at}.schedule.time`, 'must be "HH:MM", 24-hour (e.g. "08:00")');
			else if (!daysOk) err(`${at}.schedule.days`, 'must be weekdays 0 (Sunday) to 6, each once');
			else schedule = { kind: 'daily', time: sc.time, ...(Array.isArray(days) && days.length ? { days: [...(days as number[])].sort((x, y) => x - y) } : {}) };
		} else if (sc.kind === 'interval') {
			if (!Number.isInteger(sc.minutes) || (sc.minutes as number) < 15 || (sc.minutes as number) > 10_080) err(`${at}.schedule.minutes`, 'must be a whole number from 15 to 10080');
			else schedule = { kind: 'interval', minutes: sc.minutes as number };
		} else err(`${at}.schedule.kind`, 'must be "daily" (with "time") or "interval" (with "minutes")');
		if (id && title !== undefined && prompt && schedule) out.push({ id, title, ...(description !== undefined ? { description } : {}), prompt, schedule });
	}
	return out;
}

/** `chat`: the chat page's texts, starter prompts and page tool defaults. */
function validateChat(
	raw: unknown,
	obj: (v: unknown, at: string, keys: string[]) => Record<string, unknown>,
	str: (v: unknown, at: string, max: number, re?: RegExp, hint?: string) => string | undefined,
	bool: (v: unknown, at: string, fallback: boolean) => boolean,
	err: (at: string, msg: string) => void,
): ChatConfig {
	const c = obj(raw, 'chat', ['greeting', 'placeholder', 'suggestions', 'tools', 'widgets', 'context', 'programKeys']);
	const chat: ChatConfig = { suggestions: [], tools: {}, widgets: bool(c.widgets, 'chat.widgets', true), programKeys: bool(c.programKeys, 'chat.programKeys', true) };
	/** A text, or {"en": …, "zh": …} with at least one of them; `max` applies to each language. */
	const text = (v: unknown, at: string, max: number): Localized | undefined => {
		if (v === undefined || typeof v === 'string') return str(v, at, max);
		const shape = 'must be a text, or {"en": …, "zh": …} with at least one of them';
		if (!isPlainObject(v)) return err(at, shape), undefined;
		const o = obj(v, at, ['en', 'zh']);
		const en = str(o.en, `${at}.en`, max);
		const zh = str(o.zh, `${at}.zh`, max);
		if (en === undefined && zh === undefined) return err(at, shape), undefined;
		return { ...(en !== undefined ? { en } : {}), ...(zh !== undefined ? { zh } : {}) };
	};
	const greeting = text(c.greeting, 'chat.greeting', 300);
	if (greeting !== undefined) chat.greeting = greeting;
	const placeholder = text(c.placeholder, 'chat.placeholder', 200);
	if (placeholder !== undefined) chat.placeholder = placeholder;
	if (c.suggestions !== undefined) {
		if (!Array.isArray(c.suggestions) || c.suggestions.length > 6) err('chat.suggestions', 'must be a list of at most 6 suggestions');
		else
			for (const [i, raw] of c.suggestions.entries()) {
				const at = `chat.suggestions[${i}]`;
				const item = typeof raw === 'string' ? { text: raw } : obj(raw, at, ['icon', 'text', 'prompt']);
				if (item.text === undefined) err(`${at}.text`, 'is required (≤ 120 characters)');
				const shown = text(item.text, `${at}.text`, 120);
				if (shown === undefined) continue;
				const prompt = text(item.prompt, `${at}.prompt`, 2000);
				let icon: IconName | undefined;
				if (item.icon !== undefined) {
					if (typeof item.icon === 'string' && (ICON_NAMES as string[]).includes(item.icon)) icon = item.icon as IconName;
					else err(`${at}.icon`, `must be one of the built-in icons (${ICON_NAMES.slice(0, 8).join(', ')}, …)`);
				}
				chat.suggestions.push({ text: shown, ...(prompt !== undefined ? { prompt } : {}), ...(icon ? { icon } : {}) });
			}
	}
	if (c.tools !== undefined) {
		if (!isPlainObject(c.tools)) err('chat.tools', 'must be an object of tool name or group ("interface", "device", "schedule") → true/false');
		else
			for (const [name, on] of Object.entries(c.tools)) {
				if (!(TOOL_NAMES as readonly string[]).includes(name) && !(TOOL_GROUPS as readonly string[]).includes(name)) err(`chat.tools.${name}`, `is not a page tool (expected a group ${TOOL_GROUPS.join(', ')} or one of ${TOOL_NAMES.join(', ')})`);
				else if (typeof on !== 'boolean') err(`chat.tools.${name}`, 'must be true or false');
				else chat.tools[name] = on;
			}
	}
	if (c.context !== undefined) {
		// {"warnAt": 0.6, "tidyAt": 0.85 | null}: fractions of the agent's context window.
		const x = obj(c.context, 'chat.context', ['warnAt', 'tidyAt']);
		const fraction = (v: unknown, at: string) => {
			if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1) return v;
			err(at, 'must be a number above 0 and at most 1 (a fraction of the agent\'s context)');
			return undefined;
		};
		const warnAt = x.warnAt === undefined ? 0.6 : fraction(x.warnAt, 'chat.context.warnAt');
		const tidyAt = x.tidyAt === undefined || x.tidyAt === null ? null : fraction(x.tidyAt, 'chat.context.tidyAt');
		if (warnAt !== undefined && tidyAt !== undefined) {
			if (tidyAt !== null && tidyAt <= warnAt) err('chat.context.tidyAt', 'must be above warnAt');
			else chat.context = { warnAt, tidyAt };
		}
	}
	return chat;
}

export const SUB3_PRODUCTION = 'https://sub3.dev';
/** The public relay, `agent.relay`'s default (as clients/ts/pairing.ts PUBLIC_RELAY). */
export const PUBLIC_RELAY_ORIGIN = 'wss://relay.webacp.dev';
export const SUB3_SANDBOX = 'https://sub3.dev/sandbox';

/** Where an app's sub3 parts live. A sign-in only proves "this browser acts for wallet 0x…" (identity);
 * the product (plans, `/v1/access`, checkout, orders) is read and bought by that ADDRESS, which needs no
 * token, so the two may be different sub3 environments:
 * - `product`: the product's environment (`account.site`, else sandbox or production per `account.sandbox`).
 * - `signIn`: with connecting by account on (`agent.sub3` not "off"), the sub3 the relay trusts, so that one
 *   sign-in gives the token and the key permission the relay and the computers accept; with it off, the
 *   product's environment (as before). Whether the relay supports accounts plays no part: that is known
 *   only after signing in, and a person is never asked to sign twice.
 * Both the same: nothing differs from a single environment. Null without `account`. */
export function sub3Sites(app: Pick<AppConfig, 'account' | 'agent'>): { product: string; signIn: string; accounts: boolean } | null {
	const a = app.account;
	if (!a) return null;
	const product = (a.site ?? (a.sandbox ? SUB3_SANDBOX : SUB3_PRODUCTION)).replace(/\/+$/, '');
	const relay = a.provider === 'sub3' ? app.agent.sub3 : null;
	return { product, signIn: relay ?? product, accounts: relay !== null };
}

/** sub3's own public demo merchant (Arc Testnet): fine to try sign-in and checkout, never for a live app. */
export const SUB3_DEMO_PRODUCT = 'sub3/test-item';

/** Things that are valid but must change before going live (the build prints them). */
export function configWarnings(app: AppConfig): string[] {
	const out: string[] = [];
	if (app.account?.product === SUB3_DEMO_PRODUCT) out.push(`account uses sub3's demo product ${SUB3_DEMO_PRODUCT}: replace it with your own "handle/key" before going live`);
	if (app.account?.sandbox) out.push('account uses the sub3 sandbox (test USDC on Arc Testnet): set "sandbox": false before going live');
	// What a WebACP computer keeps as the app's rules (`_webacp/workspace/setup`, chat/instructions.ts
	// MAX_RULES). Cannot fire while validateConfig and loadApp refuse more than 8000 characters.
	const text = app.agent.instructions;
	const chars = text && !isFileRef(text) ? Array.from(text.trim()).length : 0;
	if (chars > 16_000) out.push(`agent.instructions has ${chars} characters, more than the 16000 a WebACP computer keeps as the app's rules: the page sends them itself in every session instead`);
	return out;
}

/** Instructions given as a path rather than as the text itself. */
export const isFileRef = (v: string) => FILE.test(v) && /\.(?:md|txt)$/.test(v);

/** Fetches and checks `app.json` and the files it names. Never throws: errors are listed. */
export async function loadApp(url: URL, fetchFn: typeof fetch = fetch): Promise<Result<LoadedApp>> {
	const get = async (path: string, what: string): Promise<{ text?: string; error?: string }> => {
		try {
			const res = await fetchFn(new URL(path, url), { cache: 'no-cache' });
			return res.ok ? { text: await res.text() } : { error: `${what} ${path}: the server answered ${res.status}` };
		} catch (e) {
			return { error: `${what} ${path}: ${(e as Error).message}` };
		}
	};
	const parse = (text: string, what: string): Result<unknown> => {
		try {
			return { ok: true, value: JSON.parse(text) };
		} catch (e) {
			return { ok: false, errors: [`${what} is not valid JSON: ${(e as Error).message}`] };
		}
	};
	const file = await get('./app.json', 'app.json');
	if (file.error) return { ok: false, errors: [file.error] };
	const json = parse(file.text!, 'app.json');
	if (!json.ok) return json;
	const checked = validateConfig(json.value);
	if (!checked.ok) return checked;
	const config = checked.value;
	const errors: string[] = [];

	let instructions = config.agent.instructions;
	if (instructions && isFileRef(instructions)) {
		const r = await get(instructions, 'agent.instructions');
		if (r.error) errors.push(r.error);
		else if (r.text!.length > 8000) errors.push(`agent.instructions ${instructions}: longer than 8000 characters`);
		instructions = r.text;
	}

	if (errors.length) return { ok: false, errors };
	return { ok: true, value: { ...config, agent: { ...config.agent, instructions } } };
}

/** A capability from the config: POSTs `{capability, params, document, revision}` as JSON
 * and hands the JSON answer to the runtime's validated capability-result path. */
export function httpCapability(
	name: string,
	c: CapabilityConfig,
	ctx: { token(): string | null; current(): { document: string | null; revision: number }; signInFirst: string },
): Capability {
	return {
		confirm: c.confirm,
		description: c.description,
		async handler(params) {
			const headers: Record<string, string> = { 'content-type': 'application/json' };
			if (c.auth) {
				const token = ctx.token();
				if (!token) throw new Error(ctx.signInFirst);
				headers.authorization = `Bearer ${token}`;
			}
			const res = await fetch(c.url, {
				method: 'POST',
				headers,
				body: JSON.stringify({ capability: name, params, ...ctx.current() }),
				signal: AbortSignal.timeout(15_000),
			});
			const text = await res.text();
			let body: unknown = {};
			try {
				body = text && text.length <= 1024 * 1024 ? JSON.parse(text) : {};
			} catch {
				if (res.ok) throw new Error('the server did not answer JSON');
			}
			if (!res.ok) {
				const message = isPlainObject(body) && typeof body.error === 'string' ? body.error.slice(0, 300) : `the server answered ${res.status}`;
				throw new Error(message);
			}
			return body;
		},
	};
}
