// The demo's goal loop, as the page reads it from the app's folder (webacp DESIGN.md §12, §13 step 3): the goals with
// their progress, the steps waiting on the person, the rechecks due, and the proposals waiting for an answer. Until
// webacp 0.8 the device read these files (`_webacp/goals`, `_webacp/proposals`); the goal loop is the demo's own now,
// so the page reads them itself (`_webacp/workspace/files`, `_webacp/file/read`) and writes the person's answer on a
// proposal (`_webacp/workspace/write`). The files are the agents' and the person's.

/** A goal in the app's folder. */
export type Goal = {
	file: string;
	title: string;
	status?: string;
	doneWhen?: string;
	kind?: string;
	feedback?: string;
	steps: { total: number; verified: number; selfReported: number };
	waiting: string[];
	toVerify: string[];
	recheck?: { text: string; date: string; due: boolean } | null;
};

/** A proposed change to the person's plans or rules. */
export type Proposal = { file: string; title: string; status: string; date?: string; changes?: string; why?: string; evidence?: string; note?: string; text: string };

const keyOf = (key: string) => key.trim().toLowerCase();

/** The `Key: value` lines at the top of a goal or proposal (before its first `##`), and its `# title`. */
function head(text: string) {
	let title = '';
	let titleLine = -1;
	let statusLine = -1;
	let ambiguous = false;
	const fields = new Map<string, string>();
	// Character offsets let the writer preserve the body and its line endings.
	for (const match of text.matchAll(/[^\n]+/g)) {
		const line = match[0];
		const index = match.index;
		if (line.startsWith('## ')) break;
		if (line.startsWith('# ')) {
			if (titleLine < 0) {
				title = line.slice(2).trim();
				titleLine = index;
			}
			continue;
		}
		const at = line.indexOf(':');
		if (at <= 0) continue;
		const key = line.slice(0, at);
		if (key.length > 24 || key.includes('|') || /^[-* ]/.test(key)) continue;
		const field = keyOf(key);
		if (field === 'status') {
			if (statusLine >= 0) ambiguous = true;
			else statusLine = index;
		}
		if (!fields.has(field)) fields.set(field, line.slice(at + 1).trim());
	}
	return { title, titleLine, statusLine, ambiguous, fields };
}

/** The `Key: value` lines of the section `## <name>`. */
function section(text: string, name: string): Map<string, string> {
	const out = new Map<string, string>();
	let inside = false;
	for (const line of text.split('\n')) {
		if (line.startsWith('## ')) {
			inside = line.slice(3).trim().toLowerCase() === name;
			continue;
		}
		const at = line.indexOf(':');
		if (!inside || at <= 0) continue;
		const key = line.slice(0, at);
		if (key.length > 24 || /^[-*|]/.test(key)) continue;
		if (!out.has(keyOf(key))) out.set(keyOf(key), line.slice(at + 1).trim());
	}
	return out;
}

/** The rows of the table under `## Plan`: [step, who, state, evidence]. */
function plan(text: string): string[][] {
	const rows: string[][] = [];
	let inPlan = false;
	let columns: number[] | null = null;
	for (const raw of text.split('\n')) {
		if (raw.startsWith('## ')) {
			inPlan = raw.slice(3).trim().toLowerCase() === 'plan';
			columns = null;
			continue;
		}
		const line = raw.trim();
		if (!inPlan || !line.startsWith('|')) continue;
		const cells = line.replace(/^\|+|\|+$/g, '').split('|').map((c) => c.trim());
		if (cells.every((c) => /^[-: ]*$/.test(c))) continue; // the separator row
		if (!columns) {
			const at = (name: string, fallback: number) => {
				const i = cells.findIndex((c) => c.toLowerCase().startsWith(name));
				return i >= 0 ? i : fallback;
			};
			columns = [at('step', 1), at('who', 2), at('state', 3), at('evidence', 4)];
		} else rows.push(columns.map((i) => cells[i] ?? ''));
	}
	return rows;
}

/** One goal file (`today`: the page's date, YYYY-MM-DD, for rechecks due). */
export function goalOf(file: string, text: string, today: string): Goal {
	const { title, fields } = head(text);
	const rows = plan(text);
	const profile = section(text, 'profile');
	const has = (row: string[], s: string) => row[2].toLowerCase().includes(s);
	const recheck = fields.get('recheck');
	const date = recheck?.slice(0, 10) ?? '';
	return {
		file,
		title: title || file.replace(/\.md$/, ''),
		status: fields.get('status'),
		doneWhen: fields.get('done when'),
		kind: profile.get('kind'),
		feedback: profile.get('feedback'),
		steps: { total: rows.length, verified: rows.filter((r) => /^verified\b/i.test(r[2])).length, selfReported: rows.filter((r) => has(r, 'self-reported')).length },
		waiting: rows.filter((r) => has(r, 'waiting on person')).map((r) => r[0]),
		toVerify: rows.filter((r) => has(r, 'self-reported') || has(r, 'to verify')).map((r) => r[0]),
		recheck: recheck ? { text: recheck, date, due: date.length === 10 && date <= today } : null
	};
}

function proposalStatus(header: ReturnType<typeof head>) {
	// A missing status means open. Conflicting status lines need a human edit.
	if (header.ambiguous) return 'ambiguous';
	return header.fields.get('status')?.split(/\s+/, 1)[0].toLowerCase() || 'open';
}

/** One proposal file. */
export function proposalOf(file: string, text: string): Proposal {
	const header = head(text);
	const { title, fields } = header;
	const status = proposalStatus(header);
	return { file, title, status, date: fields.get('date'), changes: fields.get('changes'), why: fields.get('why'), evidence: fields.get('evidence'), note: fields.get('note'), text };
}

/** Open proposals first, newest first. */
export function sortProposals(list: Proposal[]): Proposal[] {
	return [...list].sort((a, b) => Number(a.status !== 'open') - Number(b.status !== 'open') || (b.date ?? '').localeCompare(a.date ?? ''));
}

/** The proposal with the person's answer in its Status line (and their note under it). */
export function answered(text: string, answer: 'approved' | 'declined', note: string, date: string): string {
	const header = head(text);
	if (proposalStatus(header) !== 'open') throw new Error('This proposal is not open for a decision.');
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const status = 'Status: ' + answer + ' (' + date + ', by the person)' + eol;
	const extra = note.trim() ? 'Note: ' + note.replace(/[\r\n]+/g, ' ').trim() + eol : '';
	const afterLine = (offset: number) => {
		const end = text.indexOf('\n', offset);
		return end < 0 ? text.length : end + 1;
	};
	const { titleLine, statusLine } = header;
	const start = statusLine >= 0 ? statusLine : titleLine >= 0 ? afterLine(titleLine) : 0;
	const before = text.slice(0, start);
	const after = text.slice(statusLine >= 0 ? afterLine(statusLine) : start);
	return before + (before && !before.endsWith('\n') ? eol : '') + status + extra + after;
}

/** Whether a proposal may still be answered. */
export const isOpen = (text: string) => proposalStatus(head(text)) === 'open';
