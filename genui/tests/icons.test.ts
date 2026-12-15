// Icons: every name is known synchronously; the page's own icons have their data in the
// entry (SHELL), the others in the catalogue chunk, and none is in both or neither.
import { describe, expect, test } from 'bun:test';
import { CATALOGUE } from '../src/icons/icons-catalogue.ts';
import { ICON_NAMES, SHELL_ICONS } from '../src/icons/icons.ts';
import { shellIconUses } from './icon-uses.ts';

describe('icons', () => {
	test('each name has its data in exactly one place', () => {
		const shell = new Set<string>(SHELL_ICONS);
		const rest = new Set(Object.keys(CATALOGUE));
		for (const name of ICON_NAMES) expect([name, shell.has(name) !== rest.has(name)]).toEqual([name, true]);
		expect(shell.size + rest.size).toBe(ICON_NAMES.length);
	});

	test("the page's own icons are in the entry (a missing one would wait for the catalogue)", () => {
		const shell = new Set<string>(SHELL_ICONS);
		const missing = [...shellIconUses(ICON_NAMES)].filter(([name]) => !shell.has(name)).map(([name, files]) => `${name} (${files.join(', ')})`);
		expect(missing).toEqual([]);
	});
});
