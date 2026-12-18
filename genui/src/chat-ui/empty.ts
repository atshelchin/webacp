// The empty conversation: a large greeting, the composer (placed into `slot`
// by app.ts on wide screens), the app's suggestions as quiet rows (a click
// fills the composer, never sends), the resume card for a parked run, and one
// line of reassurance.
import type { Conversation } from '../chat/types.ts';
import { localized, suggestionPrompt } from '../app/config.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { Scope, type View, gButton, h, icon, withCode } from './dom.ts';
import { actsWithoutAsking } from './pickers.ts';

export interface EmptyView extends View {
	/** Where the composer goes on wide screens. */
	slot: HTMLElement;
}

function greetingText(ctx: Ctx, agent: string): string {
	return localized(ctx.app.chat?.greeting, ctx.lang) ?? t(ctx.s.greeting, { agent });
}

export function createEmpty(ctx: Ctx, c: Conversation): EmptyView {
	const { s, hub } = ctx;
	const scope = new Scope();
	const el = h('div', 'c-empty');
	const resume = h('div', 'c-resume');
	const title = h('h1', 'c-greeting');
	const sub = h('p', 'c-greeting-sub');
	const slot = h('div', 'c-empty-slot');
	const list = h('div', 'c-suggestions');
	list.setAttribute('role', 'group');
	list.setAttribute('aria-label', s.suggestions);
	const fine = h('p', 'c-fine', s.reassure);
	scope.effect(() => {
		const mode = actsWithoutAsking(c);
		fine.textContent = mode ? t(s.reassureFree, { mode }) : c.voice.conversing.get() ? s.voicePermission : s.reassure;
	});
	el.append(h('div', 'c-empty-inner', resume, title, sub, slot, list, fine));

	scope.effect(() => {
		const offline = c.indicator.get() === 'offline';
		const agent = c.agentName.get() || c.agent.get()?.name || s.yourAgent;
		const calling = c.voice.conversing.get();
		title.textContent = offline ? s.offlineTitle : calling ? agent : greetingText(ctx, agent);
		el.toggleAttribute('data-offline', offline);
		el.toggleAttribute('data-call', calling);
		if (offline) sub.replaceChildren(withCode(s.offlineSub));
		else if (calling) sub.textContent = t(s.voiceOn, { computer: hub.info.get()?.name ?? s.yourComputer });
		else {
			const computer = hub.info.get()?.name ?? s.yourComputer;
			const folder = c.cwd.get().split(/[\\/]/).filter(Boolean).slice(-2).join('/');
			// "asks before it acts" only when the permission mode asks.
			const mode = actsWithoutAsking(c);
			sub.textContent = c.inAppFolder.get()
				? t(mode ? s.worksInAppFree : s.worksInApp, { computer, mode })
				: folder
					? t(mode ? s.worksInFree : s.worksIn, { folder, computer, mode })
					: '';
		}
		sub.hidden = !sub.textContent;
	});

	scope.effect(() => {
		const online = c.status.get() === 'online';
		const items = ctx.app.chat?.suggestions ?? [];
		// Suggestions fill the text composer. Never send a draft to a hidden input.
		list.hidden = !items.length || c.voice.conversing.get();
		list.replaceChildren(
			...items.map((item) => {
				const b = h('button', 'c-suggestion', icon(item.icon ?? 'sparkles', { size: 18 }), h('span', '', localized(item.text, ctx.lang) ?? ''));
				b.type = 'button';
				b.disabled = !online;
				b.addEventListener('click', () => ctx.fill(suggestionPrompt(item, ctx.lang)));
				return b;
			}),
		);
	});

	scope.effect(() => {
		const parked = c.parked.get();
		// Only while the computer is there: offline, it cannot be picked up (and may be gone when it is back).
		resume.hidden = !parked || c.status.get() !== 'online';
		if (resume.hidden || !parked) return resume.replaceChildren();
		const info = hub.info.get();
		const agent = info?.agents.find((a) => a.id === parked.agent)?.name ?? parked.agent;
		resume.replaceChildren(
			h(
				'div',
				'c-resume-text',
				icon('history', { size: 16 }),
				// How long the device still keeps it (`limits.parkSeconds`: 2 hours with the unreleased `terminals` patch, 5 minutes on released devices).
				h('span', '', t(s.parked, { agent, computer: info?.name ?? s.yourComputer, time: keepFor((info?.limits.parkSeconds ?? 300) - parked.parkedSeconds, ctx.lang) })),
			),
			gButton(s.pickUp, 'secondary', () => void c.resume(parked)),
		);
	});

	return { el, slot, dispose: () => scope.dispose() };
}

/** "2 hours" / "2 小时", "5 minutes": how long the device still keeps a run, in words. */
function keepFor(seconds: number, lang: 'en' | 'zh'): string {
	const hours = seconds / 3600;
	if (hours >= 1) {
		const n = Math.round(hours);
		return lang === 'zh' ? `${n} 小时` : `${n} hour${n === 1 ? '' : 's'}`;
	}
	const n = Math.max(1, Math.round(seconds / 60));
	return lang === 'zh' ? `${n} 分钟` : `${n} minute${n === 1 ? '' : 's'}`;
}
