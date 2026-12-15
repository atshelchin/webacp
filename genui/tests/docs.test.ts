// Every showcase document in tests/docs/ (rendered by tests/demo.html) is valid.
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { validateDocument } from '../src/core/protocol.ts';
import { getComponent } from '../src/core/registry.ts';

const dir = join(import.meta.dir, 'docs');
for (const name of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
	test(`tests/docs/${name} is a valid UI Document`, async () => {
		const r = validateDocument(await Bun.file(join(dir, name)).json(), { lookup: getComponent });
		expect(r.ok ? [] : r.errors).toEqual([]);
	});
}
