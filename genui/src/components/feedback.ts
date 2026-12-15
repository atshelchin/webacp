import { P, truthy } from '../core/protocol.ts';
import type { ComponentDef } from '../core/registry.ts';
import { h, hooks, setText, tokens, uid } from './layout.ts';
import { iconFor, iconProp } from './rich.ts';

const TONES = ['info', 'success', 'warning', 'error'];

function closeButton(label: string): HTMLButtonElement {
	const b = h('button', 'g-close', '×');
	b.type = 'button';
	b.setAttribute('aria-label', label);
	return b;
}

export const feedback: ComponentDef[] = [
	{
		type: 'dialog',
		summary: 'Modal dialog. Open it with a local action, e.g. {"type":"setState","path":"ui.help","value":true}.',
		children: 'any',
		props: {
			open: P.path({ doc: 'state path of a boolean: true shows the dialog; closing it (Esc, backdrop, ×) sets it to false' }),
			title: P.string(),
			size: P.enum(['sm', 'md', 'lg'], { default: 'md' }),
		},
		create(ctx) {
			const d = h('dialog', 'g-dialog');
			const head = h('header', 'g-dialog-head');
			const title = h('h2', 'g-dialog-title');
			title.id = uid('dialog-title');
			d.setAttribute('aria-labelledby', title.id);
			const x = closeButton('Close');
			head.append(title, x);
			ctx.slot = h('div', 'g-dialog-body');
			d.append(head, ctx.slot);
			x.addEventListener('click', () => d.close());
			// A click whose target is the <dialog> itself landed on the backdrop.
			d.addEventListener('click', (e) => e.target === d && d.close());
			// Every way of closing (Esc, backdrop, ×, close(), requestClose()) removes `open`:
			// watching the attribute writes the state back without relying on one event.
			const mo = new MutationObserver(() => d.open || ctx.write('open', false));
			mo.observe(d, { attributes: true, attributeFilter: ['open'] });
			// showModal() needs the element in the document; updates run before insertion.
			const sync = () =>
				queueMicrotask(() => {
					const want = truthy(ctx.props.open);
					if (want && !d.open && d.isConnected) d.showModal();
					else if (!want && d.open) d.close();
				});
			hooks.set(d, sync);
			ctx.onCleanup(() => {
				mo.disconnect();
				if (d.open) d.close();
			});
			return d;
		},
		update(el, p, changed) {
			if (changed.has('title')) {
				setText(el.querySelector('.g-dialog-title')!, p.title);
				if (p.title) el.removeAttribute('aria-label');
				else el.setAttribute('aria-label', 'Dialog');
			}
			tokens(el, p, changed, ['size']);
			if (changed.has('open')) hooks.get(el)!();
		},
	},
	{
		type: 'alert',
		summary: 'Inline message box for status, warnings and errors.',
		children: 'none',
		props: {
			tone: P.enum(TONES, { default: 'info' }),
			title: P.string(),
			text: P.string(),
			icon: iconProp('replaces the tone symbol'),
		},
		create() {
			const el = h('div', 'g-alert');
			const icon = h('span', 'g-alert-icon');
			icon.setAttribute('aria-hidden', 'true');
			el.append(icon, h('div', 'g-alert-body'));
			el.lastElementChild!.append(h('div', 'g-alert-title'), h('div', 'g-alert-text'));
			return el;
		},
		update(el, p, changed) {
			const [title, text] = el.lastElementChild!.children as unknown as HTMLElement[];
			if (changed.has('title')) setText(title, p.title);
			if (changed.has('text')) setText(text, p.text);
			if (changed.has('tone')) el.setAttribute('role', p.tone === 'error' || p.tone === 'warning' ? 'alert' : 'status');
			tokens(el, p, changed, ['tone']);
			if (changed.has('icon')) {
				const svg = iconFor(p.icon, 18);
				const box = el.firstElementChild as HTMLElement;
				box.replaceChildren(...(svg ? [svg] : []));
				box.toggleAttribute('data-icon', !!svg);
			}
		},
	},
	{
		type: 'spinner',
		summary: 'Activity indicator for work in progress.',
		children: 'none',
		props: {
			label: P.string({ doc: 'visible text next to it; default accessible name "Loading"' }),
			size: P.enum(['sm', 'md', 'lg'], { default: 'md' }),
		},
		create() {
			const el = h('div', 'g-spinner');
			el.setAttribute('role', 'status');
			const ring = h('span', 'g-spinner-ring');
			ring.setAttribute('aria-hidden', 'true');
			el.append(ring, h('span', 'g-spinner-label'));
			return el;
		},
		update(el, p, changed) {
			if (changed.has('label')) {
				setText(el.lastElementChild as HTMLElement, p.label);
				if (p.label) el.removeAttribute('aria-label');
				else el.setAttribute('aria-label', 'Loading');
			}
			tokens(el, p, changed, ['size']);
		},
	},
	{
		type: 'skeleton',
		summary: 'Placeholder shimmer shown while content loads.',
		children: 'none',
		props: {
			shape: P.enum(['text', 'block', 'circle'], { default: 'text' }),
			lines: P.number({ min: 1, max: 8, default: 3, doc: 'for text' }),
		},
		create() {
			const el = h('div', 'g-skeleton');
			el.setAttribute('role', 'status');
			el.setAttribute('aria-label', 'Loading');
			return el;
		},
		update(el, p, changed) {
			tokens(el, p, changed, ['shape']);
			const n = p.shape === 'text' ? Math.round(p.lines) : 1;
			el.replaceChildren(...Array.from({ length: n }, () => h('span', 'g-skeleton-bar')));
		},
	},
	{
		type: 'tooltip',
		summary: 'Shows a short hint when its single child is hovered or focused.',
		children: 'any',
		props: {
			text: P.string({ required: true, maxLength: 300 }),
			placement: P.enum(['top', 'bottom'], { default: 'top' }),
		},
		create(ctx) {
			const el = h('span', 'g-tooltip');
			const tip = h('span', 'g-tooltip-bubble');
			tip.id = uid('tip');
			tip.setAttribute('role', 'tooltip');
			ctx.slot = h('span', 'g-tooltip-target');
			el.append(ctx.slot, tip);
			// Describe the focusable child (or the target itself) by the bubble.
			const describe = () => {
				const target = ctx.slot!.querySelector<HTMLElement>('button, a[href], input, select, textarea, [tabindex]') ?? ctx.slot!;
				if (target === ctx.slot && !target.hasAttribute('tabindex')) target.tabIndex = 0;
				target.setAttribute('aria-describedby', tip.id);
			};
			el.addEventListener('focusin', describe);
			el.addEventListener('pointerenter', describe);
			queueMicrotask(describe);
			// WCAG 1.4.13: Esc dismisses without moving focus.
			el.addEventListener('keydown', (e) => e.key === 'Escape' && el.setAttribute('data-dismissed', ''));
			el.addEventListener('pointerleave', () => el.removeAttribute('data-dismissed'));
			el.addEventListener('focusout', () => el.removeAttribute('data-dismissed'));
			return el;
		},
		update(el, p, changed) {
			if (changed.has('text')) el.lastElementChild!.textContent = p.text ?? '';
			tokens(el, p, changed, ['placement']);
		},
	},
];

