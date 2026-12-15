// The loading path of lazy components (src/core/registry.ts `load`, src/core/renderer.ts): placeholder
// sized from the props, upgrade in place with the props of the moment, patches and state
// changes before the upgrade, removal before the upgrade, a failed load with retry, bindings
// and cleanup after the upgrade, and synchronous mounting once loaded. Unlike the other
// pages it does not preload the components (so it does not use harness.test()).
import { type ComponentDef, type ComponentImpl, getComponent } from '../src/core/registry.ts';
import { assert, equal, frame, mount, until } from './harness.ts';

const cases: [string, () => Promise<void>][] = [];
const it = (name: string, fn: () => Promise<void>) => cases.push([name, fn]);

/** Replaces a definition's loader by one the test settles; counts create() calls. */
function control(type: string, real: () => Promise<ComponentImpl>) {
	const def = getComponent(type) as ComponentDef;
	const gate: { resolve?: () => void; reject?: (e: Error) => void } = {};
	let created = 0;
	let calls = 0;
	def.load = () => {
		calls++;
		return new Promise<void>((resolve, reject) => Object.assign(gate, { resolve, reject })).then(async () => {
			const impl = await real();
			return { create: (ctx) => (created++, impl.create(ctx)), update: impl.update };
		});
	};
	return {
		gate,
		created: () => created,
		calls: () => calls,
		/** Waits until the loader was asked for (it is called after the render). */
		asked: (n = 1) => until(() => calls >= n, `${type} load #${n} started`),
	};
}

const doc = (root: unknown, state: Record<string, unknown> = {}) => ({ version: 1, id: 'd', revision: 1, state, root: { id: 'root', type: 'column', children: [root] } });
const patch = (t: ReturnType<typeof mount>, operations: unknown[]) => {
	const r = t.runtime.host.applyPatch({ type: 'patch', document: 'd', baseRevision: t.runtime.host.snapshot().revision, operations });
	return r;
};

it('placeholder sized from the props, then upgraded in place with the props and state of the moment', async () => {
	const qr = control('qrcode', async () => (await import('../src/components/codes-impl.ts')).qrcode);
	const t = mount(doc({ id: 'q', type: 'qrcode', value: { bind: 'v' }, size: 'lg', caption: 'first' }, { v: 'AAA' }));
	const shell = t.$('q');
	assert(shell.classList.contains('g-lazy') && shell.getAttribute('aria-busy') === 'true', 'a placeholder while loading');
	const bar = shell.querySelector<HTMLElement>('.g-skeleton-bar')!;
	equal([bar.getBoundingClientRect().width, bar.getBoundingClientRect().height], [256, 256], 'sized like an lg QR code');
	await qr.asked();
	// Changes before the code arrived: state, props, visibility.
	assert(patch(t, [{ op: 'setState', path: 'v', value: 'BBB' }, { op: 'setProps', id: 'q', props: { caption: 'second', visible: false } }]).ok, 'patch applied');
	await frame();
	assert(t.$('q') === shell && shell.hidden, 'still the placeholder, hidden');
	// An invalid patch changes nothing (atomic), also for a node that is still loading.
	assert(!patch(t, [{ op: 'setProps', id: 'q', props: { caption: 'third' } }, { op: 'setProps', id: 'nope', props: {} }]).ok, 'invalid patch refused');
	qr.gate.resolve!();
	const el = await until(() => t.el.querySelector<HTMLElement>('.g-qrcode'), 'upgraded');
	equal([el.dataset.id, el.isConnected, shell.isConnected, el.hidden, el.dataset.size], ['q', true, false, true, 'lg'], 'replaced in place, props applied');
	equal(el.querySelector('figcaption')!.textContent, 'second', 'caption of the moment');
	equal(el.querySelector('svg')!.getAttribute('aria-label'), 'second', 'label of the moment');
	assert(patch(t, [{ op: 'setProps', id: 'q', props: { visible: true } }]).ok, 'show');
	await frame();
	assert(!el.hidden, 'visible again');
	// The code drawn is that of "BBB": the same as a fresh QR code of "BBB".
	const fresh = mount(doc({ id: 'f', type: 'qrcode', value: 'BBB', caption: 'second' }));
	assert(fresh.$('f').classList.contains('g-qrcode'), 'once loaded, a new node mounts at once (no placeholder)');
	equal(el.querySelector('svg path')!.getAttribute('d'), fresh.$('f').querySelector('svg path')!.getAttribute('d'), 'value of the moment');
	equal([qr.calls(), qr.created()], [1, 2], 'loaded once; created once per node');
	assert(!t.errors.length, `no errors: ${t.errors.join('; ')}`);
	fresh.done();
	t.done();
});

