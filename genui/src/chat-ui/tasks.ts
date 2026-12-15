// Settings' "Scheduled tasks" section: what the person's computer does by the clock for this app
// (each with its schedule, next run, latest result, an on/off switch, "Run now" and "Remove"),
// what the app offers to schedule, and whether results are also told while this page is closed
// (Web Push). A chunk of its own (settings loads it); the engine parts are src/chat/tasks.ts and
// src/chat/push.ts. Every text from the computer or the agent goes into textContent.
import { t } from '../i18n/i18n.ts';
import type { Push, PushState, Task, TaskTemplate, Tasks } from '../chat/types.ts';
import type { Ctx } from './context.ts';
import { Scope, gButton, h } from './dom.ts';
import '../i18n/i18n-more.ts';

const reason = (error: unknown) => (error as { detail?: string })?.detail || (error instanceof Error ? error.message : String(error));

/**
 * `close`: closes the settings dialog (a result is opened in the conversation behind it).
 * `show`: whether the section has anything to show. It has not on a computer that neither runs
 * tasks nor pushes (every released WebACP) and while no computer is connected, and then nothing
 * is loaded for it; on a computer that does, the engines are loaded already (the hub loads them
 * when it connects), so the section is complete before the dialog's first paint and nothing
 * below it moves afterwards.
 */
