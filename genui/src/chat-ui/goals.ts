// The sidebar's goals and proposals (the app's folder, §3.11): quiet and collapsible;
// hidden when there is nothing. Rows are keyed by file and patched: a proposal's buttons
// stay the same nodes while the list reloads. A chunk of its own: the sidebar loads it
// (into its `loop` section) once there is a goal or an open proposal.
import type { Goal, Proposal } from '../chat/types.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { Scope, type View, h, icon, placeInOrder } from './dom.ts';
import '../i18n/i18n-more.ts';

export function createGoals(ctx: Ctx, loop: HTMLElement): View {
	const { s, hub } = ctx;
	const scope = new Scope();
	loop.setAttribute('aria-label', s.goalsLabel);
	const loopCount = h('span', 'c-loop-count');
	const loopToggle = h('button', 'c-loop-toggle', h('span', 'c-chev', icon('chevron-right', { size: 14 })), h('span', 'c-loop-title', s.goalsTitle), loopCount);
	loopToggle.type = 'button';
	const loopBody = h('div', 'c-loop-body');
	loopBody.id = `c-loop-${Math.random().toString(36).slice(2)}`;
	loopToggle.setAttribute('aria-controls', loopBody.id);
	loop.append(loopToggle, loopBody);
	let loopOpen = true;
	const paintToggle = () => {
		loopToggle.setAttribute('aria-expanded', String(loopOpen));
		loop.toggleAttribute('data-open', loopOpen);
		loopBody.hidden = !loopOpen;
	};
	loopToggle.addEventListener('click', () => ((loopOpen = !loopOpen), paintToggle()));
	paintToggle();
	interface GoalRow {
		el: HTMLElement;
		title: HTMLElement;
		count: HTMLElement;
		lines: HTMLElement;
		key: string;
	}
	interface ProposalRow {
		el: HTMLElement;
		title: HTMLElement;
		why: HTMLElement;
		approve: HTMLButtonElement;
		decline: HTMLButtonElement;
		file: string;
	}
	const goalRows = new Map<string, GoalRow>();
	const proposalRows = new Map<string, ProposalRow>();
	function goalRow(g: Goal): GoalRow {
		let r = goalRows.get(g.file);
		if (!r) {
			const title = h('span', 'c-goal-title');
			const count = h('span', 'c-goal-count');
			count.title = s.goalSteps;
			const lines = h('div', 'c-goal-lines');
			const el = h('div', 'c-goal', h('div', 'c-goal-head', title, count), lines);
			goalRows.set(g.file, (r = { el, title, count, lines, key: '' }));
		}
		if (r.title.textContent !== g.title) r.title.textContent = g.title;
		r.title.title = g.doneWhen ?? '';
		const steps = g.steps.total ? `${g.steps.verified}/${g.steps.total}` : '';
		if (r.count.textContent !== steps) r.count.textContent = steps;
		r.count.hidden = !steps;
		const key = JSON.stringify([g.kind, g.feedback, g.waiting, g.toVerify, g.recheck]);
		if (key !== r.key) {
			r.key = key;
			const line = (cls: string, words: string, tip = '') => {
				const l = h('div', `c-goal-line ${cls}`, words);
				if (tip) l.title = tip;
				return l;
			};
			r.lines.replaceChildren(
				...(g.kind ? [line('c-goal-kind', g.kind, g.feedback ?? '')] : []),
				...g.waiting.map((step) => line('c-goal-turn', t(s.goalYourTurn, { step }))),
				...g.toVerify.map((step) => line('c-goal-check', t(s.goalToCheck, { step }))),
				...(g.recheck?.due ? [line('c-goal-due', t(s.goalRecheck, { text: g.recheck.text.replace(/^\d{4}-\d{2}-\d{2}\s*/, '') }))] : []),
			);
		}
		return r;
	}
	function proposalRow(p: Proposal): ProposalRow {
		let r = proposalRows.get(p.file);
		if (!r) {
			const title = h('div', 'c-prop-title');
			const why = h('div', 'c-goal-line');
			const answer = async (to: 'approved' | 'declined') => {
				row.approve.disabled = row.decline.disabled = true;
				try {
					await hub.answerProposal(row.file, to);
				} finally {
					row.approve.disabled = row.decline.disabled = false;
				}
			};
			const approve = h('button', 'c-link c-prop-approve', s.approve);
			approve.type = 'button';
			approve.addEventListener('click', () => void answer('approved'));
			const decline = h('button', 'c-link c-prop-decline', s.declineProposal);
			decline.type = 'button';
			decline.addEventListener('click', () => void answer('declined'));
			const el = h('div', 'c-proposal', title, why, h('div', 'c-prop-acts', approve, decline));
			const row: ProposalRow = { el, title, why, approve, decline, file: p.file };
			proposalRows.set(p.file, (r = row));
		}
		const words = t(s.proposalTitle, { title: p.title });
		if (r.title.textContent !== words) r.title.textContent = words;
		r.title.title = p.text.slice(0, 600);
		const why = p.why ?? '';
		if (r.why.textContent !== why) r.why.textContent = why;
		r.why.hidden = !why;
		r.approve.setAttribute('aria-label', `${s.approve}: ${p.title}`);
		r.decline.setAttribute('aria-label', `${s.declineProposal}: ${p.title}`);
		return r;
	}
	scope.effect(() => {
		const c = hub.current.get();
		const inApp = c.inAppFolder.get();
		const goals = inApp ? hub.goals.get() : [];
		const open = inApp ? hub.proposals.get().filter((p) => p.status === 'open') : [];
		loop.hidden = !hub.device.get() || (!goals.length && !open.length);
		const nodes: HTMLElement[] = [];
		const seenGoals = new Set<string>();
		for (const g of goals) {
			seenGoals.add(g.file);
			nodes.push(goalRow(g).el);
		}
		const seenProposals = new Set<string>();
		for (const p of open) {
			seenProposals.add(p.file);
			nodes.push(proposalRow(p).el);
		}
		for (const [file, r] of goalRows) if (!seenGoals.has(file)) (r.el.remove(), goalRows.delete(file));
		for (const [file, r] of proposalRows) if (!seenProposals.has(file)) (r.el.remove(), proposalRows.delete(file));
		placeInOrder(loopBody, nodes);
		const waiting = goals.reduce((n, g) => n + g.waiting.length, 0) + open.length;
		const count = waiting ? String(waiting) : '';
		if (loopCount.textContent !== count) loopCount.textContent = count;
		loopCount.hidden = !count;
	});

	return {
		el: loop,
		dispose() {
			scope.dispose();
		},
	};
}
