// The small items: notices, images, the person's UI actions, the agent's plan.
import type { ActionItem, ImageItem, NoticeItem, PlanItem } from '../../chat/types.ts';
import { t } from '../../i18n/i18n.ts';
import { h, icon, iconButton } from '../dom.ts';
import { dataUrlBytes, imageName } from '../data-url.ts';
import { showAsCode, warmShowAsCode } from '../surfaces.ts';
import type { ItemFactory } from './types.ts';

export const noticeView: ItemFactory<NoticeItem> = (item) => {
	const el = h('div', 'c-item c-notice');
	const paint = (n: NoticeItem) => {
		el.dataset.tone = n.tone;
		el.setAttribute('role', n.tone === 'error' ? 'alert' : 'status');
		el.replaceChildren(icon(n.tone === 'error' ? 'circle-alert' : 'info', { size: 15 }), h('span', '', n.text));
	};
	paint(item);
	return { el, update: (n) => n !== item && paint((item = n)), dispose() {} };
};

export const imageView: ItemFactory<ImageItem> = (item, _place, ctx) => {
	const el = h('div', `c-item c-image c-from-${item.from}`);
	const b = h('button', 'c-image-btn');
	b.type = 'button';
	b.setAttribute('aria-label', t(ctx.s.viewImage, { name: ctx.s.imageLabel }));
	const img = h('img');
	img.alt = '';
	img.decoding = 'async';
	b.append(img);
	b.addEventListener('click', () => ctx.openImage(item.src, '', b));
	ctx.warm(b, 'viewer');
	// The picture to another device through its camera (a Lumen Code).
	const code = iconButton('qr-code', ctx.s.showAsCode, () => showAsCode(ctx, code, () => {
		const bytes = dataUrlBytes(item.src);
		return bytes ? { name: imageName(item.src), bytes } : null;
	}), 'c-icon-btn c-small c-show-code');
	code.title = ctx.s.showAsCodeHint;
	warmShowAsCode(code);
	const acts = h('div', 'c-msg-actions c-image-acts', code);
	el.append(b, acts);
	const paint = () => {
		if (/^data:image\/(png|jpeg|gif|webp);base64,/.test(item.src)) img.src = item.src;
	};
	paint();
	return { el, update: (n) => n !== item && ((item = n), paint()), dispose() {} };
};

/** The person used a GenUI block (a dispatch). Never a row of its own: the thread folds it
 * into an origin row, or shows nothing (../../chat/fold.ts). */
export const actionView: ItemFactory<ActionItem> = () => ({ el: h('div', 'c-item'), update() {}, dispose() {} });

export const planView: ItemFactory<PlanItem> = (item, _place, ctx) => {
	const el = h('div', 'c-item c-plan-card');
	const paint = () => {
		const doneCount = item.entries.filter((e) => e.status === 'completed').length;
		const list = h('ul', 'c-plan-list');
		for (const e of item.entries) {
			const box = h('span', 'c-plan-box');
			if (e.status === 'completed') box.append(icon('check', { size: 12 }));
			const li = h('li', '', box, h('span', 'c-plan-text', e.content));
			li.dataset.status = e.status;
			list.append(li);
		}
		el.replaceChildren(h('div', 'c-plan-head', icon('list-checks', { size: 15 }), h('span', '', t(ctx.s.plan, { done: doneCount, total: item.entries.length }))), list);
	};
	paint();
	return { el, update: (n) => n !== item && ((item = n), paint()), dispose() {} };
};