export function tasksSection(ctx: Ctx, scope: Scope, close: () => void, show: (visible: boolean) => void): HTMLElement {
	const { s, hub } = ctx;
	const root = h('div', 'c-tasks');
	const why = h('p', 'c-set-text');
	const note = h('p', 'c-set-text');
	const list = h('div', 'c-task-list');
	const offersTitle = h('h4', 'c-tool-group-title', s.tasksOffers);
	const offers = h('div', 'c-task-list');
	const push = h('div', 'c-set-row c-task-push');
	root.append(why, note, list, offersTitle, offers, push);
	const when = (ms: number) => new Date(ms).toLocaleString(ctx.lang === 'zh' ? 'zh-CN' : [], { dateStyle: 'medium', timeStyle: 'short' });
	const computer = () => hub.device.peek()?.label ?? s.yourComputer;
	const failed = (error: unknown) => ctx.toast(t(s.tasksFailed, { error: reason(error) }), 'error');

	function taskRow(tasks: Tasks, task: Task): HTMLElement {
		const sw = h('input', 'g-switch');
		sw.type = 'checkbox';
		sw.setAttribute('role', 'switch');
		sw.checked = task.enabled;
		sw.setAttribute('aria-label', t(s.tasksEnabledLabel, { title: task.title }));
		sw.addEventListener('change', () => {
			const { id, title, prompt, schedule, agent } = task;
			void tasks.put({ id, title, prompt, schedule, enabled: sw.checked, ...(agent ? { agent } : {}) }).catch((error) => {
				sw.checked = task.enabled;
				failed(error);
			});
		});
		const state = task.running ? s.tasksRunning : !task.enabled ? s.tasksOff : task.next ? t(s.tasksNext, { time: when(task.next) }) : '';
		const head = h('div', 'c-task-head', h('span', 'c-browser-name', task.title), sw);
		const meta = h('span', 'c-browser-meta', [tasks.describe(task.schedule), state].filter(Boolean).join(' · '));
		const row = h('div', 'c-task', head, meta);
		row.dataset.task = task.id;
		const run = task.last;
		if (run) {
			const status = run.status === 'needs_you' ? s.tasksStatusNeedsYou : run.status === 'failed' ? s.tasksStatusFailed : s.tasksStatusDone;
			const last = h('p', 'c-task-last', t(s.tasksLast, { time: when(run.ended), result: run.summary ? `${status} · ${run.summary}` : status }));
			last.dataset.status = run.status;
			if (!run.seen) last.dataset.unseen = '';
			row.append(last);
			for (const what of run.refused) row.append(h('p', 'c-task-refused', t(s.tasksRefused, { what })));
			if (!run.contained) row.append(h('p', 'c-task-refused c-task-open', s.tasksUncontained));
		} else row.append(h('p', 'c-task-last', s.tasksNeverRan));
		const actions = h('div', 'c-task-acts');
		if (run?.sessionId) {
			const open = h('button', 'c-link', s.tasksOpenResult);
			open.type = 'button';
			open.addEventListener('click', async () => {
				if (await tasks.open(task.id)) close();
				else ctx.toast(s.tasksResultGone, 'info');
			});
			actions.append(open);
		}
		const now = h('button', 'c-link', s.tasksRunNow);
		now.type = 'button';
		now.disabled = task.running;
		now.addEventListener('click', () => {
			now.disabled = true;
			tasks.runNow(task.id).then(
				() => ctx.toast(t(s.tasksStarted, { title: task.title })),
				(error) => ((now.disabled = false), failed(error)),
			);
		});
		const remove = h('button', 'c-link', s.tasksRemove);
		remove.type = 'button';
		remove.addEventListener('click', async () => {
			if (!(await ctx.confirm(t(s.tasksRemoveConfirm, { title: task.title }), { ok: s.tasksRemove, danger: true }))) return;
			await tasks.remove(task.id).catch(failed);
		});
		actions.append(now, remove);
		row.append(actions);
		return row;
	}

	function offerRow(tasks: Tasks, offer: TaskTemplate): HTMLElement {
		const on = gButton(s.turnOn, 'secondary', async () => {
			if (!(await ctx.confirm(t(s.tasksConfirm, { title: offer.title, when: tasks.describe(offer.schedule), computer: computer() }), { ok: s.turnOn }))) return;
			on.disabled = true;
			const { id, title, prompt, schedule } = offer;
			await tasks.put({ id, title, prompt, schedule }).catch((error) => ((on.disabled = false), failed(error)));
		});
		const row = h('div', 'c-task', h('div', 'c-task-head', h('span', 'c-browser-name', offer.title), on), h('span', 'c-browser-meta', tasks.describe(offer.schedule)));
		if (offer.description) row.append(h('p', 'c-task-last', offer.description));
		return row;
	}

	function paintPush(api: Push, state: PushState) {
		const words = t(s.pushText, { computer: computer() });
		const text = h('span', 'c-set-text', words);
		if (state === 'on') {
			const test = gButton(s.pushTest, 'secondary', async () => {
				test.disabled = true;
				try {
					const r = await api.test();
					ctx.toast(r.sent ? s.pushTestSent : s.pushTestNone, r.sent ? 'info' : 'error');
				} catch (error) {
					failed(error);
				} finally {
					test.disabled = false;
				}
			});
			const off = gButton(s.pushTurnOff, 'ghost', () => void api.disable());
			return push.replaceChildren(text, h('span', 'c-task-push-acts', h('span', 'c-set-state', s.notifyStateOn), test, off));
		}
		if (state === 'off') {
			const on = gButton(s.turnOn, 'secondary', async () => {
				on.disabled = true;
				try {
					await api.enable();
				} catch (error) {
					ctx.toast(t(s.pushFailed, { error: reason(error) }), 'error');
				} finally {
					on.disabled = false;
				}
			});
			return push.replaceChildren(text, on);
		}
		const cannot = state === 'blocked' ? s.pushBlocked : state === 'old-device' ? t(s.pushOld, { computer: computer() }) : s.pushUnsupported;
		push.replaceChildren(text, h('span', 'c-set-text', cannot));
	}

	/** Whether the computer on screen runs tasks or pushes. */
	const able = () => {
		const features = hub.current.get().status.get() === 'online' && hub.device.get() ? (hub.info.get()?.features ?? []) : [];
		return features.includes('tasks') || features.includes('push');
	};
	let loaded = false;
	scope.effect(() => {
		const can = able();
		if (!can) show(false);
		if (can && !loaded) {
			loaded = true;
			void Promise.all([hub.tasks(), hub.push()]).then(([tasks, api]) => !scope.disposed && mount(tasks, api));
		}
	});

	function mount(tasks: Tasks, api: Push) {
		// Block bodies: an effect takes what its function returns as a cleanup to call.
		scope.effect(() => {
			show(able());
		});
		scope.effect(() => {
			const state = tasks.state.get();
			hub.device.get();
			why.hidden = state.can || state.why === 'offline';
			if (!state.can) why.textContent = t(s.tasksWhyOld, { computer: computer() });
			note.hidden = !state.can;
			note.textContent = t(s.tasksNote, { computer: computer() });
			const have = state.can ? tasks.list.get() : [];
			list.hidden = !state.can;
			list.replaceChildren(...(have.length ? have.map((task) => taskRow(tasks, task)) : [h('p', 'c-set-text', s.tasksNone)]));
			const open = state.can ? tasks.templates.filter((o) => !have.some((x) => x.id === o.id)) : [];
			offersTitle.hidden = offers.hidden = !open.length;
			offers.replaceChildren(...open.map((o) => offerRow(tasks, o)));
		});
		scope.effect(() => {
			paintPush(api, api.state.get());
		});
		// The computer's list as it is now (a run may have ended since the page connected).
		if (tasks.state.peek().can) void tasks.refresh().catch(() => {});
	}
	return root;
}
