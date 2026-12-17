// Built-in component definitions. Internal: business apps cannot add components.
// The same prop specs drive validation (protocol.ts), rendering and the agent
// reference text (`describeComponents`).
import { loadOnce } from '../load-once.ts';
import { registerGuide, registerGuideFamily } from './guides.ts';
import { COMMON_PROPS, type ComponentSpec, type Json, type PropSpec } from './protocol.ts';
import { codes } from '../components/codes.ts';
import { data } from '../components/data.ts';
import { feedback } from '../components/feedback.ts';
import { figures } from '../components/figures.ts';
import { identity } from '../components/identity.ts';
import { input } from '../components/input.ts';
import { layout } from '../components/layout.ts';
import { media } from '../components/media-spec.ts';
import { rich } from '../components/rich.ts';
import { text } from '../components/text.ts';
import { widgets } from '../components/widget.ts';

/** Resolved prop values: expressions evaluated, bound paths read, values coerced
 * to their spec (or the spec default / undefined). Treat as read-only. */
export type Props = Record<string, any>;

export interface Ctx {
	readonly id: string;
	/** Current resolved props (also available inside `create`). */
	readonly props: Props;
	/** Where the renderer puts child elements; defaults to the created element.
	 * It must contain nothing but the children. */
	slot: HTMLElement | null;
	/** Two-way binding: writes `value` to the state path named by the `P.path()` prop `prop`. */
	write(prop: string, value: Json): void;
	/** Runs an action prop value; resolves when it settles (remote: when the agent turn ends). */
	run(action: unknown): Promise<void>;
	/** Called when the node is removed (for listeners outside the element, timers…). */
	onCleanup(fn: () => void): void;
	/** The app's allowlist for absolute URLs a component builds itself (e.g. markdown links). */
	readonly allowedOrigins?: readonly string[];
	/** False when the app turned sandboxed widgets off (RuntimeOptions.widgets). */
	readonly widgets?: boolean;
	/** Calls a zero-dependency Bun TypeScript endpoint in the app's `api/` folder (`_webacp/api`). */
	api?(req: { path: string; method?: string; query?: Record<string, string>; body?: Json }): Promise<{ status: number; ok: boolean; body: unknown }>;
}

/** A component's DOM side. */
export interface ComponentImpl {
	/** Builds the element once; props are already resolved in `ctx.props`. */
	create(ctx: Ctx): HTMLElement;
	/** Applies resolved values; `changed` lists the props that changed (all of them on the first call). */
	update(el: HTMLElement, props: Props, changed: ReadonlySet<string>, ctx: Ctx): void;
}

/** The size of a lazy component's placeholder, from its props: a fixed height, or a
 * height that follows the width (`ratio` = height / width, within `min`…`max`). */
export interface Skeleton {
	width?: number;
	height?: number;
	ratio?: number;
	min?: number;
	max?: number;
	/** Centred in its row (a component that is centred, e.g. a QR code). */
	center?: boolean;
}

/** The spec (validation, agent reference) is always here; the DOM side is either here
 * (`create` + `update`) or loaded on first use (`load`, leaf components only): the
 * renderer shows a placeholder sized by `skeleton` and upgrades it in place. */
export interface ComponentDef extends ComponentSpec, Partial<ComponentImpl> {
	type: string;
	/** One line for the agent reference. */
	summary: string;
	load?(): Promise<ComponentImpl>;
	skeleton?(props: Props): Skeleton;
}

const registry = new Map<string, ComponentDef>();
for (const def of [...layout, ...text, ...input, ...data, ...figures, ...media, ...feedback, ...rich, ...identity, ...codes, ...widgets]) {
	if (def.load ? def.children !== 'none' : !def.create || !def.update) throw new Error(`component "${def.type}": give create + update, or load (leaf components only)`);
	registry.set(def.type, def);
}

export function getComponent(type: string): ComponentDef | undefined {
	return registry.get(type);
}

const loaders = new WeakMap<ComponentDef, ReturnType<typeof loadOnce<ComponentImpl>>>();

/** The DOM side when it is available now (always, for components that are not lazy). */
export function implOf(def: ComponentDef): ComponentImpl | undefined {
	return def.load ? loaders.get(def)?.now() ?? undefined : (def as ComponentImpl);
}

