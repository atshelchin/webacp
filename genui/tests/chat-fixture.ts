// One fixture per test file. Keep the cleanup queue local to that file, including
// any extra tabs a test opens. The browser examples use chat-kit without bun:test.
import { afterEach, expect } from 'bun:test';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { setup, until } from './chat-kit.ts';

export function chatFixture(waitFor: 'prepared' | 'online' = 'prepared') {
	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	async function ready(options: Parameters<typeof setup>[0] = {}) {
		const t = await setup(options);
		stops.push(() => t.hub.stop());
		await t.hub.start();
		const c = t.hub.current.peek() as ConversationImpl;
		if (waitFor === 'online') await until(() => c.status.peek() === 'online' && !!t.hub.info.peek(), 'online');
		else await until(() => c.phase.peek() === 'ready', 'prepared');
		return { ...t, c };
	}

	return { ready, stops };
}

export function accountFixture() {
	const originalDocument = globalThis.document;
	const stops: (() => void)[] = [];
	afterEach(() => {
		// Last made, first undone: a test that fakes the DOM twice (two accounts) must end with the real
		// `document` back, or every test file after this one runs with a fake one.
		for (const stop of stops.splice(0).reverse()) stop();
		expect(globalThis.document).toBe(originalDocument);
	});
	return stops;
}

/** Just enough DOM for the gate's panels (elements that hold children and attributes). */
export function fakeDom() {
	class El {
		children: unknown[] = [];
		attributes = new Map<string, string>();
		dataset: Record<string, string> = {};
		className = '';
		textContent = '';
		hidden = false;
		type = '';
		disabled = false;
		isConnected = true;
		classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
		append(...c: unknown[]) {
			this.children.push(...c);
		}
		prepend(...c: unknown[]) {
			this.children.unshift(...c);
		}
		replaceChildren(...c: unknown[]) {
			this.children = c;
		}
		replaceWith() {}
		setAttribute(k: string, v: string) {
			this.attributes.set(k, v);
		}
		removeAttribute(k: string) {
			this.attributes.delete(k);
		}
		toggleAttribute() {}
		addEventListener() {}
	}
	const doc = { createElement: () => new El(), createTextNode: (text: string) => ({ textContent: text }) };
	const before = (globalThis as any).document;
	(globalThis as any).document = doc;
	return () => ((globalThis as any).document = before);
}
