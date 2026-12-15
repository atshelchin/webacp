import { expect, test } from 'bun:test';
import { validateDocument } from '../src/core/protocol.ts';
import { componentTypes, getComponent } from '../src/core/registry.ts';
import gallery from './gallery.json';

test('the gallery is a valid UI Document', () => {
	const r = validateDocument(gallery, { lookup: getComponent });
	expect(r.ok ? [] : r.errors).toEqual([]);
});

test('the gallery uses every registered component', () => {
	const used = new Set<string>();
	const walk = (n: { type: string; children?: unknown[] }) => {
		used.add(n.type);
		(n.children as (typeof n)[] | undefined)?.forEach(walk);
	};
	walk(gallery.root);
	expect(componentTypes().filter((t) => !used.has(t))).toEqual([]);
	expect([...used].filter((t) => !getComponent(t))).toEqual([]);
});
