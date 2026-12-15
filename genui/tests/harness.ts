// A tiny harness for real-browser test pages (tests/browser-<area>.html + .ts, run by
// `bun run test:browser [area…]`). Register tests at module top level; they run in
// order once the module has finished evaluating, and the page then shows
// <pre id="result">PASS n/n</pre> (or FAIL k/n plus one "✗ name: error" line per failure).
import type { UIEvent } from '../src/core/protocol.ts';
import { preloadComponents } from '../src/core/registry.ts';
import { type Runtime, type RuntimeOptions, createRuntime } from '../src/core/runtime.ts';
import type { Transport } from '../src/core/transport.ts';

type Fn = () => void | Promise<void>;
const cases: [string, Fn][] = [];
let scheduled = false;

/** Registers a test; async functions are awaited. */
export function test(name: string, fn: Fn): void {
	cases.push([name, fn]);
	if (!scheduled) (scheduled = true), setTimeout(run, 0);
}

export function assert(condition: unknown, message = 'assertion failed'): asserts condition {
	if (!condition) throw new Error(message);
}

/** Deep equality by JSON. */
export function equal(actual: unknown, expected: unknown, what = 'value'): void {
	const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

/** Resolves when `fn()` is truthy (polled every 20 ms); rejects after `ms`. */
export async function until<T>(fn: () => T, what = 'condition', ms = 3000): Promise<T> {
	const end = performance.now() + ms;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** Waits for the runtime's batched DOM updates (a frame, or 100 ms in hidden tabs). */
export const frame = () => new Promise<void>((r) => setTimeout(r, 120));

export interface Mounted {
	/** The fresh container, attached to the page. */
	el: HTMLElement;
	runtime: Runtime;
	/** Events the runtime sent to the (fake) transport. */
	sent: UIEvent[];
	errors: string[];
	toasts: string[];
	/** The element of node `id`. */
	$<T extends HTMLElement = HTMLElement>(id: string): T;
	/** Destroys the runtime and removes the container. */
	done(): void;
}

/** A fresh container with its own runtime and a fake transport that records events;
 * with `doc`, that document is applied first (throws when it is invalid). */
export function mount(doc?: unknown, options: Partial<RuntimeOptions> = {}): Mounted {
	const el = document.createElement('div');
	document.body.append(el);
	const sent: UIEvent[] = [];
	const errors: string[] = [];
	const toasts: string[] = [];
	const transport: Transport = { start() {}, stop() {}, cancel() {}, send: (e) => (sent.push(e), true) };
	const runtime = createRuntime({ mount: el, transport, onError: (m) => void errors.push(m), onToast: (t) => void toasts.push(t), ...options });
	if (doc !== undefined) {
		const r = runtime.host.applyDocument(doc);
		if (!r.ok) throw new Error(`invalid document: ${r.errors?.join('; ')}`);
	}
	const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
		const found = el.querySelector<T>(`[data-id="${CSS.escape(id)}"]`);
		if (!found) throw new Error(`no node "${id}"`);
		return found;
	};
	return { el, runtime, sent, errors, toasts, $, done: () => (runtime.destroy(), el.remove()) };
}

/** Runs the registered tests (called automatically) and writes #result. */
async function run(): Promise<void> {
	const failures: string[] = [];
	// Lazy components (src/core/registry.ts) then mount synchronously, as the tests expect;
	// tests/browser-lazy.ts covers the loading path itself.
	await preloadComponents();
	for (let i = 0; i < cases.length; i++) {
		const [name, fn] = cases[i];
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
}
