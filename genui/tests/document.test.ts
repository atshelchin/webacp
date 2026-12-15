import { describe, expect, test } from 'bun:test';
import { type Model, buildModel, patchModel, toDocument } from '../src/core/document.ts';
import { type Patch, type UIDocument, type ValidateOptions, validateDocument, validatePatch } from '../src/core/protocol.ts';
import { getComponent } from '../src/core/registry.ts';

const opts: ValidateOptions = { lookup: getComponent };

function model(): Model {
	const r = validateDocument(
		{
			version: 1,
			id: 'lesson',
			revision: 1,
			state: { answer: '', progress: 0.6 },
			root: {
				id: 'root',
				type: 'column',
				children: [
					{ id: 'heading', type: 'heading', text: 'English Practice' },
					{ id: 'question', type: 'text', text: 'Translate this sentence' },
					{ id: 'answer', type: 'input', bind: 'answer' },
					{ id: 'box', type: 'card', children: [{ id: 'inner', type: 'text', text: 'in' }] },
				],
			},
		},
		opts,
	);
	if (!r.ok) throw new Error(r.errors.join('\n'));
	return buildModel(r.value);
}

const patch = (operations: unknown[], extra: object = {}): Patch => {
	const r = validatePatch({ type: 'patch', document: 'lesson', baseRevision: 1, operations, ...extra });
	if (!r.ok) throw new Error(r.errors.join('\n'));
	return r.value;
};

const ids = (m: Model, id = 'root') => m.nodes.get(id)!.children.map((c) => c.id);

describe('model', () => {
	test('index and parent links', () => {
		const m = model();
		expect(m.nodes.size).toBe(6);
		expect(m.nodes.get('inner')!.parent!.id).toBe('box');
		expect(ids(m)).toEqual(['heading', 'question', 'answer', 'box']);
	});

	test('round-trips to the wire format', () => {
		const m = model();
		const doc = toDocument(m, { answer: 'x' }) as UIDocument;
		expect(doc.root.children![2]).toEqual({ id: 'answer', type: 'input', bind: 'answer' });
		expect(doc.state).toEqual({ answer: 'x' });
		expect(validateDocument(doc, opts).ok).toBe(true);
	});
});

