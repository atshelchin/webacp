// The facade: wires store, document model, renderer and actions together.
// The shell and adapters use only this module.
import { type ActionEnv, type Capability, runActions } from './actions.ts';
import { type Model, buildModel, patchModel, toDocument } from './document.ts';
import { EVENT_NAME_RE, type Json, LIMITS, type UIEvent, type ValidateOptions, checkJson, checkPath, isPlainObject, validateDocument, validatePatch } from './protocol.ts';
import { describeComponentsCompact, getComponent } from './registry.ts';
import { Renderer } from './renderer.ts';
import { labels } from '../rich/labels.ts';
import { Store } from './store.ts';
import type { ApplyResult, Transport, TransportHost, TransportStatus } from './transport.ts';

export type { Capability };

export interface RuntimeOptions {
	mount: HTMLElement;
	/** Without one, dispatch reports an error. */
	transport?: Transport;
	/** Trusted business capabilities, callable by `call` actions. */
	capabilities?: Record<string, Capability>;
	/** Origins allowed for absolute https URLs (empty: any https origin). */
	allowedOrigins?: string[];
	/** false: agent-written `widget` (and `model`) blocks never run; they show a notice instead. */
	widgets?: boolean;
	/** Zero-token Bun TypeScript App API bridge (`_webacp/api`). */
	api?(req: { path: string; method?: string; query?: Record<string, string>; body?: Json }): Promise<{ status: number; ok: boolean; body: unknown }>;
	/** Trusted confirmation UI; defaults to window.confirm. */
	confirm?(message: string): Promise<boolean>;
	onToast?(text: string, tone: string): void;
	onError?(message: string): void;
	/** Reads text aloud for a `speak` action (default: the browser's speechSynthesis, see
	 * browserSpeak). It stops whatever the page reads first; `ended` runs once, when the speech
	 * ends by itself, is stopped, or cannot start. Returns what stops it. */
	speak?(text: string, lang: string | undefined, ended: () => void): () => void;
	/** Copies text for a `copy` action (default: the clipboard, then a toast through onToast). */
	copy?(text: string): void;
	/** For a host that does not hold the runtime (an inline block in a message): subscribes
	 * `set` to the transport's statuses, as `setStatus` would get them; returns the unsubscribe. */
	statuses?(set: (status: TransportStatus) => void): () => void;
	/** Document or user-visible state changed (debounced), e.g. for persistence. */
	onChange?(): void;
	/** A `dispatch` action's event was accepted by the transport (not called for `send()`),
	 * e.g. to show `event.label` in the conversation as the person's action. */
	onDispatch?(event: UIEvent): void;
}

/** The part of `TransportHost` the runtime implements; the shell adds the rest. */
export type RuntimeHost = Pick<TransportHost, 'applyDocument' | 'applyPatch' | 'snapshot' | 'guide'>;

export interface Runtime {
	host: RuntimeHost;
	/** Sends an event to the agent, e.g. send('$message', { text }). False when it was not sent. */
	send(name: string, payload?: Json): boolean;
	/** Forward every transport status here: maintains `$busy` and ends the pending
	 * state of dispatched actions (see `waitingFor`). */
	setStatus(status: TransportStatus): void;
	/** For transports without statuses: true while the agent works, false when it is done. */
	setBusy(busy: boolean): void;
	/** Publishes a trusted value as the read-only state key `$<key>` (e.g. 'account' →
	 * `$account`): readable by bindings, never writable by the agent or by actions, and
	 * never part of snapshots or events. */
	setRuntimeState(key: string, value: Json): void;
	destroy(): void;
}

/** A capability's `document` for another block than the one it was called from (`current`): the
 * error to show, else null. Replacing the model under another id would leave the conversation's
 * blocks (surfaces.ts, keyed by id) pointing at the old one. */
export function foreignDocument(current: string | undefined, doc: unknown): string | null {
	if (current === undefined || !isPlainObject(doc) || doc.id === current) return null;
	return `document returned by a capability was rejected: its id ${JSON.stringify(doc.id)} is not this block's "${current}" (a capability can only replace the block it was called from)`;
}

/** Throws a TypeError unless `key` / `value` can be published as `$<key>`. */
export function checkRuntimeState(key: string, value: Json): void {
	const errs: string[] = [];
	if (key === 'busy' || key.includes('.') || checkPath(key, true)) throw new TypeError(`setRuntimeState: invalid key "${key}"`);
	if (!checkJson(value, `$${key}`, errs)) throw new TypeError(`setRuntimeState: ${errs[0]}`);
}

