// The runtime facade without a DOM: event delivery, the status → busy mapping
// and runtime-owned `$` state. (Rendering is covered by tests/browser.ts.)
import { describe, expect, test } from 'bun:test';
import type { UIEvent } from '../src/core/protocol.ts';
import { createRuntime, foreignDocument, runtimeGuide, waitingFor } from '../src/core/runtime.ts';
import type { Transport } from '../src/core/transport.ts';

const tick = () => new Promise((r) => setTimeout(r, 0));

function tracker() {
	const shown: boolean[] = [];
	const w = waitingFor((busy) => shown.push(busy));
	return { w, busy: () => shown.at(-1) ?? false };
}

describe('waitingFor', () => {
	test('an accepted event waits until the agent turn has ended', async () => {
		const { w, busy } = tracker();
		w.status('ready');
		let done = false;
		expect(w.send(() => (w.status('busy'), true))).toBe(true); // the transport starts the turn synchronously
		void w.idle().then(() => (done = true));
		expect(busy()).toBe(true);
		w.status('ready');
		await tick();
		expect(busy()).toBe(false);
		expect(done).toBe(true);
	});

	test('a turn that ends with queued events goes ready → busy: still waiting', async () => {
		const { w, busy } = tracker();
		w.status('busy');
		w.send(() => true); // queued behind the running turn
		let done = false;
		void w.idle().then(() => (done = true));
		w.status('ready');
		w.status('busy'); // the transport started the queued turn at once
		await tick();
		expect(busy()).toBe(true);
		expect(done).toBe(false);
		w.status('ready');
		await tick();
		expect(done).toBe(true);
	});

	test('a refused event changes nothing and is not awaited', async () => {
		const { w, busy } = tracker();
		w.status('unpaired');
		expect(w.send(() => false)).toBe(false);
		expect(busy()).toBe(false);
		await w.idle(); // resolves at once
	});

	test('queued while starting stays pending; unpaired and closed end every wait', async () => {
		for (const end of ['unpaired', 'closed'] as const) {
			const { w, busy } = tracker();
			w.status('starting');
			w.send(() => true);
			w.status('connecting');
			expect(busy()).toBe(true);
			w.status(end);
			expect(busy()).toBe(false);
		}
	});

	test('offline: pending only while events are still queued', () => {
		const queued = tracker();
		queued.w.status('connecting');
		queued.w.send(() => true);
		queued.w.status('offline');
		expect(queued.busy()).toBe(true);

		const lost = tracker();
		lost.w.status('ready');
		lost.w.send(() => (lost.w.status('busy'), true));
		lost.w.status('offline'); // the turn went with the connection, nothing queued
		expect(lost.busy()).toBe(false);
	});
});

function runtime(transport?: Transport) {
	const errors: string[] = [];
	const rt = createRuntime({ mount: {} as HTMLElement, transport, onError: (m) => errors.push(m) });
	return { rt, errors };
}

