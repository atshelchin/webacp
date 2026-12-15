// The DOM-free document model: nodes indexed by id with parent links, and
// atomic patch application producing a change list for the renderer.
import { type Json, type JsonObject, LIMITS, type Patch, type UIDocument, type UINode, type ValidateOptions, validateProps, validateTree } from './protocol.ts';
import { Store } from './store.ts';

export interface ModelNode {
	id: string;
	type: string;
	/** Raw prop values (literals, expressions, actions, paths); never null. */
	props: Record<string, Json>;
	children: ModelNode[];
	parent: ModelNode | null;
}

export interface Model {
	id: string;
	revision: number;
	title?: string;
	root: ModelNode;
	nodes: Map<string, ModelNode>;
}

/** What a successful patch changed, in operation order. Ids refer to the new model. */
export type Change =
	| { kind: 'state'; path: string; value: Json }
	| { kind: 'props'; id: string; keys: string[] }
	| { kind: 'insert'; id: string; parent: string }
	| { kind: 'remove'; id: string }
	| { kind: 'replace'; id: string; node: string }
	| { kind: 'move'; id: string; parent: string };

export type PatchResult = { ok: true; model: Model; changes: Change[] } | { ok: false; errors: string[] };

function toNode(n: UINode, parent: ModelNode | null, nodes: Map<string, ModelNode>): ModelNode {
	const props: Record<string, Json> = {};
	for (const [k, v] of Object.entries(n)) {
		if (k !== 'id' && k !== 'type' && k !== 'children' && v !== null && v !== undefined) props[k] = v as Json;
	}
	const node: ModelNode = { id: n.id, type: n.type, props, children: [], parent };
	nodes.set(node.id, node);
	node.children = (n.children ?? []).map((c) => toNode(c, node, nodes));
	return node;
}

/** Builds a model from a validated document. */
export function buildModel(doc: UIDocument): Model {
	const nodes = new Map<string, ModelNode>();
	const root = toNode(doc.root, null, nodes);
	return { id: doc.id, revision: doc.revision, title: doc.title, root, nodes };
}

export function toWire(n: ModelNode): UINode {
	const out: UINode = { id: n.id, type: n.type, ...n.props };
	if (n.children.length) out.children = n.children.map(toWire);
	return out;
}

export function toDocument(m: Model, state: JsonObject): UIDocument {
	const doc: UIDocument = { version: 1, id: m.id, revision: m.revision, state, root: toWire(m.root) };
	if (m.title !== undefined) doc.title = m.title;
	return doc;
}

function cloneModel(m: Model): Model {
	const nodes = new Map<string, ModelNode>();
	const copy = (n: ModelNode, parent: ModelNode | null): ModelNode => {
		const c: ModelNode = { id: n.id, type: n.type, props: { ...n.props }, children: [], parent };
		nodes.set(c.id, c);
		c.children = n.children.map((ch) => copy(ch, c));
		return c;
	};
	return { ...m, root: copy(m.root, null), nodes };
}

function depthOf(n: ModelNode): number {
	let d = 1;
	for (let p = n.parent; p; p = p.parent) d++;
	return d;
}

function forget(n: ModelNode, nodes: Map<string, ModelNode>): void {
	nodes.delete(n.id);
	n.children.forEach((c) => forget(c, nodes));
}

function detach(n: ModelNode): number {
	const siblings = n.parent!.children;
	const i = siblings.indexOf(n);
	siblings.splice(i, 1);
	return i;
}

/** Validates every operation against a working copy; on any error nothing changes.
 * Lenient (`opts.warnings`): repairs are made on a copy of the patch, never on `input`. */
