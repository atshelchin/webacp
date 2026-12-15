// Scheduled tasks and push (src/chat/tasks.ts, task-tools.ts, push.ts, src/app/push-message.ts), against
// the fake device with the unreleased `tasks-push` patch's methods (tests/fake-relay.ts `deviceTasks`).
import { describe, expect, test } from 'bun:test';
import { validateConfig } from '../src/app/config.ts';
import { makeVapidKey } from '../src/chat/push.ts';
import { TaskError, describeSchedule, readDraft, readSchedule, readTask } from '../src/chat/tasks.ts';
import type { FormItem, PushSubscriptionInfo, TaskDraft } from '../src/chat/types.ts';
import { notificationFor, openUrl } from '../src/app/push-message.ts';
import { b64url, unb64url } from '../../clients/ts/base64url.ts';
import { page, setup, until } from './chat-kit.ts';
import { chatFixture } from './chat-fixture.ts';

const { ready: start, stops } = chatFixture();

async function ready(o: Parameters<typeof setup>[0] = {}) {
	const t = await start({ tasks: true, push: true, ...o });
	const tasks = await t.hub.tasks();
	return { ...t, tasks };
}

const daily: TaskDraft = { id: 'daily-review', title: 'Daily review', prompt: 'Prepare the cards due today in data/today.md.', schedule: { kind: 'daily', time: '08:00' } };
const tool = (name: string, args: unknown) => `!tool ${name} ${JSON.stringify(args)}`;
const toasts = (hub: { toasts: { peek(): { text: string; tone: string }[] } }) => hub.toasts.peek().map((t) => t.text);