/** Tracks whether the UI waits for the agent: from an accepted event until the agent
 * is done with it, plus any agent turn. Per status: `busy` waits; `ready`, `unpaired`,
 * `closed`, `idle` end the wait (`ready` only once stable: a turn that ends with events
 * queued goes ready → busy synchronously); `offline` ends it unless events are still
 * queued in the transport (they go out when the computer is back); `connecting` and
 * `starting` keep it (an event queued meanwhile still shows as pending). */
export function waitingFor(show: (busy: boolean) => void) {
	let status: TransportStatus = 'idle';
	let pending = false;
	let unsent = 0; // accepted, not yet taken into an agent turn
	let waiters: (() => void)[] = [];
	const update = () => show(pending || status === 'busy');
	const done = () => {
		pending = false;
		unsent = 0;
		update();
		const ready = waiters;
		waiters = [];
		ready.forEach((fn) => fn());
	};
	return {
		/** Hands an event to `deliver`; counted before, since a transport may start the turn synchronously. */
		send(deliver: () => boolean): boolean {
			unsent++;
			if (!deliver()) return unsent--, false;
			pending = true;
			update();
			return true;
		},
		status(next: TransportStatus) {
			status = next;
			if (next === 'busy') unsent = 0;
			if (next === 'ready') queueMicrotask(() => status === 'ready' && done());
			if (next === 'unpaired' || next === 'closed' || next === 'idle' || (next === 'offline' && unsent === 0)) done();
			else update();
		},
		set(busy: boolean) {
			if (!busy) return done();
			pending = true;
			update();
		},
		/** Resolves when the current wait ends (at once when nothing is awaited). */
		idle: () => (pending || status === 'busy' ? new Promise<void>((resolve) => waiters.push(resolve)) : Promise.resolve()),
	};
}

// The protocol for the first prompt: every rule, compactly. Component props are in the
// overview below it and, complete, in ui_guide("component:<type>").
const GUIDE = `GenUI Protocol v1: the person's UI as JSON documents and patches, validated and rendered by the page. No HTML, CSS or code (widget aside).

DOCUMENT {"version":1,"id":"lesson","revision":1,"title"?:"…","state"?:{…},"root":NODE}
NODE {"id":"answer","type":"input",…props,"children"?:[NODE…]}: props flat on the node; ids unique, ^[A-Za-z0-9_.:-]{1,64}$.
STATE: a JSON object; paths are dot-separated keys or indexes ("form.items.0.name"). Top-level $ keys are the runtime's, read-only: $busy: true while you work.{account}
EXPRESSIONS (any value prop): {"bind":"path"} {"not":E} {"and":[E…]} {"or":[E…]} {"eq"|"ne"|"gt"|"gte"|"lt"|"lte":[E,E]} {"if":E,"then":E,"else":E} {"text":"Score {score} of {total}"} {"calc":"price*qty*(1+tax/100)","with"?:{"n":E},"digits"?:2,"style"?:"percent"|"compact","unit"?:"kg"} (calc: math on top-level state keys). Nesting ≤ 8. Inputs take "bind":"path" (a plain string) for two-way binding.
ACTIONS (one, or an array run in order): {"type":"setState","path":P,"value":E} {"type":"toggle","path":P} {"type":"increment","path":P,"by"?:n} {"type":"if","when":E,"then":A,"else"?:A} {"type":"toast","text":E,"tone"?:"info"|"success"|"warning"|"error"} {"type":"open","url":"https://…"} {"type":"speak","text":E,"lang"?:"de-DE"} {"type":"copy","text":E} {"type":"dispatch","name":"check_answer","payload"?:{"k":E},"label"?:E,"confirm"?:"…"} {"type":"call","capability":"name","params"?:{"k":E},"confirm"?:"…"}
Reading aloud, copying, showing/hiding, switching, counting and scoring from state: local actions (speak, copy, setState, toggle, increment, if, calc), never dispatch. dispatch (name ^[a-z][a-z0-9_]{0,47}$) only for your judgement; label (≤ 200 chars): what the person did, e.g. "Checked the answer".
EVENTS reach you as {"name","document","revision","label"?,"payload"?} with "changed"/"removed" (state paths, since you last saw it) or, if unseen, the whole "state". Answer by patching that block: it leaves no record in the chat, so write text only when there is something to say.
PATCH {"type":"patch","document":ID,"baseRevision":R,"operations":[OP…]}: {"op":"setState","path":P,"value":J} {"op":"setProps","id":ID,"props":{…}} (null removes) {"op":"insert","parent":ID,"index"?:n,"node":NODE} {"op":"remove","id":ID} {"op":"replace","id":ID,"node":NODE} {"op":"move","id":ID,"parent":ID,"index"?:n}. baseRevision = its current revision (last result or event). To change a shown block, patch it; never render it again.
RESULTS: invalid ids, missing required props, bad expressions/actions/URLs and limits reject the whole document or patch (nothing changes; fix and resend); smaller slips (unknown prop, bad optional value) apply without them, as warnings.
URLS: https:// or same-origin relative; images also data:image/(png|jpeg|gif|webp);base64. Icon props take Lucide names (ui_guide icons).
LIMITS: depth ${LIMITS.depth}, ${LIMITS.nodes} nodes, ${LIMITS.ops} operations, ${LIMITS.string} chars per string, 1 MiB.`;

