import { describe, expect, test } from 'bun:test';
import { LIMITS, type ValidateOptions, checkPath, validateDocument, validatePatch, validateUrl } from '../src/core/protocol.ts';
import { describeComponents, getComponent } from '../src/core/registry.ts';

const opts: ValidateOptions = { lookup: getComponent };

const lesson = () => ({
	version: 1,
	id: 'lesson',
	revision: 1,
	state: { answer: '', progress: 0.6 },
	root: {
		id: 'root',
		type: 'column',
		children: [
			{ id: 'heading', type: 'heading', text: 'English Practice' },
			{ id: 'progress', type: 'progress', value: { bind: 'progress' } },
			{ id: 'question', type: 'text', text: 'Translate this sentence' },
			{ id: 'answer', type: 'input', bind: 'answer' },
			{ id: 'submit', type: 'button', text: 'Submit', action: { type: 'dispatch', name: 'check_answer' } },
		],
	},
});

const errorsOf = (doc: unknown) => {
	const r = validateDocument(doc, opts);
	return r.ok ? [] : r.errors;
};

describe('documents', () => {
	test('the draft lesson is valid', () => {
		expect(errorsOf(lesson())).toEqual([]);
	});

	test('unsupported version is rejected with a clear error', () => {
		const errs = errorsOf({ ...lesson(), version: 2 });
		expect(errs[0]).toContain('unsupported protocol version 2');
	});

	test('duplicate ids are rejected with a location', () => {
		const doc = lesson();
		doc.root.children[2].id = 'heading';
		expect(errorsOf(doc)).toEqual(['root.children[2] (id "heading"): duplicate id "heading"']);
	});

	test('unknown prop on a known component is an error', () => {
		const doc = lesson() as any;
		doc.root.children[4].onclick = 'alert(1)';
		expect(errorsOf(doc)).toEqual(['root.children[4] (id "submit"): unknown prop "onclick" for "button"']);
	});

	test('unknown component type is accepted but its children are validated', () => {
		const doc = lesson() as any;
		doc.root.children.push({ id: 'future', type: 'hologram', anything: { deep: 1 }, children: [{ id: 'bad id!', type: 'text', text: 'x' }] });
		expect(errorsOf(doc)).toEqual([expect.stringContaining('root.children[5].children[0]: id must match')]);
		doc.root.children[5].children[0].id = 'ok';
		expect(errorsOf(doc)).toEqual([]);
	});

	test('wrong prop types, bad enum, children on leaf', () => {
		const doc = lesson() as any;
		doc.root.children[0].text = 5;
		doc.root.children[4].variant = 'neon';
		doc.root.children[2].children = [{ id: 'c', type: 'text', text: 'x' }];
		const errs = errorsOf(doc);
		expect(errs).toContain('root.children[0] (id "heading"): prop "text": must be a string');
		expect(errs.some((e) => e.includes('prop "variant": must be one of'))).toBe(true);
		expect(errs).toContain('root.children[2] (id "question"): "text" takes no children');
	});

	test('missing required prop', () => {
		const doc = lesson() as any;
		delete doc.root.children[0].text;
		expect(errorsOf(doc)).toEqual(['root.children[0] (id "heading"): missing required prop "text"']);
	});

	test('expressions are validated; non-bindable props refuse them', () => {
		const doc = lesson() as any;
		doc.root.children[0].text = { text: 'Score {score} of {__proto__}' };
		doc.root.children[3].inputType = { bind: 'kind' };
		const errs = errorsOf(doc);
		expect(errs.some((e) => e.includes('forbidden state path segment "__proto__"'))).toBe(true);
		expect(errs.some((e) => e.includes('prop "inputType": does not accept expressions'))).toBe(true);
	});

	test('expression depth is limited', () => {
		let e: unknown = { bind: 'x' };
		for (let i = 0; i < 10; i++) e = { not: e };
		const doc = lesson() as any;
		doc.root.children[0].visible = e;
		expect(errorsOf(doc).some((x) => x.includes('nested deeper than 8'))).toBe(true);
	});

	test('input bind must be a writable path', () => {
		const doc = lesson() as any;
		doc.root.children[3].bind = '$busy';
		expect(errorsOf(doc)[0]).toContain('read-only');
		doc.root.children[3].bind = 'a.constructor.prototype';
		expect(errorsOf(doc)[0]).toContain('forbidden');
	});

	test('actions are validated strictly', () => {
		const doc = lesson() as any;
		const button = doc.root.children[4];
		button.action = { type: 'eval', code: 'x' };
		expect(errorsOf(doc)[0]).toContain('unknown action type "eval"');
		button.action = { type: 'dispatch', name: 'Bad Name' };
		expect(errorsOf(doc)[0]).toContain('"name" must match');
		button.action = { type: 'open', url: 'javascript:alert(1)' };
		expect(errorsOf(doc)[0]).toContain('url must be https');
		button.action = { type: 'setState', path: '$busy', value: false };
		expect(errorsOf(doc)[0]).toContain('read-only');
		button.action = [{ type: 'setState', path: 'a', value: 1, extra: 1 }];
		expect(errorsOf(doc)[0]).toContain('unknown field "extra"');
		button.action = [
			{ type: 'if', when: { gt: [{ bind: 'n' }, 2] }, then: { type: 'toast', text: { text: 'n={n}' }, tone: 'success' } },
			{ type: 'call', capability: 'save', params: { v: { bind: 'answer' } }, confirm: 'Save?' },
			{ type: 'increment', path: 'n', by: 2 },
			{ type: 'toggle', path: 'open' },
		];
		expect(errorsOf(doc)).toEqual([]);
	});

	test('speak and copy: text required (any expression); lang a BCP 47 tag or an expression', () => {
		const doc = lesson() as any;
		const button = doc.root.children[4];
		for (const action of [
			{ type: 'speak', text: 'Ich lerne.' },
			{ type: 'speak', text: { bind: 'answer' }, lang: 'de-DE' },
			{ type: 'speak', text: { text: '{answer}' }, lang: { bind: 'lang' } },
			{ type: 'speak', text: 'x', lang: 'zh-Hant-TW' },
			{ type: 'copy', text: { bind: 'answer' } },
		]) {
			button.action = action;
			expect(errorsOf(doc)).toEqual([]);
		}
		button.action = { type: 'speak' };
		expect(errorsOf(doc)[0]).toContain('missing "text"');
		button.action = { type: 'speak', text: 'x', lang: 'German!' };
		expect(errorsOf(doc)[0]).toContain('BCP 47');
		button.action = { type: 'speak', text: 'x', lang: 7 };
		expect(errorsOf(doc)[0]).toContain('"lang" must be a language tag or an expression');
		button.action = { type: 'copy', text: 'x', lang: 'de' };
		expect(errorsOf(doc)[0]).toContain('unknown field "lang"');
		button.action = { type: 'speak', text: { if: 1 } };
		expect(errorsOf(doc).length).toBeGreaterThan(0);
	});

	test('dispatch label: a string of at most 200 characters or an expression', () => {
		const doc = lesson() as any;
		const button = doc.root.children[4];
		for (const label of ['Submitted the answer', { text: 'Answered {answer}' }, 'x'.repeat(200)]) {
			button.action = { type: 'dispatch', name: 'check_answer', label };
			expect(errorsOf(doc)).toEqual([]);
		}
		button.action = { type: 'dispatch', name: 'check_answer', label: 'x'.repeat(201) };
		expect(errorsOf(doc)[0]).toContain('"label" must be at most 200 characters');
		button.action = { type: 'dispatch', name: 'check_answer', label: 5 };
		expect(errorsOf(doc)[0]).toContain('"label" must be a string or an expression');
		button.action = { type: 'dispatch', name: 'check_answer', label: { bogus: 1 } };
		expect(errorsOf(doc)[0]).toContain('"label" must be a string or an expression');
		button.action = { type: 'dispatch', name: 'check_answer', label: { text: 1 } };
		expect(errorsOf(doc).length).toBeGreaterThan(0);
	});

	test('XSS-ish strings are just strings (rendered as text later)', () => {
		const doc = lesson() as any;
		doc.root.children[0].text = '<img src=x onerror=alert(1)>';
		expect(errorsOf(doc)).toEqual([]);
	});

	test('oversized and over-deep documents are rejected', () => {
		let node: any = { id: 'n0', type: 'column' };
		const root = node;
		for (let i = 1; i <= LIMITS.depth; i++) {
			const child = { id: `n${i}`, type: 'column' };
			node.children = [child];
			node = child;
		}
		expect(errorsOf({ version: 1, id: 'd', revision: 1, root })[0]).toContain('deeper than 32');

		const many = { id: 'root', type: 'column', children: Array.from({ length: LIMITS.nodes }, (_, i) => ({ id: `t${i}`, type: 'text', text: 'x' })) };
		expect(errorsOf({ version: 1, id: 'd', revision: 1, root: many })[0]).toContain('more than 2000 nodes');

		const big = { id: 'root', type: 'text', text: 'x'.repeat(LIMITS.messageBytes) };
		expect(errorsOf({ version: 1, id: 'd', revision: 1, root: big })[0]).toContain('limit is');

		const long = { id: 'root', type: 'text', text: 'x'.repeat(LIMITS.string + 1) };
		expect(errorsOf({ version: 1, id: 'd', revision: 1, root: long })[0]).toContain('longer than 20000');
	});

	test('state must be JSON without reserved keys', () => {
		expect(errorsOf({ ...lesson(), state: { $busy: true } })[0]).toContain('read-only');
		expect(errorsOf({ ...lesson(), state: JSON.parse('{"a":{"__proto__":{"x":1}}}') })[0]).toContain('__proto__');
		expect(errorsOf({ ...lesson(), state: { a: Number.NaN } })[0]).toContain('finite');
		expect(errorsOf({ ...lesson(), state: { a: () => 1 } })[0]).toContain('not a JSON value');
	});

	test('non-objects never throw', () => {
		for (const v of [null, undefined, 1, 'x', [], { version: 1 }, { version: 1, id: 'a', revision: 1, root: null }]) {
			expect(validateDocument(v, opts).ok).toBe(false);
		}
	});
});