describe('schedules and drafts', () => {
	test('a schedule is daily, an interval or a single time; anything else says what is wrong', () => {
		expect(readSchedule({ kind: 'daily', time: '08:00' })).toEqual({ kind: 'daily', time: '08:00' });
		expect(readSchedule({ kind: 'daily', time: '23:59', days: [5, 1, 3] })).toEqual({ kind: 'daily', time: '23:59', days: [1, 3, 5] });
		expect(readSchedule({ kind: 'daily', time: '08:00', days: [] })).toEqual({ kind: 'daily', time: '08:00' });
		expect(readSchedule({ kind: 'interval', minutes: 15 })).toEqual({ kind: 'interval', minutes: 15 });
		expect(readSchedule({ kind: 'once', at: 2_000 }, 1_000)).toEqual({ kind: 'once', at: 2_000 });
		for (const bad of [null, {}, { kind: 'cron' }, { kind: 'daily' }, { kind: 'daily', time: '8:00' }, { kind: 'daily', time: '24:00' }, { kind: 'daily', time: '08:00', days: [7] }, { kind: 'daily', time: '08:00', days: [1, 1] }, { kind: 'interval', minutes: 14 }, { kind: 'interval', minutes: 10_081 }, { kind: 'interval', minutes: 30.5 }, { kind: 'once', at: 'soon' }])
			expect(typeof readSchedule(bad)).toBe('string');
		expect(readSchedule({ kind: 'once', at: 1_000 }, 1_000)).toBe('schedule.at: a time in the future');
		expect(typeof readSchedule({ kind: 'interval', minutes: 20 }, undefined, 30)).toBe('string'); // the computer's own lower bound
	});

	test('a draft: id, one-line title, prompt, schedule', () => {
		expect(readDraft({ ...daily, title: '  Daily review ' })).toEqual(daily);
		expect(readDraft({ ...daily, enabled: false, agent: 'codex' })).toEqual({ ...daily, enabled: false, agent: 'codex' });
		for (const [bad, part] of [
			[{ ...daily, id: 'Daily' }, 'id:'],
			[{ ...daily, id: '-x' }, 'id:'],
			[{ ...daily, title: '' }, 'title:'],
			[{ ...daily, title: 'two\nlines' }, 'title:'],
			[{ ...daily, title: 'x'.repeat(81) }, 'title:'],
			[{ ...daily, prompt: ' ' }, 'prompt:'],
			[{ ...daily, prompt: 'x'.repeat(8001) }, 'prompt:'],
			[{ ...daily, schedule: { kind: 'daily', time: 'noon' } }, 'schedule.time'],
			[{ ...daily, enabled: 'yes' }, 'enabled:'],
			[{ ...daily, agent: 'Claude Code' }, 'agent:'],
			['task', 'a task is an object'],
		] as const)
			expect(readDraft(bad)).toContain(part);
	});

	test('what the computer answers is checked: bounded texts, a known status, nothing invented', () => {
		const task = readTask({ id: 'a', title: 'A', prompt: 'p', schedule: { kind: 'interval', minutes: 60 }, created: 5, next: 9, running: true, last: { at: 1, ended: 2, status: 'needs_you', sessionId: 's1', summary: ' two\n lines ', refused: ['run a command: curl', 7, 'x'.repeat(300)], seen: false } })!;
		expect(task).toMatchObject({ id: 'a', enabled: true, next: 9, running: true });
		expect(task.last).toEqual({ at: 1, ended: 2, status: 'needs_you', sessionId: 's1', summary: 'two lines', refused: ['run a command: curl', 'x'.repeat(200)], contained: false, seen: false }); // no `contained` from the device: not contained
		expect(readTask({ id: 'a', schedule: { kind: 'daily', time: '08:00' }, last: { at: 1, status: 'done', contained: true } })!.last!.contained).toBe(true);
		expect(readTask({ id: 'a', title: '', prompt: '', schedule: { kind: 'daily', time: '08:00' }, last: { status: 'exploded', at: 1 } })).toMatchObject({ title: 'a', last: null, next: null });
		for (const bad of [null, { id: 'Bad Id', schedule: { kind: 'daily', time: '08:00' } }, { id: 'a', schedule: { kind: 'weekly' } }]) expect(readTask(bad)).toBeNull();
	});

	test('a schedule in words, in both languages', () => {
		const say = (s: any) => [describeSchedule(s, 'en'), describeSchedule(s, 'zh')];
		expect(say({ kind: 'daily', time: '08:00' })).toEqual(['Every day at 08:00', '每天 08:00']);
		expect(say({ kind: 'daily', time: '08:00', days: [1, 2, 3, 4, 5] })).toEqual(['Weekdays at 08:00', '工作日 08:00']);
		expect(say({ kind: 'daily', time: '10:30', days: [0, 6] })).toEqual(['Weekends at 10:30', '周末 10:30']);
		expect(say({ kind: 'daily', time: '08:00', days: [1, 3] })).toEqual(['Mon, Wed at 08:00', '周一、周三 08:00']);
		expect(say({ kind: 'interval', minutes: 60 })).toEqual(['Every hour', '每小时']);
		expect(say({ kind: 'interval', minutes: 240 })).toEqual(['Every 4 hours', '每 4 小时']);
		expect(say({ kind: 'interval', minutes: 45 })).toEqual(['Every 45 minutes', '每 45 分钟']);
		expect(say({ kind: 'interval', minutes: 2880 })).toEqual(['Every 2 days', '每 2 天']);
		expect(describeSchedule({ kind: 'once', at: Date.UTC(2027, 0, 5, 9, 0) }, 'en')).toMatch(/^Once: .*2027/);
		expect(describeSchedule({ kind: 'once', at: Date.UTC(2027, 0, 5, 9, 0) }, 'zh')).toMatch(/^一次：.*2027/);
	});

	test('app.json `tasks`: what the app offers, checked like the rest of the config', () => {
		const base = { id: 'x', brand: { name: 'X' } };
		const ok = validateConfig({ ...base, tasks: [{ id: 'daily-review', title: { en: 'Daily review', zh: '每日复习' }, description: 'Prepares the cards.', prompt: 'Prepare today.', schedule: { kind: 'daily', time: '08:00', days: [5, 1] } }, { id: 'tidy', title: 'Tidy', prompt: 'Tidy up.', schedule: { kind: 'interval', minutes: 720 } }] });
		if (!ok.ok) throw new Error(ok.errors.join());
		expect(ok.value.tasks.map((t) => [t.id, t.schedule])).toEqual([['daily-review', { kind: 'daily', time: '08:00', days: [1, 5] }], ['tidy', { kind: 'interval', minutes: 720 }]]);
		expect((validateConfig(base) as any).value.tasks).toEqual([]);
		const errors = (tasks: unknown) => (validateConfig({ ...base, tasks }) as { errors?: string[] }).errors?.join('\n') ?? '';
		expect(errors('daily')).toContain('tasks: must be a list of at most 8');
		expect(errors([{ id: 'a', title: 'A', prompt: 'p', schedule: { kind: 'once', at: 1 } }])).toContain('tasks[0].schedule.kind');
		expect(errors([{ id: 'a', title: 'A', schedule: { kind: 'daily', time: '08:00' } }])).toContain('tasks[0].prompt: is required');
		expect(errors([{ id: 'a', title: 'A', prompt: 'p', schedule: { kind: 'interval', minutes: 5 } }])).toContain('tasks[0].schedule.minutes');
		const two = { id: 'a', title: 'A', prompt: 'p', schedule: { kind: 'daily', time: '08:00' } };
		expect(errors([two, two])).toContain('tasks[1].id: "a" is used twice');
	});
});

