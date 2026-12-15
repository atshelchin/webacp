// The multi-document manager without a DOM (rendering is covered in the browser):
// routing by document id, limits, restore, and pending state per surface.
import { describe, expect, test } from 'bun:test';
import type { UIEvent } from '../src/core/protocol.ts';
import { type SurfacesOptions, createSurfaces } from '../src/core/surfaces.ts';
import type { Transport } from '../src/core/transport.ts';

const doc = (id: string, extra: object = {}) => ({
	version: 1,
	id,
	revision: 1,
	title: `Title ${id}`,
	state: { n: 0 },
	root: { id: 'root', type: 'column', children: [{ id: 'go', type: 'button', text: { bind: '$busy' }, action: { type: 'dispatch', name: 'go', label: 'Pressed go' } }] },
	...extra,
});
const patch = (document: string, baseRevision = 1) => ({ type: 'patch', document, baseRevision, operations: [{ op: 'setState', path: 'n', value: 5 }] });

function setup(extra: Partial<SurfacesOptions> = {}) {
	const mounted: string[] = [];
	const unmounted: string[] = [];
	const errors: string[] = [];
	const sent: UIEvent[] = [];
	let accept = true;
	const transport: Transport = { start() {}, stop() {}, cancel() {}, send: (e) => (sent.push(e), accept) };
	const surfaces = createSurfaces({
		mount: (id) => (mounted.push(id), { replaceChildren() {} } as unknown as HTMLElement), // no DOM: rendering fails, the model is still kept
		unmount: (id) => void unmounted.push(id),
		transport,
		onError: (m) => void (/render/.test(m) || errors.push(m)), // no DOM here
		...extra,
	});
	return { surfaces, host: surfaces.host, mounted, unmounted, errors, sent, refuse: () => (accept = false) };
}

