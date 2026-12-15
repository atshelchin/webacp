// The built-in goal loop's answers (`_webacp/goals`, `_webacp/proposals`: WebACP 0.3 to 0.7; 0.8
// deleted them), checked like ./info.ts. A chunk: only a page on such a device loads it (hub.loadLoop).
import type { Goal, Proposal } from './types.ts';
import { isObject, num, str, stringList } from './util.ts';

export function readGoals(v: unknown): Goal[] {
	return (isObject(v) && Array.isArray(v.goals) ? v.goals : [])
		.filter((g: unknown) => isObject(g) && typeof g.file === 'string')
		.slice(0, 100)
		.map((g: any) => {
			const steps = isObject(g.steps) ? g.steps : {};
			const recheck = isObject(g.recheck) ? { text: str(g.recheck.text, 300), date: str(g.recheck.date, 20), due: g.recheck.due === true } : null;
			return {
				file: str(g.file, 300),
				title: str(g.title, 300) || str(g.file, 300),
				...(typeof g.status === 'string' ? { status: str(g.status, 40) } : {}),
				...(typeof g.doneWhen === 'string' ? { doneWhen: str(g.doneWhen, 1000) } : {}),
				...(typeof g.kind === 'string' ? { kind: str(g.kind, 40) } : {}),
				...(typeof g.feedback === 'string' ? { feedback: str(g.feedback, 300) } : {}),
				steps: { total: num(steps.total), verified: num(steps.verified), selfReported: num(steps.selfReported) },
				waiting: stringList(g.waiting, 50, 500),
				toVerify: stringList(g.toVerify, 50, 500),
				recheck,
			};
		});
}

export function readProposals(v: unknown): Proposal[] {
	return (isObject(v) && Array.isArray(v.proposals) ? v.proposals : [])
		.filter((p: unknown) => isObject(p) && typeof p.file === 'string')
		.slice(0, 100)
		.map((p: any) => {
			const out: Proposal = { file: str(p.file, 300), title: str(p.title, 300) || str(p.file, 300), status: str(p.status, 40), text: str(p.text, 50_000) };
			for (const k of ['date', 'changes', 'why', 'evidence', 'note'] as const) if (typeof p[k] === 'string') out[k] = str(p[k], 10_000);
			return out;
		});
}