describe('tasks on the computer', () => {
	test('a computer without them: nothing is asked, nothing is offered to the agent', async () => {
		const { tasks, state, c } = await ready({ tasks: false, push: false });
		expect(tasks.state.peek()).toEqual({ can: false, why: 'old-device' });
		expect(state.taskCalls).toEqual([]);
		expect(state.registered.at(-1).tools.map((x: any) => x.name)).not.toContain('schedule_task');
		expect(await tasks.put(daily).catch((e: TaskError) => e.code)).toBe('unsupported');
		expect(c.status.peek()).toBe('online');
	});

	test('the list is read once the computer is connected; a task is made, changed, run and removed', async () => {
		const { tasks, state } = await ready();
		await until(() => state.taskCalls.some((x) => x.method === '_webacp/tasks'), 'asked for the list');
		expect(tasks.state.peek()).toEqual({ can: true });
		expect(tasks.list.peek()).toEqual([]);
		expect(state.registered.at(-1).tools.map((x: any) => x.name)).toEqual(expect.arrayContaining(['schedule_task', 'list_tasks', 'remove_task']));

		const made = await tasks.put(daily);
		expect(made).toMatchObject({ id: 'daily-review', enabled: true, running: false, last: null });
		expect(made.next).toBeGreaterThan(Date.now());
		expect(tasks.describe(made.schedule)).toBe('Every day at 08:00');
		expect(tasks.list.peek().map((t) => t.id)).toEqual(['daily-review']);
		// Off: no next run.
		expect((await tasks.put({ ...daily, enabled: false })).next).toBeNull();
		expect(tasks.list.peek()).toHaveLength(1);

		await tasks.runNow('daily-review');
		await until(() => tasks.list.peek()[0]!.running, 'running');
		expect(await tasks.runNow('daily-review').catch((e: TaskError) => e.code)).toBe('refused');

		await tasks.remove('daily-review');
		expect(tasks.list.peek()).toEqual([]);
		expect(state.tasks.size).toBe(0);
	});

	test('a draft the computer would refuse is refused here first; what the computer refuses is told in its words', async () => {
		const { tasks, state } = await ready();
		const before = state.taskCalls.length;
		const error = await tasks.put({ ...daily, schedule: { kind: 'interval', minutes: 5 } }).catch((e: TaskError) => e);
		expect(error).toBeInstanceOf(TaskError);
		expect((error as TaskError).code).toBe('invalid');
		expect((error as TaskError).detail).toContain('schedule.minutes');
		expect(state.taskCalls.slice(before).filter((x) => x.method === '_webacp/tasks/put')).toEqual([]);
		for (let i = 0; i < 16; i++) await tasks.put({ ...daily, id: `t${i}` });
		const full = await tasks.put({ ...daily, id: 'one-more' }).catch((e: TaskError) => e);
		expect([(full as TaskError).code, (full as TaskError).detail]).toEqual(['refused', 'This app already has 16 tasks']);
	});
});