describe('patches', () => {
	test('envelope validation', () => {
		expect(validatePatch({ type: 'patch', document: 'lesson', baseRevision: 1, operations: [] }).ok).toBe(true);
		const r = validatePatch({ type: 'patch', document: 'lesson', baseRevision: 2, revision: 2, operations: [{ op: 'explode' }, { op: 'setState', path: '__proto__.x', value: 1 }] });
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.errors).toContain('patch: "revision" must be an integer greater than "baseRevision"');
			expect(r.errors.some((e) => e.startsWith('operations[0]: "op" must be one of'))).toBe(true);
			expect(r.errors.some((e) => e.startsWith('operations[1]: forbidden'))).toBe(true);
		}
	});

	test('too many operations', () => {
		const operations = Array.from({ length: LIMITS.ops + 1 }, () => ({ op: 'remove', id: 'x' }));
		const r = validatePatch({ type: 'patch', document: 'd', baseRevision: 1, operations });
		expect(r.ok).toBe(false);
	});
});

describe('paths and urls', () => {
	test('paths', () => {
		expect(checkPath('a.b.0.c', true)).toBeNull();
		expect(checkPath('$busy', false)).toBeNull();
		expect(checkPath('$busy', true)).toContain('read-only');
		expect(checkPath('a.__proto__', true)).toContain('forbidden');
		expect(checkPath('prototype', false)).toContain('forbidden');
		expect(checkPath('a..b', true)).toContain('invalid');
		expect(checkPath(Array(17).fill('a').join('.'), true)).toContain('segments');
	});

	test('urls', () => {
		expect(validateUrl('https://example.com/a?b=1', 'link')).toBe('https://example.com/a?b=1');
		expect(validateUrl('/img/a.png', 'image')).toBe('/img/a.png');
		expect(validateUrl('data:image/png;base64,iVBORw0KGgo=', 'image')).not.toBeNull();
		for (const bad of [
			'javascript:alert(1)',
			'JaVaScRiPt:alert(1)',
			' javascript:alert(1)',
			'java\tscript:alert(1)',
			'http://example.com',
			'//evil.com/x',
			'/\\evil.com',
			'data:text/html;base64,PHNjcmlwdD4=',
			'data:image/svg+xml;base64,PHN2Zz4=',
			'blob:https://example.com/uuid',
			'https://user:pw@example.com',
			'vbscript:x',
		]) {
			expect(validateUrl(bad, 'image')).toBeNull();
		}
		expect(validateUrl('data:image/png;base64,iVBORw0KGgo=', 'link')).toBeNull();
		expect(validateUrl('https://a.com/x', 'link', ['https://b.com'])).toBeNull();
		expect(validateUrl('https://b.com/x', 'link', ['https://b.com'])).toBe('https://b.com/x');
	});
});

test('describeComponents lists types, enum values and docs', () => {
	const text = describeComponents();
	expect(text).toContain('button — Push button that runs an action.');
	expect(text).toContain('variant: "primary"|"secondary"|"ghost"|"danger" = "primary"');
	expect(text).toContain('bind: path — state path holding the value (two-way)');
});
