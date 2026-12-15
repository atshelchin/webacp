// Real-browser checks of the shared core modules: many documents (surfaces.ts) with
// the dispatch label, icons, signals and the rich-text stub.
import { icon, loadIcons } from '../src/icons/icons.ts';
import type { UIEvent } from '../src/core/protocol.ts';
import { renderRich } from '../src/rich/rich.ts';
import { effect, signal } from '../src/signal.ts';
import { createSurfaces } from '../src/core/surfaces.ts';
import { assert, equal, frame, mount, test, until } from './harness.ts';

const block = (id: string) => ({
	version: 1,
	id,
	revision: 1,
	root: {
		id: 'root',
		type: 'column',
		children: [
			{ id: 'state', type: 'text', text: { if: { bind: '$busy' }, then: 'busy', else: 'idle' } },
			{ id: 'go', type: 'button', text: 'Go', action: { type: 'dispatch', name: 'go', label: `Pressed go in ${id}` } },
		],
	},
});

test('surfaces: one block per document; a dispatch marks only its own block pending and carries its label', async () => {
	const blocks = new Map<string, HTMLElement>();
	const sent: UIEvent[] = [];
	const dispatched: UIEvent[] = [];
	const surfaces = createSurfaces({
		mount(id) {
			const el = document.createElement('section');
			document.body.append(el);
			blocks.set(id, el);
			return el;
		},
		unmount: (id) => blocks.get(id)?.remove(),
		transport: { start() {}, stop() {}, cancel() {}, send: (e) => (sent.push(e), true) },
		onDispatch: (e) => void dispatched.push(e),
	});
	equal(surfaces.host.applyDocument(block('a')).ok, true, 'a');
	equal(surfaces.host.applyDocument(block('b')).ok, true, 'b');
	surfaces.setStatus('ready');
	const text = (id: string) => blocks.get(id)!.querySelector('[data-id="state"]')!.textContent;
	blocks.get('a')!.querySelector<HTMLButtonElement>('[data-id="go"] button, button[data-id="go"]')!.click();
	await until(() => sent.length === 1, 'event sent');
	surfaces.setStatus('busy');
	await frame();
	equal([text('a'), text('b')], ['busy', 'idle'], 'pending only where dispatched');
	equal([sent[0].document, sent[0].label, dispatched.length, dispatched[0]?.label], ['a', 'Pressed go in a', 1, 'Pressed go in a'], 'event + onDispatch');
	surfaces.setStatus('ready');
	await frame();
	equal([text('a'), text('b')], ['idle', 'idle'], 'turn over');
	surfaces.destroy();
	equal(blocks.size === 2 && [...blocks.values()].every((b) => !b.isConnected), true, 'blocks unmounted');
});

test('a block waiting for the agent says so on its mount (aria-busy), only while it waits', async () => {
	let el!: HTMLElement;
	const surfaces = createSurfaces({
		mount() {
			el = document.createElement('section');
			document.body.append(el);
			return el;
		},
		transport: { start() {}, stop() {}, cancel() {}, send: () => true },
	});
	surfaces.host.applyDocument(block('a'));
	surfaces.setStatus('ready');
	equal(el.getAttribute('aria-busy'), null, 'idle');
	el.querySelector<HTMLButtonElement>('button[data-id="go"]')!.click();
	equal(el.getAttribute('aria-busy'), 'true', 'at once, in the click');
	surfaces.setStatus('busy');
	surfaces.setStatus('ready');
	await until(() => el.getAttribute('aria-busy') === null, 'over with the turn');
	surfaces.destroy();
	el.remove();
});

test('speak and copy run in the page, never reach the agent; the control shows it speaks until the speech ends; again stops; another starts anew', async () => {
	const sent: UIEvent[] = [];
	const toasts: string[] = [];
	const said: string[] = [];
	let current: { text: string; end: () => void } | null = null;
	let el!: HTMLElement;
	const surfaces = createSurfaces({
		mount() {
			el = document.createElement('section');
			document.body.append(el);
			return el;
		},
		transport: { start() {}, stop() {}, cancel() {}, send: (e) => (sent.push(e), true) },
		onToast: (t) => void toasts.push(t),
		// The page's speech: one at a time; starting stops what was read (its `ended` runs).
		speak(text, lang, ended) {
			current?.end();
			said.push(`${text}|${lang ?? ''}`);
			const me = { text, end: () => current === me && ((current = null), ended()) };
			current = me;
			return me.end;
		},
	});
	surfaces.host.applyDocument({
		version: 1,
		id: 'p',
		revision: 1,
		state: { de: 'Ich lerne jeden Tag.' },
		root: {
			id: 'root',
			type: 'column',
			children: [
				{ id: 'say', type: 'button', text: 'Listen', icon: 'volume-2', action: { type: 'speak', text: { bind: 'de' }, lang: 'de-DE' } },
				{ id: 'say2', type: 'button', text: 'Slowly', action: [{ type: 'setState', path: 'n', value: 1 }, { type: 'speak', text: 'Ich … lerne' }] },
			],
		},
	});
	surfaces.setStatus('ready');
	const b1 = el.querySelector<HTMLButtonElement>('button[data-id="say"]')!;
	const b2 = el.querySelector<HTMLButtonElement>('button[data-id="say2"]')!;
	b1.click();
	await until(() => b1.hasAttribute('data-speaking'), 'speaking shown');
	equal([b1.getAttribute('aria-pressed'), said], ['true', ['Ich lerne jeden Tag.|de-DE']], 'pressed, said in German');
	await frame();
	b2.click();
	await until(() => b2.hasAttribute('data-speaking'), 'the other one');
	assert(!b1.hasAttribute('data-speaking') && !b1.hasAttribute('aria-pressed'), 'the first stopped');
	await frame();
	b2.click();
	await until(() => !b2.hasAttribute('data-speaking'), 'again: stopped');
	equal(said.length, 2, 'not said again');
	await frame();
	b1.click();
	await until(() => b1.hasAttribute('data-speaking'), 'speaking again');
	current!.end(); // the speech ends by itself
	await until(() => !b1.hasAttribute('data-speaking'), 'back to normal at the end');
	equal(sent.length, 0, 'nothing reached the agent');
	surfaces.destroy();
	el.remove();
});

