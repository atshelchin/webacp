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

test('a decision updates only the header, preserving body status lines and CRLF', () => {
	const body = '## History\r\nStatus: open\r\n- A note\r\n';
	const text = '# Plan\r\nWhy: timing\r\n' + body;
	const decision = answered(text, 'approved', 'one\rtwo\r\nthree', '2026-12-15');
	assert.equal(decision, '# Plan\r\nStatus: approved (2026-12-15, by the person)\r\nNote: one two three\r\nWhy: timing\r\n' + body);
	assert.equal(isOpen(decision), false);
	assert.throws(() => answered(decision, 'declined', '', '2026-12-15'), /not open/);
	const spaced = answered('# Plan\nStatus : open\n', 'declined', '', '2026-12-15');
	assert.equal(spaced, '# Plan\nStatus: declined (2026-12-15, by the person)\n');
	for (const [header, open] of [['Status:', true], ['Status: OPEN today', true], ['Status: opened', false], ['Status: open\nStatus: declined', false]]) {
		assert.equal(proposalOf('test.md', header).status === 'open', open);
		assert.equal(isOpen(header), open);
	}
});

test('verified steps exclude unverified and not verified', () => {
	const goal = goalOf('plan.md', '# A\n## Plan\n| Step | State |\n| a | not verified |\n| b | unverified |\n| c | verified today |', '2026-12-15');
	assert.equal(goal.steps.verified, 1);
});

test('a conditional write checks the reviewed UTF-8 bytes and only retries on a new decision', async () => {
	const { createHash } = await import('node:crypto');
	const hash = (s) => createHash('sha256').update(s).digest('hex');
	let text = '# 计划 📝\r\nStatus: open\r\nWhy: one\r\n';
	const calls = [];
	const chat = loopChat(async (method, params) => {
		calls.push({ method, ...params });
		if (method.endsWith('/files')) return proposalList(params.path);
		if (method.endsWith('/write')) {
			if (params.ifSha256 !== hash(text)) return { written: false, reason: 'changed' };
			text = params.content;
			return { written: true };
		}
		return { text };
	});
	chat.info.features = ['workspace-write-if-unchanged'];
	const app = new AppFolder(chat);
	await app.loadLoop();
	const first = chat.proposals[0];
	text = text.replace('one', 'two');
	calls.length = 0;
	await app.answerProposal(first, 'approved');
	assert.equal(calls[0].method, '_webacp/workspace/write', 'no extra listing or round trip before writing');
	assert.equal(calls[0].ifSha256, hash(first.text));
	assert.equal(calls.filter((c) => c.method.endsWith('/write')).length, 1);
	assert.equal(chat.proposals[0].text, text);
	assert.equal(chat.notes.length, 1);
	assert.match(chat.notes[0], /changed/);
	assert.equal(isOpen(text), true);
	await app.answerProposal(chat.proposals[0], 'declined');
	assert.equal(chat.proposals[0].status, 'declined');
	assert.match(text, /Status: declined/);
	assert.equal(calls.filter((c) => c.method.endsWith('/write')).length, 2);
});

test('a missing write acknowledgement never causes a blind retry or a success notification', async () => {
	let writes = 0;
	const chat = loopChat(async (method, { path }) => {
		if (method.endsWith('/files')) return proposalList(path);
		if (method.endsWith('/write')) { writes++; return { bytes: 5 }; }
		return { text: '# Old' };
	});
	chat.info.features = ['workspace-write-if-unchanged'];
	const app = new AppFolder(chat);
	await app.loadLoop();
	await app.answerProposal(chat.proposals[0], 'approved');
	assert.equal(writes, 1);
	assert.equal(chat.notes.length, 1);
	assert.match(chat.notes[0], /did not confirm/);
});

test('a stale proposal cannot be used on another device with an identical file', async () => {
	let writes = 0;
	const chat = loopChat(async (method, { path }) => {
		if (method.endsWith('/files')) return proposalList(path);
		if (method.endsWith('/write')) writes++;
		return { text: '# Old' };
	});
	const app = new AppFolder(chat);
	chat.device = { id: 'first' };
	await app.loadLoop();
	const old = chat.proposals[0];
	chat.device = { id: 'second' };
	await app.loadLoop();
	await app.answerProposal(old, 'approved');
	assert.equal(writes, 0);
	assert.match(chat.notes[0], /current proposal/);
});

test('returning to a socket does not start a second batch while its first one is pending', async () => {
	const started = Promise.withResolvers(), resume = Promise.withResolvers();
	let active = 0, peak = 0;
	const a = loopChat(async (method, { path }) => {
		if (method.endsWith('/files')) return { entries: Array.from({ length: 8 }, (_, i) => ({ name: i + '.md', path: path + '/' + i + '.md' })) };
		peak = Math.max(peak, ++active);
		if (active === 8) started.resolve();
		await resume.promise;
		active--;
		return { text: '# A' };
	});
	const b = loopChat(async (method, { path }) => method.endsWith('/files') ? proposalList(path) : { text: '# B' }, a.s);
	const app = new AppFolder(a);
	const first = app.loadLoop();
	await started.promise;
	await new AppFolder(b).loadLoop();
	assert.equal(a.proposals[0].title, 'B');
	const last = app.loadLoop();
	await new Promise((done) => setImmediate(done));
	resume.resolve();
	await Promise.all([first, last]);
	assert.equal(peak, 8);
	assert.equal(a.proposals[0].title, 'A');
});

test('a temporary listing error does not clear proposals or repeatedly notify', async () => {
	let failing = false;
	const chat = loopChat(async (method, { path }) => {
		if (failing && path === 'proposals') throw new Error('offline');
		return method.endsWith('/files') ? proposalList(path) : { text: '# Saved' };
	});
	const app = new AppFolder(chat);
	await app.loadLoop();
	failing = true;
	await app.loadLoop();
	await app.loadLoop();
	assert.equal(chat.proposals[0].title, 'Saved');
	assert.match(chat.s.loopWarning, /missing|out of date/);
	assert.deepEqual(chat.notes, []);
	failing = false;
	await app.loadLoop();
	assert.equal(chat.s.loopWarning, '');
});

test('large closed proposal archives retain summaries without downloading every body again', async () => {
	const text = '# Past\nStatus: declined\n## History\n' + 'x'.repeat(100_000);
	let reads = 0;
	const chat = loopChat(async (method, { path }) => {
		if (method.endsWith('/files')) return { entries: path !== 'proposals' ? [] :
			Array.from({ length: 100 }, (_, i) => ({ name: i + '.md', path: path + '/' + i + '.md', size: text.length, modified: 1 })) };
		reads++;
		return { text };
	});
	const app = new AppFolder(chat);
	for (let i = 0; i < 3; i++) {
		await app.loadLoop();
		assert.equal(reads, 100);
		assert.equal(chat.proposals.length, 100);
		assert.ok(chat.proposals.every((p) => !p.text && p.status === 'declined'));
	}
});
