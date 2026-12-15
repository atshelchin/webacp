// Scheduled tasks: work the person's computer does by the clock, whether or not this page is
// open. The computer keeps them and runs them (the unreleased `tasks-push` device patch,
// webacp docs/notes/tasks-push.md): at the time, it starts an agent in the app's folder with the task's
// prompt, answers its permission requests itself (files in the app's folder only), records the
// run as a conversation and tells the result. What an agent does without asking (the person's
// own allow rules, commands it holds to be harmless) the computer never hears of and cannot
// refuse; for the agents it knows how to, it starts the run without those rules, commands and
// network, and each result says whether it did (`contained`). The page never claims more.
//
// The page's part is here: making and listing tasks (`_webacp/tasks*`), and telling the person a
// result in the one way that fits where they are:
//   - looking at the page: a toast;
//   - the page open but elsewhere: a system notification, when they are on;
//   - the page closed: the computer sends a Web Push (./push.ts);
//   - whenever the page is opened next: what ran meanwhile, once, and a mark in the list until
//     the result is opened.
//
// A chunk of its own (HubImpl.tasks loads it); the views are src/chat-ui/tasks.ts.
import { batch, computed, effect, signal } from '../signal.ts';
import { RpcError } from '../../../clients/ts/rpc.ts';
import type { HubImpl } from './hub.ts';
import { fill } from './strings.ts';
import type { Task, TaskDraft, TaskRun, TaskSchedule, Tasks, TasksState } from './types.ts';
import { isObject } from './util.ts';

export const TASK_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const MAX_TASK_TITLE = 80;
export const MAX_TASK_PROMPT = 8000;
/** The computer's bounds for `interval` (minutes); the lower one is also in `_webacp/tasks`. */
export const MIN_INTERVAL = 15;
export const MAX_INTERVAL = 10_080;

export type TaskErrorCode = 'offline' | 'unsupported' | 'invalid' | 'refused' | 'failed';

export class TaskError extends Error {
	readonly code: TaskErrorCode;
	/** The computer's own words, or what is wrong with the draft. */
	readonly detail: string;
	constructor(code: TaskErrorCode, detail = '') {
		super(detail ? `${code}: ${detail}` : code);
		this.code = code;
		this.detail = detail;
		this.name = 'TaskError';
	}
}

const chars = (text: string) => Array.from(text).length;

/** A schedule as the computer takes it, or what is wrong with it. `now`: a `once` must lie after it. */
export function readSchedule(value: unknown, now?: number, minInterval = MIN_INTERVAL): TaskSchedule | string {
	if (!isObject(value)) return 'schedule: an object like {"kind":"daily","time":"08:00"}';
	if (value.kind === 'daily') {
		if (typeof value.time !== 'string' || !TIME.test(value.time)) return 'schedule.time: "HH:MM", 24-hour (e.g. "08:00")';
		if (value.days === undefined || (Array.isArray(value.days) && !value.days.length)) return { kind: 'daily', time: value.time };
		if (!Array.isArray(value.days) || value.days.length > 7 || !value.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) || new Set(value.days).size !== value.days.length) {
			return 'schedule.days: weekdays 0 (Sunday) to 6, each once, or leave it out for every day';
		}
		return { kind: 'daily', time: value.time, days: [...(value.days as number[])].sort((a, b) => a - b) };
	}
	if (value.kind === 'interval') {
		const n = value.minutes;
		if (!Number.isInteger(n) || (n as number) < minInterval || (n as number) > MAX_INTERVAL) return `schedule.minutes: a whole number from ${minInterval} to ${MAX_INTERVAL}`;
		return { kind: 'interval', minutes: n as number };
	}
	if (value.kind === 'once') {
		const at = value.at;
		if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return 'schedule.at: a time in milliseconds since 1970';
		if (now !== undefined && at <= now) return 'schedule.at: a time in the future';
		return { kind: 'once', at: Math.floor(at) };
	}
	return 'schedule.kind: "daily", "interval" or "once"';
}