const ACCOUNT = ' $account (this app has accounts): {"signedIn":bool,"address":"0x…"|null,"status":"signed_out"|"active"|"inactive"|"unknown","tier":string|null,"level":number|null,"end":unix seconds|null,"lifetime":[item keys]}.';

/** The protocol + component overview for the agent's first prompt (`TransportHost.guide`);
 * the full component reference is `describeComponents()` (ui_guide "components"). */
export function runtimeGuide(capabilities: Readonly<Record<string, Capability>> = {}, o: { widgets?: boolean } = {}): string {
	const caps = Object.entries(capabilities);
	const accounts = caps.some(([name]) => name.startsWith('account.'));
	const list = caps.length ? `\n\nCAPABILITIES for "call" actions:\n${caps.map(([name, c]) => `${name}${c.description ? ` — ${c.description}` : ''}`).join('\n')}` : '';
	return `${GUIDE.replace('{account}', accounts ? ACCOUNT : '')}${list}\n\n${describeComponentsCompact(o.widgets === false ? SANDBOXED : undefined)}`;
}

/** Components that run in the widget sandbox (off with `widgets: false`). */
export const SANDBOXED: ReadonlySet<string> = new Set(['widget', 'model']);

/** What reads aloud in the page now (browserSpeak): one at a time, page-wide. */
let reading: (() => void) | null = null;
// Chrome drops an utterance nothing references before it ends (and never fires `end`).
const utterances = new Set<unknown>();

/** The default `speak`: the browser's speechSynthesis, one reading at a time in the page. */
export function browserSpeak(text: string, lang: string | undefined, ended: () => void, toast?: (text: string, tone: string) => void): () => void {
	reading?.();
	const synth = globalThis.speechSynthesis;
	if (!synth || typeof SpeechSynthesisUtterance !== 'function') {
		toast?.(labels.noVoice, 'error');
		ended();
		return () => {};
	}
	const u = new SpeechSynthesisUtterance(text);
	if (lang) u.lang = lang;
	let over = false;
	const finish = () => {
		if (over) return;
		over = true;
		utterances.delete(u);
		if (reading === stop) reading = null;
		ended();
	};
	const stop = () => {
		if (over) return;
		finish();
		synth.cancel();
	};
	u.onend = finish;
	u.onerror = (e) => {
		if (!over && e.error !== 'canceled' && e.error !== 'interrupted') toast?.(labels.noVoice, 'error');
		finish();
	};
	utterances.add(u);
	reading = stop;
	synth.cancel();
	synth.speak(u);
	return stop;
}

/** The default `copy`: the clipboard, and a short toast saying so. */
function clipboardCopy(text: string, toast?: (text: string, tone: string) => void): void {
	const done = (ok: boolean) => toast?.(ok ? labels.copied : labels.copyFailed, ok ? 'success' : 'error');
	const clip = globalThis.navigator?.clipboard;
	if (!clip) return done(false);
	clip.writeText(text).then(
		() => done(true),
		() => done(false),
	);
}

