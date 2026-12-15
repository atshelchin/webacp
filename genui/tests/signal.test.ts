import { expect, test } from 'bun:test';
import { batch, computed, effect, signal } from '../src/signal.ts';

test('signal: get, set, update, peek; equal values do not notify', () => {
	const n = signal(1);
	const seen: number[] = [];
	effect(() => void seen.push(n.get()));
	n.set(2);
	n.update((v) => v + 1);
	n.set(3);
	expect(seen).toEqual([1, 2, 3]);
	expect(n.peek()).toBe(3);
});

test('computed is lazy, cached while observed, and tracks dynamically', () => {
	const on = signal(true);
	const a = signal(1);
	const b = signal(10);
	let runs = 0;
	const c = computed(() => (runs++, on.get() ? a.get() : b.get()));
	expect(runs).toBe(0);
	const seen: number[] = [];
	const stop = effect(() => void seen.push(c.get()));
	expect(runs).toBe(1);
	b.set(11); // not a dependency while `on`
	expect(runs).toBe(1);
	on.set(false);
	b.set(12);
	a.set(2); // no longer a dependency
	expect(seen).toEqual([1, 11, 12]);
	expect(runs).toBe(3);
	stop();
});

test('glitch-free: a diamond runs its effect once per change, with consistent values', () => {
	const s = signal(1);
	const double = computed(() => s.get() * 2);
	const triple = computed(() => s.get() * 3);
	const seen: string[] = [];
	effect(() => void seen.push(`${s.get()}:${double.get()}:${triple.get()}`));
	s.set(2);
	expect(seen).toEqual(['1:2:3', '2:4:6']);
});

test('batch: effects run once at the end of the outermost batch', () => {
	const a = signal(1);
	const b = signal(1);
	const seen: number[] = [];
	effect(() => void seen.push(a.get() + b.get()));
	const r = batch(() => {
		a.set(2);
		batch(() => b.set(3));
		expect(seen).toEqual([2]); // not yet
		return 'done';
	});
	expect(r).toBe('done');
	expect(seen).toEqual([2, 5]);
});

test('effect cleanup runs before each re-run and on dispose; disposed effects never run again', () => {
	const s = signal(0);
	const log: string[] = [];
	const stop = effect(() => {
		const v = s.get();
		log.push(`run ${v}`);
		return () => log.push(`cleanup ${v}`);
	});
	s.set(1);
	stop();
	s.set(2);
	stop();
	expect(log).toEqual(['run 0', 'cleanup 0', 'run 1', 'cleanup 1']);
});

test('no leaks: disposing the last observer unsubscribes computeds from their sources', () => {
	const s = signal(1);
	let runs = 0;
	const c = computed(() => (runs++, s.get() + 1));
	const stop = effect(() => void c.get());
	stop();
	s.set(2); // nobody observes c: nothing recomputes
	expect(runs).toBe(1);
	expect(c.get()).toBe(3); // read on demand
	s.set(5);
	expect(c.peek()).toBe(6);
	expect(runs).toBe(3);
});

test('an effect writing what it reads is stopped instead of looping forever', () => {
	const s = signal(0);
	expect(() => effect(() => s.set(s.get() + 1))).toThrow('effects keep triggering each other');
	expect(s.peek()).toBeLessThan(200);
});

test('an effect that throws does not stop the others; the error reaches the setter', () => {
	const s = signal(0);
	const seen: number[] = [];
	effect(() => {
		if (s.get() === 1) throw new Error('boom');
	});
	effect(() => void seen.push(s.get()));
	expect(() => s.set(1)).toThrow('boom');
	expect(seen).toEqual([0, 1]);
	s.set(2);
	expect(seen).toEqual([0, 1, 2]);
});