test('standalone runtime: speak uses speechSynthesis (one at a time); none: a toast; copy writes the clipboard with a toast', async () => {
	const real = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
	const spoken: { text: string; lang: string }[] = [];
	let live: SpeechSynthesisUtterance | null = null;
	const fake = {
		speak(u: SpeechSynthesisUtterance) {
			spoken.push({ text: u.text, lang: u.lang });
			live = u;
		},
		cancel() {
			const u = live;
			live = null;
			u?.onerror?.({ error: 'interrupted' } as SpeechSynthesisErrorEvent);
		},
	};
	const toasts: string[] = [];
	let el!: HTMLElement;
	const surfaces = createSurfaces({
		mount() {
			el = document.createElement('section');
			document.body.append(el);
			return el;
		},
		onToast: (t) => void toasts.push(t),
	});
	surfaces.host.applyDocument({ version: 1, id: 's', revision: 1, root: { id: 'say', type: 'button', text: 'Say', action: { type: 'speak', text: 'Bonjour', lang: 'fr' } } });
	const b = el.querySelector<HTMLButtonElement>('button')!;
	try {
		Object.defineProperty(window, 'speechSynthesis', { value: fake, configurable: true });
		b.click();
		await until(() => b.hasAttribute('data-speaking'), 'speaking');
		equal(spoken, [{ text: 'Bonjour', lang: 'fr' }], 'the utterance');
		(live as SpeechSynthesisUtterance | null)?.onend?.({} as SpeechSynthesisEvent);
		await until(() => !b.hasAttribute('data-speaking'), 'ended by itself');
		await frame();
		b.click();
		await until(() => b.hasAttribute('data-speaking'), 'speaking again');
		await frame();
		b.click();
		await until(() => !b.hasAttribute('data-speaking'), 'stopped by a second press');
		equal(toasts, [], 'no toast');
		Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
		await frame();
		b.click();
		await until(() => toasts.length === 1, 'no voice: a toast');
		assert(!b.hasAttribute('data-speaking'), 'not shown as speaking');
		// copy: the clipboard, then "Copied".
		const copied: string[] = [];
		Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void copied.push(t) }, configurable: true });
		surfaces.host.applyDocument({ version: 1, id: 's', revision: 2, state: { w: 'Merci' }, root: { id: 'cp', type: 'button', text: 'Copy', action: { type: 'copy', text: { text: '{w}!' } } } });
		el.querySelector<HTMLButtonElement>('button')!.click();
		await until(() => toasts.length === 2, 'copied: a toast');
		equal([copied, toasts[1]], [['Merci!'], 'Copied'], 'the text, the toast');
	} finally {
		if (real) Object.defineProperty(window, 'speechSynthesis', real);
		delete (navigator as any).clipboard;
	}
	surfaces.destroy();
	el.remove();
});

test("icons: SVG built with createElementNS, currentColor, decorative unless labelled; the catalogue's drawn when it comes", async () => {
	// The page's own icons are drawn at once; one only documents use ('send') comes with the catalogue chunk.
	const own = icon('arrow-up');
	assert(own.querySelectorAll('path').length >= 1, "the page's own icon is drawn at once");
	const plain = icon('send');
	equal([plain instanceof SVGSVGElement, plain.namespaceURI, plain.getAttribute('stroke'), plain.getAttribute('aria-hidden'), plain.getAttribute('width')], [true, 'http://www.w3.org/2000/svg', 'currentColor', 'true', '24'], 'plain (sized before its paths come)');
	await loadIcons();
	assert(plain.querySelectorAll('path').length >= 2 && plain.querySelector('path')!.namespaceURI === 'http://www.w3.org/2000/svg', 'paths');
	let unknown = '';
	try {
		icon('no-such-icon' as never);
	} catch (e) {
		unknown = (e as Error).message;
	}
	equal(unknown, 'unknown icon "no-such-icon"', 'names are checked at once');
	const labelled = icon('qr-code', { size: 16, label: 'Scan' });
	equal([labelled.getAttribute('role'), labelled.getAttribute('aria-label'), labelled.getAttribute('width'), labelled.hasAttribute('aria-hidden')], ['img', 'Scan', '16', false], 'labelled');
});

test('signals drive the DOM: one update per batch, nothing after dispose', () => {
	const count = signal(0);
	const p = document.createElement('p');
	let runs = 0;
	const stop = effect(() => {
		runs++;
		p.textContent = `n=${count.get()}`;
	});
	count.set(1);
	count.update((n) => n + 1);
	equal([p.textContent, runs], ['n=2', 3], 'updates');
	stop();
	count.set(9);
	equal(p.textContent, 'n=2', 'disposed');
});

test('rich stub: paragraphs as text (never HTML), the same text twice is a no-op', () => {
	const t = mount();
	renderRich(t.el, 'Hello <b>world</b>\n\nSecond');
	equal([...t.el.querySelectorAll('p')].map((p) => p.textContent), ['Hello <b>world</b>', 'Second'], 'paragraphs');
	assert(!t.el.querySelector('b'), 'no HTML parsed');
	const first = t.el.firstChild;
	renderRich(t.el, 'Hello <b>world</b>\n\nSecond');
	assert(t.el.firstChild === first, 'not re-rendered');
	t.done();
});
