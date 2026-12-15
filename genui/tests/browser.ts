// Real-browser DOM assertions. Writes "PASS n/n" or "FAIL k/n" plus failures into #result.
import { buildModel } from '../src/core/document.ts';
import { type UIDocument, validateDocument } from '../src/core/protocol.ts';
import { getComponent, preloadComponents } from '../src/core/registry.ts';
import { Renderer } from '../src/core/renderer.ts';
import { loadMarkdown } from '../src/rich/rich.ts';
import { type RuntimeOptions, createRuntime } from '../src/core/runtime.ts';
import { Store } from '../src/core/store.ts';
import type { Transport } from '../src/core/transport.ts';
import type { UIEvent } from '../src/core/protocol.ts';
import { createToaster } from '../src/components/feedback.ts';
import { applyTheme, deriveTokens, setAppearance } from '../src/styles/theme.ts';
import gallery from './gallery.json';
import clipUrl from './assets/clip.mp4';
import vttUrl from './assets/clip.vtt';
import speechUrl from './assets/speech.wav';

const results: { name: string; error?: string }[] = [];
const cases: [string, () => void | Promise<void>][] = [];
const it = (name: string, fn: () => void | Promise<void>) => cases.push([name, fn]);
function eq(actual: unknown, expected: unknown, what = 'value') {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(cond: unknown, what: string) {
	if (!cond) throw new Error(what);
}
const frame = () => new Promise<void>((r) => setTimeout(r, 120));

const lesson = (): UIDocument => ({
	version: 1,
	id: 'lesson',
	revision: 1,
	state: { answer: '', progress: 0.6, n: 0 },
	root: {
		id: 'root',
		type: 'column',
		children: [
			{ id: 'heading', type: 'heading', text: 'English Practice' },
			{ id: 'progress', type: 'progress', value: { bind: 'progress' } },
			{ id: 'question', type: 'text', text: 'Translate this sentence' },
			{ id: 'answer', type: 'input', bind: 'answer', placeholder: 'Type here' },
			{ id: 'echo', type: 'text', text: { text: 'You typed: {answer}' }, visible: { ne: [{ bind: 'answer' }, ''] } },
			{ id: 'submit', type: 'button', text: 'Submit', action: { type: 'dispatch', name: 'check_answer', payload: { answer: { bind: 'answer' } } } },
			{ id: 'inc', type: 'button', text: { text: 'n={n}' }, action: [{ type: 'increment', path: 'n' }, { type: 'toast', text: { text: 'now {n}' } }] },
		],
	},
});

function setup(extra: Partial<RuntimeOptions> = {}) {
	const mount = document.createElement('div');
	document.body.append(mount);
	const sent: UIEvent[] = [];
	const errors: string[] = [];
	const toasts: string[] = [];
	const transport: Transport = { start() {}, stop() {}, cancel() {}, send: (e) => void sent.push(e) };
	const rt = createRuntime({ mount, transport, onError: (m) => errors.push(m), onToast: (t) => toasts.push(t), ...extra });
	const r = rt.host.applyDocument(lesson());
	if (!r.ok) throw new Error(r.errors!.join('; '));
	const $ = <T extends HTMLElement = HTMLElement>(id: string) => mount.querySelector<T>(`[data-id="${id}"]`)!;
	const input = () => $('answer').querySelector('input')!;
	const type = (text: string) => {
		input().value = text;
		input().dispatchEvent(new Event('input', { bubbles: true }));
	};
	const patch = (operations: unknown[]) => rt.host.applyPatch({ type: 'patch', document: 'lesson', baseRevision: rt.host.snapshot().revision, operations });
	return { mount, rt, sent, errors, toasts, $, input, type, patch, done: () => (rt.destroy(), mount.remove()) };
}

it('renders the lesson', () => {
	const t = setup();
	eq(t.$('heading').textContent, 'English Practice', 'heading');
	eq(t.$('heading').getAttribute('role'), 'heading', 'role');
	eq(t.$<HTMLElement>('progress').querySelector('progress')!.value, 0.6, 'progress');
	eq(t.input().placeholder, 'Type here', 'placeholder');
	eq(t.$('submit').textContent, 'Submit', 'button');
	ok(t.$('echo').hidden, 'echo hidden while answer is empty');
	eq([...t.$('root').children].map((e) => (e as HTMLElement).dataset.id), ['heading', 'progress', 'question', 'answer', 'echo', 'submit', 'inc'], 'order');
	t.done();
});

it('two-way binding: typing updates state and dependent nodes', async () => {
	const t = setup();
	t.type('hello');
	eq(t.rt.host.snapshot().state, { answer: 'hello', progress: 0.6, n: 0 }, 'state');
	await frame();
	eq(t.$('echo').textContent, 'You typed: hello', 'echo');
	ok(!t.$('echo').hidden, 'echo visible');
	t.done();
});

it('patch to other nodes and to the input itself keeps focus, value and caret', async () => {
	const t = setup();
	const input = t.input();
	input.focus();
	t.type('hello world');
	input.setSelectionRange(3, 5);
	eq(t.patch([{ op: 'setProps', id: 'question', props: { text: 'Next question' } }, { op: 'setState', path: 'progress', value: 0.7 }]).ok, true, 'patch ok');
	eq(t.$('question').textContent, 'Next question', 'question');
	eq(t.$<HTMLElement>('progress').querySelector('progress')!.value, 0.7, 'progress');
	eq(t.patch([{ op: 'setProps', id: 'answer', props: { placeholder: 'Changed', label: 'Answer' } }]).ok, true, 'patch 2 ok');
	eq(t.patch([{ op: 'insert', parent: 'root', index: 0, node: { id: 'banner', type: 'text', text: 'Inserted' } }]).ok, true, 'insert ok');
	await frame();
	ok(t.input() === input, 'same input element');
	ok(document.activeElement === input, 'input keeps focus');
	eq(input.value, 'hello world', 'value');
	eq([input.selectionStart, input.selectionEnd], [3, 5], 'selection');
	eq(input.placeholder, 'Changed', 'placeholder');
	eq(t.$('answer').querySelector('span')!.textContent, 'Answer', 'label');
	t.done();
});

it('agent setState on the bound path updates the input', () => {
	const t = setup();
	t.type('abc');
	t.patch([{ op: 'setState', path: 'answer', value: '' }]);
	eq(t.input().value, '', 'cleared');
	t.done();
});

it('IME composition is never clobbered', async () => {
	const t = setup();
	const input = t.input();
	input.dispatchEvent(new CompositionEvent('compositionstart'));
	input.value = 'にほ';
	input.dispatchEvent(new Event('input'));
	eq(t.rt.host.snapshot().state.answer, '', 'no write during composition');
	t.patch([{ op: 'setState', path: 'answer', value: 'other' }]);
	eq(input.value, 'にほ', 'composition text kept');
	input.value = '日本';
	input.dispatchEvent(new CompositionEvent('compositionend'));
	eq(t.rt.host.snapshot().state.answer, '日本', 'written on compositionend');
	t.done();
});

it('insert / move / replace / remove update the DOM in model order', () => {
	const t = setup();
	const r = t.patch([
		{ op: 'insert', parent: 'root', index: 1, node: { id: 'box', type: 'card', title: 'Box', children: [{ id: 'b1', type: 'text', text: 'one' }] } },
		{ op: 'move', id: 'question', parent: 'box', index: 0 },
		{ op: 'replace', id: 'heading', node: { id: 'heading2', type: 'heading', text: 'Replaced', level: 1 } },
		{ op: 'remove', id: 'progress' },
	]);
	eq(r, { ok: true, document: 'lesson', revision: 2 }, 'result');
	eq([...t.$('root').children].map((e) => (e as HTMLElement).dataset.id), ['heading2', 'box', 'answer', 'echo', 'submit', 'inc'], 'root order');
	eq([...t.$('box').querySelector('.g-card-body')!.children].map((e) => (e as HTMLElement).dataset.id), ['question', 'b1'], 'box order');
	eq(t.$('box').querySelector('h3')!.textContent, 'Box', 'card title');
	ok(!t.mount.querySelector('[data-id="progress"]'), 'progress removed');
	eq(t.$('heading2').getAttribute('aria-level'), '1', 'level');
	t.done();
});

it('invalid or stale patches leave the UI untouched', () => {
	const t = setup();
	const before = t.mount.innerHTML;
	const bad = t.patch([{ op: 'setProps', id: 'question', props: { text: 'changed' } }, { op: 'remove', id: 'ghost' }]);
	eq(bad.ok, false, 'rejected');
	const stale = t.rt.host.applyPatch({ type: 'patch', document: 'lesson', baseRevision: 9, operations: [] });
	ok(stale.errors![0].includes('current revision 1'), 'stale error names revision');
	eq(t.mount.innerHTML, before, 'DOM unchanged');
	t.done();
});

it('XSS payloads render as text; unsafe URLs are rejected, unknown props dropped', () => {
	const t = setup();
	const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>';
	t.patch([{ op: 'setProps', id: 'question', props: { text: payload } }, { op: 'setState', path: 'answer', value: payload }]);
	eq(t.$('question').textContent, payload, 'text');
	ok(!t.mount.querySelector('img, script'), 'no elements created');
	eq(t.input().value, payload, 'input value');
	// An unknown prop never reaches the element: dropped with a warning (it was rejected before).
	const onclick = t.patch([{ op: 'setProps', id: 'submit', props: { onclick: 'window.__xss=1' } }]);
	eq(onclick.warnings, ['"submit" (button): ignored unknown prop "onclick"'], 'onclick dropped, warned');
	ok(![...t.mount.querySelectorAll('*')].some((e) => e.hasAttribute('onclick')), 'no onclick attribute');
	ok(!JSON.stringify(t.rt.host.snapshot().document).includes('onclick'), 'not kept in the document');
	eq(t.patch([{ op: 'setProps', id: 'submit', props: { action: { type: 'open', url: 'javascript:window.__xss=1' } } }]).ok, false, 'js url rejected');
	ok(!(window as any).__xss, 'nothing executed');
	t.done();
});

it('unknown component renders an inert placeholder with its children', () => {
	const t = setup();
	eq(t.patch([{ op: 'insert', parent: 'root', node: { id: 'holo', type: 'hologram', power: 9000, children: [{ id: 'hc', type: 'text', text: 'inside' }] } }]).ok, true, 'accepted');
	const el = t.$('holo');
	ok(el.classList.contains('g-unknown'), 'placeholder class');
	ok(el.textContent!.includes('Unsupported component "hologram"'), 'label');
	eq(t.$('hc').textContent, 'inside', 'child rendered');
	t.done();
});

it('removal cleans up bindings and component cleanups', async () => {
	const mount = document.createElement('div');
	const store = new Store({ a: 'x' });
	const r = new Renderer({ mount, store, run: async () => {}, onError: (m) => { throw new Error(m); } });
	const v = validateDocument(
		{ version: 1, id: 'd', revision: 1, root: { id: 'root', type: 'column', children: [{ id: 't', type: 'text', text: { bind: 'a' } }, { id: 'u', type: 'text', text: { bind: 'a' } }] } },
		{ lookup: getComponent },
	);
	if (!v.ok) throw new Error(v.errors.join());
	const m1 = buildModel(v.value);
	r.render(m1, 'all');
	eq(r.stats, { mounted: 3, bound: 2 }, 'before');
	const removed = r.element('t')!;
	const m2 = buildModel({ ...v.value, root: { ...v.value.root, children: [v.value.root.children![1]] } });
	r.render(m2, [{ kind: 'remove', id: 't' }]);
	eq(r.stats, { mounted: 2, bound: 1 }, 'after');
	store.set('a', 'y');
	store.flush();
	eq(removed.textContent, 'x', 'removed node no longer updated');
	eq(r.element('u')!.textContent, 'y', 'live node updated');
	r.destroy();
	eq(r.stats, { mounted: 0, bound: 0 }, 'destroyed');
});

it('dispatch sends an event, shows pending until the turn ends', async () => {
	const t = setup();
	t.type('my answer');
	const button = t.$<HTMLButtonElement>('submit');
	button.click();
	await Promise.resolve();
	eq(t.sent.length, 1, 'sent');
	eq(t.sent[0], { type: 'event', name: 'check_answer', document: 'lesson', revision: 1, state: { answer: 'my answer', progress: 0.6, n: 0 }, payload: { answer: 'my answer' } }, 'event');
	eq(button.getAttribute('aria-busy'), 'true', 'pending');
	button.click();
	eq(t.sent.length, 1, 'no double submit while pending');
	t.rt.setBusy(true);
	t.rt.setBusy(false);
	await frame();
	eq(button.getAttribute('aria-busy'), null, 'pending cleared');
	t.rt.send('$message', { text: 'hi' });
	eq(t.sent[1].name, '$message', 'free text message');
	t.done();
});

it('local actions update state, bound text and toast immediately', async () => {
	const t = setup();
	t.$<HTMLButtonElement>('inc').click();
	await frame();
	eq(t.$('inc').textContent, 'n=1', 'bound label');
	eq(t.toasts, ['now 1'], 'toast');
	t.done();
});

it('capabilities: unregistered refused, registered result applied', async () => {
	const t = setup({ capabilities: { lookup: { handler: async (p) => ({ state: { result: `found ${p.q}` }, toast: 'done' }) } } });
	t.patch([
		{ op: 'insert', parent: 'root', node: { id: 'c1', type: 'button', text: 'x', action: { type: 'call', capability: 'transfer_money' } } },
		{ op: 'insert', parent: 'root', node: { id: 'c2', type: 'button', text: 'y', action: { type: 'call', capability: 'lookup', params: { q: { bind: 'answer' } } } } },
		{ op: 'insert', parent: 'root', node: { id: 'out', type: 'text', text: { bind: 'result' } } },
	]);
	t.$<HTMLButtonElement>('c1').click();
	await frame();
	eq(t.errors, ['capability "transfer_money" is not available'], 'refused');
	t.type('cats');
	t.$<HTMLButtonElement>('c2').click();
	await frame();
	eq(t.$('out').textContent, 'found cats', 'result applied');
	eq(t.toasts, ['done'], 'toast');
	t.done();
});

it('capabilities: a document with another id is rejected, the block unchanged', async () => {
	const t = setup({ capabilities: { swap: { handler: async () => ({ document: { ...lesson(), id: 'other', revision: 9 } }) } } });
	t.patch([{ op: 'insert', parent: 'root', node: { id: 'c3', type: 'button', text: 'z', action: { type: 'call', capability: 'swap' } } }]);
	const before = t.rt.host.snapshot();
	t.$<HTMLButtonElement>('c3').click();
	await frame();
	ok(t.errors.length === 1 && t.errors[0]!.includes('its id "other" is not this block\'s'), `rejected: ${t.errors.join(' | ')}`);
	eq(t.rt.host.snapshot().revision, before.revision, 'revision unchanged');
	eq((t.rt.host.snapshot().document as any).id, (before.document as any).id, 'same block');
	t.done();
});

it('full document resync keeps same-id elements (and focus)', () => {
	const t = setup();
	const input = t.input();
	input.focus();
	const doc = lesson();
	doc.revision = 7;
	(doc.root.children![2] as any).text = 'Resynced';
	doc.state = { answer: 'from agent', progress: 0.1, n: 0 };
	eq(t.rt.host.applyDocument(doc).revision, 7, 'revision');
	ok(t.input() === input && document.activeElement === input, 'input kept');
	eq(input.value, 'from agent', 'state taken from document');
	eq(t.$('question').textContent, 'Resynced', 'text updated');
	t.done();
});

it('without a transport, dispatch reports an error', async () => {
	const t = setup({ transport: undefined });
	t.$<HTMLButtonElement>('submit').click();
	await frame();
	eq(t.errors, ['No agent is connected.'], 'error');
	eq(t.$('submit').getAttribute('aria-busy'), null, 'not pending');
	t.done();
});

it('guide is compact and lists components', () => {
	const t = setup();
	const g = t.rt.host.guide();
	const protocol = g.split('\n\nCOMPONENTS')[0];
	ok(protocol.length <= 3600, `protocol part is ${protocol.length} chars`);
	ok(g.length <= 5600, `guide (protocol + component overview) is ${g.length} chars`);
	ok(g.includes('input: bind:path label'), 'component listed with its key props');
	ok(g.includes('ui_guide "component:<type>"'), 'the full reference is on request');
	t.done();
});

// ---- Component library ------------------------------------------------------

/** Mounts a one-off document whose root column holds `children`. */
function mountDoc(children: unknown[], state: Record<string, unknown> = {}, extra: Partial<RuntimeOptions> = {}) {
	const mount = document.createElement('div');
	document.body.append(mount);
	const errors: string[] = [];
	const toasts: string[] = [];
	const rt = createRuntime({ mount, onError: (m) => errors.push(m), onToast: (t) => toasts.push(t), ...extra });
	const r = rt.host.applyDocument({ version: 1, id: 'd', revision: 1, state, root: { id: 'root', type: 'column', children } });
	if (!r.ok) throw new Error(r.errors!.join('; '));
	const $ = <T extends HTMLElement = HTMLElement>(id: string) => mount.querySelector<T>(`[data-id="${id}"]`)!;
	const state_ = () => rt.host.snapshot().state as Record<string, any>;
	const patch = (operations: unknown[]) => rt.host.applyPatch({ type: 'patch', document: 'd', baseRevision: rt.host.snapshot().revision, operations });
	return { mount, rt, $, errors, toasts, state: state_, patch, done: () => (rt.destroy(), mount.remove()) };
}
const fire = (el: Element, type: string) => el.dispatchEvent(new Event(type, { bubbles: true }));
const key = (el: Element, k: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

it('every input kind binds both ways', async () => {
	const opts = [{ value: 'a', label: 'Alpha' }, { value: 2, label: 'Two' }, 'c'];
	const t = mountDoc(
		[
			{ id: 'ta', type: 'textarea', bind: 'f.ta', label: 'Notes' },
			{ id: 'se', type: 'select', bind: 'f.se', label: 'Pick', options: opts, placeholder: 'Choose…' },
			{ id: 'ra', type: 'radio', bind: 'f.ra', label: 'One', options: opts },
			{ id: 'cb', type: 'checkbox', bind: 'f.cb', label: 'Agree' },
			{ id: 'sw', type: 'switch', bind: 'f.sw', label: 'On' },
			{ id: 'sl', type: 'slider', bind: 'f.sl', label: 'Level', min: 0, max: 10, step: 2 },
			{ id: 'num', type: 'input', bind: 'f.num', inputType: 'number', label: 'N' },
		],
		{ f: { ta: 'hi', se: 2, ra: 'c', cb: true, sw: false, sl: 4, num: 3 } },
	);
	const ta = t.$('ta').querySelector('textarea')!;
	const se = t.$('se').querySelector('select')!;
	const radios = t.$('ra').querySelectorAll('input');
	const cb = t.$('cb').querySelector('input')!;
	const sw = t.$('sw').querySelector('input')!;
	const sl = t.$('sl').querySelector('input')!;
	const num = t.$('num').querySelector('input')!;
	// state → DOM
	eq([ta.value, se.selectedOptions[0].textContent, [...radios].map((r) => r.checked), cb.checked, sw.checked, sl.value, num.value], ['hi', 'Two', [false, false, true], true, false, '4', '3'], 'initial');
	eq(sw.getAttribute('role'), 'switch', 'switch role');
	eq(t.$('sl').querySelector('output')!.textContent, '4', 'slider shows value');
	ok(ta.closest('label') && se.closest('label') && sl.closest('label'), 'controls sit inside their <label>');
	eq(t.$('ra').tagName, 'FIELDSET', 'radio group is a fieldset');
	// DOM → state
	ta.value = 'multi\nline';
	fire(ta, 'input');
	se.value = '0';
	fire(se, 'change');
	radios[1].click();
	cb.click();
	sw.click();
	sl.value = '8';
	fire(sl, 'input');
	num.value = '12.5';
	fire(num, 'input');
	eq(t.state().f, { ta: 'multi\nline', se: 'a', ra: 2, cb: false, sw: true, sl: 8, num: 12.5 }, 'written state');
	// agent → DOM
	t.patch([{ op: 'setState', path: 'f', value: { ta: '', se: 'c', ra: 'a', cb: true, sw: false, sl: 10, num: null } }]);
	eq([ta.value, se.selectedOptions[0].textContent, [...radios].map((r) => r.checked), cb.checked, sw.checked, sl.value, num.value], ['', 'c', [true, false, false], true, false, '10', ''], 'patched');
	t.patch([{ op: 'setState', path: 'f.se', value: 'nope' }]);
	eq(se.selectedIndex, 0, 'unknown value shows the placeholder');
	t.patch([{ op: 'setProps', id: 'cb', props: { disabled: true } }, { op: 'setProps', id: 'ta', props: { disabled: { bind: 'f.cb' } } }]);
	ok(cb.disabled && ta.disabled, 'disabled (literal and bound)');
	t.done();
});

it('emptying a bound number field writes null; calc sees 0', async () => {
	const t = mountDoc(
		[
			{ id: 'qty', type: 'input', bind: 'qty', inputType: 'number', label: 'Qty' },
			{ id: 'sum', type: 'text', text: { calc: 'qty * 2' } },
		],
		{ qty: 4 },
	);
	const num = t.$('qty').querySelector('input')!;
	eq([num.value, t.$('sum').textContent], ['4', '8'], 'initial');
	num.value = '';
	fire(num, 'input');
	eq(t.state().qty, null, 'state after emptying');
	await frame();
	eq([num.value, t.$('sum').textContent], ['', '0'], 'field stays empty, calc uses 0');
	num.value = '7';
	fire(num, 'input');
	await frame();
	eq([t.state().qty, t.$('sum').textContent], [7, '14'], 'typing again');
	t.done();
});

it('textarea keeps IME composition and caret', () => {
	const t = mountDoc([{ id: 'ta', type: 'textarea', bind: 'x' }], { x: '' });
	const ta = t.$('ta').querySelector('textarea')!;
	ta.dispatchEvent(new CompositionEvent('compositionstart'));
	ta.value = 'にほ';
	fire(ta, 'input');
	eq(t.state().x, '', 'no write while composing');
	t.patch([{ op: 'setState', path: 'x', value: 'other' }]);
	eq(ta.value, 'にほ', 'composition kept');
	ta.value = '日本語';
	ta.dispatchEvent(new CompositionEvent('compositionend'));
	eq(t.state().x, '日本語', 'written on compositionend');
	ta.focus();
	ta.setSelectionRange(1, 2);
	t.patch([{ op: 'setState', path: 'x', value: '日本語' }, { op: 'setProps', id: 'ta', props: { label: 'L' } }]);
	eq([ta.selectionStart, ta.selectionEnd], [1, 2], 'equal value: no DOM write');
	t.done();
});

it('form: invalid input blocks submit; valid runs it; Enter submits', async () => {
	const t = mountDoc(
		[
			{
				id: 'fm',
				type: 'form',
				submit: [{ type: 'increment', path: 'sent' }, { type: 'toast', text: { text: 'hi {name}' } }],
				children: [
					{ id: 'name', type: 'input', bind: 'name', label: 'Name', required: true, min: 2 },
					{ id: 'mail', type: 'input', bind: 'mail', inputType: 'email', label: 'Email' },
					{ id: 'age', type: 'input', bind: 'age', inputType: 'number', min: 1, max: 9 },
					{ id: 'terms', type: 'checkbox', bind: 'terms', label: 'Terms', required: true },
					{ id: 'go', type: 'button', text: 'Send', submit: true, action: { type: 'toast', text: 'button action must not run' } },
				],
			},
		],
		{ name: '', mail: '', age: null, terms: false, sent: 0 },
	);
	const form = t.$<HTMLFormElement>('fm');
	const go = t.$<HTMLButtonElement>('go');
	const [name, mail, age] = ['name', 'mail', 'age'].map((id) => t.$(id).querySelector('input')!);
	eq(form.tagName, 'FORM', 'native form');
	eq(go.type, 'submit', 'submit button');
	go.click();
	await frame();
	eq(t.state().sent, 0, 'empty required field blocks submit');
	name.value = 'Al';
	fire(name, 'input');
	mail.value = 'not-an-email';
	fire(mail, 'input');
	t.$('terms').querySelector('input')!.click();
	go.click();
	await frame();
	eq(t.state().sent, 0, 'invalid email blocks submit');
	mail.value = 'al@example.com';
	fire(mail, 'input');
	age.value = '42';
	fire(age, 'input');
	go.click();
	await frame();
	eq(t.state().sent, 0, 'number above max blocks submit');
	ok(!age.checkValidity() && age.validity.rangeOverflow, 'native range validity');
	age.value = '5';
	fire(age, 'input');
	go.click();
	await frame();
	eq(t.state().sent, 1, 'valid form runs submit once');
	eq(t.toasts, ['hi Al'], 'submit action, not the button action');
	ok(key(name, 'Enter') === false, 'Enter handled');
	await frame();
	eq(t.state().sent, 2, 'Enter in a field submits the form');
	t.done();
});

it('tabs: click, arrow keys, bound selection, roving tabindex', async () => {
	const t = mountDoc(
		[
			{
				id: 'tabs',
				type: 'tabs',
				bind: 'tab',
				children: [
					{ id: 't1', type: 'tab', label: 'One', children: [{ id: 'p1', type: 'text', text: 'first' }] },
					{ id: 't2', type: 'tab', label: 'Two', children: [{ id: 'p2', type: 'text', text: 'second' }] },
					{ id: 't3', type: 'tab', label: 'Three', children: [{ id: 'p3', type: 'text', text: 'third' }] },
				],
			},
		],
		{ tab: 't2' },
	);
	await frame();
	const buttons = () => [...t.$('tabs').querySelectorAll<HTMLButtonElement>('[role="tab"]')];
	const shown = () => [...t.$('tabs').querySelectorAll<HTMLElement>('.g-tab')].filter((p) => getComputedStyle(p).display !== 'none').map((p) => p.dataset.id);
	eq(buttons().map((b) => b.textContent), ['One', 'Two', 'Three'], 'labels');
	eq(shown(), ['t2'], 'bound initial tab');
	eq(buttons().map((b) => [b.getAttribute('aria-selected'), b.tabIndex]), [['false', -1], ['true', 0], ['false', -1]], 'aria-selected + roving tabindex');
	eq(t.$('t2').getAttribute('aria-labelledby'), buttons()[1].id, 'panel labelled by its tab');
	buttons()[0].click();
	eq(shown(), ['t1'], 'click switches');
	eq(t.state().tab, 't1', 'click writes state');
	buttons()[0].focus();
	key(buttons()[0], 'ArrowRight');
	eq([shown(), document.activeElement === buttons()[1]], [['t2'], true], 'ArrowRight selects and focuses next');
	key(buttons()[1], 'End');
	key(buttons()[2], 'ArrowRight');
	eq(shown(), ['t1'], 'wraps around');
	t.patch([{ op: 'setState', path: 'tab', value: 't3' }]);
	eq(shown(), ['t3'], 'agent state selects');
	t.patch([{ op: 'insert', parent: 'tabs', index: 0, node: { id: 't0', type: 'tab', label: 'Zero', children: [] } }, { op: 'setProps', id: 't3', props: { visible: false } }]);
	await frame();
	eq(buttons().filter((b) => !b.hidden).map((b) => b.textContent), ['Zero', 'One', 'Two'], 'inserted tab appears, hidden tab disappears');
	eq(shown(), ['t0'], 'selection falls back to the first visible tab');
	t.done();
});

it('accordion sections toggle natively; exclusive closes the others', async () => {
	const t = mountDoc([
		{
			id: 'acc',
			type: 'accordion',
			exclusive: true,
			children: [
				{ id: 's1', type: 'section', label: 'A', open: true, children: [{ id: 'x1', type: 'text', text: 'a' }] },
				{ id: 's2', type: 'section', label: 'B', children: [{ id: 'x2', type: 'text', text: 'b' }] },
			],
		},
	]);
	const [s1, s2] = [t.$<HTMLDetailsElement>('s1'), t.$<HTMLDetailsElement>('s2')];
	eq([s1.tagName, s1.open, s2.open], ['DETAILS', true, false], 'initial');
	s2.querySelector('summary')!.click();
	await frame();
	eq([s1.open, s2.open], [false, true], 'exclusive toggle');
	s2.querySelector('summary')!.click();
	await frame();
	eq([s1.open, s2.open], [false, false], 'collapse');
	t.done();
});

it('dialog: state opens it modally; close/backdrop write the state back; removal is clean', async () => {
	const t = mountDoc(
		[
			{ id: 'open', type: 'button', text: 'Open', action: { type: 'setState', path: 'ui.d', value: true } },
			{ id: 'dlg', type: 'dialog', open: 'ui.d', title: 'Sure?', children: [{ id: 'in', type: 'button', text: 'OK', action: { type: 'setState', path: 'ui.d', value: false } }] },
		],
		{ ui: { d: false } },
	);
	const d = t.$<HTMLDialogElement>('dlg');
	eq(d.open, false, 'closed');
	t.$<HTMLButtonElement>('open').click();
	await frame();
	ok(d.open && d.matches(':modal'), 'open and modal');
	eq(d.getAttribute('aria-labelledby'), d.querySelector('.g-dialog-title')!.id, 'labelled by title');
	// Esc: requestClose() runs the same cancel → close path (untrusted key events cannot).
	if (typeof (d as any).requestClose === 'function') (d as any).requestClose();
	else d.close();
	await frame();
	eq([d.open, t.state().ui.d], [false, false], 'Esc closes and writes false');
	t.patch([{ op: 'setState', path: 'ui.d', value: true }]);
	await frame();
	ok(d.open, 'agent opens it');
	d.dispatchEvent(new MouseEvent('click', { bubbles: true }));
	await frame();
	eq([d.open, t.state().ui.d], [false, false], 'backdrop click closes');
	t.$<HTMLButtonElement>('open').click();
	await frame();
	t.$<HTMLButtonElement>('in').click();
	await frame();
	eq([d.open, t.state().ui.d], [false, false], 'local action closes');
	t.$<HTMLButtonElement>('open').click();
	await frame();
	t.patch([{ op: 'remove', id: 'dlg' }]);
	await frame();
	ok(!d.open && !d.isConnected, 'removed dialog is closed');
	eq([t.state().ui.d, t.errors], [true, []], 'removal does not write state');
	t.done();
});

it('table: header click sorts asc/desc, filter narrows rows, rows bound to state', async () => {
	const rows = [
		{ n: 'Cleo', v: 10 },
		{ n: 'ada', v: 2 },
		{ n: 'Bob', v: 33 },
		{ n: 'Dan', v: null },
	];
	const t = mountDoc([{ id: 'tb', type: 'table', filter: true, rows: { bind: 'rows' }, columns: [{ key: 'n', label: 'Name' }, { key: 'v', label: 'Value', align: 'end' }, { key: 'x', label: 'Fixed', sortable: false }] }], { rows });
	const tb = t.$('tb');
	const col = (i: number) => [...tb.querySelectorAll('tbody tr')].map((r) => r.children[i].textContent);
	const sortBy = (i: number) => tb.querySelectorAll<HTMLButtonElement>('th button')[i].click();
	eq(col(0), ['Cleo', 'ada', 'Bob', 'Dan'], 'source order');
	eq(tb.querySelectorAll('th button').length, 2, 'unsortable column has no button');
	sortBy(1);
	eq([col(1), tb.querySelectorAll('th')[1].getAttribute('aria-sort')], [['2', '10', '33', ''], 'ascending'], 'numeric asc, blanks last');
	sortBy(1);
	eq([col(1), tb.querySelectorAll('th')[1].getAttribute('aria-sort')], [['33', '10', '2', ''], 'descending'], 'desc');
	sortBy(0);
	eq(col(0), ['ada', 'Bob', 'Cleo', 'Dan'], 'text asc, case-insensitive');
	const filter = tb.querySelector<HTMLInputElement>('input[type="search"]')!;
	filter.value = 'B';
	fire(filter, 'input');
	eq(col(0), ['Bob'], 'filtered');
	filter.value = 'zzz';
	fire(filter, 'input');
	eq([col(0), tb.querySelector('.g-table-empty')!.textContent], [[], 'No matching rows'], 'empty state');
	filter.value = '';
	fire(filter, 'input');
	t.patch([{ op: 'setState', path: 'rows', value: [{ n: '<b>x</b>', v: 1 }] }]);
	await frame();
	eq(col(0), ['<b>x</b>'], 'setState replaces rows; cells are text');
	ok(!tb.querySelector('tbody b'), 'no markup from data');
	t.done();
});

it('markdown: hostile input yields no script, handlers or javascript: links', async () => {
	await loadMarkdown(); // markdown-it is a chunk (preloaded in the app); this page loads it here
	const hostile = [
		'# Title <script>window.__md=1</script>',
		'<img src=x onerror="window.__md=1"> **bold <i onclick=x>**',
		'[bad](javascript:alert(1)) [data](data:text/html,<script>1</script>) [vb](  JaVaScRiPt:alert(1)) [ok](https://example.com/a) [rel](/local)',
		'```',
		'<script>also text</script>',
		'```',
		'> quote with [link](https://example.com)',
		'- item `<b>`',
		'1. one',
		'***',
		'[unclosed](https://x.com',
		'*'.repeat(5000) + '_'.repeat(5000) + '['.repeat(5000) + '`'.repeat(5000),
	].join('\n');
	const t0 = performance.now();
	const t = mountDoc([{ id: 'md', type: 'markdown', text: hostile }]);
	const ms = performance.now() - t0;
	const md = t.$('md');
	ok(!md.querySelector('script, img, iframe, i, b, style'), 'no injected elements');
	for (const el of md.querySelectorAll('*')) for (const a of el.attributes) ok(!/^on/i.test(a.name), `no ${a.name} attribute`);
	const hrefs = [...md.querySelectorAll('a')].map((a) => a.getAttribute('href'));
	// Broken link syntax stays literal text; the bare URL inside it is linkified like any other.
	eq(hrefs, ['https://example.com/a', '/local', 'https://example.com/', 'https://x.com/'], 'only safe links');
	const bare = md.querySelector<HTMLAnchorElement>('a[href="https://x.com/"]')!;
	eq([bare.textContent, bare.parentElement!.textContent!.startsWith('[unclosed](https://x.com')], ['https://x.com', true], 'the unclosed link reads as written');
	ok([...md.querySelectorAll('a')].every((a) => a.rel === 'noopener noreferrer' && a.target === '_blank'), 'rel + target');
	ok(md.textContent!.includes('<script>window.__md=1</script>') && md.querySelector('pre code')!.textContent === '<script>also text</script>', 'HTML shown as text');
	eq([md.querySelector('h1')?.textContent, !!md.querySelector('strong'), !!md.querySelector('blockquote a'), md.querySelectorAll('ul li code').length, !!md.querySelector('ol'), !!md.querySelector('hr')], ['Title <script>window.__md=1</script>', true, true, 1, true, true], 'block + inline structure');
	ok(ms < 500, `pathological input parsed quickly (${ms.toFixed(0)} ms)`);
	ok(!(window as any).__md, 'nothing executed');
	t.done();
});

it('media: unsafe or disallowed URLs are never loaded; safe ones are lazy', async () => {
	const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
	const t = mountDoc(
		[
			{ id: 'ok', type: 'image', src: png, alt: 'dot' },
			{ id: 'js', type: 'image', src: { bind: 'a' }, alt: 'x' },
			{ id: 'far', type: 'image', src: { bind: 'b' } },
			{ id: 'vid', type: 'video', src: { bind: 'c' }, poster: { bind: 'a' } },
			{ id: 'aud', type: 'audio', src: 'https://media.example/a.mp3' },
		],
		{ a: 'javascript:alert(1)', b: 'https://evil.example/x.png', c: 'data:video/mp4;base64,AAAA' },
		{ allowedOrigins: ['https://media.example'] },
	);
	const img = (id: string) => t.$(id).querySelector('img')!;
	eq([img('ok').getAttribute('src'), img('ok').loading, img('ok').decoding, img('ok').alt], [png, 'lazy', 'async', 'dot'], 'safe image');
	eq([img('js').hasAttribute('src'), img('far').hasAttribute('src')], [false, false], 'javascript: and off-allowlist not loaded');
	ok(t.$('js').hasAttribute('data-empty'), 'placeholder state');
	const v = t.$('vid').querySelector('video')!;
	eq([v.hasAttribute('src'), v.hasAttribute('poster'), v.controls, v.autoplay], [false, false, false, false], 'video');
	const a = t.$('aud').querySelector('audio')!;
	eq([a.getAttribute('src'), a.controls, a.autoplay], ['https://media.example/a.mp3', false, false], 'audio');
	eq(t.patch([{ op: 'setProps', id: 'ok', props: { src: 'javascript:alert(1)' } }]).ok, false, 'literal javascript: rejected by validation');
	await frame();
	ok(!performance.getEntriesByType('resource').some((e) => (e as PerformanceResourceTiming).initiatorType === 'fetch' && e.name.includes('media.example')), 'no peaks fetch for a cross-origin file');
	t.done();
});

// ---- Media players ----------------------------------------------------------

/** Resolves once `cond()` holds. Polls through a tiny same-origin request, not a timer: under
 * --virtual-time-budget timers fast-forward while media loads in real time, and a pending
 * request pauses virtual time. */
const until = async (cond: () => boolean, what: string, tries = 1500) => {
	for (let i = 0; i < tries; i++) {
		if (cond()) return;
		await fetch('./browser.html', { method: 'HEAD', cache: 'no-store' }).catch(() => {});
	}
	throw new Error(`timed out: ${what}`);
};
const bars = (el: Element, layer = ':not(.g-wave-done)') => [...el.querySelectorAll<HTMLElement>(`.g-wave-bars${layer} .g-wave-bar`)];
const stateOf = (el: Element) => el.querySelector('.g-player, .g-vplayer')!.getAttribute('data-state');

it('audio: custom player over a real <audio> — play button, waveform slider, time', async () => {
	const t = mountDoc([{ id: 'au', type: 'audio', src: speechUrl, title: 'Take 1' }]);
	const el = t.$('au');
	const a = el.querySelector('audio')!;
	await until(() => !el.querySelector('.g-time')!.textContent!.includes('–') && bars(el).length > 0, 'metadata and bars'); // bars follow the first ResizeObserver delivery
	const play = el.querySelector<HTMLButtonElement>('.g-play')!;
	const wave = el.querySelector<HTMLElement>('[role="slider"]')!;
	const n = bars(el).length;
	eq([a.hasAttribute('controls'), a.autoplay, a.preload, a.getAttribute('src')], [false, false, 'metadata', speechUrl], 'real <audio>, no controls');
	eq([play.tagName, play.type, play.getAttribute('aria-label'), stateOf(el)], ['BUTTON', 'button', 'Play', 'idle'], 'play button');
	ok(n >= 24 && n <= 80 && bars(el, '.g-wave-done').length === n, `${n} bars; the played layer mirrors them`);
	eq([wave.tabIndex, wave.getAttribute('aria-label'), wave.getAttribute('aria-valuemin'), wave.getAttribute('aria-valuemax'), wave.getAttribute('aria-valuetext')], [0, 'Seek', '0', '6', '0:00 of 0:06'], 'slider');
	eq([el.querySelector('.g-time')!.textContent, el.querySelector('legend')!.textContent, el.querySelector<HTMLElement>('.g-download')!.hidden], ['0:00 / 0:06', 'Take 1', true], 'time, title, no download by default');
	t.done();
});

it('audio: play/pause button, keyboard seek, speed cycle; one player plays at a time', async () => {
	const t = mountDoc([{ id: 'a1', type: 'audio', src: speechUrl }, { id: 'a2', type: 'video', src: clipUrl }]);
	const [p1, p2] = [t.$('a1'), t.$('a2')];
	const a1 = p1.querySelector('audio')!;
	const v2 = p2.querySelector('video')!;
	a1.muted = v2.muted = true; // muted media may play without a user gesture
	await until(() => a1.readyState >= 1 && v2.readyState >= 1, 'metadata');
	const btn = p1.querySelector<HTMLButtonElement>('.g-play')!;
	btn.click();
	await until(() => !a1.paused && stateOf(p1) === 'playing', 'audio plays');
	eq(btn.getAttribute('aria-label'), 'Pause', 'label while playing');
	p2.querySelector<HTMLButtonElement>('.g-vbig')!.click();
	await until(() => stateOf(p2) === 'playing', 'video plays');
	await until(() => a1.paused && stateOf(p1) === 'paused', 'starting another player pauses the first');
	eq(btn.getAttribute('aria-label'), 'Play', 'first shows Play again');
	p2.querySelector<HTMLButtonElement>('.g-vplay')!.click();
	await until(() => v2.paused, 'video pauses');
	const wave = p1.querySelector<HTMLElement>('[role="slider"]')!;
	const times: number[] = [];
	for (const k of ['Home', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'End', 'Home']) key(wave, k), times.push(a1.currentTime);
	eq(times, [0, 5, a1.duration, a1.duration - 5, a1.duration, 0], 'arrows ±5 s, Home/End');
	key(wave, 'End');
	eq([wave.getAttribute('aria-valuenow'), p1.querySelector('.g-player')!.style.getPropertyValue('--p')], ['6', '1.0000'], 'slider value and progress follow');
	const rate = p1.querySelector<HTMLButtonElement>('.g-rate')!;
	const rates: number[] = [];
	for (let i = 0; i < 5; i++) rate.click(), rates.push(a1.playbackRate);
	eq([rates, rate.textContent], [[1.25, 1.5, 2, 0.75, 1], '1×'], 'speed cycle');
	t.done();
});

it('audio: missing file shows the error state; refused URLs never reach the DOM; download only when asked', async () => {
	const t = mountDoc(
		[
			{ id: 'miss', type: 'audio', src: './no-such-file.wav' },
			{ id: 'js', type: 'audio', src: { bind: 'bad' }, download: true },
			{ id: 'dl', type: 'audio', src: speechUrl, download: true },
		],
		{ bad: 'javascript:alert(1)' },
	);
	await until(() => stateOf(t.$('miss')) === 'error', 'error state');
	const box = t.$('miss').querySelector<HTMLFieldSetElement>('.g-player')!;
	ok(box.disabled && box.querySelector<HTMLButtonElement>('.g-play')!.matches(':disabled'), 'controls disabled');
	ok(getComputedStyle(box.querySelector('.g-player-error')!).display === 'flex' && getComputedStyle(box.querySelector('.g-wave')!).display === 'none', 'error note replaces the waveform');
	const js = t.$('js');
	eq([js.querySelector('audio')!.hasAttribute('src'), js.querySelector('.g-download')!.hasAttribute('href'), stateOf(js)], [false, false, 'error'], 'javascript: src not loaded');
	ok(!t.mount.innerHTML.includes('javascript:'), 'never in the DOM');
	const link = t.$('dl').querySelector<HTMLAnchorElement>('.g-download')!;
	eq([link.hidden, link.getAttribute('href'), link.hasAttribute('download'), link.rel, link.getAttribute('aria-label')], [false, speechUrl, true, 'noopener', 'Download'], 'download link');
	t.patch([{ op: 'setProps', id: 'dl', props: { download: false } }]);
	eq([link.hidden, link.hasAttribute('href')], [true, false], 'gone when download is off');
	t.done();
});

it('audio: real peaks of a same-origin file replace the pseudo-waveform', async () => {
	const t = mountDoc([{ id: 'au', type: 'audio', src: `${speechUrl}?peaks` }]); // a URL not cached by earlier tests
	t.mount.scrollIntoView(); // peaks load only near the viewport
	// speech.wav has digital silence between words: exact zeros, which the pseudo-waveform never has.
	const silent = () => bars(t.$('au')).filter((b) => b.style.getPropertyValue('--h') === '0.000').length;
	await until(() => silent() >= 2, 'real peaks');
	t.done();
});

it('video: poster, big play button, control bar, captions only with a valid URL, keys inside the player', async () => {
	const t = mountDoc(
		[
			{ id: 'v1', type: 'video', src: clipUrl, captions: vttUrl, caption: 'Clip' },
			{ id: 'v2', type: 'video', src: clipUrl, captions: { bind: 'bad' } },
		],
		{ bad: 'javascript:alert(1)' },
	);
	const [p1, p2] = [t.$('v1'), t.$('v2')];
	const v = p1.querySelector('video')!;
	v.muted = true;
	await until(() => v.readyState >= 1, 'metadata');
	eq([v.hasAttribute('controls'), v.autoplay, v.preload, v.playsInline], [false, false, 'metadata', true], 'real <video>, no controls');
	const big = p1.querySelector<HTMLButtonElement>('.g-vbig')!;
	ok(getComputedStyle(big).display !== 'none' && big.getAttribute('aria-label') === 'Play', 'big play button before the first play');
	ok(p1.querySelector('.g-vbar .g-vseek[role="slider"]'), 'seek slider in the control bar');
	eq([...p1.querySelectorAll<HTMLButtonElement>('.g-vbar button')].filter((b) => !b.hidden).map((b) => b.getAttribute('aria-label')), ['Play', 'Unmute', 'Playback speed 1×', 'Captions', 'Full screen'], 'controls');
	const track = v.querySelector('track')!;
	eq([track.getAttribute('src'), track.kind, track.track.mode], [vttUrl, 'subtitles', 'hidden'], 'captions track (drawn by the player)');
	eq([p2.querySelector('track'), p2.querySelector<HTMLElement>('.g-vcc')!.hidden, p2.innerHTML.includes('javascript:')], [null, true, false], 'no track for a refused URL');
	const cue = p1.querySelector<HTMLElement>('.g-vcue')!;
	await until(() => track.readyState === HTMLTrackElement.LOADED, 'captions loaded');
	v.currentTime = 1;
	await until(() => cue.textContent === 'Guten Morgen!', 'active cue shown');
	const box = p1.querySelector<HTMLElement>('.g-vplayer')!;
	box.focus();
	key(box, 'k');
	await until(() => stateOf(p1) === 'playing', 'k plays');
	ok(getComputedStyle(big).display === 'none', 'big button gone while playing');
	key(box, ' ');
	await until(() => stateOf(p1) === 'paused', 'Space pauses');
	const t0 = v.currentTime;
	key(box, 'ArrowRight');
	eq(v.currentTime, Math.min(v.duration, t0 + 5), '→ seeks +5 s');
	key(box, 'm');
	eq(v.muted, false, 'm unmutes');
	key(box, 'ArrowDown');
	eq(Math.round(v.volume * 10), 9, '↓ lowers the volume');
	key(box, 'm');
	eq(v.muted, true, 'm mutes');
	await until(() => p1.querySelector('.g-vmute')!.getAttribute('aria-label') === 'Unmute', 'mute label follows');
	key(box, 'c');
	eq([p1.querySelector('.g-vcc')!.getAttribute('aria-pressed'), cue.hidden], ['false', true], 'c hides captions');
	key(document.body, 'k');
	await frame();
	ok(v.paused, 'keys outside the player are ignored');
	t.done();
});

it('players: removal stops playback and leaves no animation frames or observers', async () => {
	const live = new Set<object>();
	const orig = { RO: window.ResizeObserver, IO: window.IntersectionObserver, raf: window.requestAnimationFrame };
	const tracked = (C: any) =>
		class extends C {
			constructor(...args: any[]) {
				super(...args);
				live.add(this);
			}
			disconnect() {
				live.delete(this);
				super.disconnect();
			}
		};
	let rafs = 0;
	(window as any).ResizeObserver = tracked(orig.RO);
	(window as any).IntersectionObserver = tracked(orig.IO);
	window.requestAnimationFrame = (cb) => (rafs++, orig.raf.call(window, cb));
	try {
		const t = mountDoc([{ id: 'box', type: 'column', children: [{ id: 'au', type: 'audio', src: `${speechUrl}?cleanup` }, { id: 'vi', type: 'video', src: clipUrl }] }]);
		const a = t.$('au').querySelector('audio')!;
		const v = t.$('vi').querySelector('video')!;
		a.muted = v.muted = true;
		await until(() => a.readyState >= 1 && v.readyState >= 1, 'metadata');
		ok(live.size >= 1, 'observers live while mounted');
		await a.play();
		const r0 = rafs;
		await until(() => rafs > r0, 'progress loop requested while playing');
		t.patch([{ op: 'remove', id: 'box' }]);
		ok(a.paused, 'removal paused playback');
		await frame();
		const r1 = rafs;
		await frame();
		await frame();
		eq([live.size, rafs - r1], [0, 0], 'no observers or animation frames after removal');
		t.done();
	} finally {
		(window as any).ResizeObserver = orig.RO;
		(window as any).IntersectionObserver = orig.IO;
		window.requestAnimationFrame = orig.raf;
	}
});

const rendered = (b: Element) => (b as HTMLElement).checkVisibility({ visibilityProperty: true, opacityProperty: true });

it('video: an ended video offers exactly one Replay', async () => {
	const t = mountDoc([{ id: 'v', type: 'video', src: clipUrl }]);
	const el = t.$('v');
	const v = el.querySelector('video')!;
	v.muted = true;
	await until(() => v.readyState >= 1, 'metadata');
	const bar = el.querySelector<HTMLButtonElement>('.g-vplay')!;
	bar.focus();
	v.currentTime = Math.max(0, v.duration - 0.2);
	await v.play();
	await until(() => stateOf(el) === 'ended', 'ended');
	const replays = [...el.querySelectorAll('button')].filter((b) => rendered(b) && /replay/i.test(b.getAttribute('aria-label') ?? ''));
	eq(replays.map((b) => b.className), ['g-media-btn g-vbig'], 'one visible Replay, the centred one');
	ok(rendered(el.querySelector('.g-vbar')!) && rendered(el.querySelector('.g-vseek')!), 'the bar (seek, time) stays');
	eq(document.activeElement, el.querySelector('.g-vbig'), 'focus moved from the hidden bar button to Replay');
	replays[0].click();
	await until(() => stateOf(el) === 'playing', 'Replay plays again');
	eq([bar.getAttribute('aria-label'), rendered(bar)], ['Pause', true], 'the bar button is back as Pause');
	v.pause();
	t.done();
});

it('players: hiding a player (its node or an ancestor) pauses it; showing it does not resume', async () => {
	const t = mountDoc(
		[
			{ id: 'au', type: 'audio', src: `${speechUrl}?hide`, visible: { bind: 'showAudio' } },
			{ id: 'box', type: 'column', visible: { bind: 'showBox' }, children: [{ id: 'vi', type: 'video', src: clipUrl }] },
		],
		{ showAudio: true, showBox: true },
	);
	const a = t.$('au').querySelector('audio')!;
	const v = t.$('vi').querySelector('video')!;
	a.muted = v.muted = true;
	a.loop = v.loop = true;
	await until(() => a.readyState >= 1 && v.readyState >= 1, 'metadata');
	await a.play();
	t.patch([{ op: 'setState', path: 'showAudio', value: false }]);
	await until(() => a.paused && stateOf(t.$('au')) === 'paused', 'hidden audio pauses');
	await v.play(); // pauses nothing else: the audio is already paused
	t.patch([{ op: 'setState', path: 'showBox', value: false }]);
	await until(() => v.paused, 'video in a hidden column pauses');
	t.patch([{ op: 'setState', path: 'showAudio', value: true }, { op: 'setState', path: 'showBox', value: true }]);
	await frame();
	await frame();
	ok(a.paused && v.paused, 'shown again, still paused');
	await a.play();
	await frame();
	ok(!a.paused, 'a visible player plays normally');
	a.pause();
	t.done();
});

it('audio: players of the same file share one waveform request', async () => {
	const url = `${speechUrl}?shared`;
	const orig = window.fetch;
	const fetched: string[] = [];
	window.fetch = (input, init) => (fetched.push(String(input instanceof Request ? input.url : input)), orig.call(window, input, init));
	try {
		const t = mountDoc([{ id: 'a1', type: 'audio', src: url }, { id: 'a2', type: 'audio', src: url }]);
		t.mount.scrollIntoView();
		const silent = (id: string) => bars(t.$(id)).filter((b) => b.style.getPropertyValue('--h') === '0.000').length;
		await until(() => silent('a1') >= 2 && silent('a2') >= 2, 'both show real peaks');
		eq(fetched.filter((u) => u.endsWith('?shared')).length, 1, 'requests for the file');
		t.done();
		// One player gone mid-request does not cancel the other's.
		const u2 = `${speechUrl}?shared2`;
		const t2 = mountDoc([{ id: 'b1', type: 'audio', src: u2 }, { id: 'b2', type: 'audio', src: u2 }]);
		t2.mount.scrollIntoView();
		await until(() => fetched.some((u) => u.endsWith('?shared2')), 'request started');
		t2.patch([{ op: 'remove', id: 'b1' }]);
		const silent2 = () => bars(t2.$('b2')).filter((b) => b.style.getPropertyValue('--h') === '0.000').length;
		await until(() => silent2() >= 2, 'the remaining player still gets its peaks');
		eq(fetched.filter((u) => u.endsWith('?shared2')).length, 1, 'still one request');
		t2.done();
	} finally {
		window.fetch = orig;
	}
});

it('chart: one mark per valid point, accessible name, palette classes, redraw on data change', async () => {
	const data = [{ label: 'a', value: 1 }, { label: 'b', value: -2 }, { label: 'c', value: 3 }, { label: 'bad', value: 'x' }, { value: 5 }];
	const t = mountDoc(
		[
			{ id: 'bar', type: 'chart', kind: 'bar', data, title: 'Sales' },
			{ id: 'line', type: 'chart', kind: 'line', data: { bind: 'series' } },
			{ id: 'area', type: 'chart', kind: 'area', data },
			{ id: 'pie', type: 'chart', kind: 'pie', data: Array.from({ length: 11 }, (_, i) => ({ label: `s${i}`, value: i + 1 })) },
			{ id: 'none', type: 'chart', data: [] },
		],
		{ series: data },
	);
	const marks = (id: string) => t.$(id).querySelectorAll('.g-chart-mark').length;
	eq([marks('bar'), marks('line'), marks('area'), marks('pie')], [4, 4, 4, 8], 'marks (invalid points dropped, pie folds to 8)');
	const svg = t.$('bar').querySelector('svg')!;
	eq([svg.namespaceURI, svg.getAttribute('role')], ['http://www.w3.org/2000/svg', 'img'], 'svg img');
	ok(svg.getAttribute('aria-label')!.startsWith('Sales: a 1, b -2, c 3'), 'aria-label summarizes data');
	ok(t.$('bar').querySelector('.g-chart-mark title')!.textContent === 'a: 1', 'per-mark title');
	eq(t.$('pie').querySelectorAll('.g-chart-key').length, 8, 'pie legend');
	ok(t.$('pie').querySelector('.g-chart-key')!.textContent!.startsWith('s10'), 'pie sorted by size');
	ok(getComputedStyle(t.$('pie').querySelector('.g-chart-mark')!).fill !== 'rgb(0, 0, 0)', 'palette color applied');
	eq(t.$('none').textContent, 'No data', 'empty chart');
	t.patch([{ op: 'setState', path: 'series', value: [{ label: 'z', value: 9 }] }]);
	await frame();
	eq(marks('line'), 1, 'redrawn from state');
	t.done();
});

it('visible=false hides any component; feedback components are accessible', async () => {
	const t = mountDoc(
		[
			{ id: 'al', type: 'alert', tone: 'error', title: 'Oops', text: 'Bad', visible: { bind: 'show' } },
			{ id: 'sp', type: 'spinner' },
			{ id: 'sk', type: 'skeleton', lines: 2 },
			{ id: 'tip', type: 'tooltip', text: 'Helpful', children: [{ id: 'tb', type: 'button', text: 'Hover' }] },
			{ id: 'st', type: 'statistic', label: 'Users', value: { bind: 'users' }, change: '+5%', trend: 'up' },
			{ id: 'li', type: 'list', ordered: true, items: ['x', { title: 'T', description: 'D', badge: 'new' }] },
			{ id: 'pr', type: 'progress', value: 0.5, label: 'Half' },
		],
		{ show: false, users: 1234 },
	);
	await frame();
	ok(t.$('al').hidden && getComputedStyle(t.$('al')).display === 'none', 'hidden by binding');
	t.patch([{ op: 'setState', path: 'show', value: true }]);
	ok(!t.$('al').hidden, 'shown');
	eq(t.$('al').getAttribute('role'), 'alert', 'error alert role');
	eq([t.$('sp').getAttribute('role'), t.$('sp').getAttribute('aria-label')], ['status', 'Loading'], 'spinner');
	eq(t.$('sk').querySelectorAll('.g-skeleton-bar').length, 2, 'skeleton lines');
	const tipId = t.$('tip').querySelector('[role="tooltip"]')!.id;
	eq(t.$('tb').getAttribute('aria-describedby'), tipId, 'tooltip describes its child');
	eq(t.$('st').querySelector('.g-stat-value')!.textContent, '1234', 'numbers coerced to text');
	eq([t.$('li').querySelector('ol')!.children.length, t.$('li').querySelector('.g-badge')!.textContent], [2, 'new'], 'list');
	eq(t.$('pr').querySelector('.g-progress-value')!.textContent, '50%', 'progress percent');
	t.patch([{ op: 'setProps', id: 'tip', props: { visible: false } }]);
	ok(t.$('tip').hidden, 'container hidden');
	t.done();
});

it('removal cleans up observers and bindings of the new components', async () => {
	const t = mountDoc(
		[
			{ id: 'box', type: 'card', children: [
				{ id: 'tabs', type: 'tabs', bind: 'tab', children: [{ id: 'ta', type: 'tab', label: 'A', children: [{ id: 'tx', type: 'text', text: { bind: 'v' } }] }] },
				{ id: 'ch', type: 'chart', data: { bind: 'pts' } },
				{ id: 'sl', type: 'slider', bind: 'n' },
			] },
		],
		{ tab: 'ta', v: 'x', pts: [{ label: 'a', value: 1 }], n: 1 },
	);
	await frame();
	const [tabs, tx, ch] = [t.$('tabs'), t.$('tx'), t.$('ch')];
	t.patch([{ op: 'remove', id: 'box' }]);
	ok(!t.mount.querySelector('[data-id="tabs"], [data-id="ch"]'), 'removed');
	tabs.querySelector('.g-tabs-panels')!.append(document.createElement('div')); // observer disconnected: no sync
	t.patch([{ op: 'setState', path: 'v', value: 'y' }, { op: 'setState', path: 'pts', value: [] }]);
	await frame();
	eq([tx.textContent, ch.querySelectorAll('.g-chart-mark').length, t.errors], ['x', 1, []], 'no updates or errors after removal');
	t.done();
});

it('toaster: polite live region, at most 3, dismissable, auto-dismiss', async () => {
	const box = document.createElement('div');
	document.body.append(box);
	const toast = createToaster(box);
	eq([box.getAttribute('aria-live'), box.classList.contains('g-toaster')], ['polite', true], 'region');
	for (const n of ['1', '2', '3', '4']) toast(`t${n}`, n === '4' ? 'error' : 'bogus');
	eq([...box.children].map((c) => c.textContent!.replace('×', '')), ['t2', 't3', 't4'], 'oldest dropped');
	eq([(box.children[0] as HTMLElement).dataset.tone, box.children[2].getAttribute('role')], ['info', 'alert'], 'tone normalized; errors assertive');
	box.querySelector<HTMLButtonElement>('.g-close')!.click();
	eq(box.children.length, 2, 'dismissed');
	box.remove();
});

it('theme: brand tokens applied via CSSOM, appearance switches schemes', async () => {
	const root = document.documentElement;
	const css = (k: string) => getComputedStyle(root).getPropertyValue(k).trim();
	applyTheme({ primaryColor: '#ffff00' }, 'dark');
	eq([root.dataset.theme, css('--color-primary'), css('--color-background')], ['dark', deriveTokens({ primaryColor: '#ffff00' }, 'dark')['--color-primary'], '#0e0e10'], 'dark brand');
	setAppearance('light');
	eq([css('--color-primary'), css('--color-background')], [deriveTokens({ primaryColor: '#ffff00' }, 'light')['--color-primary'], '#f7f7f8'], 'light brand (adjusted)');
	ok(!document.querySelector('style') && !root.hasAttribute('style'), 'no <style> element or style attribute');
	applyTheme({}, 'system');
	eq(css('--color-primary'), '#2563eb', 'reset');
	root.removeAttribute('data-theme');
});

it('the gallery document renders every component without errors', async () => {
	const mount = document.createElement('div');
	document.body.append(mount);
	const errors: string[] = [];
	const rt = createRuntime({ mount, onError: (m) => errors.push(m) });
	eq(rt.host.applyDocument(gallery).ok, true, 'valid');
	await frame();
	eq(errors, [], 'no render errors');
	ok(!mount.querySelector('.g-unknown'), 'no unknown components');
	const g = rt.host.guide();
	ok(g.length <= 5600, `guide is ${g.length} chars`);
	(window as any).__guideLength = g.length;
	rt.destroy();
	mount.remove();
});

(async () => {
	await preloadComponents(); // lazy components (charts, media…) mount synchronously below
	for (const [name, fn] of cases) {
		try {
			await fn();
			results.push({ name });
		} catch (e) {
			results.push({ name, error: (e as Error).message });
		}
	}
	const failed = results.filter((r) => r.error);
	const out = document.createElement('pre');
	out.id = 'result';
	out.textContent = `${failed.length ? 'FAIL' : 'PASS'} ${results.length - failed.length}/${results.length}\n` + failed.map((f) => `✗ ${f.name}: ${f.error}`).join('\n') + `\nguide: ${(window as any).__guideLength} chars`;
	document.body.append(out);
})();
