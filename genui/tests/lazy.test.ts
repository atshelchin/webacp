// Lazy components and guide texts (src/core/registry.ts, src/core/guides.ts) without a browser: every
// lazy definition loads a DOM side, the media specs match media.ts, every guide topic loads.
// The loading path in the page (placeholder, upgrade, retry) is tests/browser-lazy.ts.
import { describe, expect, test } from 'bun:test';
import { media as mediaFull } from '../src/components/media.ts';
import { media as mediaSpec } from '../src/components/media-spec.ts';
import { getGuide, guideTopics } from '../src/core/guides.ts';
import { loadOnce } from '../src/load-once.ts';
import { BUSY_MS, lazy } from '../src/chat-ui/lazy.ts';
import { componentTypes, getComponent, implOf, loadImpl } from '../src/core/registry.ts';

const lazyTypes = componentTypes().filter((t) => getComponent(t)!.load);

test('loading starts during the tap, shares the attempt, and forgets only failures', async () => {
	let calls = 0;
	const load = loadOnce(async () => {
		if (!calls++) throw new Error('offline');
		return true;
	});
	const first = load();
	expect(calls).toBe(1);
	expect(load.started()).toBe(first);
	expect(load()).toBe(first);
	await expect(first).rejects.toThrow('offline');
	expect(load.now()).toBeNull();
	expect(load.started()).toBeUndefined();
	const retry = load();
	expect(await retry).toBe(true);
	expect(load.now()).toBe(true);
	expect(load()).toBe(retry);
});

describe('lazy components', () => {
	test('the heavy and rare components are lazy; everyday ones are not', () => {
		for (const t of ['graph', 'chart', 'qrcode', 'lumencode', 'widget', 'model', 'image', 'audio', 'video']) expect(lazyTypes).toContain(t);
		for (const t of ['column', 'text', 'markdown', 'button', 'input', 'table', 'icon', 'diagram']) expect(lazyTypes).not.toContain(t);
	});

	test('every lazy definition is a leaf with a placeholder size and loads create + update', async () => {
		for (const type of lazyTypes) {
			const def = getComponent(type)!;
			expect(def.children).toBe('none');
			expect(def.skeleton).toBeFunction();
			expect(def.create).toBeUndefined();
			const impl = await loadImpl(def);
			expect([typeof impl.create, typeof impl.update]).toEqual(['function', 'function']);
			expect(implOf(def)).toBe(impl);
			expect(await loadImpl(def)).toBe(impl); // loaded once
		}
	});

	test('a failed load is retried by the next call', async () => {
		let calls = 0;
		const ok = { create: () => ({}) as HTMLElement, update() {} };
		const def = { type: 'x', summary: '', children: 'none' as const, props: {}, load: () => (++calls === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(ok)) };
		await expect(loadImpl(def)).rejects.toThrow('offline');
		expect(implOf(def)).toBeUndefined();
		expect(await loadImpl(def)).toBe(ok);
		expect(calls).toBe(2);
	});

	test('media-spec.ts mirrors the specs in media.ts', () => {
		const view = (defs: typeof mediaFull) => defs.map(({ type, summary, children, props }) => ({ type, summary, children, props }));
		expect(view(mediaSpec)).toEqual(view(mediaFull));
	});
});

describe('guide topics', () => {
	test('every listed topic loads a text', async () => {
		const builtIn = ['component:<type>', 'components', 'icons', 'rich', 'figures', 'codes', 'widget', 'libs'];
		const topics = guideTopics().map((t) => t.topic);
		for (const topic of builtIn) expect(topics).toContain(topic);
		for (const topic of topics) {
			const text = await getGuide(topic.replace('<type>', 'chart'));
			expect(text?.length ?? 0).toBeGreaterThan(builtIn.includes(topic) ? 200 : 0); // other tests register short ones
		}
		expect(await getGuide('nope')).toBeUndefined();
	});
});

// The page's lazily loaded surfaces (src/chat-ui/lazy.ts): dialogs and secondary views.
describe('lazy surfaces', () => {
	const trigger = () => {
		const attrs = new Map<string, string>();
		return { attrs, setAttribute: (k: string, v: string) => void attrs.set(k, v), removeAttribute: (k: string) => void attrs.delete(k) } as unknown as HTMLElement & { attrs: Map<string, string> };
	};
	const ctx = (toasts: string[]) => ({ s: { lazyFailed: 'could not load' }, toast: (t: string) => void toasts.push(t) });
	const later = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));

	test('loaded: used at once, in the same task; loading: once, the trigger busy after 150 ms, a second open meanwhile ignored', async () => {
		let imports = 0;
		const l = lazy(() => (imports++, later(BUSY_MS + 100, { open: (n: number) => n })));
		const t = trigger();
		const used: number[] = [];
		l.open(ctx([]), t, (m) => used.push(m.open(1)));
		l.open(ctx([]), t, (m) => used.push(m.open(2))); // a double click
		await later(BUSY_MS + 30, null);
		expect(t.attrs.get('aria-busy')).toBe('true');
		await later(120, null);
		expect(used).toEqual([1]);
		expect(t.attrs.has('aria-busy')).toBe(false);
		l.open(ctx([]), t, (m) => used.push(m.open(3)));
		expect(used).toEqual([1, 3]); // synchronous now
		expect(imports).toBe(1);
	});

	test('an importer throwing before returning a promise releases the button for a retry', async () => {
		let calls = 0;
		const l = lazy(() => {
			if (!calls++) throw new Error('unavailable');
			return Promise.resolve('ready');
		});
		const messages: string[] = [];
		const button = trigger();
		l.open(ctx(messages), button, m => messages.push(m));
		await later(0, null);
		l.open(ctx(messages), button, m => messages.push(m));
		await later(0, null);
		expect(messages).toEqual(['could not load', 'ready']);
		expect(button.attrs.size).toBe(0);
	});

	test('quick: never busy; a failure says so once and the next use retries', async () => {
		let calls = 0;
		const l = lazy(() => (++calls === 1 ? Promise.reject(new Error('offline')) : later(10, { ok: true })));
		const toasts: string[] = [];
		const t = trigger();
		const used: boolean[] = [];
		l.open(ctx(toasts), t, (m) => used.push(m.ok));
		await later(20, null);
		expect([toasts, used, t.attrs.size]).toEqual([['could not load'], [], 0]);
		l.open(ctx(toasts), t, (m) => used.push(m.ok));
		await later(30, null);
		expect([toasts.length, used, calls, t.attrs.size]).toEqual([1, [true], 2, 0]);
		expect(l.now()).toEqual({ ok: true });
	});
});
