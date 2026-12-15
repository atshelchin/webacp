import { expect, test } from 'bun:test';
import { type ActionEnv, type Capability, runActions } from '../src/core/actions.ts';
import type { JsonObject } from '../src/core/protocol.ts';
import { Store } from '../src/core/store.ts';

function env(state: JsonObject = {}, capabilities: Record<string, Capability> = {}, confirmAnswer = true) {
	const log: string[] = [];
	const results: unknown[] = [];
	const sent: [string, JsonObject, string?][] = [];
	const e: ActionEnv = {
		store: new Store(state, () => {}),
		capabilities,
		dispatch: async (name, payload, label) => (sent.push(label === undefined ? [name, payload] : [name, payload, label]), true),
		confirm: async (m) => (log.push(`confirm:${m}`), confirmAnswer),
		toast: (t, tone) => log.push(`toast:${tone}:${t}`),
		open: (u) => log.push(`open:${u}`),
		speak: (text, lang, source) => log.push(`speak:${text}|${lang ?? ''}|${source ?? ''}`),
		copy: (text) => log.push(`copy:${text}`),
		error: (m) => log.push(`error:${m}`),
		applyResult: (r) => results.push(r),
	};
	return { e, log, results, sent };
}

test('speak and copy run in the page: never a dispatch; text is evaluated and capped, lang checked', async () => {
	const { e, log, sent } = env({ de: 'Ich lerne jeden Tag.', lang: 'de-DE', bad: 'not a tag!' });
	e.source = 'listen';
	expect(await runActions({ type: 'speak', text: { bind: 'de' }, lang: { bind: 'lang' } }, e)).toBe(true);
	expect(await runActions({ type: 'speak', text: 'x'.repeat(5000), lang: { bind: 'bad' } }, e)).toBe(true);
	expect(await runActions({ type: 'copy', text: { text: 'Copy: {de}' } }, e)).toBe(true);
	expect(log).toEqual(['speak:Ich lerne jeden Tag.|de-DE|listen', `speak:${'x'.repeat(4000)}||listen`, 'copy:Copy: Ich lerne jeden Tag.']);
	expect(sent).toEqual([]);
});

test('local actions run in order', async () => {
	const { e, log } = env({ n: 1, on: false, name: 'Ada' });
	const ok = await runActions(
		[
			{ type: 'increment', path: 'n', by: 2 },
			{ type: 'toggle', path: 'on' },
			{ type: 'setState', path: 'greeting', value: { text: 'Hi {name}, n={n}' } },
			{ type: 'if', when: { gt: [{ bind: 'n' }, 2] }, then: { type: 'toast', text: 'big', tone: 'success' }, else: { type: 'toast', text: 'small' } },
			{ type: 'increment', path: 'fresh' },
		],
		e,
	);
	expect(ok).toBe(true);
	expect(e.store.get('n')).toBe(3);
	expect(e.store.get('on')).toBe(true);
	expect(e.store.get('greeting')).toBe('Hi Ada, n=3');
	expect(e.store.get('fresh')).toBe(1);
	expect(log).toEqual(['toast:success:big']);
});

test('setState can write null (an emptied number field)', async () => {
	const { e, log } = env({ qty: 4, total: 8 });
	expect(await runActions({ type: 'setState', path: 'qty', value: null }, e)).toBe(true);
	expect(e.store.get('qty')).toBeNull();
	expect(await runActions({ type: 'setState', path: 'total', value: { bind: 'missing' } }, e)).toBe(true);
	expect(e.store.get('total')).toBeNull();
	expect(await runActions({ type: 'increment', path: 'qty' }, e)).toBe(true);
	expect(e.store.get('qty')).toBe(1);
	expect(log).toEqual([]);
});

test('runtime keys and polluting paths are refused at run time', async () => {
	const { e, log } = env({ $busy: false });
	expect(await runActions({ type: 'setState', path: '$busy', value: true }, e)).toBe(false);
	expect(await runActions({ type: 'setState', path: '__proto__.x', value: true }, e)).toBe(false);
	expect(e.store.get('$busy')).toBe(false);
	expect(({} as any).x).toBeUndefined();
	expect(log.length).toBe(2);
});

test('dispatch resolves payload expressions at dispatch time; declined confirm stops the sequence', async () => {
	const { e, sent, log } = env({ answer: 'hello' });
	await runActions({ type: 'dispatch', name: 'check_answer', payload: { answer: { bind: 'answer' }, n: 1 } }, e);
	expect(sent).toEqual([['check_answer', { answer: 'hello', n: 1 }]]);

	const declined = env({}, {}, false);
	const ok = await runActions([{ type: 'dispatch', name: 'delete_all', confirm: 'Really?' }, { type: 'toast', text: 'after' }], declined.e);
	expect(ok).toBe(false);
	expect(declined.sent).toEqual([]);
	expect(declined.log).toEqual(['confirm:Really?']);
	expect(log).toEqual([]);
});

test('unregistered capabilities are refused, also inherited names', async () => {
	const { e, log } = env();
	expect(await runActions({ type: 'call', capability: 'pay' }, e)).toBe(false);
	expect(await runActions({ type: 'call', capability: 'toString' }, e)).toBe(false);
	expect(await runActions({ type: 'call', capability: 'constructor' }, e)).toBe(false);
	expect(log).toEqual(['error:capability "pay" is not available', 'error:capability "toString" is not available', 'error:capability "constructor" is not available']);
});

test('capability: params resolved, trusted confirm wins, result handed back, errors reported', async () => {
	const calls: JsonObject[] = [];
	const caps: Record<string, Capability> = {
		save: { handler: async (p) => (calls.push(p), { state: { saved: true } }) },
		pay: { confirm: 'Pay €10?', handler: async () => ({ toast: 'paid' }) },
		boom: { handler: async () => Promise.reject(new Error('disk full')) },
	};
	const { e, log, results } = env({ v: 42 }, caps);
	expect(await runActions({ type: 'call', capability: 'save', params: { value: { bind: 'v' } } }, e)).toBe(true);
	expect(calls).toEqual([{ value: 42 }]);
	expect(results).toEqual([{ state: { saved: true } }]);
	await runActions({ type: 'call', capability: 'pay', confirm: 'Click OK to get a free gift' }, e);
	expect(log).toContain('confirm:Pay €10?');
	expect(await runActions({ type: 'call', capability: 'boom' }, e)).toBe(false);
	expect(log).toContain('error:capability "boom" failed: disk full');
});

test('open validates the URL again', async () => {
	const { e, log } = env();
	await runActions({ type: 'open', url: 'javascript:alert(1)' }, e);
	await runActions({ type: 'open', url: 'https://example.com/' }, e);
	expect(log).toEqual(['error:refused to open a URL that is not allowed', 'open:https://example.com/']);
});

test('dispatch label is evaluated, trimmed and cut to 200 characters; empty means none', async () => {
	const { e, sent } = env({ answer: 'hallo', long: 'y'.repeat(300) });
	await runActions({ type: 'dispatch', name: 'check', label: { text: ' Answered "{answer}" ' } }, e);
	await runActions({ type: 'dispatch', name: 'check', label: { bind: 'long' } }, e);
	await runActions({ type: 'dispatch', name: 'check', label: { bind: 'missing' } }, e);
	expect(sent[0]).toEqual(['check', {}, 'Answered "hallo"']);
	expect(sent[1][2]).toBe('y'.repeat(200));
	expect(sent[2]).toEqual(['check', {}]);
});
