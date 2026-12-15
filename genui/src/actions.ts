// Executes action values (validated at document time; re-checked here where a
// mistake would matter): local state changes, feedback, remote dispatch and
// capability calls through the trusted app configuration.
import { EVENT_NAME_RE, type Json, type JsonObject, LABEL_MAX, LANG_RE, SPEAK_MAX, checkPath, isPlainObject, truthy, validateUrl } from './protocol.ts';
import { type Store, evaluate, toText } from './store.ts';

/** A business capability, registered by the host app (trusted), never by the agent. */
export interface Capability {
	handler(params: JsonObject): Promise<unknown>;
	/** Require a trusted confirmation before every call; a string is the message shown. */
	confirm?: boolean | string;
	/** One line for the agent guide: what it does and its params. */
	description?: string;
}

export interface ActionEnv {
	store: Store;
	capabilities: Readonly<Record<string, Capability>>;
	allowedOrigins?: readonly string[];
	/** Sends a UI event to the agent; resolves when its turn ends, with false when it could not be sent. */
	dispatch(name: string, payload: JsonObject, label?: string): Promise<boolean>;
	confirm(message: string): Promise<boolean>;
	toast(text: string, tone: string): void;
	open(url: string): void;
	/** Reads `text` aloud in the page (no agent turn); `source` is the node whose action it is:
	 * the same source again while it speaks stops it. */
	speak(text: string, lang: string | undefined, source: string | undefined): void;
	copy(text: string): void;
	/** The node whose action runs (set by the runtime per activation). */
	source?: string;
	error(message: string): void;
	/** Applies a capability result ({state?, patch?, document?, toast?}) through the validated paths. */
	applyResult(result: unknown): void;
}

/** Runs an action or a list of actions in order. Resolves false when the sequence
 * stopped (an error, or a declined confirmation). */
export async function runActions(action: unknown, env: ActionEnv): Promise<boolean> {
	if (Array.isArray(action)) {
		for (const a of action) if (!(await runActions(a, env))) return false;
		return true;
	}
	if (!isPlainObject(action)) return false;
	const a = action;
	const value = (x: unknown) => evaluate(x, (p) => env.store.get(p));
	const args = (o: unknown) => {
		const out: JsonObject = {};
		if (isPlainObject(o)) for (const [k, x] of Object.entries(o)) out[k] = value(x);
		return out;
	};
	const set = (path: unknown, v: Json) => {
		const e = checkPath(path, true);
		if (e || !env.store.set(path as string, v)) return env.error(e ?? `cannot set state "${path}": a parent value is not an object`), false;
		return true;
	};
	switch (a.type) {
		case 'setState':
			return set(a.path, value(a.value));
		case 'toggle':
			return typeof a.path === 'string' && set(a.path, !truthy(env.store.get(a.path)));
		case 'increment': {
			if (typeof a.path !== 'string') return false;
			const cur = env.store.get(a.path);
			return set(a.path, (typeof cur === 'number' ? cur : 0) + (typeof a.by === 'number' ? a.by : 1));
		}
		case 'if':
			return runActions(truthy(value(a.when)) ? a.then : (a.else ?? []), env);
		case 'toast':
			env.toast(toText(value(a.text)), typeof a.tone === 'string' ? a.tone : 'info');
			return true;
		case 'open': {
			const url = validateUrl(a.url, 'link', env.allowedOrigins);
			if (!url) return env.error('refused to open a URL that is not allowed'), false;
			env.open(url);
			return true;
		}
		case 'speak': {
			const lang = a.lang === undefined ? '' : toText(value(a.lang)).trim();
			env.speak(toText(value(a.text)).trim().slice(0, SPEAK_MAX), LANG_RE.test(lang) ? lang : undefined, env.source);
			return true;
		}
		case 'copy':
			env.copy(toText(value(a.text)));
			return true;
		case 'dispatch':
			if (typeof a.name !== 'string' || !EVENT_NAME_RE.test(a.name)) return env.error('invalid event name'), false;
			if (typeof a.confirm === 'string' && !(await env.confirm(a.confirm))) return false;
			const label = a.label === undefined ? '' : toText(value(a.label)).trim().slice(0, LABEL_MAX);
			return env.dispatch(a.name, args(a.payload), label || undefined);
		case 'call': {
			const name = String(a.capability);
			const cap = Object.hasOwn(env.capabilities, name) ? env.capabilities[name] : undefined;
			if (!cap || typeof cap.handler !== 'function') return env.error(`capability "${name}" is not available`), false;
			// A trusted message wins over the agent's wording.
			const message = typeof cap.confirm === 'string' ? cap.confirm : typeof a.confirm === 'string' ? a.confirm : cap.confirm ? `Allow "${name}"?` : null;
			if (message !== null && !(await env.confirm(message))) return false;
			try {
				env.applyResult(await cap.handler(args(a.params)));
				return true;
			} catch (e) {
				env.error(`capability "${name}" failed: ${e instanceof Error ? e.message : String(e)}`);
				return false;
			}
		}
		default:
			env.error(`unknown action type ${JSON.stringify(a.type)}`);
			return false;
	}
}
