// Lets a unit test import a `.svelte.ts` module (runes in plain TypeScript) under node: its types are stripped and
// Svelte compiles it, as Vite would. Registered by the test that needs it: module.register(this file).
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import { compileModule } from 'svelte/compiler';

export async function load(url, context, nextLoad) {
	if (!url.startsWith('file:') || !url.endsWith('.svelte.ts')) return nextLoad(url, context);
	const filename = fileURLToPath(url);
	const js = stripTypeScriptTypes(fs.readFileSync(filename, 'utf8'), { mode: 'strip' });
	return { format: 'module', source: compileModule(js, { filename, generate: 'client' }).js.code, shortCircuit: true };
}