describe('telling a result', () => {
	test('late task replies cannot undo seen; a new run of the same task stays unread', async () => {
		const { tasks, state, world, hub } = await ready();
		await tasks.put(daily);
		state.finishTask(daily.id, { summary: 'First result' });
		await until(() => tasks.unseen.peek().length === 1);
		const old = structuredClone(tasks.unseen.peek()[0]!);
		const editing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		world.handlers['_webacp/tasks/put'] = async () => {
			editing.resolve();
			await release.promise;
			return { task: old };
		};
		const saved = tasks.put(daily);
		await editing.promise;
		const marking = tasks.seen([daily.id]);
		release.resolve();
		expect((await saved).last?.seen).toBe(true);
		await marking;
		expect(tasks.unseen.peek()).toEqual([]);
		// Replay the snapshot taken before the mark on each asynchronous path.
		world.handlers['_webacp/tasks'] = () => ({ tasks: [old] });
		await tasks.refresh();
		expect(tasks.list.peek()[0]?.last?.seen).toBe(true);
		tasks.changed({ id: daily.id, task: old });
		expect(tasks.unseen.peek()).toEqual([]);
		expect(hub.unseenRuns.peek().size).toBe(0);
		state.finishTask(daily.id, { summary: 'Next result' });
		await until(() => tasks.unseen.peek()[0]?.last?.summary === 'Next result');
		expect(hub.unseenRuns.peek().size).toBe(1);
	});

	test('looking at the page: a toast; the run is in the list of conversations, marked with its task; opening it marks the result seen', async () => {
		const { tasks, state, hub } = await ready();
		await tasks.put(daily);
		state.startTask('daily-review');
		await until(() => tasks.list.peek()[0]?.running);
		state.finishTask('daily-review', { summary: '12 cards due; the list is in data/today.md' });
		await until(() => tasks.unseen.peek().length === 1, 'the result');
		expect(toasts(hub)).toContain('Daily review: 12 cards due; the list is in data/today.md');
		await until(() => hub.history.peek().some((h) => h.task === 'daily-review'), 'the run among the conversations');
		const entry = hub.history.peek().find((h) => h.task === 'daily-review')!;
		expect(entry.title).toBe('Daily review');

		expect(await tasks.open('daily-review')).toBe(true);
		expect(tasks.unseen.peek()).toEqual([]);
		await until(() => state.taskCalls.some((x) => x.method === '_webacp/tasks/seen'));
		expect(state.taskCalls.findLast((x) => x.method === '_webacp/tasks/seen')!.params).toEqual({ ids: ['daily-review'] });
		expect(state.tasks.get('daily-review').last.seen).toBe(true);
	});

	test('the page open but elsewhere: a system notification (when they are on), told once however many channels hear it', async () => {
		const { tasks, state, hub, env } = await ready();
		(hub.env as any).visible = () => false;
		hub.notifyOn.set(true);
		await tasks.put(daily);
		const before = hub.toasts.peek().length;
		state.startTask('daily-review');
		state.finishTask('daily-review', { status: 'needs_you', summary: '', refused: ['run a command: curl https://example.com'] });
		await until(() => env.notes.length === 1, 'a notification');
		expect(env.notes[0]).toMatchObject({ title: 'Daily review', body: 'It needs you to go on.', tag: 'task:daily-review' });
		expect(hub.toasts.peek().length).toBe(before);
		expect(tasks.list.peek()[0]!.last!.refused).toEqual(['run a command: curl https://example.com']);
		// The same change again (a second channel of this page would bring it): not told twice.
		(hub as any).tasksChanged({ id: 'daily-review', task: { ...state.tasks.get('daily-review'), next: null } });
		await Bun.sleep(20);
		expect(env.notes).toHaveLength(1);
	});

	test('notifications off and not looking: the toast waits in the page', async () => {
		const { tasks, state, hub, env } = await ready();
		(hub.env as any).focused = () => false;
		hub.notifyOn.set(false);
		await tasks.put(daily);
		state.startTask('daily-review');
		state.finishTask('daily-review', { status: 'failed', summary: 'timed out' });
		await until(() => toasts(hub).includes('Daily review: timed out'));
		expect(hub.toasts.peek().at(-1)!.tone).toBe('error');
		expect(env.notes).toEqual([]);
	});

	test('the page opened later: what ran meanwhile is said once, and stays marked until opened', async () => {
		const first = await ready();
		await first.tasks.put(daily);
		await first.tasks.put({ ...daily, id: 'weekly', title: 'Weekly summary' });
		first.hub.stop();
		// The page is closed; the computer runs both.
		first.state.finishTask('daily-review', { summary: '12 cards due' });
		first.state.finishTask('weekly', { summary: 'A good week' });

		const again = page(first.world, first.kv, { prefs: first.env.prefs });
		stops.push(() => again.hub.stop());
		await again.hub.start();
		const tasks = await again.hub.tasks();
		await until(() => tasks.unseen.peek().length === 2, 'both results');
		expect(toasts(again.hub)).toContain('2 scheduled tasks ran while you were away. Their results are marked in your list.');
		const count = again.hub.toasts.peek().length;
		await tasks.refresh();
		expect(again.hub.toasts.peek().length).toBe(count); // once per page load

		await tasks.seen(['weekly']);
		expect(tasks.unseen.peek().map((t) => t.id)).toEqual(['daily-review']);
	});

	test('one result meanwhile is said in its own words', async () => {
		const first = await ready();
		await first.tasks.put(daily);
		first.hub.stop();
		first.state.finishTask('daily-review', { summary: '12 cards due' });
		const again = page(first.world, first.kv, { prefs: first.env.prefs });
		stops.push(() => again.hub.stop());
		await again.hub.start();
		await until(() => toasts(again.hub).includes('While you were away, Daily review: 12 cards due'), 'said');
	});
});

