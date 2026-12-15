// The agent's reply text: rich Markdown rendered incrementally into one
// container (a growing message is never rebuilt), and the message actions
// (Copy, Read aloud) under the last piece of a reply. Read aloud highlights the
// sentence and word being said (../read-along.ts).
import type { AgentItem } from '../../chat/types.ts';
import { disposeRich, renderRich, type RichOptions } from '../../rich/rich.ts';
import { effect } from '../../signal.ts';
import { Scope, copyButton, h, icon } from '../dom.ts';
import { attachReadAlong, readAloud, warmReadAlong } from '../reading.ts';
import type { ItemFactory } from './types.ts';

export const agentView: ItemFactory<AgentItem> = (item, place, ctx, c) => {
	const { s, hub } = ctx;
	const scope = new Scope();
	const el = h('div', 'c-item c-agent');
	const body = h('div', 'c-agent-text');
	el.append(body);
	let text = '';
	let streaming = false;
	let actions: HTMLElement | null = null;
	/** An inline block of this reply sent an event its turn has not ended yet. */
	let sent = false;
	const along = attachReadAlong(ctx, item.id, el, body);

	const options = (live: boolean): RichOptions => ({
		streaming: live,
		allowedOrigins: ctx.app.allowedOrigins,
		onOpenFile: (path) => c.openFile(path),
		onImageClick: (src, alt) => ctx.openImage(src, alt),
		runtime: {
			capabilities: ctx.capabilities,
			// `chat.widgets: false` holds here too.
			widgets: ctx.app.chat?.widgets,
			confirm: (m) => ctx.confirm(m),
			onToast: (m, tone) => ctx.toast(m, tone),
			speak: (text, lang, ended) => c.speakText(text, lang, ended),
			// An inline block cannot be patched: its dispatch reaches the agent with its name, label and
			// payload, from no document, and the answer can only be new content in the thread.
			transport: {
				start() {},
				stop() {},
				cancel: () => c.cancel(),
				send: (event) => (sent = c.surfaces.send(event.name, event.payload, undefined, event.label)),
			},
			// Its dispatch waits ($busy, the control busy) until the turn that took it is over.
			statuses: (set) =>
				effect(() => {
					if (c.busy.get() || !sent) return;
					sent = false;
					set('ready');
				}),
		},
	});

	function paint(next: AgentItem, live: boolean) {
		if (next.text === text && live === streaming) return;
		text = next.text;
		streaming = live;
		renderRich(body, text, options(live));
		el.toggleAttribute('data-streaming', live);
		along.painted(text, live);
	}

	let actionScope: Scope | null = null;
	function showActions(on: boolean) {
		if (!on) {
			actionScope?.dispose();
			actionScope = null;
			actions?.remove();
			actions = null;
			return;
		}
		if (actions) return;
		const read = h('button', 'c-icon-btn c-small');
		read.type = 'button';
		actionScope = new Scope();
		actionScope.effect(() => {
			const speaking = hub.speakingId.get() === item.id;
			read.replaceChildren(icon(speaking ? 'square' : 'volume-2', { size: 15 }));
			read.setAttribute('aria-label', speaking ? s.stopReading : s.readAloud);
			read.title = speaking ? s.stopReading : s.readAloud;
			read.toggleAttribute('data-on', speaking);
		});
		read.addEventListener('click', () => readAloud(ctx, c, item.id, read));
		warmReadAlong(read, hub);
		actions = h('div', 'c-msg-actions', copyButton(() => c.textOf(item.id) || text, { copy: s.copyReply, copied: s.copied }), read);
		el.append(actions);
	}
	scope.add(() => actionScope?.dispose());

	paint(item, place.streaming);
	showActions(place.replyEnd);
	el.toggleAttribute('data-latest', place.latest);

	return {
		el,
		update(next, p) {
			item = next;
			paint(next, p.streaming);
			showActions(p.replyEnd);
			el.toggleAttribute('data-latest', p.latest);
		},
		dispose() {
			along.dispose();
			scope.dispose();
			disposeRich(body);
		},
	};
};
