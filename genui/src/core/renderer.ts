// Model → DOM. Keeps an id → element map, applies change lists with direct DOM
// updates, re-resolves only the props whose state dependencies changed, and
// never re-creates an element that still exists with the same id and type.
import type { Change, Model, ModelNode } from './document.ts';
import { COMMON_PROPS, type Json, type PropSpec, coerce, isExpr } from './protocol.ts';
import { type ComponentDef, type ComponentImpl, type Ctx, type Props, getComponent, implOf, loadImpl } from './registry.ts';
import { labels } from '../rich/labels.ts';
import { type Store, deepEqual, evaluate, related } from './store.ts';

interface Mounted {
	id: string;
	type: string;
	def: ComponentDef | undefined;
	/** The DOM side; null while a lazy component loads (`el` is then its placeholder). */
	impl: ComponentImpl | null;
	/** A lazy component's placeholder is shown (its DOM side is loading or failed to load). */
	pending: boolean;
	el: HTMLElement;
	slot: HTMLElement;
	ctx: Ctx;
	values: Props;
	/** prop → state paths its current value was computed from */
	deps: Map<string, string[]>;
	cleanups: (() => void)[];
}

export interface RendererOptions {
	mount: HTMLElement;
	store: Store;
	/** Runs an action of node `source`. */
	run(action: unknown, source: string): Promise<void>;
	onError(message: string): void;
	allowedOrigins?: readonly string[];
	/** False: sandboxed widgets are turned off (Ctx.widgets). */
	widgets?: boolean;
	/** App API bridge for widgets (`Ctx.api`). */
	api?(req: { path: string; method?: string; query?: Record<string, string>; body?: Json }): Promise<{ status: number; ok: boolean; body: unknown }>;
}

export class Renderer {
	#o: RendererOptions;
	#model: Model | null = null;
	#mounted = new Map<string, Mounted>();
	/** Lazy components whose DOM side this renderer waits for. */
	#loading = new Set<ComponentDef>();
	#unsubscribe: () => void;

	constructor(o: RendererOptions) {
		this.#o = o;
		this.#unsubscribe = o.store.subscribe((changed) => this.#onState(changed));
	}