describe('the agent proposes, the person decides', () => {
	test('schedule_task asks first: yes makes the task; no makes nothing', async () => {
		const { c, state, tasks, surfaces } = await ready();
		let turn = c.send(tool('schedule_task', daily));
		await until(() => c.waitingItem.peek()?.kind === 'form', 'the question');
		const form = c.waitingItem.peek() as FormItem;
		expect(form.title).toBe('Schedule “Daily review”?');
		const asked = JSON.stringify(surfaces().snapshotOf(form.documentId)!.document);
		expect(asked).toContain('Every day at 08:00');
		expect(asked).toContain('Prepare the cards due today');
		expect(state.tasks.size).toBe(0); // nothing before the answer
		expect(state.permissionAnswers.at(-1)).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } }); // no second card for the tool itself
		surfaces().dispatch(form.documentId, 'ask_submit', { choice: 'Schedule it' });
		await turn;
		expect(state.toolResults[0].structuredContent).toMatchObject({ scheduled: true, id: 'daily-review', when: 'Every day at 08:00', enabled: true });
		expect(tasks.list.peek().map((t) => t.id)).toEqual(['daily-review']);

		turn = c.send(tool('schedule_task', { ...daily, id: 'another', title: 'Another' }));
		await until(() => c.waitingItem.peek()?.kind === 'form');
		surfaces().dispatch((c.waitingItem.peek() as FormItem).documentId, 'ask_submit', { choice: 'Not now' });
		await turn;
		expect(state.toolResults[1].content[0].text).toContain('did not agree');
		expect(state.tasks.has('another')).toBe(false);
	});

	test('a wrong draft is answered at once, without a question; list and remove', async () => {
		const { c, state, tasks, surfaces } = await ready();
		await c.send(tool('schedule_task', { ...daily, schedule: { kind: 'daily', time: '8am' } }));
		expect(state.toolResults[0].isError).toBe(true);
		expect(state.toolResults[0].content[0].text).toContain('schedule.time');
		expect(c.waitingItem.peek()).toBeFalsy();

		await tasks.put(daily);
		await c.send(tool('list_tasks', {}));
		expect(state.toolResults[1].structuredContent.tasks).toMatchObject([{ id: 'daily-review', when: 'Every day at 08:00', last: null }]);

		await c.send(tool('remove_task', { id: 'nope' }));
		expect(state.toolResults[2].isError).toBe(true);
		const turn = c.send(tool('remove_task', { id: 'daily-review' }));
		await until(() => c.waitingItem.peek()?.kind === 'form');
		expect((c.waitingItem.peek() as FormItem).title).toBe('Stop “Daily review”?');
		surfaces().dispatch((c.waitingItem.peek() as FormItem).documentId, 'ask_submit', { choice: 'Stop it' });
		await turn;
		expect(state.toolResults[3].content[0].text).toBe('Removed "Daily review".');
		expect(state.tasks.size).toBe(0);
	});
});

