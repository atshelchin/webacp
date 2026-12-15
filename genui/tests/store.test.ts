import { describe, expect, test } from 'bun:test';
import { Store, evaluate, related } from '../src/core/store.ts';

const manual = () => {
	const queue: (() => void)[] = [];
	return { schedule: (fn: () => void) => void queue.push(fn), run: () => queue.splice(0).forEach((f) => f()), queue };
};

describe('store', () => {
	test('get / set nested paths and array indexes', () => {
		const s = new Store({ a: { b: [1, 2] } });
		expect(s.get('a.b.1')).toBe(2);
		expect(s.set('a.b.2', 3)).toBe(true);
		expect(s.get('a.b')).toEqual([1, 2, 3]);
		expect(s.set('x.y.z', 'deep')).toBe(true);
		expect(s.get('x')).toEqual({ y: { z: 'deep' } });
		expect(s.get('a.b.x')).toBeUndefined();
		expect(s.get('missing.path')).toBeUndefined();
	});

	test('refuses impossible writes and sparse arrays', () => {
		const s = new Store({ n: 1, list: [] });
		expect(s.set('n.x', 1)).toBe(false);
		expect(s.set('list.5', 1)).toBe(false);
		expect(s.set('list.abc', 1)).toBe(false);
		expect(s.get('n')).toBe(1);
	});

	test('null is a value, not a failure', () => {
		const m = manual();
		const s = new Store({ n: 5, deep: { v: 1 }, list: [1, 2] }, m.schedule);
		const seen: string[][] = [];
		s.subscribe((changed) => seen.push([...changed]));
		expect(s.set('n', null)).toBe(true);
		expect(s.get('n')).toBeNull();
		expect(s.set('deep.v', null)).toBe(true);
		expect(s.set('list.1', null)).toBe(true);
		expect(s.set('fresh', null)).toBe(true);
		expect(s.snapshot()).toEqual({ n: null, deep: { v: null }, list: [1, null], fresh: null });
		m.run();
		expect(seen).toEqual([['n', 'deep.v', 'list.1', 'fresh']]);
		// Writing null over null is a no-op; a null parent is still not a container for a sparse write.
		expect(s.set('n', null)).toBe(true);
		expect(m.queue.length).toBe(0);
		expect(s.set('list.9', null)).toBe(false);
		expect(s.set('n', 3)).toBe(true);
		expect(s.get('n')).toBe(3);
		// calc still treats null as 0.
		s.set('n', null);
		expect(evaluate({ calc: 'n + 1' }, (p) => s.get(p))).toBe(1);
	});

	test('is immune to prototype pollution', () => {
		const s = new Store({});
		for (const p of ['__proto__.polluted', 'constructor.prototype.polluted', 'a.__proto__.polluted', 'prototype.polluted', '__proto__']) {
			expect(s.set(p, true)).toBe(false);
		}
		expect(({} as any).polluted).toBeUndefined();
		expect(Object.prototype.hasOwnProperty('polluted')).toBe(false);
		// Reading inherited members must not leak them either.
		expect(s.get('toString')).toBeUndefined();
		expect(s.get('constructor')).toBeUndefined();
		// A JSON-parsed "__proto__" key stays an own property after cloning.
		const t = new Store(JSON.parse('{"a":{"b":1}}'));
		t.set('a.c', 2);
		expect(Object.getPrototypeOf(t.get('a') as object)).toBe(Object.prototype);
	});

	test('copy-on-write: values read earlier never change', () => {
		const s = new Store({ list: [{ v: 1 }] });
		const before = s.get('list');
		s.set('list.0.v', 2);
		expect(before).toEqual([{ v: 1 }]);
		expect(s.get('list')).toEqual([{ v: 2 }]);
		const value = { k: 1 };
		s.set('obj', value);
		value.k = 99;
		expect(s.get('obj.k')).toBe(1);
	});

	test('batched notification with changed paths; no-op writes do not notify', () => {
		const m = manual();
		const s = new Store({ a: 1 }, m.schedule);
		const seen: string[][] = [];
		const off = s.subscribe((changed) => seen.push([...changed]));
		s.set('a', 2);
		s.set('b.c', 3);
		s.set('a', 2);
		expect(m.queue.length).toBe(1);
		expect(seen).toEqual([]);
		m.run();
		expect(seen).toEqual([['a', 'b.c']]);
		s.set('a', 2);
		expect(m.queue.length).toBe(0);
		off();
		s.set('a', 5);
		m.run();
		expect(seen.length).toBe(1);
	});

	test('flush delivers synchronously', () => {
		const m = manual();
		const s = new Store({}, m.schedule);
		let calls = 0;
		s.subscribe(() => calls++);
		s.set('x', 1);
		s.flush();
		expect(calls).toBe(1);
		m.run();
		expect(calls).toBe(1);
	});

	test('replace keeps runtime keys; snapshot hides them', () => {
		const s = new Store({ $busy: true, a: 1 });
		s.replace({ b: 2 });
		expect(s.get('$busy')).toBe(true);
		expect(s.get('a')).toBeUndefined();
		expect(s.snapshot()).toEqual({ b: 2 });
	});
});