describe('createRuntime', () => {
	test('send reports whether the transport took the event', () => {
		const sent: UIEvent[] = [];
		let accept = true;
		const { rt } = runtime({ start() {}, stop() {}, cancel() {}, send: (e) => (sent.push(e), accept) });
		expect(rt.send('$message', { text: 'hi' })).toBe(true);
		accept = false;
		expect(rt.send('check_answer')).toBe(false);
		expect(sent.map((e) => e.name)).toEqual(['$message', 'check_answer']);
		expect(sent[0]).toEqual({ type: 'event', name: '$message', document: null, revision: 0, state: {}, payload: { text: 'hi' } });
	});

	test('runtime state is published under $, readable, and never in snapshots or events', () => {
		const sent: UIEvent[] = [];
		const { rt } = runtime({ start() {}, stop() {}, cancel() {}, send: (e) => (sent.push(e), true) });
		rt.setRuntimeState('account', { signedIn: true, address: '0xabc' });
		expect(rt.host.snapshot().state).toEqual({});
		rt.send('go');
		expect(sent[0].state).toEqual({});
		expect(() => rt.setRuntimeState('busy', true)).toThrow();
		expect(() => rt.setRuntimeState('a.b', 1)).toThrow();
		expect(() => rt.setRuntimeState('__proto__', 1)).toThrow();
		expect(() => rt.setRuntimeState('x', { y: Number.NaN })).toThrow();
	});

	test('agent patches and capability results cannot write $ keys', () => {
		const { rt } = runtime();
		const doc = { version: 1, id: 'd', revision: 1, root: { id: 'root', type: 'column' } };
		rt.host.applyDocument(doc); // rendering fails without a DOM; the model is still set
		const r = rt.host.applyPatch({ type: 'patch', document: 'd', baseRevision: 1, operations: [{ op: 'setState', path: '$account', value: { signedIn: true } }] });
		expect(r.ok).toBe(false);
		expect(r.errors?.[0]).toContain('read-only');
		const bad = rt.host.applyDocument({ ...doc, state: { $account: {} } });
		expect(bad.ok).toBe(false);
	});

	test('a capability\'s document for another block is rejected (the conversation keeps blocks by id)', () => {
		expect(foreignDocument('d', { version: 1, id: 'd', revision: 2, root: { id: 'r', type: 'column' } })).toBeNull();
		expect(foreignDocument('d', { version: 1, id: 'e', revision: 2, root: { id: 'r', type: 'column' } })).toBe(
			'document returned by a capability was rejected: its id "e" is not this block\'s "d" (a capability can only replace the block it was called from)',
		);
		expect(foreignDocument('d', { version: 1, revision: 2 })).toContain('its id undefined');
		// No block yet, or not a document at all (validation says why): not this check's.
		expect(foreignDocument(undefined, { id: 'e' })).toBeNull();
		expect(foreignDocument('d', 'nonsense')).toBeNull();
	});

	test('snapshot(id): the document when the id matches, null otherwise; documents lists it', () => {
		const { rt } = runtime();
		expect(rt.host.snapshot()).toEqual({ document: null, revision: 0, state: {}, documents: [] });
		rt.host.applyDocument({ version: 1, id: 'd', revision: 3, title: 'T', state: { a: 1 }, root: { id: 'root', type: 'column' } });
		expect(rt.host.snapshot('d')).toMatchObject({ revision: 3, state: { a: 1 }, documents: [{ id: 'd', title: 'T', revision: 3 }] });
		expect(rt.host.snapshot().revision).toBe(3);
		expect(rt.host.snapshot('other')).toEqual({ document: null, revision: 0, state: null, documents: [{ id: 'd', title: 'T', revision: 3 }] });
	});

	test('send() never calls onDispatch (only dispatch actions do: tests/browser-core.ts)', () => {
		const seen: unknown[] = [];
		const rt = createRuntime({ mount: {} as HTMLElement, transport: { start() {}, stop() {}, cancel() {}, send: () => true }, onDispatch: (e) => void seen.push(e) });
		rt.send('$message', { text: 'hi' });
		expect(seen).toEqual([]);
	});

	test('the guide documents the dispatch label', () => {
		expect(createRuntime({ mount: {} as HTMLElement }).host.guide()).toContain('"label"?:E');
	});

	test('the guide: speak and copy, local first, events answered in their block', () => {
		const guide = runtimeGuide();
		expect(guide).toContain('{"type":"speak","text":E,"lang"?:"de-DE"}');
		expect(guide).toContain('{"type":"copy","text":E}');
		expect(guide).toContain('never dispatch');
		expect(guide).toContain('Answer by patching that block');
	});

	test('widgets off: a document with a widget or model applies with a warning; the guide does not offer them', () => {
		const rt = createRuntime({ mount: {} as HTMLElement, widgets: false, onError() {} });
		const doc = { version: 1, id: 'd', revision: 1, root: { id: 'root', type: 'column', children: [{ id: 'w', type: 'widget', html: '<p>hi</p>' }] } };
		const r = rt.host.applyDocument(doc);
		expect(r.ok).toBe(true);
		expect(r.warnings?.join()).toContain('"w": sandboxed widgets are turned off');
		// A patch: only what it adds.
		const p = rt.host.applyPatch({ type: 'patch', document: 'd', baseRevision: 1, operations: [{ op: 'insert', parent: 'root', node: { id: 'm', type: 'model', data: 'AA==' } }] });
		expect(p.warnings?.join()).toContain('"m": sandboxed widgets are turned off');
		expect(p.warnings?.join()).not.toContain('"w"');
		// On: no warning.
		expect(createRuntime({ mount: {} as HTMLElement, onError() {} }).host.applyDocument(doc).warnings).toBeUndefined();
		expect(runtimeGuide({}, { widgets: false })).not.toMatch(/\bwidget \(|\bmodel \(/);
		expect(runtimeGuide()).toMatch(/\bwidget \(/);
	});

	test('the guide lists the capabilities; it describes $account only when the app has accounts', () => {
		const rt = createRuntime({
			mount: {} as HTMLElement,
			capabilities: { save_score: { handler: async () => ({}), description: 'Saves {score}' } },
		});
		const guide = rt.host.guide();
		expect(guide).not.toContain('$account');
		expect(guide).toContain('save_score — Saves {score}');
		const withAccounts = createRuntime({ mount: {} as HTMLElement, capabilities: { 'account.plans': { handler: async () => ({}) } } });
		expect(withAccounts.host.guide()).toContain('$account (this app has accounts)');
	});
});