/** Loads the DOM side once; a failed load is retried by the next call. */
export function loadImpl(def: ComponentDef): Promise<ComponentImpl> {
	if (!def.load) return Promise.resolve(def as ComponentImpl);
	let load = loaders.get(def);
	if (!load) {
		load = loadOnce(() => def.load!());
		loaders.set(def, load);
	}
	return load();
}

/** Loads the DOM side of these (default: all) components ahead of use; afterwards they
 * mount synchronously like any other (tests, screenshots). */
export async function preloadComponents(types: string[] = componentTypes()): Promise<void> {
	await Promise.all(types.map((t) => registry.get(t)).filter((d) => d?.load).map((d) => loadImpl(d!)));
}

export function componentTypes(): string[] {
	return [...registry.keys()];
}

function describeProp(name: string, p: PropSpec): string {
	let kind: string = p.kind;
	if (p.kind === 'enum') kind = p.shape ?? p.values!.map((v) => JSON.stringify(v)).join('|');
	else if (p.kind === 'url') kind = `url(${p.url})`;
	else if (p.kind === 'number' && (p.min !== undefined || p.max !== undefined)) kind = `number ${p.min ?? ''}..${p.max ?? ''}`;
	else if (p.kind === 'data' && p.shape) kind = p.shape;
	let s = `  ${name}: ${kind}`;
	if (p.default !== undefined && p.default !== false) s += ` = ${JSON.stringify(p.default)}`;
	if (p.required) s += ', required';
	if (p.bindable === false && p.kind !== 'action' && p.kind !== 'path') s += ', literal only';
	return p.doc ? `${s} — ${p.doc}` : s;
}

function describeOne(d: ComponentDef): string[] {
	return [`${d.type} — ${d.summary}${d.children === 'any' ? ' Has children.' : ''}`, ...Object.entries(d.props).map(([name, p]) => describeProp(name, p))];
}

/** The full plain-text reference of every component (`ui_guide` topic "components"). */
export function describeComponents(skip?: ReadonlySet<string>): string {
	const lines = ['Components (props are flat on the node; every node also takes ' + Object.keys(COMMON_PROPS).join(', ') + '):'];
	for (const d of registry.values()) if (!skip?.has(d.type)) lines.push(...describeOne(d));
	return lines.join('\n');
}

/** One component's full reference (`ui_guide` topic "component:<type>"), or undefined. */
export function describeComponent(type: string): string | undefined {
	const d = registry.get(type.trim());
	return d && [...describeOne(d), `  visible: boolean = true — every node takes it`].join('\n');
}

// ---- The first prompt's overview ----------------------------------------------------------
//
// Everyday components get one line: what it is and its key props, written from the specs
// (names, kinds, enum values, required); the others get a name and a clause. Everything else
// is in ui_guide("component:<type>"). tests/guide.test.ts checks that every required prop
// and every prop common in real documents is in this text.

/** type → [what it is, key props, short shapes for data props]. Order is the overview's. */
const EVERYDAY: [string, string, string[], Record<string, string>?][] = [
	['column', 'vertical stack', ['gap', 'align']],
	['row', 'horizontal, wraps', ['gap', 'align', 'justify']],
	['grid', 'equal cells', ['columns', 'minWidth', 'gap']],
	['card', 'surface', ['title', 'description']],
	['tabs', 'children: tab nodes', ['bind', 'label']],
	['tab', 'one panel', ['label']],
	['accordion', 'of section children', ['exclusive']],
	['section', 'collapsible', ['label', 'open']],
	['dialog', 'modal', ['open', 'title', 'size']],
	['divider', '', ['label']],
	['heading', '', ['text', 'level']],
	['text', 'paragraph', ['text', 'tone', 'size', 'weight']],
	['caption', 'small muted', ['text']],
	['markdown', 'tables, math, code; ui_guide rich', ['text']],
	['badge', '', ['text', 'tone', 'icon']],
	['alert', '', ['tone', 'title', 'text', 'icon']],
	['input', '', ['bind', 'label', 'placeholder', 'inputType', 'required', 'min', 'max', 'disabled', 'submit']],
	['textarea', '', ['bind', 'label', 'placeholder', 'rows', 'required', 'max']],
	['select', '', ['bind', 'label', 'options', 'placeholder']],
	['radio', '', ['bind', 'label', 'options', 'inline']],
	['checkbox', '', ['bind', 'label', 'required']],
	['switch', '', ['bind', 'label']],
	['slider', '', ['bind', 'label', 'min', 'max', 'step']],
	['button', '', ['text', 'action', 'variant', 'icon', 'disabled', 'submit'], {}],
	['form', 'validates fields, then runs submit', ['submit']],
	['table', 'sortable', ['columns', 'rows', 'filter'], { columns: '[{key,label}]', rows: '[{<key>:value}]' }],
	['list', '', ['items', 'ordered'], { items: '["text"]|[{title,description?,badge?,icon?}]' }],
	['progress', '', ['value', 'label', 'tone']],
	['statistic', '', ['label', 'value', 'change', 'trend', 'icon']],
	['chart', '', ['kind', 'categories', 'series', 'data', 'y', 'title'], { categories: '[…]', series: '[{name,data:[n…]}]', data: '[{label,value}]', y: '{label,unit,min,max}' }],
	['image', '', ['src', 'alt', 'ratio', 'caption']],
];