/** Batches with requestAnimationFrame; the timeout keeps hidden tabs (no frames) current. */
function frame(flush: () => void): void {
	if (typeof requestAnimationFrame !== 'function') return queueMicrotask(flush);
	let done = false;
	const run = () => {
		if (!done) (done = true), flush();
	};
	requestAnimationFrame(run);
	setTimeout(run, 100);
}

export function createRuntime(o: RuntimeOptions): Runtime {
	const onError = o.onError ?? ((m: string) => console.error('[genui]', m));
	const store = new Store({ $busy: false }, frame);
	const vopts: ValidateOptions = { lookup: getComponent, allowedOrigins: o.allowedOrigins };
	let model: Model | null = null;
	// Shown at once (not at the next frame): even a short wait is seen on the block.
	const waiting = waitingFor((busy) => store.set('$busy', busy) && store.flush());
	let changeTimer: ReturnType<typeof setTimeout> | undefined;
	let destroyed = false;

	const changed = () => {
		if (!o.onChange || destroyed) return;
		clearTimeout(changeTimer);
		changeTimer = setTimeout(() => o.onChange?.(), 250);
	};
	const unsubscribe = store.subscribe((paths) => {
		if ([...paths].some((p) => !p.startsWith('$'))) changed();
		// The block waits for the agent: said on its mount (the page's frame shows it).
		if ([...paths].includes('$busy')) {
			const m: Partial<HTMLElement> = o.mount;
			if (store.get('$busy') === true) m.setAttribute?.('aria-busy', 'true');
			else m.removeAttribute?.('aria-busy');
		}
	});
	/** Nodes of these sandboxed types in `m` that `known` did not have: they show a notice, said as a warning. */
	const offWidgets = (m: Model, known: Model | null, warnings: string[]) => {
		if (o.widgets !== false) return;
		const ids = [...m.nodes.values()].filter((n) => SANDBOXED.has(n.type) && known?.nodes.get(n.id)?.type !== n.type).map((n) => `"${n.id}"`);
		if (ids.length) warnings.push(`${ids.join(', ')}: sandboxed widgets are turned off in this app, so the person sees a notice instead. Use other components.`);
	};

	const result = (errors?: string[], warnings?: string[]): ApplyResult =>
		errors
			? { ok: false, errors, document: model?.id, revision: model?.revision }
			: { ok: true, document: model!.id, revision: model!.revision, ...(warnings?.length ? { warnings } : {}) };
	/** Lenient validation: fixable details are repaired and reported, not rejected. */
	const lenient = (): ValidateOptions & { warnings: string[] } => ({ ...vopts, warnings: [] });

	const host: RuntimeHost = {
		applyDocument(doc) {
			const opts = lenient();
			const r = validateDocument(doc, opts);
			if (!r.ok) return result(r.errors);
			model = buildModel(r.value);
			offWidgets(model, null, opts.warnings);
			store.replace(r.value.state ?? {});
			render(model, 'all');
			return result(undefined, opts.warnings);
		},
		applyPatch(patch) {
			const v = validatePatch(patch);
			if (!v.ok) return result(v.errors);
			if (!model) return result(['no document is loaded; send a full document first']);
			const opts = lenient();
			const r = patchModel(model, store.snapshot(), v.value, opts);
			if (!r.ok) return result(r.errors);
			for (const c of r.changes) if (c.kind === 'state') store.set(c.path, c.value);
			offWidgets(r.model, model, opts.warnings);
			model = r.model;
			render(model, r.changes);
			return result(undefined, opts.warnings);
		},
		snapshot(documentId) {
			const state = store.snapshot();
			const documents = model ? [{ id: model.id, ...(model.title !== undefined && { title: model.title }), revision: model.revision }] : [];
			if (documentId !== undefined && documentId !== model?.id) return { document: null, revision: 0, state: null, documents };
			return { document: model ? toDocument(model, state) : null, revision: model?.revision ?? 0, state, documents };
		},
		guide: () => runtimeGuide(o.capabilities),
	};

	function render(m: Model, changes: Parameters<Renderer['render']>[1]): void {
		try {
			renderer.render(m, changes);
		} catch (e) {
			onError(`render failed: ${(e as Error).message}`);
		}
		store.flush(); // patches apply synchronously; only local edits wait for a frame
		changed();
	}

	/** `accepted` runs once the transport took the event. */
	function send(name: string, payload?: Json, label?: string, accepted?: (event: UIEvent) => void): boolean {
		if (destroyed) return false;
		if (name !== '$message' && name !== '$start' && !EVENT_NAME_RE.test(name)) return onError(`invalid event name "${name}"`), false;
		const transport = o.transport;
		if (!transport) return onError('No agent is connected.'), false;
		const event: UIEvent = { type: 'event', name, document: model?.id ?? null, revision: model?.revision ?? 0, state: store.snapshot() };
		if (label) event.label = label;
		if (payload !== undefined) event.payload = payload;
		const sent = waiting.send(() => {
			try {
				return transport.send(event) !== false;
			} catch (e) {
				onError(`could not send "${name}": ${(e as Error).message}`);
				return false;
			}
		});
		if (sent) accepted?.(event);
		return sent;
	}

	function setRuntimeState(key: string, value: Json): void {
		checkRuntimeState(key, value);
		store.set(`$${key}`, value);
	}

	/** Capability results go through the same validation as agent input. */
	function applyResult(r: unknown): void {
		if (!isPlainObject(r)) return;
		const check = (what: string, res: ApplyResult) => res.ok || onError(`${what} returned by a capability was rejected: ${res.errors?.join('; ')}`);
		const foreign = foreignDocument(model?.id, r.document);
		if (foreign) onError(foreign);
		else if (r.document !== undefined) check('document', host.applyDocument(r.document));
		if (r.patch !== undefined) check('patch', host.applyPatch(r.patch));
		if (r.state !== undefined) {
			if (!isPlainObject(r.state)) onError('state returned by a capability must be an object of path → value');
			else {
				for (const [path, value] of Object.entries(r.state)) {
					const errs: string[] = [];
					const e = checkPath(path, true);
					if (e) errs.push(e);
					else checkJson(value, path, errs, LIMITS.stateDepth - path.split('.').length);
					if (errs.length || !store.set(path, value as Json)) onError(`capability state rejected: ${errs[0] ?? `cannot set "${path}"`}`);
				}
			}
		}
		if (typeof r.toast === 'string') o.onToast?.(r.toast.slice(0, 500), 'info');
	}

	const env: ActionEnv = {
		store,
		capabilities: o.capabilities ?? {},
		allowedOrigins: o.allowedOrigins,
		dispatch: async (name, payload, label) => send(name, payload, label, (e) => o.onDispatch?.(e)) && (await waiting.idle(), true),
		confirm: o.confirm ?? ((m) => Promise.resolve(window.confirm(m))),
		toast: (text, tone) => o.onToast?.(text, tone),
		open: (url) => void window.open(url, '_blank', 'noopener,noreferrer'),
		speak,
		copy: (text) => (o.copy ? o.copy(text) : clipboardCopy(text, o.onToast)),
		error: onError,
		applyResult,
	};

	/** What this runtime reads aloud now, and which node's action started it. */
	let speaking: { source: string | undefined; stop: () => void } | null = null;
	/** A `speak` action: the same node again while it speaks stops it; anything else starts anew
	 * (the page's speech stops what it read). The node shows it speaks until the speech ends. */
	function speak(text: string, lang: string | undefined, source: string | undefined): void {
		if (destroyed) return;
		if (speaking && source !== undefined && speaking.source === source) return speaking.stop();
		if (!text) return;
		let over = false;
		const entry = { source, stop: () => {} };
		const ended = () => {
			over = true;
			if (speaking !== entry) return;
			speaking = null;
			renderer.speaking(null);
		};
		entry.stop = o.speak ? o.speak(text, lang, ended) : browserSpeak(text, lang, ended, o.onToast);
		if (over) return;
		speaking = entry;
		renderer.speaking(source ?? null);
	}

	const renderer = new Renderer({
		mount: o.mount,
		store,
		onError,
		allowedOrigins: o.allowedOrigins,
		widgets: o.widgets,
		api: o.api,
		run: async (action, source) => {
			try {
				await runActions(action, { ...env, source });
			} catch (e) {
				onError(`action failed: ${(e as Error).message}`);
			}
		},
	});
	const unwatch = o.statuses?.(waiting.status);

	return {
		host,
		send: (name, payload) => send(name, payload),
		setStatus: waiting.status,
		setBusy: waiting.set,
		setRuntimeState,
		destroy() {
			speaking?.stop();
			unwatch?.();
			destroyed = true;
			clearTimeout(changeTimer);
			unsubscribe();
			renderer.destroy();
			waiting.set(false);
			model = null;
		},
	};
}