/** A notification stack for the runtime's `onToast`: polite live region, auto-dismiss,
 * at most 3 visible (the oldest goes first), shown above modal dialogs. Text only.
 * `container` should be an empty element in the document. */
export function createToaster(container: HTMLElement): (text: string, tone: string) => void {
	container.classList.add('g-toaster');
	container.setAttribute('role', 'region');
	container.setAttribute('aria-label', 'Notifications');
	container.setAttribute('aria-live', 'polite');
	// As a manual popover the stack lives in the top layer, so it can be raised above a modal dialog.
	const popover = typeof container.showPopover === 'function';
	const show = () => {
		try {
			if (container.matches(':popover-open')) container.hidePopover();
			container.showPopover();
		} catch {
			/* not connected yet, or no popover support */
		}
	};
	if (popover) {
		container.popover = 'manual';
		show();
	}
	return (text, tone) => {
		if (popover && (!container.matches(':popover-open') || document.querySelector('dialog[open]'))) show();
		const t = h('div', 'g-toast');
		t.dataset.tone = TONES.includes(tone) ? tone : 'info';
		if (tone === 'error') t.setAttribute('role', 'alert');
		const x = closeButton('Dismiss');
		t.append(h('span', 'g-toast-text', String(text).slice(0, 500)), x);
		let timer = 0;
		const dismiss = () => {
			clearTimeout(timer);
			t.remove();
		};
		const arm = () => (timer = window.setTimeout(dismiss, tone === 'error' ? 8000 : 5000));
		x.addEventListener('click', dismiss);
		// A toast stays while the pointer is over it.
		t.addEventListener('pointerenter', () => clearTimeout(timer));
		t.addEventListener('pointerleave', arm);
		container.append(t);
		while (container.children.length > 3) container.firstElementChild!.remove();
		arm();
	};
}
