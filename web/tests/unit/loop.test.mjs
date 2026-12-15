// The demo's reading of the goal loop (src/lib/demo/coach/loop.ts): the same cases webacp's goals.rs was tested with
// before the goal loop left the core.   node --experimental-strip-types --test tests/unit/loop.test.mjs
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