describe('patches', () => {
	test('the draft example: setState + setProps', () => {
		const m = model();
		const r = patchModel(m, { progress: 0.6 }, patch([{ op: 'setState', path: 'progress', value: 0.7 }, { op: 'setProps', id: 'question', props: { text: 'Next question' } }], { revision: 2 }), opts);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.model.revision).toBe(2);
		expect(r.model.nodes.get('question')!.props.text).toBe('Next question');
		expect(r.changes).toEqual([
			{ kind: 'state', path: 'progress', value: 0.7 },
			{ kind: 'props', id: 'question', keys: ['text'] },
		]);
		// the original model is untouched
		expect(m.nodes.get('question')!.props.text).toBe('Translate this sentence');
		expect(m.revision).toBe(1);
	});

	test('setState may set null', () => {
		const r = patchModel(model(), { progress: 0.6 }, patch([{ op: 'setState', path: 'progress', value: null }]), opts);
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.changes).toEqual([{ kind: 'state', path: 'progress', value: null }]);
	});

	test('insert / move / remove / replace', () => {
		const r = patchModel(
			model(),
			{},
			patch([
				{ op: 'insert', parent: 'root', index: 1, node: { id: 'note', type: 'text', text: 'hi' } },
				{ op: 'insert', parent: 'box', node: { id: 'tail', type: 'text', text: 't' } },
				{ op: 'move', id: 'answer', parent: 'box', index: 0 },
				{ op: 'remove', id: 'heading' },
				{ op: 'replace', id: 'inner', node: { id: 'inner2', type: 'heading', text: 'new' } },
				{ op: 'setProps', id: 'question', props: { tone: 'muted', size: null } },
				{ op: 'insert', parent: 'root', index: 99, node: { id: 'end', type: 'text', text: 'e' } },
			]),
			opts,
		);
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(ids(r.model)).toEqual(['note', 'question', 'box', 'end']);
		expect(ids(r.model, 'box')).toEqual(['answer', 'inner2', 'tail']);
		expect(r.model.nodes.get('answer')!.parent!.id).toBe('box');
		expect(r.model.nodes.has('heading')).toBe(false);
		expect(r.model.nodes.has('inner')).toBe(false);
		expect(r.model.nodes.get('question')!.props).toEqual({ text: 'Translate this sentence', tone: 'muted' });
	});

	test('a failing op leaves everything untouched (atomic)', () => {
		const m = model();
		const r = patchModel(
			m,
			{},
			patch([
				{ op: 'setProps', id: 'question', props: { text: 'changed' } },
				{ op: 'remove', id: 'heading' },
				{ op: 'setProps', id: 'nope', props: { text: 'x' } },
			]),
			opts,
		);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.errors).toEqual(['operations[2] (setProps): no node with id "nope"']);
		expect(m.nodes.get('question')!.props.text).toBe('Translate this sentence');
		expect(m.nodes.has('heading')).toBe(true);
	});

	test('stale and foreign patches state the current revision', () => {
		const m = model();
		const stale = patchModel(m, {}, { ...patch([]), baseRevision: 3 }, opts);
		expect(stale.ok).toBe(false);
		if (!stale.ok) expect(stale.errors[0]).toContain('current revision 1');
		const foreign = patchModel(m, {}, { ...patch([]), document: 'other' }, opts);
		expect(foreign.ok).toBe(false);
		// out of order: revision 2 applied, then a patch based on 1 arrives
		const r = patchModel(m, {}, patch([]), opts);
		expect(r.ok && r.model.revision).toBe(2);
		if (r.ok) expect(patchModel(r.model, {}, patch([]), opts).ok).toBe(false);
	});

	test('contextual errors', () => {
		const m = model();
		const err = (ops: unknown[]) => {
			const r = patchModel(m, { n: 1 }, patch(ops), opts);
			return r.ok ? '' : r.errors[0];
		};
		expect(err([{ op: 'insert', parent: 'root', node: { id: 'question', type: 'text', text: 'dup' } }])).toContain('duplicate id "question"');
		expect(err([{ op: 'insert', parent: 'heading', node: { id: 'x', type: 'text', text: 'x' } }])).toContain('takes no children');
		expect(err([{ op: 'remove', id: 'root' }])).toContain('root cannot be removed');
		expect(err([{ op: 'move', id: 'box', parent: 'box' }])).toContain('into itself');
		expect(err([{ op: 'move', id: 'root', parent: 'box' }])).toContain('into itself');
		expect(err([{ op: 'setProps', id: 'question', props: { onclick: 'x' } }])).toContain('unknown prop "onclick"');
		expect(err([{ op: 'setProps', id: 'question', props: { id: 'x' } }])).toContain('cannot be changed');
		expect(err([{ op: 'setProps', id: 'heading', props: { text: null } }])).toContain('is required');
		expect(err([{ op: 'setState', path: 'n.x', value: 1 }])).toContain('cannot set "n.x"');
		expect(err([{ op: 'insert', parent: 'root', node: { id: 'x', type: 'button', text: 'x', action: { type: 'open', url: 'javascript:alert(1)' } } }])).toContain('url must be https');
	});

	test('replace may reuse ids from the replaced subtree; remove frees ids', () => {
		const m = model();
		const r = patchModel(
			m,
			{},
			patch([
				{ op: 'replace', id: 'box', node: { id: 'box', type: 'card', title: 'T', children: [{ id: 'inner', type: 'text', text: 'again' }] } },
				{ op: 'remove', id: 'heading' },
				{ op: 'insert', parent: 'root', index: 0, node: { id: 'heading', type: 'text', text: 'now text' } },
			]),
			opts,
		);
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.model.nodes.get('heading')!.type).toBe('text');
	});

	test('node and depth limits apply to the resulting tree', () => {
		const m = model();
		const deep = (n: number): any => (n === 0 ? { id: `d${n}`, type: 'text', text: 'x' } : { id: `d${n}`, type: 'column', children: [deep(n - 1)] });
		const r = patchModel(m, {}, patch([{ op: 'insert', parent: 'box', node: deep(30) }]), opts);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.errors[0]).toContain('deeper than 32');
		const many = Array.from({ length: 1995 }, (_, i) => ({ op: 'insert', parent: 'root', node: { id: `n${i}`, type: 'text', text: 'x' } }));
		const big = patchModel(m, {}, { ...patch([]), operations: many as any }, opts);
		expect(big.ok).toBe(false);
		if (!big.ok) expect(big.errors[0]).toContain('more than 2000 nodes');
	});
});
