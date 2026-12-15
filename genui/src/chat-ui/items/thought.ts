// The agent's thinking: one quiet toggle line ("Thinking…" while live, then
// "Thought for Ns"); the text renders only while it is open.
import type { ThoughtItem } from '../../chat/types.ts';
import { t } from '../../i18n/i18n.ts';
import { disposeRich, renderRich } from '../../rich/rich.ts';
import { h, icon } from '../dom.ts';
import type { ItemFactory } from './types.ts';

export const thoughtView: ItemFactory<ThoughtItem> = (item, _place, ctx) => {
	const { s } = ctx;
	const el = h('div', 'c-item c-thought');
	const toggle = h('button', 'c-thought-toggle');
	toggle.type = 'button';
	toggle.setAttribute('aria-expanded', 'false');
	const label = h('span', 'c-thought-label');
	const chev = h('span', 'c-chev', icon('chevron-right', { size: 14 }));
	toggle.append(label, chev);
	const body = h('div', 'c-thought-body');
	body.hidden = true;
	el.append(toggle, body);
	let open = false;
	let rendered = false;

	const paint = () => {
		const live = !item.ended;
		label.textContent = live ? s.thinking : t(s.thoughtFor, { n: Math.max(1, Math.round((item.ended! - item.started) / 1000)) });
		label.classList.toggle('c-shimmer', live);
		if (open) {
			renderRich(body, item.text, { streaming: live, allowedOrigins: ctx.app.allowedOrigins });
			rendered = true;
		}
	};
	toggle.addEventListener('click', () => {
		open = !open;
		toggle.setAttribute('aria-expanded', String(open));
		el.toggleAttribute('data-open', open);
		body.hidden = !open;
		paint();
	});
	paint();

	return {
		el,
		update(next) {
			if (next === item) return;
			item = next;
			paint();
		},
		dispose() {
			if (rendered) disposeRich(body);
		},
	};
};
