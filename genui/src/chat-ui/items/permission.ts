// A permission request inline in the thread: "<agent> wants to", what (mono),
// optional details, one button per option (1–9 choose; see app.ts). "Always"
// is visually secondary and never focused by default. Answered: one line.
import { permissionOptionLabel } from '../../../../clients/ts/agent-words.ts';
import type { PermissionItem } from '../../chat/types.ts';
import { t } from '../../i18n/i18n.ts';
import { Scope, clock, h, icon, permissionOrder, touchDevice } from '../dom.ts';
import type { ItemFactory } from './types.ts';

const tone = (kind: string) => (kind.startsWith('reject') ? 'reject' : kind === 'allow_always' ? 'always' : 'allow');

export const permissionView: ItemFactory<PermissionItem> = (item, _place, ctx, c) => {
	const { s } = ctx;
	const el = h('div', 'c-item c-perm');
	let scope = new Scope();
	let shown: PermissionItem | null = null;

	function paint() {
		shown = item;
		scope.dispose();
		scope = new Scope();
		if (item.answer !== undefined) {
			const chose = item.options.find((o) => o.name === item.answer);
			el.dataset.state = 'answered';
			el.replaceChildren(
				h(
					'div',
					'c-perm-answered',
					icon('shield', { size: 14 }),
					h('span', 'c-perm-what', chose ? s.permChose : item.title),
					h('strong', '', chose ? permissionOptionLabel(ctx.lang, chose.name, chose.kind) : item.answer),
				),
			);
			el.title = item.title;
			el.removeAttribute('role');
			return;
		}
		el.dataset.state = 'waiting';
		el.setAttribute('role', 'group');
		el.setAttribute('aria-label', t(s.permWants, { agent: ctx.agentName(c) }));
		const head = h('div', 'c-perm-head', icon('shield', { size: 16 }), h('span', '', t(s.permWants, { agent: ctx.agentName(c) })));
		const what = h('div', 'c-perm-title', item.title);
		const parts: HTMLElement[] = [head, what];
		if (item.detail) {
			const d = h('details', 'c-perm-detail', h('summary', '', s.permDetail), h('pre', 'c-pre c-scroll', item.detail));
			parts.push(d);
		}
		const options = h('div', 'c-perm-options');
		permissionOrder(item.options).forEach((o, i) => {
			const b = h('button', 'c-perm-btn');
			b.type = 'button';
			b.dataset.tone = tone(o.kind);
			// Number keys are for keyboards: a touch screen shows only the words.
			if (i < 9 && !touchDevice()) b.append(h('kbd', '', String(i + 1)));
			b.append(h('span', '', permissionOptionLabel(ctx.lang, o.name, o.kind)));
			b.addEventListener('click', () => c.answerPermission(item.id, o.optionId));
			options.append(b);
		});
		parts.push(options);
		const foot = h('div', 'c-perm-foot');
		const left = () => Math.max(0, item.expiresAt - Date.now()) / 1000;
		const tick = () => {
			foot.textContent = [t(s.permExpires, { time: clock(left()) }), item.options.length > 1 && !touchDevice() ? t(s.permKeys, { n: Math.min(9, item.options.length) }) : ''].filter(Boolean).join(' · ');
		};
		if (item.expiresAt > Date.now()) {
			tick();
			scope.interval(tick, 1000);
			parts.push(foot);
		}
		el.replaceChildren(...parts);
	}
	paint();

	return {
		el,
		update(next) {
			if (next === shown) return;
			item = next;
			paint();
		},
		dispose: () => scope.dispose(),
	};
};