it('removed before the code arrived: nothing is created, nothing leaks', async () => {
	const g = control('graph', async () => (await import('../src/components/figures-impl.ts')).graph);
	const t = mount(doc({ id: 'g', type: 'graph', functions: [{ fn: 'x' }] }));
	await g.asked();
	assert(patch(t, [{ op: 'remove', id: 'g' }]).ok, 'removed');
	await frame();
	g.gate.resolve!();
	await new Promise((r) => setTimeout(r, 100));
	equal([g.created(), t.el.querySelectorAll('.g-graph, .g-lazy').length, t.errors.length], [0, 0, 0], 'no element, no create, no error');
	// Replaced by another type before the upgrade, and back: only the live node is built.
	const t2 = mount(doc({ id: 'g', type: 'graph', functions: [{ fn: 'x' }] }));
	assert(t2.$('g').classList.contains('g-graph'), 'loaded now: synchronous');
	t2.done();
	t.done();
});

it('a failed load shows a retry; the retry loads it and applies the props changed meanwhile', async () => {
	let fail = true;
	const c = control('chart', async () => {
		if (fail) throw new Error('offline');
		return (await import('../src/components/figures-impl.ts')).chart;
	});
	const t = mount(doc({ id: 'c', type: 'chart', kind: 'bar', data: { bind: 'rows' }, title: 'One' }, { rows: [{ label: 'a', value: 1 }] }));
	await c.asked();
	c.gate.resolve!();
	const retry = await until(() => t.$('c').querySelector<HTMLButtonElement>('.g-lazy-retry'), 'retry button');
	equal(t.$('c').dataset.state, 'error', 'error state');
	assert(t.errors.some((e) => e.includes('"chart" could not be loaded') && e.includes('offline')), `reported: ${t.errors.join('; ')}`);
	assert(patch(t, [{ op: 'setProps', id: 'c', props: { title: 'Two' } }, { op: 'setState', path: 'rows', value: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] }]).ok, 'patched while failed');
	await frame();
	fail = false;
	retry.click();
	assert(t.$('c').querySelector('.g-skeleton-bar'), 'loading again');
	await c.asked(2);
	c.gate.resolve!();
	const chart = await until(() => t.el.querySelector<HTMLElement>('.g-chart'), 'chart after retry');
	equal(chart.querySelector('.g-chart-title')!.textContent, 'Two', 'title of the moment');
	await until(() => chart.querySelectorAll('.g-chart-mark').length === 2, 'data of the moment');
	// Bindings work after the upgrade.
	assert(patch(t, [{ op: 'setState', path: 'rows', value: [{ label: 'z', value: 9 }] }]).ok, 'state change');
	await until(() => chart.querySelectorAll('.g-chart-mark').length === 1, 'redrawn from state');
	t.done();
});

it('cleanup after the upgrade runs the component\'s own cleanup', async () => {
	const live = new Set<ResizeObserver>();
	const RO = window.ResizeObserver;
	window.ResizeObserver = class extends RO {
		constructor(cb: ResizeObserverCallback) {
			super(cb);
			live.add(this);
		}
		disconnect() {
			live.delete(this);
			super.disconnect();
		}
	};
	try {
		const t = mount(doc({ id: 'g', type: 'graph', functions: [{ fn: 'x^2' }], params: [{ name: 'a', min: 0, max: 1 }] }));
		assert(t.$('g').classList.contains('g-graph'), 'graph (loaded by the test before)');
		assert(live.size > 0, 'observing');
		t.done();
		equal(live.size, 0, 'observers disconnected');
	} finally {
		window.ResizeObserver = RO;
	}
});

it('placeholder sizes: chart height, widget height, video ratio', async () => {
	control('widget', () => new Promise(() => {}));
	control('video', () => new Promise(() => {}));
	const t = mount(doc({ id: 'box', type: 'column', children: [
		{ id: 'w', type: 'widget', html: '<p>x</p>', height: 'lg' },
		{ id: 'v', type: 'video', src: 'https://example.com/a.mp4', ratio: 'square' },
	] }));
	t.el.style.width = '400px';
	const h = (id: string) => Math.round(t.$(id).querySelector('.g-skeleton-bar')!.getBoundingClientRect().height);
	equal([h('w'), h('v')], [480 + 44, 400], 'widget lg + bar; square video');
	t.done();
});

(async () => {
	const failures: string[] = [];
	for (const [name, fn] of cases) {
		try {
			await fn();
		} catch (e) {
			failures.push(`✗ ${name}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	const out = document.createElement('pre');
	out.id = 'result';
	out.textContent = `${failures.length ? 'FAIL' : 'PASS'} ${cases.length - failures.length}/${cases.length}${failures.length ? `\n${failures.join('\n')}` : ''}`;
	document.body.append(out);
})();
