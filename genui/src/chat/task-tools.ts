// Scheduled tasks as page tools: the agent proposes, the person decides. `schedule_task` and
// `remove_task` put a question in the conversation and act only on a yes; nothing is scheduled by
// the agent alone (a task runs while nobody watches and spends the person's agent). Registered
// only on a computer that has tasks (tools.ts `TOOL_NEEDS`); the engine is ./tasks.ts, loaded
// when a tool runs.
import { fill } from './strings.ts';
import { json, object, text, toolError } from './results.ts';
import type { PageTool, ToolHost } from './tools.ts';
import type { Task, Tasks } from './types.ts';
import { clip, message } from './util.ts';

const SCHEDULE = {
	type: 'object',
	description:
		'When it runs, by the clock of the person\'s computer. One of: {"kind":"daily","time":"HH:MM","days":[0-6]} (days optional, 0 = Sunday, left out = every day); {"kind":"interval","minutes":N} (15 to 10080, counted from the end of the previous run); {"kind":"once","at":<milliseconds since 1970, in the future>}.',
	properties: { kind: { type: 'string', enum: ['daily', 'interval', 'once'] }, time: { type: 'string' }, days: { type: 'array', items: { type: 'integer' } }, minutes: { type: 'integer' }, at: { type: 'number' } },
	required: ['kind'],
};

/** What the agent is told about a task. */
function shown(task: Task, tasks: Tasks) {
	return {
		id: task.id,
		title: task.title,
		prompt: task.prompt,
		schedule: task.schedule,
		when: tasks.describe(task.schedule),
		enabled: task.enabled,
		next: task.next ? new Date(task.next).toISOString() : null,
		running: task.running,
		last: task.last ? { at: new Date(task.last.at).toISOString(), status: task.last.status, summary: task.last.summary, contained: task.last.contained, ...(task.last.refused.length ? { refused: task.last.refused } : {}) } : null,
	};
}

/** The engine, or the tool's answer when this computer cannot schedule. */
async function ready(host: ToolHost): Promise<Tasks | ReturnType<typeof text>> {
	let tasks: Tasks;
	try {
		tasks = await host.tasks();
	} catch (error) {
		return text(`Scheduled tasks could not be loaded: ${message(error)}`, true);
	}
	const state = tasks.state.peek();
	if (state.can) return tasks;
	return text(state.why === 'offline' ? "The person's computer is not connected: tasks cannot be changed now." : "The person's computer cannot run scheduled tasks (its webacp is too old, or its owner turned them off).", true);
}

const failure = (error: unknown) => text(`Not done: ${(error as { detail?: string })?.detail || message(error)}`, true);

export const TASK_TOOLS: PageTool[] = [
	{
		name: 'schedule_task',
		group: 'schedule',
		description:
			"Propose a task for the person's computer to run by the clock, also while this page is closed (a daily review, a weekly summary, a reminder that prepares something). The person is asked and must agree; you get their answer. Each run starts an agent in this app's folder with `prompt` and nobody to ask: whatever it asks permission for is refused, except reading and changing files in the app's folder (so plan for no commands and no network), so write a prompt that stands on its own, says which files to read and write, and ends with a one-line result (shown as the notification). The same `id` again changes that task. Propose one only when the person asked for something recurring or timed, or clearly would want it.",
		inputSchema: object(
			{
				id: { type: 'string', description: 'Lower-case letters, digits and "-" (e.g. "daily-review"). An existing id changes that task.' },
				title: { type: 'string', description: 'What the person sees: 2–6 words, their language.' },
				prompt: { type: 'string', description: 'What the agent is asked on each run (at most 8000 characters).' },
				schedule: SCHEDULE,
			},
			['id', 'title', 'prompt', 'schedule'],
		),
		async run(args, host) {
			const tasks = await ready(host);
			if ('content' in tasks) return tasks;
			const { readDraft } = await import('./tasks.ts');
			const draft = readDraft(args, host.env.now(), tasks.limits.peek().minInterval);
			if (typeof draft === 'string') return toolError(`Not scheduled. Fix this and call again: ${draft}`);
			const known = tasks.list.peek().find((t) => t.id === draft.id);
			if (!known && tasks.list.peek().length >= tasks.limits.peek().tasks) return toolError(`Not scheduled: this app already has ${tasks.limits.peek().tasks} tasks on this computer. Change or remove one first.`);
			const answer = await host.ask({
				title: fill(known ? host.s.taskAskChange : host.s.taskAskTitle, { title: draft.title }),
				message: fill(host.s.taskAskMessage, { when: tasks.describe(draft.schedule), computer: host.computer, prompt: clip(draft.prompt.replace(/\s+/g, ' '), 600) }),
				options: [host.s.taskAskYes, host.s.taskAskNo],
				fields: [],
			});
			if (answer?.choice !== host.s.taskAskYes) return text('The person did not agree: nothing was scheduled. Do not propose it again unless they ask.');
			try {
				// An existing task keeps whether it is on, unless the agent said otherwise.
				const task = await tasks.put({ ...draft, enabled: typeof args.enabled === 'boolean' ? args.enabled : (known?.enabled ?? true) });
				return json({ scheduled: true, ...shown(task, tasks) });
			} catch (error) {
				return failure(error);
			}
		},
	},
	{
		name: 'list_tasks',
		group: 'schedule',
		description: "The tasks scheduled for this app on the person's computer: when each runs, whether it is on, and how its latest run ended.",
		inputSchema: object(),
		async run(_args, host) {
			const tasks = await ready(host);
			if ('content' in tasks) return tasks;
			try {
				await tasks.refresh();
			} catch (error) {
				return failure(error);
			}
			return json({ tasks: tasks.list.peek().map((t) => shown(t, tasks)) });
		},
	},
	{
		name: 'remove_task',
		group: 'schedule',
		description: 'Stop and remove a scheduled task. The person is asked and must agree.',
		inputSchema: object({ id: { type: 'string' } }, ['id']),
		async run(args, host) {
			const tasks = await ready(host);
			if ('content' in tasks) return tasks;
			const task = tasks.list.peek().find((t) => t.id === args.id);
			if (!task) return toolError(`There is no task "${clip(String(args.id ?? ''), 63)}". Call list_tasks for the ids.`);
			const answer = await host.ask({
				title: fill(host.s.taskAskRemoveTitle, { title: task.title }),
				message: fill(host.s.taskAskRemoveMessage, { computer: host.computer }),
				options: [host.s.taskAskRemoveYes, host.s.taskAskNo],
				fields: [],
			});
			if (answer?.choice !== host.s.taskAskRemoveYes) return text('The person did not agree: the task stays.');
			try {
				await tasks.remove(task.id);
				return text(`Removed "${task.title}".`);
			} catch (error) {
				return failure(error);
			}
		},
	},
];