	/** Number of mounted nodes and of nodes with live state bindings. */
	get stats(): { mounted: number; bound: number } {
		let bound = 0;
		for (const m of this.#mounted.values()) if (m.deps.size) bound++;
		return { mounted: this.#mounted.size, bound };
	}

	/** Lazy components still showing their placeholder (loading, or failed to load). */
	get pending(): number {
		let n = 0;
		for (const m of this.#mounted.values()) if (m.pending) n++;
		return n;
	}

	element(id: string): HTMLElement | undefined {
		return this.#mounted.get(id)?.el;
	}

	/** The node whose `speak` is being read aloud (null: none). Its element gets `data-speaking`
	 * and `aria-pressed` (activating it again stops): an attribute on the element it already has,
	 * kept when the node is re-created while it speaks. Any component, no rebuild. */
	speaking(id: string | null): void {
		const before = this.#speaking === null ? undefined : this.#mounted.get(this.#speaking);
		if (before) speakingMark(before.el, false);
		this.#speaking = id;
		const now = id === null ? undefined : this.#mounted.get(id);
		if (now) speakingMark(now.el, true);
	}
	#speaking: string | null = null;

	/** Brings the DOM in line with `model`. `changes` comes from a patch; 'all'
	 * (a full document) reconciles every node but still reuses same id+type elements. */
	render(model: Model, changes: Change[] | 'all'): void {
		const all = changes === 'all';
		const fresh = new Set<string>(); // must be rebuilt: inserted / replaced subtrees
		const parents = new Set<string>();
		const props = new Map<string, Set<string>>();
		const subtree = (id: string) => {
			const walk = (n: ModelNode) => (fresh.add(n.id), n.children.forEach(walk));
			const n = model.nodes.get(id);
			if (n) walk(n);
		};
		if (!all) {
			for (const c of changes) {
				if (c.kind === 'insert') subtree(c.id), parents.add(c.parent);
				else if (c.kind === 'replace') {
					subtree(c.node);
					const p = model.nodes.get(c.node)?.parent;
					if (p) parents.add(p.id);
				} else if (c.kind === 'move') parents.add(c.parent);
				else if (c.kind === 'props') {
					const keys = props.get(c.id) ?? new Set();
					c.keys.forEach((k) => keys.add(k));
					props.set(c.id, keys);
				}
			}
		}
		this.#model = model;
		for (const m of this.#mounted.values()) {
			const n = model.nodes.get(m.id);
			if (!n || n.type !== m.type || fresh.has(m.id)) this.#unmount(m);
		}
		const created = new Set<string>();
		if (!this.#mounted.has(model.root.id)) this.#o.mount.replaceChildren(this.#mount(model.root, created).el);
		for (const id of all ? model.nodes.keys() : parents) {
			const n = model.nodes.get(id);
			const m = this.#mounted.get(id);
			if (n && m && !created.has(id)) this.#arrange(n, m, created);
		}
		if (all) {
			for (const m of this.#mounted.values()) if (!created.has(m.id)) this.#refresh(m, this.#keys(m));
		} else {
			for (const [id, keys] of props) {
				const m = this.#mounted.get(id);
				if (m && !created.has(id)) this.#refresh(m, [...keys]);
			}
		}
	}

	clear(): void {
		for (const m of this.#mounted.values()) this.#unmount(m);
		this.#model = null;
		this.#o.mount.replaceChildren();
	}

	destroy(): void {
		this.clear();
		this.#unsubscribe();
	}

	#keys(m: Mounted): string[] {
		return [...Object.keys(COMMON_PROPS), ...Object.keys(m.def?.props ?? {})];
	}

	#mount(n: ModelNode, created: Set<string>): Mounted {
		const def = getComponent(n.type);
		const renderer = this;
		const m: Mounted = {
			id: n.id,
			type: n.type,
			def,
			impl: def ? (implOf(def) ?? null) : null,
			pending: false,
			el: null as unknown as HTMLElement,
			slot: null as unknown as HTMLElement,
			values: {},
			deps: new Map(),
			cleanups: [],
			ctx: {
				id: n.id,
				get props() {
					return m.values;
				},
				slot: null,
				write(prop, value) {
					const path = renderer.#model?.nodes.get(m.id)?.props[prop];
					if (renderer.#mounted.get(m.id) !== m || typeof path !== 'string' || def?.props[prop]?.kind !== 'path') return;
					// The element already shows `value`; recording it lets a later state change back to
					// the previous value (e.g. the agent clearing the field) still reach the element.
					if (renderer.#o.store.set(path, value)) m.values[prop] = value;
				},
				run: (action) => (this.#mounted.get(m.id) === m && action ? this.#o.run(action, m.id) : Promise.resolve()),
				onCleanup: (fn) => void m.cleanups.push(fn),
				allowedOrigins: this.#o.allowedOrigins,
				widgets: this.#o.widgets,
				api: this.#o.api,
			},
		};
		const keys = this.#keys(m);
		this.#resolve(m, n, keys);
		m.pending = !!def && !m.impl;
		if (m.pending) {
			m.el = skeleton(def!, m.values);
			m.slot = m.el;
		} else this.#create(m);
		m.el.dataset.id = n.id;
		if (n.id === this.#speaking) speakingMark(m.el, true);
		this.#mounted.set(n.id, m);
		created.add(n.id);
		this.#apply(m, new Set(keys));
		this.#arrange(n, m, created);
		if (m.pending) this.#load(def!);
		return m;
	}

	#create(m: Mounted): void {
		try {
			m.el = m.impl ? m.impl.create(m.ctx) : placeholder(m.type, m.ctx);
		} catch (e) {
			this.#o.onError(`component "${m.type}" failed to render: ${(e as Error).message}`);
			m.impl = null;
			m.el = placeholder(m.type, m.ctx);
		}
		m.slot = m.ctx.slot ?? m.el;
	}

	/** Loads a lazy component's DOM side, then upgrades every placeholder of it still
	 * mounted, with the props as they are now (changes made meanwhile are in m.values). */
	#load(def: ComponentDef): void {
		if (this.#loading.has(def)) return;
		this.#loading.add(def);
		const waiting = () => [...this.#mounted.values()].filter((m) => m.def === def && m.pending);
		loadImpl(def).then(
			(impl) => {
				this.#loading.delete(def);
				for (const m of waiting()) {
					const shell = m.el;
					m.pending = false;
					m.impl = impl;
					this.#create(m);
					m.el.dataset.id = m.id;
					if (m.id === this.#speaking) speakingMark(m.el, true);
					shell.replaceWith(m.el);
					this.#apply(m, new Set(this.#keys(m)));
				}
			},
			(e: unknown) => {
				this.#loading.delete(def);
				const ms = waiting();
				if (!ms.length) return;
				this.#o.onError(`component "${def.type}" could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
				for (const m of ms) loadFailed(m.el, def.type, () => (skeletonBody(m.el, def, m.values), this.#load(def)));
			},
		);
	}

	#unmount(m: Mounted): void {
		this.#mounted.delete(m.id);
		for (const fn of m.cleanups) {
			try {
				fn();
			} catch (e) {
				this.#o.onError(`cleanup of "${m.id}" failed: ${(e as Error).message}`);
			}
		}
		m.cleanups = [];
		m.deps.clear();
		m.el.remove();
	}

	/** Puts the children's elements in model order, creating missing ones and
	 * touching only elements that are out of place (focus survives elsewhere). */
	#arrange(n: ModelNode, m: Mounted, created: Set<string>): void {
		let ref: HTMLElement | null = null;
		for (let i = n.children.length - 1; i >= 0; i--) {
			const c = n.children[i];
			const el: HTMLElement = (this.#mounted.get(c.id) ?? this.#mount(c, created)).el;
			if (el.parentNode !== m.slot || el.nextSibling !== ref) m.slot.insertBefore(el, ref);
			ref = el;
		}
	}

	/** Resolves `keys` from the model node; returns the props whose value changed. */
	#resolve(m: Mounted, n: ModelNode, keys: string[]): Set<string> {
		const changed = new Set<string>();
		const store = this.#o.store;
		for (const key of keys) {
			const ps: PropSpec | undefined = Object.hasOwn(COMMON_PROPS, key) ? COMMON_PROPS[key] : m.def?.props[key];
			if (!ps) continue;
			const raw = Object.hasOwn(n.props, key) ? n.props[key] : undefined;
			let value: unknown = raw;
			let deps: string[] | undefined;
			if (raw !== undefined && ps.kind === 'path') {
				deps = [raw as string];
				value = store.get(raw as string);
			} else if (ps.kind !== 'action' && isExpr(raw)) {
				deps = [];
				value = evaluate(raw, (p) => store.get(p), deps);
			}
			if (ps.kind !== 'action') value = coerce(ps, value, this.#o.allowedOrigins);
			if (deps?.length) m.deps.set(key, deps);
			else m.deps.delete(key);
			if (!deepEqual(value, m.values[key])) {
				m.values[key] = value;
				changed.add(key);
			}
		}
		return changed;
	}

	#apply(m: Mounted, changed: ReadonlySet<string>): void {
		if (!changed.size) return;
		if (changed.has('visible')) m.el.hidden = m.values.visible === false;
		if (!m.impl) return;
		try {
			m.impl.update(m.el, m.values, changed, m.ctx);
		} catch (e) {
			this.#o.onError(`component "${m.type}" (id "${m.id}") failed to update: ${(e as Error).message}`);
		}
	}

	#refresh(m: Mounted, keys: string[]): void {
		const n = this.#model?.nodes.get(m.id);
		if (n) this.#apply(m, this.#resolve(m, n, keys));
	}

	#onState(changed: ReadonlySet<string>): void {
		for (const m of [...this.#mounted.values()]) {
			if (!m.deps.size || this.#mounted.get(m.id) !== m) continue;
			const keys: string[] = [];
			for (const [key, deps] of m.deps) {
				if (deps.some((d) => [...changed].some((c) => related(d, c)))) keys.push(key);
			}
			if (keys.length) this.#refresh(m, keys);
		}
	}
}

/** A control that reads aloud now: `data-speaking` for the look (styles.css), `aria-pressed` so
 * assistive technology hears that activating it again stops (only on a button: elsewhere the
 * attribute means nothing). */
function speakingMark(el: HTMLElement, on: boolean): void {
	el.toggleAttribute('data-speaking', on);
	if (el.tagName !== 'BUTTON') return;
	if (on) el.setAttribute('aria-pressed', 'true');
	else el.removeAttribute('aria-pressed');
}

/** Inert stand-in for an unknown component type (forward compatibility); its children still render. */
function placeholder(type: string, ctx: Ctx): HTMLElement {
	const el = document.createElement('div');
	el.className = 'g-unknown';
	const label = document.createElement('div');
	label.className = 'g-unknown-label';
	label.textContent = `Unsupported component "${type}"`;
	ctx.slot = document.createElement('div');
	el.append(label, ctx.slot);
	return el;
}

/** A lazy component's stand-in while its code loads: the size it will have where the props
 * tell (CSSOM sizes, allowed by the app's style-src), a shimmer bar, no text. */
function skeleton(def: ComponentDef, props: Props): HTMLElement {
	const el = document.createElement('div');
	el.className = 'g-skeleton g-lazy';
	el.dataset.shape = 'block';
	el.dataset.type = def.type;
	el.setAttribute('aria-busy', 'true');
	skeletonBody(el, def, props);
	return el;
}

function skeletonBody(el: HTMLElement, def: ComponentDef, props: Props): void {
	const bar = document.createElement('span');
	bar.className = 'g-skeleton-bar';
	let size: ReturnType<NonNullable<ComponentDef['skeleton']>> = {};
	try {
		size = def.skeleton?.(props) ?? {};
	} catch {
		// the default block size
	}
	const px = (v: number | undefined) => (v === undefined ? '' : `${Math.round(v)}px`);
	if (size.width !== undefined) bar.style.setProperty('width', px(size.width)), bar.style.setProperty('max-width', '100%');
	if (size.center) bar.style.setProperty('margin-inline', 'auto');
	if (size.height !== undefined) bar.style.setProperty('height', px(size.height));
	else if (size.ratio !== undefined) {
		bar.style.setProperty('height', 'auto');
		bar.style.setProperty('aspect-ratio', `1 / ${size.ratio}`);
		if (size.min !== undefined) bar.style.setProperty('min-height', px(size.min));
		if (size.max !== undefined) bar.style.setProperty('max-height', px(size.max));
	}
	el.setAttribute('aria-busy', 'true');
	el.removeAttribute('data-state');
	el.replaceChildren(bar);
}

/** The placeholder of a component whose code did not load: a short note and a retry button. */
function loadFailed(el: HTMLElement, type: string, retry: () => void): void {
	el.removeAttribute('aria-busy');
	el.dataset.state = 'error';
	const note = document.createElement('div');
	note.className = 'g-rich-pending';
	note.dataset.state = 'error';
	note.setAttribute('role', 'note');
	const text = document.createElement('span');
	text.textContent = labels.loadFailed.replace('{type}', type);
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'g-button g-lazy-retry';
	button.dataset.variant = 'secondary';
	button.textContent = labels.retry;
	button.addEventListener('click', retry, { once: true });
	note.append(text, button);
	el.replaceChildren(note);
}