/** Specialised components: by name and a clause. */
const SPECIAL: [string, string][] = [
	['stack', 'layered children'],
	['scroll', 'bounded scrolling area'],
	['spacer', 'empty space'],
	['tooltip', 'hint on its single child'],
	['icon', 'name*'],
	['spinner', ''],
	['skeleton', 'loading placeholder'],
	['code', 'highlighted code, text*'],
	['diagram', 'Mermaid, source*'],
	['graph', 'function plots with sliders'],
	['audio', 'src*'],
	['video', 'src*'],
	['qrcode', 'value*'],
	['identicon', 'avatar from value*'],
	['lumencode', 'animated code that sends text/files to a camera'],
	['widget', 'sandboxed HTML/JS when nothing else can do it; ui_guide widget'],
	['model', '3D .glb'],
];

function compactProp(name: string, p: PropSpec, shape?: string): string {
	const req = p.required ? '*' : '';
	switch (p.kind) {
		case 'string':
			return name + req;
		case 'boolean':
			return `${name}${req}?`;
		case 'number':
			return `${name}${req}:n${p.min !== undefined && p.max !== undefined ? `${p.min}-${p.max}` : ''}`;
		case 'enum': {
			if (p.values!.length > 12) return `${name}${req}:${/icon|lucide/i.test(p.shape ?? '') ? 'icon' : (p.shape ?? 'name')}`;
			const values = p.default !== undefined ? [p.default as string, ...p.values!.filter((v) => v !== p.default)] : p.values!;
			return `${name}${req}:${values.join('|')}`;
		}
		case 'url':
			return `${name}${req}:url`;
		case 'action':
			return `${name}${req}:action`;
		case 'path':
			return `${name}${req}:path`;
		case 'data':
			return `${name}${req}:${shape ?? p.shape ?? 'json'}`;
	}
}

/** The everyday component types (the guide-sufficiency test reads it). */
export const everydayTypes = (): string[] => EVERYDAY.map(([t]) => t);

/** The overview for the first prompt (see above). */
export function describeComponentsCompact(skip?: ReadonlySet<string>): string {
	const lines = ['COMPONENTS (+ takes children; prop notation: * required, ? boolean, n number, a|b enum with the default first, bare = string; every node also takes visible?):'];
	for (const [type, what, keys, shapes] of EVERYDAY) {
		const d = registry.get(type);
		if (!d) continue;
		const props = keys.filter((k) => Object.hasOwn(d.props, k)).map((k) => compactProp(k, d.props[k]!, shapes?.[k]));
		lines.push(`${type}${d.children === 'any' ? '+' : ''}${what ? ` (${what})` : ''}: ${props.join(' ')}`);
	}
	const special = SPECIAL.filter(([t]) => registry.has(t) && !skip?.has(t)).map(([t, what]) => (what ? `${t} (${what})` : t));
	lines.push(`Also: ${special.join('; ')}.`);
	lines.push('Every prop of a component: ui_guide "component:<type>"; of all: "components".');
	return lines.join('\n');
}

registerGuide('components', 'Every component with all its props', () => describeComponents());
registerGuideFamily('component:', '<type>', 'One component with all its props, e.g. component:chart', (type) => describeComponent(type) ?? `No component "${type}". Components: ${componentTypes().join(', ')}.`);