export function patchModel(model: Model, state: JsonObject, input: Patch, opts: ValidateOptions): PatchResult {
	const patch: Patch = opts.warnings ? JSON.parse(JSON.stringify(input)) : input;
	if (patch.document !== model.id) {
		return { ok: false, errors: [`patch is for document "${patch.document}" but the current document is "${model.id}"`] };
	}
	if (patch.baseRevision !== model.revision) {
		return {
			ok: false,
			errors: [`stale patch: baseRevision ${patch.baseRevision} does not match the current revision ${model.revision}; patch from revision ${model.revision} or send the full document`],
		};
	}
	const work = cloneModel(model);
	const ws = new Store(state, () => {});
	const changes: Change[] = [];
	const errs: string[] = [];
	const get = (id: string, loc: string) => work.nodes.get(id) ?? (errs.push(`${loc}: no node with id "${id}"`), undefined);
	const container = (id: string, loc: string) => {
		const p = get(id, loc);
		if (p && opts.lookup(p.type)?.children === 'none') return errs.push(`${loc}: "${p.type}" (id "${id}") takes no children`), undefined;
		return p;
	};
	const tree = (value: unknown, loc: string, depth: number) => {
		const local = new Set<string>();
		const ids = { has: (id: string) => local.has(id) || work.nodes.has(id), add: (id: string) => local.add(id) };
		return validateTree(value, opts, loc, { depth, count: work.nodes.size, ids }, errs);
	};

	for (let i = 0; i < patch.operations.length && !errs.length; i++) {
		const op = patch.operations[i];
		const loc = `operations[${i}] (${op.op})`;
		switch (op.op) {
			case 'setState':
				if (!ws.set(op.path, op.value)) errs.push(`${loc}: cannot set "${op.path}": a parent value is not an object, or the array index is out of range`);
				else changes.push({ kind: 'state', path: op.path, value: op.value });
				break;
			case 'setProps': {
				const n = get(op.id, loc);
				if (!n) break;
				validateProps(n.type, op.props, opts, `${loc} (id "${n.id}")`, errs, true, n.id);
				if (errs.length) break;
				if (!Object.keys(op.props).length) break; // every prop was ignored (warned)
				for (const [k, v] of Object.entries(op.props)) {
					if (v === null) delete n.props[k];
					else n.props[k] = v;
				}
				changes.push({ kind: 'props', id: n.id, keys: Object.keys(op.props) });
				break;
			}
			case 'insert': {
				const parent = container(op.parent, loc);
				const wire = parent && tree(op.node, `${loc}.node`, depthOf(parent) + 1);
				if (!parent || !wire) break;
				const n = toNode(wire, parent, work.nodes);
				parent.children.splice(Math.min(op.index ?? Infinity, parent.children.length), 0, n);
				changes.push({ kind: 'insert', id: n.id, parent: parent.id });
				break;
			}
			case 'remove': {
				const n = get(op.id, loc);
				if (!n) break;
				if (!n.parent) {
					errs.push(`${loc}: the root cannot be removed (replace it or send a new document)`);
					break;
				}
				detach(n);
				forget(n, work.nodes);
				changes.push({ kind: 'remove', id: n.id });
				break;
			}
			case 'replace': {
				const old = get(op.id, loc);
				if (!old) break;
				forget(old, work.nodes); // the new subtree may reuse the old ids
				const wire = tree(op.node, `${loc}.node`, depthOf(old));
				if (!wire) break;
				const n = toNode(wire, old.parent, work.nodes);
				if (old.parent) old.parent.children[old.parent.children.indexOf(old)] = n;
				else work.root = n;
				changes.push({ kind: 'replace', id: old.id, node: n.id });
				break;
			}
			case 'move': {
				const n = get(op.id, loc);
				const parent = container(op.parent, loc);
				if (!n || !parent) break;
				for (let p: ModelNode | null = parent; p; p = p.parent) {
					if (p === n) {
						errs.push(`${loc}: cannot move "${n.id}" into itself or its descendant "${parent.id}"`);
						break;
					}
				}
				if (errs.length) break;
				if (!n.parent) {
					errs.push(`${loc}: the root cannot be moved`);
					break;
				}
				const height = subtreeHeight(n);
				if (depthOf(parent) + height > LIMITS.depth) {
					errs.push(`${loc}: the move would make the tree deeper than ${LIMITS.depth} levels`);
					break;
				}
				detach(n);
				parent.children.splice(Math.min(op.index ?? Infinity, parent.children.length), 0, n);
				n.parent = parent;
				changes.push({ kind: 'move', id: n.id, parent: parent.id });
				break;
			}
		}
	}
	if (errs.length) return { ok: false, errors: errs };
	work.revision = patch.revision ?? patch.baseRevision + 1;
	return { ok: true, model: work, changes };
}

function subtreeHeight(n: ModelNode): number {
	return 1 + n.children.reduce((h, c) => Math.max(h, subtreeHeight(c)), 0);
}