describe('expressions', () => {
	const state = new Store({ score: 3, total: 5, name: 'Ada', on: true, list: [1, 2], empty: '' });
	const read = (p: string) => state.get(p);

	test('operators', () => {
		expect(evaluate({ bind: 'score' }, read)).toBe(3);
		expect(evaluate({ not: { bind: 'on' } }, read)).toBe(false);
		expect(evaluate({ and: [{ bind: 'on' }, { gt: [{ bind: 'score' }, 2] }] }, read)).toBe(true);
		expect(evaluate({ or: [{ bind: 'empty' }, { bind: 'missing' }] }, read)).toBe(false);
		expect(evaluate({ eq: [{ bind: 'list' }, [1, 2]] }, read)).toBe(true);
		expect(evaluate({ ne: [{ bind: 'name' }, 'Ada'] }, read)).toBe(false);
		expect(evaluate({ lte: [{ bind: 'score' }, { bind: 'total' }] }, read)).toBe(true);
		expect(evaluate({ lt: ['a', 1] }, read)).toBe(false);
		expect(evaluate({ if: { bind: 'on' }, then: 'yes', else: 'no' }, read)).toBe('yes');
		expect(evaluate({ if: { bind: 'empty' }, then: 'yes' }, read)).toBeNull();
		expect(evaluate({ text: 'Score {score} of {total}, {name}! {missing}{nope' }, read)).toBe('Score 3 of 5, Ada! {nope');
		expect(evaluate('literal', read)).toBe('literal');
		expect(evaluate({ a: 1 }, read)).toEqual({ a: 1 });
	});

	test('dependency tracking follows the evaluated branch', () => {
		const deps: string[] = [];
		evaluate({ if: { bind: 'on' }, then: { bind: 'score' }, else: { bind: 'total' } }, read, deps);
		expect(deps).toEqual(['on', 'score']);
		const d2: string[] = [];
		evaluate({ text: '{name} {list.0}' }, read, d2);
		expect(d2).toEqual(['name', 'list.0']);
	});

	test('refuses forbidden paths and excessive depth at evaluation time too', () => {
		expect(evaluate({ bind: '__proto__' }, read)).toBeNull();
		let e: unknown = { bind: 'on' };
		for (let i = 0; i < 12; i++) e = { not: e };
		const deps: string[] = [];
		evaluate(e, read, deps);
		expect(deps).toEqual([]);
	});

	test('related paths', () => {
		expect(related('a.b', 'a')).toBe(true);
		expect(related('a', 'a.b')).toBe(true);
		expect(related('a.b', 'a.bc')).toBe(false);
		expect(related('x', '')).toBe(true);
	});
});
