// A tool call: one bordered line (kind icon, monospace title, status, chevron)
// that expands to its input, diffs, output and terminal note, each in a bounded
// scrolling block. The page's own ui tools are a thin, quieter line.
import type { ToolContent, ToolItem } from '../../chat/types.ts';
import type { IconName } from '../../icons/icons.ts';
import { t } from '../../i18n/i18n.ts';
import { h, icon, spinner } from '../dom.ts';
type DiffModule = typeof import('./diff.ts');
let diffModule: DiffModule | null = null;
import type { ItemFactory } from './types.ts';

const KIND_ICONS: Record<string, IconName> = {
	read: 'file-text',
	edit: 'pencil',
	delete: 'trash',
	move: 'arrow-right',
	search: 'search',
	execute: 'terminal',
	think: 'brain',
	fetch: 'globe',
};

const done = (status: string) => status === 'completed';
const failed = (status: string) => status === 'failed';
/** The call never reported an end and nothing runs any more (its turn ended, a record). */
const stopped = (status: string) => status === 'cancelled';

function prettyInput(raw: unknown): string {
	if (raw === undefined || raw === null) return '';
	if (typeof raw === 'string') return raw;
	if (typeof raw === 'object' && !Object.keys(raw as object).length) return '';
	try {
		return JSON.stringify(raw, null, 2);
	} catch {
		return String(raw);
	}
}

export const toolView: ItemFactory<ToolItem> = (item, _place, ctx) => {
	const { s } = ctx;
	const el = h('div', 'c-item c-tool');
	const row = h('button', 'c-tool-row');
	row.type = 'button';
	row.setAttribute('aria-expanded', 'false');
	const kind = h('span', 'c-tool-kind');
	const title = h('span', 'c-tool-title');
	const state = h('span', 'c-tool-state');
	const chev = h('span', 'c-chev', icon('chevron-right', { size: 14 }));
	row.append(kind, title, state, chev);
	const details = h('div', 'c-tool-details');
	details.hidden = true;
	el.append(row, details);
	let open = false;
	let shown: ToolItem | null = null;

	function label(): string {
		if (!item.own) return item.title || '…';
		// While it runs, in the present ("Making an interface…"); once done, in the past.
		const running = !done(item.status) && !failed(item.status) && !stopped(item.status);
		const own: Record<string, string> = running
			? { ui_render: s.ownRenderNow, ui_patch: s.ownPatchNow, ui_get: s.ownGetNow, ui_guide: s.ownGuideNow, set_conversation_title: s.ownTitleNow }
			: { ui_render: s.ownRender, ui_patch: s.ownPatch, ui_get: s.ownGet, ui_guide: s.ownGuide, set_conversation_title: s.ownTitle };
		if (own[item.own]) return own[item.own]!;
		const info = ctx.hub.tools.peek().find((x) => x.name === item.own);
		return info?.label ?? item.own;
	}

	function paintRow() {
		el.toggleAttribute('data-own', !!item.own);
		el.dataset.status = item.status;
		kind.replaceChildren(icon(item.own ? 'sparkles' : (KIND_ICONS[item.toolKind ?? ''] ?? 'wrench'), { size: item.own ? 13 : 15 }));
		title.textContent = label();
		title.title = item.own ? `${s.pageTool} · ${item.own}` : item.title;
		const st = item.status;
		const status = done(st) ? s.toolDone : failed(st) ? s.toolFailed : stopped(st) ? s.toolStopped : s.toolRunning;
		state.replaceChildren(done(st) ? icon('check', { size: 14 }) : failed(st) ? icon('x', { size: 14 }) : stopped(st) ? icon('ban', { size: 13 }) : spinner());
		state.dataset.state = done(st) ? 'done' : failed(st) ? 'failed' : stopped(st) ? 'stopped' : 'running';
		state.title = status;
		row.setAttribute('aria-label', `${label()}: ${status}`);
		const has = parts().length > 0;
		chev.hidden = !has;
		row.disabled = !has;
	}

	function parts(): { label: string; node: () => HTMLElement }[] {
		const out: { label: string; node: () => HTMLElement }[] = [];
		const input = prettyInput(item.rawInput);
		if (input) out.push({ label: s.toolInput, node: () => h('pre', 'c-pre c-scroll', input) });
		for (const c of item.content as ToolContent[]) {
			if (c.type === 'diff') out.push({ label: c.path, node: () => diffBlock(c.oldText, c.newText) });
			else if (c.type === 'text' && c.text) out.push({ label: s.toolOutput, node: () => h('pre', 'c-pre c-scroll', c.text) });
			else if (c.type === 'image') {
				out.push({
					label: s.toolOutput,
					node: () => {
						const img = h('img', 'c-tool-img');
						img.alt = '';
						if (/^image\/(png|jpeg|gif|webp)$/.test(c.mimeType) && /^[A-Za-z0-9+/=]+$/.test(c.data)) img.src = `data:${c.mimeType};base64,${c.data}`;
						return img;
					},
				});
			} else if (c.type === 'terminal') out.push({ label: s.toolTerminal, node: () => h('p', 'c-tool-note', s.toolTerminalNote) });
		}
		return out;
	}

	function diffBlock(before: string | null, after: string): HTMLElement {
		const pre = h('pre', 'c-pre c-scroll c-diff');
		const fill = ({ hunks, lineDiff, plainListing }: DiffModule) => {
			const lines = lineDiff(before, after);
			const list = lines ? hunks(lines) : plainListing(before, after);
			if (before === null) pre.append(h('span', 'c-diff-note', `${s.diffNew}\n`));
			for (const l of list) {
				if ('skip' in l) pre.append(h('span', 'c-diff-skip', `⋯ ${t(s.diffMore, { n: l.skip })}\n`));
				else pre.append(h('span', l.op === '+' ? 'c-add' : l.op === '-' ? 'c-del' : '', `${l.op} ${l.text}\n`));
			}
		};
		// The diff's code is a chunk, needed only when a diff is opened.
		if (diffModule) fill(diffModule);
		else
			void import('./diff.ts').then(
				(m) => fill((diffModule = m)),
				() => pre.append(s.lazyFailed),
			);
		return pre;
	}

	function paintDetails() {
		if (!open) return;
		const nodes: HTMLElement[] = [];
		for (const p of parts()) nodes.push(h('div', 'c-tool-label', p.label), p.node());
		details.replaceChildren(...nodes);
	}

	row.addEventListener('click', () => {
		open = !open;
		row.setAttribute('aria-expanded', String(open));
		el.toggleAttribute('data-open', open);
		details.hidden = !open;
		if (open) paintDetails();
		else details.replaceChildren();
	});

	const paint = () => {
		shown = item;
		paintRow();
		paintDetails();
	};
	paint();

	return {
		el,
		update(next) {
			if (next === shown) return;
			item = next;
			paint();
		},
		dispose() {},
	};
};
