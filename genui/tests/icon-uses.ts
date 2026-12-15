// The icon names the page's own code uses (not agents' documents): literals in icon
// contexts — icon(…), iconButton(…), button(…, icon), `icon:` / `iconName:` fields,
// maps typed Record<…, IconName> — across src/ (src/icons/icons.ts excepted). Their path
// data is in the entry (src/icons/icons.ts SHELL); tests/icons.test.ts keeps it that way.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '..', 'src');

function files(dir: string, out: string[] = []): string[] {
	for (const f of readdirSync(dir)) {
		const p = join(dir, f);
		if (statSync(p).isDirectory()) files(p, out);
		else if (/\.ts$/.test(p) && !/\.d\.ts$/.test(p) && !p.endsWith(`${join('src', 'icons', 'icons.ts')}`) && !p.endsWith('icons-catalogue.ts')) out.push(p);
	}
	return out;
}

const CONTEXTS = [
	/\bicon\(([^;]*?)(?:,\s*\{|\))/g,
	/\biconButton\(\s*([^,]*,[^,]*),/g,
	/\bicon(?:Name)?:\s*([^,}\n]*)/g,
	/\bbutton\([^,]*,[^,]*,[^,]*,\s*([^)]*)\)/g,
	/\b(?:smallButton|btn)\(\s*([^,]*),/g,
	/Record<[^>]*IconName>\s*=\s*(\{[^}]*\})/g,
];

/** Icon names (from `names`) that src/ names in an icon context, with the files naming each. */
export function shellIconUses(names: readonly string[]): Map<string, string[]> {
	const known = new Set(names);
	const used = new Map<string, string[]>();
	for (const file of files(SRC)) {
		const src = readFileSync(file, 'utf8');
		for (const re of CONTEXTS) {
			for (const m of src.matchAll(re)) {
				for (const l of (m[1] ?? '').matchAll(/'([a-z0-9-]+)'/g)) {
					if (!known.has(l[1]!)) continue;
					const list = used.get(l[1]!) ?? [];
					if (!list.includes(file)) list.push(file);
					used.set(l[1]!, list);
				}
			}
		}
	}
	return used;
}