describe('createSurfaces', () => {
	test('a new id creates a surface; a known id replaces it in place', () => {
		const t = setup();
		expect(t.host.applyDocument(doc('a'))).toEqual({ ok: true, document: 'a', revision: 1 });
		expect(t.host.applyDocument(doc('b'))).toMatchObject({ ok: true, document: 'b' });
		expect(t.host.applyDocument(doc('a', { revision: 7, state: { n: 3 } }))).toEqual({ ok: true, document: 'a', revision: 7 });
		expect(t.mounted).toEqual(['a', 'b']);
		expect(t.unmounted).toEqual([]);
		expect(t.surfaces.ids()).toEqual(['a', 'b']);
		expect(t.surfaces.snapshotOf('a')).toMatchObject({ revision: 7, state: { n: 3 } });
		expect(t.surfaces.snapshotOf('nope')).toBeNull();
	});

	test('an invalid new document creates nothing', () => {
		const t = setup();
		const r = t.host.applyDocument({ version: 1, id: 'x', revision: 1, root: { id: 'r', type: 'button' } });
		expect(r.ok).toBe(false);
		expect(t.mounted).toEqual([]);
		expect(t.host.applyDocument({ root: {} }).ok).toBe(false);
	});

	test('patches are routed by patch.document; an unknown document lists the known ids', () => {
		const t = setup();
		t.host.applyDocument(doc('a'));
		t.host.applyDocument(doc('b'));
		expect(t.host.applyPatch(patch('b'))).toEqual({ ok: true, document: 'b', revision: 2 });
		expect(t.surfaces.snapshotOf('b')).toMatchObject({ revision: 2, state: { n: 5 } });
		expect(t.surfaces.snapshotOf('a')).toMatchObject({ revision: 1, state: { n: 0 } });
		const r = t.host.applyPatch(patch('c'));
		expect(r.ok).toBe(false);
		expect(r.errors).toEqual(['unknown document "c"; the documents in this conversation are: "a", "b"']);
		expect(t.host.applyPatch({ document: 'a' }).ok).toBe(false); // invalid patch: the validator's errors
	});

	test('snapshot: with an id that document; without, the list plus the most recently used', () => {
		const t = setup();
		expect(t.host.snapshot()).toEqual({ document: null, revision: 0, state: {}, documents: [] });
		t.host.applyDocument(doc('a'));
		t.host.applyDocument(doc('b'));
		t.host.applyPatch(patch('a'));
		const all = t.host.snapshot();
		expect(all.documents).toEqual([
			{ id: 'a', title: 'Title a', revision: 2 },
			{ id: 'b', title: 'Title b', revision: 1 },
		]);
		expect((all.document as { id: string }).id).toBe('a');
		expect(all.state).toEqual({ n: 5 });
		const b = t.host.snapshot('b');
		expect([(b.document as { id: string }).id, b.revision, b.state]).toEqual(['b', 1, { n: 0 }]);
		expect(t.host.snapshot('zzz')).toMatchObject({ document: null, revision: 0, state: null });
	});

	test('send: from a document carries its id and state; without one, no document', () => {
		const t = setup();
		t.host.applyDocument(doc('a'));
		expect(t.surfaces.send('$message', { text: 'hi' }, 'a')).toBe(true);
		expect(t.surfaces.send('$message', { text: 'free' })).toBe(true);
		expect(t.sent[0]).toMatchObject({ name: '$message', document: 'a', revision: 1, state: { n: 0 } });
		expect(t.sent[1]).toEqual({ type: 'event', name: '$message', document: null, revision: 0, payload: { text: 'free' } });
		expect(t.surfaces.send('x', undefined, 'nope')).toBe(false);
		expect(t.surfaces.send('Bad Name')).toBe(false);
		expect(t.errors).toEqual(['unknown document "nope"', 'invalid event name "Bad Name"']);
	});

	test('a dispatch in one surface does not mark another as pending (the DOM side: tests/browser-core.ts)', () => {
		const t = setup({ maxSurfaces: 2 });
		t.host.applyDocument(doc('a'));
		t.host.applyDocument(doc('b'));
		t.surfaces.setStatus('ready');
		t.surfaces.send('go', undefined, 'a'); // a is now the most recently used, but waiting
		t.surfaces.setStatus('busy');
		t.host.applyPatch(patch('b')); // b is more recent than a, and idle
		// Only an idle surface may be evicted: b goes although a is older.
		expect(t.host.applyDocument(doc('c')).ok).toBe(true);
		expect(t.surfaces.ids()).toEqual(['a', 'c']);
		// The turn ends: a is idle again and, being the least recently used, evictable.
		t.surfaces.setStatus('ready');
		expect(t.host.applyDocument(doc('d')).ok).toBe(true);
		expect(t.surfaces.ids()).toEqual(['c', 'd']);
	});

	test('setRuntimeState reaches current and future surfaces and is validated', () => {
		const t = setup();
		t.host.applyDocument(doc('a'));
		t.surfaces.setRuntimeState('account', { signedIn: true });
		t.host.applyDocument(doc('b'));
		expect(() => t.surfaces.setRuntimeState('busy', true)).toThrow();
		expect(() => t.surfaces.setRuntimeState('x', { y: Number.NaN })).toThrow();
		// $ keys never appear in snapshots
		expect(t.surfaces.snapshotOf('b')?.state).toEqual({ n: 0 });
	});

	test('limit: the least recently used idle surface is evicted; all waiting → refused', () => {
		const t = setup({ maxSurfaces: 2 });
		t.host.applyDocument(doc('a'));
		t.host.applyDocument(doc('b'));
		t.host.applyPatch(patch('a')); // a is now more recent than b
		expect(t.host.applyDocument(doc('c')).ok).toBe(true);
		expect(t.surfaces.ids()).toEqual(['a', 'c']);
		expect(t.unmounted).toEqual(['b']);

		t.surfaces.setStatus('ready');
		t.surfaces.send('go', undefined, 'a');
		t.surfaces.send('go', undefined, 'c');
		const r = t.host.applyDocument(doc('d'));
		expect(r.ok).toBe(false);
		expect(r.errors?.[0]).toContain('already has 2 live documents');
		expect(t.mounted).toEqual(['a', 'b', 'c']);
	});

	test('restore re-creates valid documents and reports the invalid ones', () => {
		const t = setup();
		t.surfaces.restore([doc('a'), { version: 1, id: 'bad', revision: 1, root: { id: 'r', type: 'nope', children: 'x' } }, 42, doc('b')]);
		expect(t.surfaces.ids()).toEqual(['a', 'b']);
		expect(t.errors.length).toBe(2);
		expect(t.errors[0]).toStartWith('saved document "bad" was skipped: ');
		expect(t.errors[1]).toStartWith('saved document #3 was skipped: ');
	});

	test('remove, clear and destroy unmount; destroyed surfaces refuse input', () => {
		const t = setup();
		t.host.applyDocument(doc('a'));
		t.host.applyDocument(doc('b'));
		t.host.applyDocument(doc('c'));
		t.surfaces.remove('b');
		expect(t.surfaces.ids()).toEqual(['a', 'c']);
		t.surfaces.clear();
		expect(t.surfaces.ids()).toEqual([]);
		expect(t.unmounted).toEqual(['b', 'a', 'c']);
		t.host.applyDocument(doc('d'));
		t.surfaces.destroy();
		expect(t.unmounted.at(-1)).toBe('d');
		expect(t.host.applyDocument(doc('e')).ok).toBe(false);
		expect(t.surfaces.send('$message', { text: 'x' })).toBe(false);
	});

	test('onChange is per document', async () => {
		const changed: string[] = [];
		const t = setup({ onChange: (id) => void changed.push(id) });
		t.host.applyDocument(doc('a'));
		t.host.applyDocument(doc('b'));
		t.host.applyPatch(patch('b'));
		await new Promise((r) => setTimeout(r, 300));
		expect(changed.sort()).toEqual(['a', 'b']);
	});
});
