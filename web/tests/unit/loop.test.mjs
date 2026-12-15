// The demo's reading of the goal loop (src/lib/demo/coach/loop.ts): the same cases webacp's goals.rs was tested with
// before the goal loop left the core.   node --experimental-strip-types --test tests/unit/loop.test.mjs
import { AppFolder } from '../../src/lib/demo/chat/app-folder.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answered, goalOf, isOpen, proposalOf, sortProposals } from '../../src/lib/demo/coach/loop.ts';

test('goals show progress, waiting steps and rechecks', () => {
	const run = goalOf(
		'run-5k.md',
		'# Run 5 km under 30 minutes\nWhy: health\nDone when: a logged 5 km run under 30:00\nStatus: doing · 2026-12-07\nRecheck: 2026-12-10 (ask about pacing)\n\n' +
			'## Plan\n| # | Step | Who | State | Evidence |\n|---|---|---|---|---|\n' +
			'| 1 | Set up the run log | agent | verified | data/runs.db |\n' +
			'| 2 | Pick a 6-week plan | agent + person | waiting on person | — |\n' +
			'| 3 | Run 3 times a week | person | self-reported | — |\n\n## Attempts\n- 2026-12-07 · Status: not a field here\n',
		'2026-12-12'
	);
	assert.equal(run.title, 'Run 5 km under 30 minutes');
	assert.equal(run.status, 'doing · 2026-12-07');
	assert.equal(run.doneWhen, 'a logged 5 km run under 30:00');
	assert.deepEqual(run.steps, { total: 3, verified: 1, selfReported: 1 });
	assert.deepEqual(run.waiting, ['Pick a 6-week plan']);
	assert.deepEqual(run.toVerify, ['Run 3 times a week']);
	assert.equal(run.recheck?.due, true);
	assert.equal(goalOf('run-5k.md', '# x\nRecheck: 2026-12-10\n', '2026-12-08').recheck?.due, false);

	const sell = goalOf(
		'sell-ebook.md',
		'# Sell 100 copies\nStatus: doing\n\n## Profile\nKind: competition, with a gate (seller account)\nFeedback: weeks; leading: visits, sign-ups; noisy\n\n' +
			'## Plan\n| # | Step | Kind | Who | State | Evidence |\n|---|---|---|---|---|---|\n| 1 | Open a seller account | gate | person | waiting on person | — |\n',
		'2026-12-12'
	);
	assert.equal(sell.kind, 'competition, with a gate (seller account)');
	assert.equal(sell.feedback, 'weeks; leading: visits, sign-ups; noisy');
	assert.deepEqual(sell.waiting, ['Open a seller account'], 'the Kind column does not shift the others');
});