/** A draft as the computer takes it, or what is wrong with it (the first problem). */
export function readDraft(value: unknown, now?: number, minInterval = MIN_INTERVAL): TaskDraft | string {
	if (!isObject(value)) return 'a task is an object with id, title, prompt and schedule';
	if (typeof value.id !== 'string' || !TASK_ID.test(value.id)) return 'id: lower-case letters, digits and "-", at most 63, starting with a letter or digit (e.g. "daily-review")';
	const title = typeof value.title === 'string' ? value.title.trim() : '';
	if (!title || chars(title) > MAX_TASK_TITLE || /[\r\n]/.test(title)) return `title: one line of at most ${MAX_TASK_TITLE} characters`;
	const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : '';
	if (!prompt || chars(prompt) > MAX_TASK_PROMPT) return `prompt: what the agent is asked, at most ${MAX_TASK_PROMPT} characters`;
	const schedule = readSchedule(value.schedule, now, minInterval);
	if (typeof schedule === 'string') return schedule;
	if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return 'enabled: true or false';
	if (value.agent !== undefined && (typeof value.agent !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value.agent))) return 'agent: an agent id (e.g. "claude")';
	return { id: value.id, title, prompt, schedule, ...(value.enabled === false ? { enabled: false } : {}), ...(typeof value.agent === 'string' ? { agent: value.agent } : {}) };
}

const cut = (v: unknown, max: number) => (typeof v === 'string' ? Array.from(v).slice(0, max).join('') : '');
const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function readRun(v: unknown): TaskRun | null {
	if (!isObject(v)) return null;
	const status = v.status === 'done' || v.status === 'needs_you' || v.status === 'failed' ? v.status : null;
	if (!status || !time(v.at)) return null;
	return {
		at: time(v.at),
		ended: time(v.ended) || time(v.at),
		status,
		sessionId: typeof v.sessionId === 'string' && v.sessionId ? cut(v.sessionId, 200) : null,
		summary: cut(v.summary, 200).replace(/\s+/g, ' ').trim(),
		refused: Array.isArray(v.refused) ? v.refused.filter((r): r is string => typeof r === 'string').slice(0, 8).map((r) => cut(r, 200)) : [],
		// Absent (a device before containment): not contained.
		contained: v.contained === true,
		seen: v.seen === true,
	};
}

/** A task as the computer answered it, checked; null when it is not one. */
export function readTask(v: unknown): Task | null {
	if (!isObject(v) || typeof v.id !== 'string' || !TASK_ID.test(v.id)) return null;
	const schedule = readSchedule(v.schedule);
	if (typeof schedule === 'string') return null;
	return {
		id: v.id,
		title: cut(v.title, MAX_TASK_TITLE).replace(/\s+/g, ' ').trim() || v.id,
		prompt: cut(v.prompt, MAX_TASK_PROMPT),
		schedule,
		enabled: v.enabled !== false,
		...(typeof v.agent === 'string' && v.agent ? { agent: cut(v.agent, 32) } : {}),
		created: time(v.created),
		next: time(v.next) || null,
		running: v.running === true,
		last: readRun(v.last),
	};
}

const DAYS = {
	en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
	zh: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
};

