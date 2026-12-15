// ```chart / ```graph / ```genui blocks: the JSON body becomes a GenUI node (or, for
// genui, a whole document) rendered inline by its own runtime, with the same
// validation as anything the agent sends.
import { isPlainObject, LIMITS } from '../core/protocol.ts';
import { getComponent } from '../core/registry.ts';
import { type RuntimeOptions, createRuntime } from '../core/runtime.ts';
import { labels } from './labels.ts';

export type EmbedKind = 'chart' | 'graph' | 'genui';

/** Rich blocks nest (a genui block holding markdown holding a chart…) only this deep. */
export const MAX_EMBED_DEPTH = 2;
let depth = 0;
export const embedDepth = () => depth;

export interface EmbedOptions {
	allowedOrigins?: readonly string[];
	runtime?: Partial<RuntimeOptions>;
}

/** Builds the document a block's JSON stands for, or an error message. */
export function embedDocument(kind: EmbedKind, source: string): { doc: unknown } | { error: string } {
	if (source.length > LIMITS.messageBytes) return { error: 'it is larger than 1 MiB' };
	let json: unknown;
	try {
		json = JSON.parse(source);
	} catch (e) {
		return { error: `the JSON is not valid (${(e as Error).message.slice(0, 120)})` };
	}
	if (!isPlainObject(json)) return { error: 'the JSON must be an object' };
	if (kind === 'genui') {
		if ('root' in json || 'version' in json) return { doc: json };
		if (typeof json.type !== 'string') return { error: 'give a node ({"type":…}) or a document ({"version":1,…,"root":…})' };
		return { doc: { version: 1, id: 'inline', revision: 1, root: { id: 'root', ...json } } };
	}
	const spec = getComponent(kind);
	if (!spec) return { error: `the "${kind}" component is not available` };
	const { id: _id, type, children: _children, ...props } = json;
	// `"type": "bar"` (a common way to name the chart kind) maps onto the `kind` prop.
	const kinds = spec.props.kind?.values;
	if (type !== undefined && type !== kind && props.kind === undefined && typeof type === 'string' && kinds?.includes(type)) props.kind = type;
	return { doc: { version: 1, id: kind, revision: 1, root: { ...props, id: kind, type: kind } } };
}

export interface EmbedView {
	el: HTMLElement;
	dispose(): void;
}

/** The "could not be read" state, with the reason in smaller type. */
export function unreadable(kind: string, reason: string): HTMLElement {
	const el = document.createElement('div');
	el.className = 'g-rich-pending';
	el.dataset.state = 'error';
	el.setAttribute('role', 'note');
	const title = document.createElement('span');
	title.textContent = labels.unreadable[kind] ?? labels.unreadable.genui;
	el.append(title);
	if (reason) {
		const why = document.createElement('span');
		why.className = 'g-rich-pending-reason';
		why.textContent = reason.slice(0, 300);
		el.append(why);
	}
	return el;
}

export function embedBlock(kind: EmbedKind, source: string, o: EmbedOptions): EmbedView {
	const built = embedDocument(kind, source);
	if ('error' in built) return { el: unreadable(kind, built.error), dispose() {} };
	const el = document.createElement('div');
	el.className = 'g-rich-embed';
	el.dataset.kind = kind;
	const errors: string[] = [];
	depth++;
	let runtime: ReturnType<typeof createRuntime>;
	try {
		runtime = createRuntime({
			...o.runtime,
			mount: el,
			allowedOrigins: o.allowedOrigins ? [...o.allowedOrigins] : o.runtime?.allowedOrigins,
			onError: o.runtime?.onError ?? ((m) => console.warn(`[rich ${kind}]`, m)),
		});
		const r = runtime.host.applyDocument(built.doc);
		if (!r.ok) errors.push(...(r.errors ?? []));
	} finally {
		depth--;
	}
	if (errors.length) {
		runtime.destroy();
		return { el: unreadable(kind, errors[0]), dispose() {} };
	}
	return { el, dispose: () => runtime.destroy() };
}