test('the person answers an open proposal once', () => {
	const text = '# Let a run count with its distance only\nStatus: open\nDate: 2026-12-07\nWhy: …\n';
	const p = proposalOf('relax-r2.md', text);
	assert.equal(p.status, 'open');
	assert.equal(p.title, 'Let a run count with its distance only');
	const after = answered(text, 'approved', 'only for easy runs', '2026-12-10');
	assert.match(after, /^Status: approved \(2026-12-10, by the person\)$/m);
	assert.match(after, /^Note: only for easy runs$/m);
	assert.equal(proposalOf('relax-r2.md', after).status, 'approved');
	assert.equal(isOpen(text), true);
	assert.equal(isOpen(after), false, 'answered already');
	// No Status line: it goes under the title.
	assert.match(answered('# A change\nWhy: x\n', 'declined', '', '2026-12-10'), /^# A change\nStatus: declined/);
	// Open ones first, newest first.
	const list = sortProposals([proposalOf('a.md', '# a\nStatus: applied\nDate: 2026-12-09\n'), proposalOf('b.md', '# b\nDate: 2026-12-01\n'), proposalOf('c.md', '# c\nDate: 2026-12-08\n')]);
	assert.deepEqual(list.map((x) => x.file), ['c.md', 'b.md', 'a.md']);
});

test('refresh bounds reads and reuses only unchanged files from the same connection', async () => {
	let reads = 0, active = 0, peak = 0, modified = 1;
	const request = async (method, { path }) => {
		if (method.endsWith('/files')) return {
			entries: Array.from({ length: 50 }, (_, i) => ({
				name: i + '.md', path: path + '/' + i + '.md', size: 4, modified: path === 'goals' && !i ? modified : 1
			}))
		};
		reads++;
		peak = Math.max(peak, ++active);
		await Promise.resolve();
		active--;
		return { text: 'text' };
	};
	const chat = loopChat(request);
	const app = new AppFolder(chat);
	await app.loadLoop();
	assert.equal(reads, 100);
	assert.ok(peak <= 8);
	await app.loadLoop();
	assert.equal(reads, 100);
	modified++;
	await app.loadLoop();
	assert.equal(reads, 101);
	chat.conn = { request };
	await app.loadLoop();
	assert.equal(reads, 201);
});

function loopChat(request, s = {}) {
	return {
		s, conn: { request }, status: 'online', info: { workspace: '/demo', version: '0.10.4' },
		get goals() { return s.goals; },
		set goals(value) { s.goals = value; },
		get proposals() { return s.proposals; },
		set proposals(value) { s.proposals = value; },
		notes: [], notice(text) { this.notes.push(text); }, toast(text) { this.notes.push(text); }
	};
}

const proposalList = (folder) => ({ entries: folder === 'proposals' ? [
	{ name: 'test.md', path: '/demo/proposals/test.md', size: 5, modified: 1 }
] : [] });

test('an edit with identical metadata is picked up after expiry even if the cache was used in between', async (t) => {
	let now = 0, reads = 0;
	t.mock.method(Date, 'now', () => now);
	const chat = loopChat(async (method, { path }) => method.endsWith('/files') ? proposalList(path) : { text: ++reads === 1 ? '# Old' : '# New' });
	const app = new AppFolder(chat);
	await app.loadLoop();
	now = 59_000;
	await app.loadLoop();
	assert.equal(reads, 1);
	now = 60_000;
	await app.loadLoop();
	assert.equal(chat.proposals[0].title, 'New');
	assert.equal(reads, 2);
});

test('overlapping refreshes drain the first batch and only the latest refresh runs next', async () => {
	const started = Promise.withResolvers(), finish = Promise.withResolvers();
	let lists = 0, reads = 0;
	const chat = loopChat(async (method, { path }) => {
		if (method.endsWith('/files')) {
			lists++;
			return proposalList(path);
		}
		if (++reads === 1) {
			started.resolve();
			return finish.promise;
		}
		return { text: '# New' };
	});
	const app = new AppFolder(chat);
	const first = app.loadLoop();
	await started.promise;
	const pending = [app.loadLoop(), app.loadLoop(), app.loadLoop()];
	assert.equal(lists, 2);
	finish.resolve({ text: '# Old' });
	await Promise.all([first, ...pending]);
	assert.equal(lists, 4);
	assert.equal(reads, 2);
	assert.equal(chat.proposals[0].title, 'New');
});

test('a late background conversation cannot replace the shared sidebar', async () => {
	const started = Promise.withResolvers(), finish = Promise.withResolvers();
	const background = loopChat(async (method, { path }) => {
		if (method.endsWith('/files')) return proposalList(path);
		started.resolve();
		return finish.promise;
	});
	const visible = loopChat(async (method, { path }) => method.endsWith('/files') ? proposalList(path) : { text: '# New' }, background.s);
	const first = new AppFolder(background).loadLoop();
	await started.promise;
	await new AppFolder(visible).loadLoop();
	finish.resolve({ text: '# Old' });
	await first;
	assert.equal(visible.proposals[0].title, 'New');
});

test('answering rechecks the displayed text even with matching metadata, and coalesces double clicks', async () => {
	let text = '# Old';
	const writes = [];
	const chat = loopChat(async (method, { path, content }) => {
		if (method.endsWith('/files')) return proposalList(path);
		if (method.endsWith('/write')) {
			writes.push({ path, content });
			text = content;
			return {};
		}
		return { text };
	});
	const app = new AppFolder(chat);
	await app.loadLoop();
	text = '# New';
	await app.answerProposal(chat.proposals[0], 'approved');
	assert.equal(writes.length, 0);
	assert.match(chat.notes[0], /changed/);
	assert.equal(chat.proposals[0].title, 'New');
	const proposal = chat.proposals[0];
	await Promise.all([app.answerProposal(proposal, 'approved'), app.answerProposal(proposal, 'declined')]);
	assert.equal(writes.length, 1);
	assert.equal(writes[0].path, 'proposals/test.md');
	assert.equal(chat.proposals[0].status, 'approved');
});

test('disconnecting while an answer is checked prevents writes and stale notices', async () => {
	let writes = 0, reads = 0;
	const chat = loopChat(async (method, { path }) => {
		if (method.endsWith('/files')) return proposalList(path);
		if (method.endsWith('/write')) writes++;
		if (++reads === 2) chat.status = 'closed';
		return { text: '# Old' };
	});
	const app = new AppFolder(chat);
	await app.loadLoop();
	await app.answerProposal(chat.proposals[0], 'approved');
	assert.equal(reads, 2);
	assert.equal(writes, 0);
	assert.deepEqual(chat.notes, []);
});

test('switching computers invalidates the old proposal button even with the same workspace path', async () => {
	const chat = loopChat(async (method, { path }) => method.endsWith('/files') ? proposalList(path) : { text: '# Old' });
	chat.device = { id: 'first' };
	const app = new AppFolder(chat);
	await app.loadLoop();
	const old = chat.proposals[0];
	chat.device = { id: 'second' };
	let requests = 0;
	chat.conn = { request: async () => { requests++; } };
	await app.answerProposal(old, 'approved');
	assert.equal(requests, 0);
	assert.deepEqual(chat.proposals, []);
	assert.match(chat.notes[0], /current proposal/);
});
