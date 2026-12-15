// A line diff for tool rows (Myers' O((N+M)·D) algorithm), shown as hunks with
// three lines of context. Bounded: too large or too different inputs return
// null and the caller falls back to a plain −/+ listing.

export interface DiffLine {
	op: ' ' | '-' | '+';
	text: string;
}

export type Hunk = DiffLine | { skip: number };

const MAX_LINES = 6000;
const MAX_EDITS = 1500;

export function lineDiff(before: string | null, after: string): DiffLine[] | null {
	const a = before ? before.split('\n') : [];
	const b = after.split('\n');
	if (a.length + b.length > MAX_LINES) return null;
	const n = a.length;
	const m = b.length;
	const max = n + m;
	const offset = max + 1;
	const v = new Int32Array(2 * max + 3);
	const trace: { base: number; v: Int32Array }[] = [];
	for (let d = 0; d <= Math.min(max, MAX_EDITS); d++) {
		trace.push({ base: offset - d - 1, v: v.slice(offset - d - 1, offset + d + 2) });
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) x++, y++;
			v[offset + k] = x;
			if (x >= n && y >= m) return backtrack(trace, a, b, offset);
		}
	}
	return null;
}

function backtrack(trace: { base: number; v: Int32Array }[], a: string[], b: string[], offset: number): DiffLine[] {
	const out: DiffLine[] = [];
	let x = a.length;
	let y = b.length;
	for (let d = trace.length - 1; d >= 0; d--) {
		const { base, v } = trace[d]!;
		const at = (k: number) => v[offset + k - base]!;
		const k = x - y;
		const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
		const prevX = at(prevK);
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) out.push({ op: ' ', text: a[--x]! }), y--;
		if (d === 0) break;
		if (x === prevX) out.push({ op: '+', text: b[--y]! });
		else out.push({ op: '-', text: a[--x]! });
	}
	return out.reverse();
}

/** The changed lines with `context` lines around them; longer unchanged runs fold into `{skip}`. */
export function hunks(lines: DiffLine[], context = 3): Hunk[] {
	const keep = new Uint8Array(lines.length);
	lines.forEach((l, i) => {
		if (l.op === ' ') return;
		for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep[j] = 1;
	});
	const out: Hunk[] = [];
	let skipped = 0;
	lines.forEach((l, i) => {
		if (keep[i]) {
			if (skipped) out.push({ skip: skipped });
			skipped = 0;
			out.push(l);
		} else skipped++;
	});
	if (skipped) out.push({ skip: skipped });
	return out;
}

/** The fallback: everything before as removed, everything after as added. */
export function plainListing(before: string | null, after: string): DiffLine[] {
	const a = before ? before.split('\n') : [];
	return [...a.map((text) => ({ op: '-' as const, text })), ...after.split('\n').map((text) => ({ op: '+' as const, text }))];
}
