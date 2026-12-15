// What a push message from the person's computer becomes on screen (the service worker, ./sw.ts,
// shows it; the computer wrote it: webacp docs/notes/tasks-push.md). Pure, so it is tested without a
// browser. The message is data from the person's own computer, decrypted by the browser; its
// texts go into a system notification as plain text, nothing is interpreted.

export interface PushNote {
	title: string;
	body: string;
	/** Notifications with the same tag replace each other. */
	tag: string;
	/** What a click needs: the conversation to open. */
	data: { kind: string; sessionId?: string; task?: string; device?: string };
}

const clip = (v: unknown, max: number) => (typeof v === 'string' ? Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, max).join('') : '');

const WORDS = {
	en: {
		activity: 'Something new on your computer',
		computer: 'Your computer',
		test: 'Notifications from this computer reach this browser.',
		done: 'Done.',
		needsYou: 'Needs you: {body}',
		needsYouBare: 'It needs you to go on.',
		failed: 'Did not finish: {body}',
		failedBare: 'It did not finish.',
	},
	zh: {
		activity: '你的电脑上有新动态',
		computer: '你的电脑',
		test: '这台电脑的通知可以送到这个浏览器。',
		done: '已完成。',
		needsYou: '需要你处理：{body}',
		needsYouBare: '需要你来继续。',
		failed: '没有完成：{body}',
		failedBare: '没有完成。',
	},
};

/** The notification for a decrypted push payload; something is always shown (browsers require it). */
export function notificationFor(payload: unknown, language = 'en'): PushNote {
	const w = WORDS[/^zh\b/i.test(language) ? 'zh' : 'en'];
	const p = typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
	const device = clip(p.device, 200) || undefined;
	if (p.kind === 'test') return { title: clip(p.deviceName, 80) || w.computer, body: w.test, tag: 'genui:test', data: { kind: 'test', ...(device ? { device } : {}) } };
	if (p.kind === 'task') {
		const body = clip(p.body, 300);
		const said = p.status === 'needs_you' ? (body ? w.needsYou.replace('{body}', body) : w.needsYouBare) : p.status === 'failed' ? (body ? w.failed.replace('{body}', body) : w.failedBare) : body || w.done;
		const task = clip(p.task, 63);
		const sessionId = clip(p.sessionId, 200);
		return { title: clip(p.title, 100) || w.activity, body: said, tag: `task:${task}`, data: { kind: 'task', ...(sessionId ? { sessionId } : {}), ...(task ? { task } : {}), ...(device ? { device } : {}) } };
	}
	// A kind this page does not know yet: its own words when it has them.
	return { title: clip(p.title, 100) || w.activity, body: clip(p.body, 300), tag: 'genui', data: { kind: clip(p.kind, 40) || 'unknown', ...(device ? { device } : {}) } };
}

/** The page address a notification opens, under the worker's scope. */
export const openUrl = (scope: string, data: PushNote['data'] | undefined) => new URL(data?.sessionId ? `./#c=${encodeURIComponent(data.sessionId)}` : './', scope).href;