/** A schedule in words: "Every day at 08:00", "工作日 08:00", "Every 4 hours". */
export function describeSchedule(schedule: TaskSchedule, lang: 'en' | 'zh' = 'en'): string {
	const zh = lang === 'zh';
	if (schedule.kind === 'daily') {
		const days = schedule.days ?? [];
		if (!days.length || days.length === 7) return zh ? `每天 ${schedule.time}` : `Every day at ${schedule.time}`;
		if (days.join() === '1,2,3,4,5') return zh ? `工作日 ${schedule.time}` : `Weekdays at ${schedule.time}`;
		if (days.join() === '0,6') return zh ? `周末 ${schedule.time}` : `Weekends at ${schedule.time}`;
		const names = days.map((d) => DAYS[lang][d]);
		return zh ? `${names.join('、')} ${schedule.time}` : `${names.join(', ')} at ${schedule.time}`;
	}
	if (schedule.kind === 'interval') {
		const m = schedule.minutes;
		const [n, unit] = m % 1440 === 0 ? [m / 1440, 'day'] : m % 60 === 0 ? [m / 60, 'hour'] : [m, 'minute'];
		if (zh) return `每${n === 1 ? '' : ` ${n} `}${unit === 'day' ? '天' : unit === 'hour' ? (n === 1 ? '小时' : '小时') : '分钟'}`.replace('每 ', '每 ');
		return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
	}
	const when = new Date(schedule.at).toLocaleString(zh ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' });
	return zh ? `一次：${when}` : `Once: ${when}`;
}

/** What to say about a run when the agent left no summary. */
function runWords(hub: HubImpl, run: TaskRun): string {
	if (run.summary) return run.summary;
	return run.status === 'done' ? hub.s.taskDone : run.status === 'needs_you' ? hub.s.taskNeedsYou : hub.s.taskFailed;
}

/** What the hub uses beyond `Tasks`. */
export type TasksEngine = Tasks & { changed(params: unknown): void; sawSession(sessionId: string): void };

export function createTasks(hub: HubImpl): TasksEngine {
	const lang = hub.options.lang === 'zh' ? 'zh' : 'en';
	/** The list and the computer it came from: another computer's tasks are never shown as this one's. */
	const held = signal<{ device: string; tasks: Task[] }>({ device: '', tasks: [] });
	const limits = signal({ tasks: 16, minInterval: MIN_INTERVAL });
	/** Results this page told the person already (`device:id:ended`). */
	const told = new Set<string>();
	/** Computers whose results from before this page load were summed up already. */
	const greeted = new Set<string>();
	/** Results this page marked seen (`device:id:ended`): an answer that left the computer before the mark
	 * reached it (a list, a saved edit or a change it told) does not show them unseen again. */
	const markedSeen = new Set<string>();
	const withMarks = (device: string, t: Task): Task =>
		t.last && !t.last.seen && markedSeen.has(`${device}:${t.id}:${t.last.ended}`) ? { ...t, last: { ...t.last, seen: true } } : t;

	const state = computed<TasksState>(() => {
		const c = hub.current.get();
		const device = hub.device.get();
		const info = hub.info.get();
		if (c.status.get() !== 'online' || !device) return { can: false, why: 'offline' };
		if (!info?.features.includes('tasks')) return { can: false, why: 'old-device' };
		return { can: true };
	});
	const list = computed(() => (held.get().device === (hub.device.get()?.id ?? '') ? held.get().tasks : []));
	const unseen = computed(() => list.get().filter((t) => t.last && !t.last.seen));

	const here = () => hub.deviceNow()?.id ?? '';
	// The list of conversations marks these (it is in the page's entry; this chunk is not).
	effect(() => {
		const runs = new Set(unseen.get().flatMap((t) => (t.last?.sessionId ? [t.last.sessionId] : [])));
		const now = hub.unseenRuns.peek();
		if (runs.size !== now.size || [...runs].some((id) => !now.has(id))) hub.unseenRuns.set(runs);
	});
	const sorted = (tasks: Task[]) => [...tasks].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));

	function connection() {
		const conn = hub.onlineConnection();
		if (!conn) throw new TaskError('offline');
		if (!hub.info.peek()?.features.includes('tasks')) throw new TaskError('unsupported');
		return conn;
	}

	async function call(method: string, params?: unknown): Promise<any> {
		const conn = connection();
		try {
			return await conn.request(method, params);
		} catch (error) {
			if (error instanceof RpcError) {
				if (error.code === -32000) throw new TaskError('offline');
				if (error.code === -32601) throw new TaskError('unsupported');
				if (error.code === -32602) throw new TaskError('invalid', error.message.slice(0, 300));
				if (error.code === -32001 || error.code === -32002) throw new TaskError('refused', error.message.slice(0, 300));
			}
			throw new TaskError('failed', error instanceof Error ? error.message.slice(0, 300) : '');
		}
	}

	function keep(task: Task, device = here()) {
		const now = held.peek();
		const tasks = now.device === device ? now.tasks.filter((t) => t.id !== task.id) : [];
		held.set({ device, tasks: sorted([...tasks, task]) });
	}

	/** Tell the person one result, once, where they are. */
	function announce(task: Task, device: string) {
		const run = task.last;
		if (!run || run.seen) return;
		const key = `${device}:${task.id}:${run.ended}`;
		if (told.has(key)) return;
		told.add(key);
		const words = runWords(hub, run);
		const looking = hub.env.visible() && hub.env.focused();
		if (!looking && hub.notifyOn.peek()) {
			const note = hub.env.notifications.show({ title: task.title, body: words, tag: `task:${task.id}`, onclick: () => void open(task.id) });
			if (note) return;
		}
		hub.toast(fill(hub.s.taskResult, { title: task.title, result: words }), run.status === 'failed' ? 'error' : 'info');
	}

	async function refresh(): Promise<void> {
		const device = here();
		const r = await call('_webacp/tasks');
		if (device !== here()) return; // the person switched computers meanwhile
		const tasks = (Array.isArray(r?.tasks) ? r.tasks : []).map(readTask).filter((t: Task | null): t is Task => !!t).slice(0, 64);
		batch(() => {
			held.set({ device, tasks: sorted(tasks.map((t: Task) => withMarks(device, t))) });
			if (isObject(r?.limits)) {
				const n = Number(r.limits.tasks);
				const m = Number(r.limits.minInterval);
				limits.set({ tasks: Number.isInteger(n) && n > 0 ? n : 16, minInterval: Number.isInteger(m) && m > 0 ? m : MIN_INTERVAL });
			}
		});
		sawSession(hub.current.peek().conversationId.peek());
		// What ran while this page was closed: said once per computer and page load, in one line.
		if (greeted.has(device)) return;
		greeted.add(device);
		const waiting = held.peek().tasks.filter((t: Task) => t.last && !t.last.seen && !told.has(`${device}:${t.id}:${t.last.ended}`));
		for (const t of waiting) told.add(`${device}:${t.id}:${t.last!.ended}`);
		if (waiting.length === 1) hub.toast(fill(hub.s.taskResultAway, { title: waiting[0]!.title, result: runWords(hub, waiting[0]!.last!) }), waiting[0]!.last!.status === 'failed' ? 'error' : 'info');
		else if (waiting.length > 1) hub.toast(fill(hub.s.taskResultsAway, { n: waiting.length }));
	}

	/** `_webacp/tasks/changed` from the computer (each of this page's channels to it gets one). */
	function changed(params: unknown) {
		if (!isObject(params) || typeof params.id !== 'string') return;
		const device = here();
		if (!device) return;
		const now = held.peek();
		if (params.removed === true) {
			if (now.device === device) held.set({ device, tasks: now.tasks.filter((t) => t.id !== params.id) });
			return;
		}
		const read = readTask(params.task);
		if (!read || read.id !== params.id) return;
		const task = withMarks(device, read);
		const before = now.device === device ? now.tasks.find((t) => t.id === task.id) : undefined;
		keep(task, device);
		// A run ended: a new result (not one this page asked about before and already knew).
		if (task.last && !task.running && task.last.ended !== before?.last?.ended) {
			announce(task, device);
			hub.taskRan();
		}
	}

	async function put(draft: TaskDraft): Promise<Task> {
		const checked = readDraft(draft, hub.env.now(), limits.peek().minInterval);
		if (typeof checked === 'string') throw new TaskError('invalid', checked);
		const device = here();
		const r = await call('_webacp/tasks/put', checked);
		const read = readTask(r?.task);
		if (!read) throw new TaskError('failed', 'the computer answered something unexpected');
		const task = withMarks(device, read);
		if (device === here()) keep(task, device);
		return task;
	}

	async function remove(id: string): Promise<void> {
		const device = here();
		await call('_webacp/tasks/remove', { id });
		const now = held.peek();
		if (now.device === device) held.set({ device, tasks: now.tasks.filter((t) => t.id !== id) });
	}

	async function runNow(id: string): Promise<void> {
		await call('_webacp/tasks/run', { id });
	}

	async function seen(ids?: string[]): Promise<void> {
		const device = here();
		const now = held.peek();
		const which = (ids ?? now.tasks.map((t) => t.id)).filter((id) => now.tasks.some((t) => t.id === id && t.last && !t.last.seen));
		if (now.device !== device || !which.length) return;
		// Shown as seen at once; the computer is told behind it (a failure only means the mark returns next time).
		for (const t of now.tasks) if (which.includes(t.id) && t.last) markedSeen.add(`${device}:${t.id}:${t.last.ended}`);
		held.set({ device, tasks: now.tasks.map((t) => (which.includes(t.id) && t.last ? { ...t, last: { ...t.last, seen: true } } : t)) });
		await call('_webacp/tasks/seen', { ids: which }).catch(() => {});
	}

	async function open(id: string): Promise<boolean> {
		const task = list.peek().find((t) => t.id === id);
		const session = task?.last?.sessionId;
		if (!task || !session) return false;
		let entry = hub.history.peek().find((h) => h.sessionId === session || h.segments?.includes(session));
		if (!entry) {
			// The list may not have the run yet (it ended a moment ago).
			await hub.loadRecorded(hub.current.peek()).catch(() => {});
			entry = hub.history.peek().find((h) => h.sessionId === session || h.segments?.includes(session));
		}
		if (!entry) return false;
		await hub.openHistory(entry);
		await seen([id]);
		return true;
	}

	/** The conversation of a task's latest run is on screen: its result is seen. */
	function sawSession(sessionId: string) {
		if (!sessionId) return;
		const ids = list.peek().filter((t) => t.last && !t.last.seen && t.last.sessionId === sessionId).map((t) => t.id);
		if (ids.length) void seen(ids);
	}

	return {
		state,
		list,
		unseen,
		limits,
		templates: (hub.options.taskTemplates ?? []).slice(0, 16),
		refresh,
		put,
		remove,
		runNow,
		seen,
		open,
		describe: (schedule) => describeSchedule(schedule, lang),
		// For the hub alone (not in `Tasks`): the computer's notification, and what is on screen.
		changed,
		sawSession,
	} as TasksEngine;
}
