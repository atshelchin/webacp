import { LIMITS, P } from '../core/protocol.ts';
import type { ComponentDef } from '../core/registry.ts';
import { disposeRich, renderRich } from '../rich/rich.ts';
import { codeBlock } from '../rich/code.ts';
import { h, tokens } from './layout.ts';
import { iconFor, iconProp } from './rich.ts';

const codeViews = new WeakMap<HTMLElement, ReturnType<typeof codeBlock>>();

const longText = (doc: string) => P.string({ required: true, maxLength: LIMITS.longString, doc });

export const text: ComponentDef[] = [
	{
		type: 'heading',
		summary: 'Section heading.',
		children: 'none',
		props: {
			text: P.string({ required: true }),
			level: P.number({ min: 1, max: 4, default: 2, doc: '1 is the largest' }),
		},
		create: () => {
			const el = h('div', 'g-heading');
			el.setAttribute('role', 'heading');
			return el;
		},
		update(el, p, changed) {
			if (changed.has('text')) el.textContent = p.text ?? '';
			if (changed.has('level')) el.setAttribute('aria-level', String(Math.round(p.level)));
		},
	},
	{
		type: 'text',
		summary: 'Paragraph of plain text (line breaks kept).',
		children: 'none',
		props: {
			text: P.string({ required: true }),
			tone: P.enum(['default', 'muted', 'primary', 'success', 'warning', 'error'], { default: 'default' }),
			size: P.enum(['sm', 'md', 'lg'], { default: 'md' }),
			weight: P.enum(['normal', 'medium', 'bold'], { default: 'normal' }),
		},
		create: () => h('p', 'g-text'),
		update(el, p, changed) {
			if (changed.has('text')) el.textContent = p.text ?? '';
			tokens(el, p, changed, ['tone', 'size', 'weight']);
		},
	},
	{
		type: 'caption',
		summary: 'Small muted text for hints and metadata.',
		children: 'none',
		props: { text: P.string({ required: true }) },
		create: () => h('p', 'g-caption'),
		update(el, p, changed) {
			if (changed.has('text')) el.textContent = p.text ?? '';
		},
	},
	{
		type: 'badge',
		summary: 'Short status label.',
		children: 'none',
		props: {
			text: P.string({ required: true, maxLength: 60 }),
			tone: P.enum(['neutral', 'primary', 'success', 'warning', 'error'], { default: 'neutral' }),
			icon: iconProp(),
		},
		create: () => h('span', 'g-badge'),
		update(el, p, changed) {
			if (changed.has('text') || changed.has('icon')) {
				const glyph = iconFor(p.icon, 12);
				el.replaceChildren(...(glyph ? [glyph] : []), p.text ?? '');
			}
			tokens(el, p, changed, ['tone']);
		},
	},
	{
		type: 'markdown',
		summary: 'Markdown: tables, task lists, links, images, $math$, highlighted ```code, ```mermaid / ```chart / ```genui blocks (ui_guide topic "rich"). HTML is shown as text.',
		children: 'none',
		props: { text: longText('') },
		create(ctx) {
			const el = h('div', 'g-markdown');
			ctx.onCleanup(() => disposeRich(el));
			return el;
		},
		update(el, p, changed, ctx) {
			if (changed.has('text')) renderRich(el, String(p.text ?? ''), { allowedOrigins: ctx.allowedOrigins });
		},
	},
	{
		type: 'code',
		summary: 'Code block with syntax highlighting and a Copy button; scrolls horizontally.',
		children: 'none',
		props: {
			text: longText(''),
			language: P.string({ maxLength: 32, doc: 'e.g. "ts", "python", "bash", "json"; highlighted when supported' }),
			label: P.string({ maxLength: 200, doc: 'shown in the header instead of the language, e.g. a file name' }),
		},
		create: () => h('div', 'g-code-block'),
		update(el, p, changed) {
			const view = codeViews.get(el);
			if (view && !changed.has('language') && !changed.has('label')) return view.set(String(p.text ?? ''));
			const next = codeBlock(String(p.text ?? ''), String(p.language ?? '').trim().toLowerCase(), { label: p.label || undefined });
			codeViews.set(el, next);
			el.replaceChildren(next.el);
		},
	},
];
