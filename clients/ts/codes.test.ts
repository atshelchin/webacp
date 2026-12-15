// The codes in ./codes.ts are the ones the protocol documents: the tables of
// docs/PROTOCOL.en.md §2.4 (close codes) and §5 (error codes), and the same
// tables in docs/PROTOCOL.md.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { CLOSE, RPC } from './codes.ts';

const docs = ['PROTOCOL.en.md', 'PROTOCOL.md'].map((name) => ({
	name,
	text: readFileSync(new URL(`../../docs/${name}`, import.meta.url), 'utf8'),
}));

/** The text from the heading that starts with `start` to the next heading of
 * that level or above. */
function section(text: string, start: string): string {
	const lines = text.split('\n');
	const from = lines.findIndex((line) => line.startsWith(start));
	if (from < 0) throw new Error(`no section ${start}`);
	const level = start.indexOf(' ');
	const to = lines.findIndex((line, i) => i > from && /^#+ /.test(line) && line.indexOf(' ') <= level);
	return lines.slice(from, to < 0 ? undefined : to).join('\n');
}

/** The numbers in the first column of each table in `text`, table by table
 * (header rows and separators left out). */
function tables(text: string): number[][] {
	const found: number[][] = [];
	let current: number[] | null = null;
	for (const line of text.split('\n')) {
		if (!line.startsWith('|')) {
			current = null;
			continue;
		}
		if (!current) {
			current = [];
			found.push(current);
		}
		const first = line.split('|')[1] ?? '';
		for (const number of first.match(/-?\d+/g) ?? []) current.push(Number(number));
	}
	return found;
}

const sorted = (codes: Iterable<number>) => [...codes].sort((a, b) => a - b);
const pageLocal: number[] = [CLOSE.E2E_FAILED, CLOSE.ACCOUNT_REFUSED];

describe.each(docs)('$name', ({ text }) => {
	test('§2.4: the relay close codes, then the page-local ones', () => {
		const [relay, local] = tables(section(text, '### 2.4'));
		// 1009 is WebSocket's own (message too big), not one of ours.
		expect(sorted(relay.filter((code) => code >= 4000))).toEqual(
			sorted(Object.values(CLOSE).filter((code) => !pageLocal.includes(code))),
		);
		expect(sorted(local)).toEqual(sorted(pageLocal));
	});

	test('§5: the error codes', () => {
		const [codes] = tables(section(text, '## 5.'));
		expect(sorted(codes)).toEqual(sorted(Object.values(RPC)));
	});
});