describe('push while the page is closed', () => {
	/** A browser's push manager, in memory. */
	function browserPush() {
		let sub: PushSubscriptionInfo | null = null;
		const calls: string[] = [];
		return {
			calls,
			supported: () => true,
			origin: 'https://app.example',
			current: async () => sub,
			async subscribe(key: Uint8Array) {
				calls.push('subscribe');
				sub = { endpoint: `https://fcm.googleapis.com/fcm/send/${calls.length}`, p256dh: b64url(crypto.getRandomValues(new Uint8Array(65))), auth: b64url(crypto.getRandomValues(new Uint8Array(16))), key: b64url(key) };
				return sub;
			},
			async unsubscribe() {
				calls.push('unsubscribe');
				sub = null;
			},
			onMessage: () => () => {},
			set(value: PushSubscriptionInfo | null) {
				sub = value;
			},
		};
	}

	test('the browser makes its own signing key: 65 and 32 bytes, a matching pair', async () => {
		const key = await makeVapidKey();
		expect([unb64url(key.publicKey).length, unb64url(key.privateKey).length]).toEqual([65, 32]);
		expect(unb64url(key.publicKey)[0]).toBe(4); // an uncompressed point
		expect((await makeVapidKey()).publicKey).not.toBe(key.publicKey);
	});

	test('turning it on: the browser is asked, subscribes with its key, and the computer gets the subscription and the key', async () => {
		const { hub, state, env, kv } = await ready();
		const fake = browserPush();
		(hub.env as any).push = fake;
		hub.notifyOn.set(false);
		const push = await hub.push();
		expect(push.state.peek()).toBe('off');
		expect(await push.enable()).toBe('on');
		expect(hub.notifyOn.peek()).toBe(true);
		const call = state.taskCalls.find((x) => x.method === '_webacp/push/subscribe')!.params;
		const key = (await kv.get('pairings', 'push-vapid')) as { publicKey: string; privateKey: string };
		expect(call).toEqual({ endpoint: 'https://fcm.googleapis.com/fcm/send/1', keys: { p256dh: expect.any(String), auth: expect.any(String) }, vapid: key, subject: 'https://app.example', lang: 'en' });
		// The fake device checked that the private key is the public key's, as the real one does.
		expect(state.pushSubs).toHaveLength(1);
		// Once per page load and computer.
		await push.sync();
		expect(state.taskCalls.filter((x) => x.method === '_webacp/push/subscribe')).toHaveLength(1);

		expect(await push.test()).toEqual({ sent: 1, failed: 0 });
		expect(notificationFor(state.pushed[0]!.payload)).toMatchObject({ title: 'test-mac', tag: 'genui:test' });

		await push.disable();
		expect(push.state.peek()).toBe('off');
		expect(state.pushSubs).toEqual([]);
		expect(fake.calls).toEqual(['subscribe', 'unsubscribe']);
	});

	test('the page closed: the computer pushes the result; opened again, the same browser gives its subscription back by itself', async () => {
		const first = await ready();
		const fake = browserPush();
		(first.hub.env as any).push = fake;
		await (await first.hub.push()).enable();
		await first.tasks.put(daily);
		// Page open: no push (the page tells it itself).
		first.state.startTask('daily-review');
		first.state.finishTask('daily-review', { summary: 'open' });
		expect(first.state.pushed).toEqual([]);
		first.hub.stop();
		await until(() => first.world.conns.every((c) => c.gone), 'the page left');

		first.state.startTask('daily-review');
		first.state.finishTask('daily-review', { summary: '12 cards due' });
		expect(first.state.pushed).toHaveLength(1);
		const note = notificationFor(first.state.pushed[0]!.payload, 'zh-CN');
		expect(note).toMatchObject({ title: 'Daily review', body: '12 cards due', tag: 'task:daily-review' });
		expect(openUrl('https://app.example/app/', note.data)).toBe(`https://app.example/app/#c=${encodeURIComponent(note.data.sessionId!)}`);

		// The computer lost it (set up again): the next page load gives it back, nothing remembered here.
		first.state.pushSubs = [];
		const again = page(first.world, first.kv, { prefs: first.env.prefs });
		(again.hub.env as any).push = fake;
		stops.push(() => again.hub.stop());
		await again.hub.start();
		await until(() => first.state.pushSubs.length === 1, 'subscribed again');
		expect(fake.calls).toEqual(['subscribe']); // the browser's subscription is the same one
	});

	test('a subscription made with another key is replaced; a browser that refuses, or cannot, is said so', async () => {
		const { hub, env, state } = await ready();
		const fake = browserPush();
		fake.set({ endpoint: 'https://fcm.googleapis.com/fcm/send/old', p256dh: 'x', auth: 'y', key: 'someone-elses' });
		(hub.env as any).push = fake;
		const push = await hub.push();
		await push.enable();
		expect(fake.calls).toEqual(['unsubscribe', 'subscribe']);
		expect(state.pushSubs[0].endpoint).toBe('https://fcm.googleapis.com/fcm/send/2');

		const denied = await ready();
		(denied.hub.env as any).push = browserPush();
		(denied.hub.env as any).notifications = { ...denied.hub.env.notifications, permission: () => 'default', ask: async () => 'denied' };
		const refused = await denied.hub.push();
		expect(await refused.enable()).toBe('blocked');
		expect(denied.state.pushSubs).toEqual([]);

		const none = await ready();
		expect((await none.hub.push()).state.peek()).toBe('unsupported');

		const old = await ready({ push: false });
		(old.hub.env as any).push = browserPush();
		expect((await old.hub.push()).state.peek()).toBe('old-device');
	});

	test('what a pushed message becomes on screen', () => {
		const base = { v: 1, kind: 'task', task: 'daily-review', title: 'Daily review', device: 'd1', sessionId: 's 1', t: 1 };
		expect(notificationFor({ ...base, status: 'done', body: '' })).toEqual({ title: 'Daily review', body: 'Done.', tag: 'task:daily-review', data: { kind: 'task', sessionId: 's 1', task: 'daily-review', device: 'd1' } });
		expect(notificationFor({ ...base, status: 'needs_you', body: 'It wanted to run curl' }).body).toBe('Needs you: It wanted to run curl');
		expect(notificationFor({ ...base, status: 'failed', body: '' }, 'zh-CN').body).toBe('没有完成。');
		expect(notificationFor({ ...base, status: 'failed', body: 'timed out' }, 'zh').body).toBe('没有完成：timed out');
		expect(notificationFor({ ...base, status: 'done', title: 'x'.repeat(500), body: 'y'.repeat(900) })).toMatchObject({ title: 'x'.repeat(100), body: 'y'.repeat(300) });
		// Never nothing: a browser must show something for every push.
		for (const odd of [null, 'text', [], { kind: 'later-kind' }]) expect(notificationFor(odd).title).toBe('Something new on your computer');
		expect(notificationFor({ kind: 'later-kind', title: 'T', body: 'B' })).toMatchObject({ title: 'T', body: 'B', tag: 'genui', data: { kind: 'later-kind' } });
		expect(openUrl('https://app.example/app/', undefined)).toBe('https://app.example/app/');
		expect(openUrl('https://app.example/app/', { kind: 'test' })).toBe('https://app.example/app/');
	});
});
