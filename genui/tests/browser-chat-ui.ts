// Real-browser checks of the chat page (src/chat-ui/*): the whole page runs
// against the fake device of tests/fake-relay.ts in-process (no relay server):
// thread diffing and node identity, scrolling, the composer's keys, paste,
// history and queue, the permission card's keys, a GenUI block in the thread
// (dispatch → action line, patch keeps focus), reload restore, history rename
// / remove / search, hostile strings, a 300-item thread, and (in an iframe
// 390 px wide) the sidebar drawer.
import { ConversationImpl } from '../src/chat/conversation.ts';
import { type HubImpl, createHub } from '../src/chat/hub.ts';
import { indexedDbTranscripts } from '../src/chat/transcripts.ts';
import type { AccountLink, ChatEnv, CheckNotice, Conversation, Hub, Item } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { blockMounter, createApp } from '../src/chat-ui/app.ts';
import { createThread } from '../src/chat-ui/thread.ts';
import { validateConfig } from '../src/app/config.ts';
import { pickStrings } from '../src/i18n/i18n.ts';
import { type Signal, signal } from '../src/signal.ts';
import { memoryBackend } from '../src/storage.ts';
import { World, chatAgent } from './fake-relay.ts';
import { assert, equal, test, until } from './harness.ts';

(globalThis as any).Bun ??= { sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) };

const params = new URLSearchParams(location.search);
const checked = validateConfig({ id: 'browser-chat-ui', brand: { name: 'Chat UI test' }, chat: { greeting: 'Hello there', suggestions: [{ icon: 'book-open', text: 'A suggestion', prompt: 'from the suggestion' }] } });
if (!checked.ok) throw new Error(checked.errors.join('; '));
const app = checked.value;
const { s } = pickStrings('en');
const tick = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];
const key = (target: EventTarget, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

const uiErrors: string[] = [];

interface Page {
	hub: Hub;
	ui: ReturnType<typeof createApp>;
	close(): void;
}

/** The chat page with its own hub over `env`, mounted in this document. */
function page(env: Partial<ChatEnv>, relay: string, account?: AccountLink): Page {
	const blocks = blockMounter();
	const started = signal(false);
	const hub = createHub({ appId: 'browser-chat-ui', appName: 'Chat UI test', relay, lang: 'en', mountUi: blocks.mountUi, onUiError: (_c, m) => void uiErrors.push(m), env, account, timing: { save: 10, onlineStep: 10 } });
	const ui = createApp({
		hub,
		s,
		lang: 'en',
		app,
		account: null,
		capabilities: {},
		uiMounts: blocks.uiMounts,
		started,
		appearance: signal('light'),
		setAppearance() {},
		language: 'auto',
		setLanguage() {},
		prefs: memoryPrefsStorage(),
		toast() {},
	});
	document.body.append(ui.el);
	void hub.start().finally(() => started.set(true));
	return { hub, ui, close: () => (hub.stop(), ui.dispose(), ui.el.remove()) };
}

function memoryPrefsStorage() {
	const m = new Map<string, string>();
	return { getPref: (k: string) => m.get(k) ?? null, setPref: (k: string, v: string | null) => void (v === null ? m.delete(k) : m.set(k, v)) };
}

if (params.has('narrow')) {
	// Inside a 390 px iframe: the sidebar is a drawer.
	const world = await new World().local();
	chatAgent(world, { delay: 0 });
	const kv = memoryBackend();
	await world.paired(kv);
	const p = page({ prefs: memoryPrefs(), session: memoryPrefs(), kv, fetch: world.fetch, socket: world.socket, location: { hash: () => '', replaceHash() {} } } as Partial<ChatEnv>, world.relay);
	const root = p.ui.el;
	const report = (r: unknown) => parent.postMessage({ narrow: r }, location.origin);
	try {
		await until(() => $('.c-empty'), 'empty state', 5000);
		const closed = root.dataset.sidebar === 'closed' && getComputedStyle($('.c-sidebar')!).position === 'fixed';
		const toggle = $<HTMLButtonElement>('.c-header-toggle')!;
		const toggleVisible = toggle.getBoundingClientRect().width > 0;
		toggle.click();
		await tick();
		const opened = root.dataset.sidebar === 'open' && !$('.c-backdrop')!.hidden;
		$<HTMLButtonElement>('.c-backdrop')!.click();
		await tick();
		const closedAgain = root.dataset.sidebar === 'closed';
		toggle.click();
		await tick();
		p.ui.ctx.picked();
		await tick();
		const pickCloses = root.dataset.sidebar === 'closed';
		const composerDocked = !!$('.c-dock .c-composer');
		// The composer has no picker chips: folder, model, effort and permissions sit behind the options button.
		const plusShown = getComputedStyle($('.c-more')!).display !== 'none' && getComputedStyle($('.c-attach')!).display === 'none' && getComputedStyle($('.c-options-btn')!).display !== 'none' && !$('.c-composer .c-chip');
		report({ closed, toggleVisible, opened, closedAgain, pickCloses, composerDocked, plusShown });
	} catch (e) {
		report({ error: String(e) });
	}
} else {
	const world = await new World().local();
	const agent = chatAgent(world, { delay: 3 });
	const kv = memoryBackend();
	await world.paired(kv);
	const prefs = memoryPrefs();
	const transcripts = indexedDbTranscripts(`genui-chat-ui-${Date.now()}`, indexedDB);
	const env = { prefs, session: memoryPrefs(), kv, transcripts, fetch: world.fetch, socket: world.socket, location: { hash: () => '', replaceHash() {} } } as Partial<ChatEnv>;
	let p = page(env, world.relay);
	const c = () => p.hub.current.peek();
	const input = () => $<HTMLTextAreaElement>('#c-composer-input')!;
	const type = (text: string) => {
		input().focus();
		input().value = text;
		input().dispatchEvent(new Event('input', { bubbles: true }));
	};
	const enter = (init: KeyboardEventInit = {}) => key(input(), { key: 'Enter', ...init });
	const idle = () => until(() => c().status.peek() === 'online' && !c().busy.peek() && c().phase.peek() === 'ready', 'idle', 8000);
	/** The notice a pairing leaves (this page was paired beforehand, so it is set by hand). */
	const showCheck = async () => {
		(p.hub as unknown as { checkNotice: Signal<CheckNotice | null> }).checkNotice.set({ device: 'test', name: 'test-mac', code: '123456' });
		return until(() => $('.c-check'), 'the check code notice');
	};
	/** The notice sits above the scrolling area, never over it. */
	const clear = (scroller: HTMLElement, what: string) => {
		const notice = $('.c-check')!.getBoundingClientRect();
		const area = scroller.getBoundingClientRect();
		assert(notice.height > 0 && area.top >= notice.bottom, `${what}: the scrolling area starts at ${area.top}, the notice ends at ${notice.bottom}`);
		const first = $('[data-item-id], .c-empty-inner', scroller);
		if (first && scroller.scrollTop === 0) assert(first.getBoundingClientRect().top >= notice.bottom, `${what}: the first row is below the notice`);
	};
	const itemEl = (id: number) => $(`[data-item-id="${id}"]`);

	test('empty state: greeting, suggestions fill the composer (never send), composer centered', async () => {
		await until(() => $('.c-empty') && c().status.peek() === 'online', 'empty state online', 8000);
		equal($('.c-greeting')!.textContent, 'Hello there', 'greeting');
		assert($('.c-empty-slot .c-composer'), 'the composer sits in the empty state');
		await until(() => !$<HTMLButtonElement>('.c-suggestion')!.disabled, 'suggestions enabled');
		assert(!$('.c-suggestion')!.hasAttribute('role'), 'suggestions keep native button semantics');
		$<HTMLButtonElement>('.c-suggestion')!.click();
		equal(input().value, 'from the suggestion', 'filled');
		equal(agent.prompts.length, 0, 'nothing sent');
		type('');
	});

	test('the check code notice: its own space above the empty state; it stays until the first message', async () => {
		const notice = await showCheck();
		assert(notice.textContent!.includes('123\u00a0456') && $('button', notice)?.textContent === s.dismiss, 'the code and Dismiss');
		clear($('.c-empty')!, 'empty state');
		await new Promise((r) => setTimeout(r, 300));
		assert($('.c-check'), 'no timer takes it away');
	});

	test('Enter sends, Shift+Enter and an IME composition do not; the thread replaces the empty state', async () => {
		await idle();
		type('first line');
		enter({ shiftKey: true });
		enter({ isComposing: true });
		enter({ altKey: true });
		enter({ keyCode: 229 } as KeyboardEventInit);
		equal(agent.prompts.length, 0, 'not sent yet');
		enter();
		await until(() => agent.prompts.length === 1, 'sent');
		equal(input().value, '', 'cleared');
		equal($('.c-check'), null, 'the check code notice went with the first message');
		await until(() => $('.c-thread .c-user .c-bubble')?.textContent === 'first line', 'user bubble');
		assert($('.c-dock .c-composer'), 'the composer is docked under the thread');
		await idle();
	});

	test('thread diffing: unchanged items keep their nodes; a streaming agent message grows in the same container', async () => {
		const items = c().items.peek();
		const userNode = itemEl(items.find((i) => i.kind === 'user')!.id)!;
		const firstAgent = itemEl(items.find((i) => i.kind === 'agent')!.id)!;
		type(`!say ${'Streaming words arrive one chunk after another. '.repeat(12)}`);
		enter();
		await until(() => c().busy.peek() && c().items.peek().at(-1)?.kind === 'agent', 'streaming', 5000);
		const growing = c().items.peek().at(-1)!;
		const node = itemEl(growing.id)!;
		const text = $('.c-agent-text', node)!;
		await until(() => (c().items.peek().at(-1) as any).text?.length > 60, 'grew');
		await idle();
		assert(itemEl(growing.id) === node, 'same item element after streaming');
		assert($('.c-agent-text', node) === text, 'same rich container');
		assert(itemEl(items[0]!.id) === userNode && document.contains(userNode), 'an unchanged user item keeps its node');
		assert(itemEl(firstAgent.dataset.itemId as unknown as number) === firstAgent, 'an unchanged agent item keeps its node');
		assert($('.c-msg-actions', node), 'actions under the last piece of the reply');
	});

	test('prompt history: ↑ at the first line, ↓ at the last, Esc back to the draft', async () => {
		type('my draft');
		input().setSelectionRange(0, 0);
		key(input(), { key: 'ArrowUp' });
		assert(input().value.startsWith('!say'), `↑ shows the last prompt, got ${input().value.slice(0, 20)}`);
		input().setSelectionRange(0, 0);
		key(input(), { key: 'ArrowUp' });
		equal(input().value, 'first line', '↑ again');
		key(input(), { key: 'Escape' });
		equal(input().value, 'my draft', 'Esc restores the draft');
		type('');
	});

	test('a long paste becomes a pasted-text card, short text stays in the box', async () => {
		const paste = (text: string) => {
			const data = new DataTransfer();
			data.setData('text/plain', text);
			return input().dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
		};
		input().focus();
		paste(Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'));
		await until(() => $('.c-att'), 'card');
		assert($('.c-att-kind')!.textContent!.includes('30 lines'), $('.c-att-kind')!.textContent!);
		$<HTMLButtonElement>('.c-att-x')!.click();
		await until(() => !$('.c-att'), 'removed');
		assert(paste('short') === true, 'a short paste is the default paste');
	});

	test('files dropped on the conversation go into the message; on the sidebar they do nothing, never open in place of the app', async () => {
		const drag = (target: Element, type: string) => {
			const data = new DataTransfer();
			data.items.add(new File(['dropped words'], 'notes.txt', { type: 'text/plain' }));
			// (The cursor's dropEffect is not kept on a drag made by a script: not checked.)
			return { sent: target.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true })) };
		};
		const thread = $('.c-body')!;
		const over = drag(thread, 'dragover');
		assert(!over.sent, 'over the thread a drop is taken');
		assert(!$('.c-drop')!.hidden, 'the box shows where it goes');
		thread.dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: null }));
		assert($('.c-drop')!.hidden, 'leaving the window hides it');
		assert(!drag(thread, 'drop').sent, 'the browser does not open it');
		await until(() => $('.c-att-name')?.textContent === 'notes.txt', 'the file is in the message');
		assert($('.c-drop')!.hidden, 'hidden after the drop');
		$<HTMLButtonElement>('.c-att-x')!.click();
		await until(() => !$('.c-att'), 'removed');
		const side = $('.c-sidebar')!;
		const sideOver = drag(side, 'dragover');
		assert(!sideOver.sent, 'over the sidebar the browser does not take it either');
		assert($('.c-drop')!.hidden, 'the box does not offer it there');
		assert(!drag(side, 'drop').sent, 'not opened by the browser either');
		await tick();
		assert(!$('.c-att'), 'nothing added');
	});

	test('queue: a message while busy waits above the box with Send now and ×; Stop sends it after the turn', async () => {
		await idle();
		type('!slow');
		enter();
		await until(() => c().busy.peek() && $('.c-stop'), 'busy with Stop', 5000);
		const stop = $('.c-stop');
		type('later please');
		assert($('.c-stop') === stop && $('.c-queue-send'), 'drafting keeps Stop available next to Queue');
		assert($('.c-send')!.getAttribute('aria-label')!.startsWith('Send when'), 'the send button queues');
		enter();
		await until(() => $('.c-queued'), 'queued row');
		equal($('.c-queued-text')!.textContent, 'later please', 'queued text');
		assert($('.c-queue-now') && $('.c-queue-note')!.textContent!.includes('finishes this turn'), 'send now + note');
		$<HTMLButtonElement>('.c-stop')!.click();
		await until(() => !$('.c-queued') && agent.prompts.some((x) => JSON.stringify(x.prompt).includes('later please')), 'sent after stop', 6000);
		await idle();
	});

	test('permission card: keys 1–9 choose; "always" is secondary and never focused', async () => {
		type('!permission');
		enter();
		await until(() => $('.c-perm[data-state="waiting"]'), 'card', 5000);
		const always = $$<HTMLButtonElement>('.c-perm-btn').find((b) => b.dataset.tone === 'always')!;
		assert(always && document.activeElement !== always, 'always not focused');
		assert(getComputedStyle(always).backgroundColor !== getComputedStyle($('.c-perm-btn[data-tone="allow"]')!).backgroundColor, 'always looks secondary');
		input().blur();
		type('x'); // typing in a non-empty field: digits are text
		key(input(), { key: '2' });
		assert($('.c-perm[data-state="waiting"]'), 'still waiting while typing');
		type('');
		input().blur();
		// The agent lists "always" first; the card (and its numbers) put it last: a habitual 1 allows once.
		equal($$<HTMLButtonElement>('.c-perm-btn').map((b) => b.dataset.tone).join(' '), 'allow reject always', 'allow, reject, always');
		key(document.body, { key: '1' });
		await until(() => $('.c-perm[data-state="answered"]'), 'answered', 5000);
		await until(() => agent.permissionAnswers.length > 0, 'the device got the answer');
		equal(agent.permissionAnswers.at(-1)?.outcome?.optionId, 'once', 'key 1');
		assert($('.c-perm-answered')!.textContent!.includes('Allow'), 'collapsed to "You chose Allow"');
		await idle();
	});

	test('a GenUI block mounts in place; its dispatch reaches the agent and its answer shows after one origin line; a patch keeps focus', async () => {
		const doc = {
			version: 1,
			id: 'quiz',
			revision: 1,
			title: 'Quiz',
			state: { answer: '', note: '' },
			root: {
				id: 'root',
				type: 'column',
				children: [
					{ id: 'answer', type: 'input', bind: 'answer', label: 'Answer' },
					{ id: 'go', type: 'button', text: 'Send it', action: { type: 'dispatch', name: 'answered', label: { text: 'Answered {answer}' }, payload: { answer: { bind: 'answer' } } } },
					{ id: 'note', type: 'text', text: { bind: 'note' } },
				],
			},
		};
		await c().send(`!tool ui_render ${JSON.stringify({ document: doc })}`);
		await until(() => $('.c-block .c-ui-body [data-id="answer"] input'), 'block mounted', 5000);
		const block = $('.c-block')!;
		const prev = block.previousElementSibling as HTMLElement;
		// The finished render is not a row of its own: the block is what it did.
		assert(!prev?.classList.contains('c-tool'), 'no tool row for the finished render before the block');
		equal($('.c-block-title', block)!.textContent, 'Quiz', 'title line');
		await idle();
		const field = $<HTMLInputElement>('[data-id="answer"] input', block)!;
		field.focus();
		field.value = '42';
		field.dispatchEvent(new Event('input', { bubbles: true }));
		const rows = () => $$('.c-thread > [data-item-id]').length;
		const before = rows();
		// The block shows it works (aria-busy on its body, however short the turn).
		let wasBusy = false;
		const watch = new MutationObserver(() => (wasBusy ||= $('.c-ui-body', block)?.getAttribute('aria-busy') === 'true'));
		watch.observe(block, { attributes: true, subtree: true, attributeFilter: ['aria-busy'] });
		$<HTMLButtonElement>('[data-id="go"] button, button[data-id="go"]', block)!.click();
		await until(() => agent.prompts.some((x) => JSON.stringify(x.prompt).includes('genui-event')), 'reached the agent', 5000);
		await idle();
		await until(() => $('.c-ui-body', block)?.getAttribute('aria-busy') !== 'true', 'not busy after the turn', 3000);
		watch.disconnect();
		assert(wasBusy, 'the block said it was busy');
		// Its answer is text ("Got the event."): one origin line naming the block, then the text.
		await until(() => $('.c-origin .c-origin-label')?.textContent === 'Answered 42', 'origin line', 5000);
		equal($('.c-origin .c-origin-title')!.textContent, ' · Quiz', 'names the block');
		equal(rows(), before + 2, 'the origin line and the reply');
		assert(($('.c-origin')!.nextElementSibling as HTMLElement).classList.contains('c-agent'), 'the reply after it');
		assert(!$('.c-action-chip'), 'no action chip');
		field.focus();
		field.setSelectionRange(1, 1);
		const rev = c().surfaces.snapshotOf('quiz')!.revision;
		await c().send(`!tool ui_patch ${JSON.stringify({ patch: { type: 'patch', document: 'quiz', baseRevision: rev, operations: [{ op: 'setState', path: 'note', value: 'patched' }] } })}`);
		await until(() => $('[data-id="note"]', block)?.textContent === 'patched', 'patched', 5000);
		assert(document.activeElement === field && field.value === '42', 'focus and value kept');
		assert($('.c-block') === block, 'the same block element');
		await idle();
	});

	test('scrolling: stick to the bottom; scrolled up nothing moves and the jump button shows; a new message jumps down', async () => {
		const scroller = $('.c-scroller')!;
		for (let i = 0; i < 3; i++) {
			await c().send(`!say ${'Filler text to make the thread long. '.repeat(30)}`);
			await idle();
		}
		await tick();
		const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
		await until(atBottom, 'at the bottom');
		assert($('.c-jump')!.hidden, 'no jump button at the bottom');
		void c().send(`!say ${'More text while the reader is up. '.repeat(20)}`);
		await until(() => c().busy.peek() && c().items.peek().at(-1)?.kind === 'agent', 'streaming', 5000);
		await tick();
		scroller.scrollTop = 0;
		scroller.dispatchEvent(new Event('scroll'));
		await until(() => !$('.c-jump')!.hidden, 'jump button');
		await idle();
		await tick();
		equal(scroller.scrollTop, 0, 'the reader was not moved');
		$<HTMLButtonElement>('.c-jump')!.click();
		await until(atBottom, 'jumped', 3000);
		scroller.scrollTop = 0;
		scroller.dispatchEvent(new Event('scroll'));
		type('hello again');
		enter();
		await until(atBottom, 'a new message brings the latest into view', 4000);
		await idle();
	});

	test('scrolling a streaming reply: jump follows incoming text, keeps keyboard focus and lets the reader scroll away again', async () => {
		const conv = new ConversationImpl(p.hub as unknown as HubImpl);
		conv.busy.set(true);
		conv.thread.push({ kind: 'user', text: 'A long answer please' });
		conv.thread.append('agent', 'First section.\n\n'.repeat(65));
		const host = document.createElement('div');
		host.style.cssText = 'position:fixed;inset:0;display:flex;height:420px';
		document.body.append(host);
		const view = createThread(p.ui.ctx, conv);
		host.append(view.el);
		try {
			const scroller = $('.c-scroller', host)!;
			const jump = $<HTMLButtonElement>('.c-jump', host)!;
			const gap = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
			await until(() => scroller.scrollTop > 500 && gap() < 2, 'initial bottom');
			scroller.scrollTop = 100;
			await until(() => !jump.hidden, 'jump available');
			jump.focus({ preventScroll: true });
			jump.click();
			await until(() => scroller.scrollTop > 100, 'jump started');
			conv.thread.append('agent', 'Next section.\n\n'.repeat(15));
			await tick();
			await until(() => gap() < 2 && jump.hidden, 'following the new bottom');
			assert(document.activeElement === scroller, 'the disappearing jump button handed focus to the thread');
			// The next text can arrive before the browser dispatches the scroll event.
			const away = scroller.scrollTop - 300;
			scroller.scrollTop = away;
			conv.thread.append('agent', 'Last section.\n\n'.repeat(8));
			await tick();
			equal(scroller.scrollTop, away, 'incoming text did not undo a manual scroll');
			assert(!jump.hidden, 'another jump is available');
		} finally {
			view.dispose();
			host.remove();
			conv.dispose();
		}
	});

	test('in place: an event from a block further up moves nothing; its reply arriving below shows the jump button; patched only, nothing is added', async () => {
		const scroller = $('.c-scroller')!;
		const quiz = () => $('.c-ui-body[data-document="quiz"]')!;
		// The quiz block is far up now (the filler above): scroll it into view, away from the bottom.
		quiz().scrollIntoView({ block: 'center' });
		scroller.dispatchEvent(new Event('scroll'));
		await tick();
		assert(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 100, 'away from the bottom');
		const top = scroller.scrollTop;
		const rows = $$('.c-thread > [data-item-id]').length;
		$<HTMLButtonElement>('[data-id="go"] button, button[data-id="go"]', quiz())!.click();
		await until(() => !!$('.c-origin') && $$('.c-origin').length === 2, 'its answer (a second origin line)', 5000);
		await idle();
		await tick();
		equal(scroller.scrollTop, top, 'the reader was not moved');
		assert(!$('.c-jump')!.hidden, 'the jump button says more came below');
		equal($$('.c-thread > [data-item-id]').length, rows + 2, 'an origin line and the reply');
		// At the bottom, with the block in view: the reply comes, but the block stays in view.
		$<HTMLButtonElement>('.c-jump')!.click();
		await until(() => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48, 'at the bottom', 3000);
		// A turn that only patches the block (and thinks): nothing is added, nothing moves.
		const before = $$('.c-thread > [data-item-id]').length;
		const fromBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
		const rev = c().surfaces.snapshotOf('quiz')!.revision;
		agent.onEvent = `!think checking\n!tool ui_patch ${JSON.stringify({ patch: { type: 'patch', document: 'quiz', baseRevision: rev, operations: [{ op: 'setState', path: 'note', value: 'in place' }] } })}`;
		try {
			$<HTMLButtonElement>('[data-id="go"] button, button[data-id="go"]', quiz())!.click();
			await until(() => $('[data-id="note"]', quiz())?.textContent === 'in place', 'patched in place', 5000);
			await idle();
		} finally {
			agent.onEvent = null;
		}
		await tick();
		equal($$('.c-thread > [data-item-id]').length, before, 'nothing added to the thread');
		assert(fromBottom() < 48 && $('.c-jump')!.hidden, 'still at the bottom, no jump button (nothing came below)');
	});

	test('the check code notice over a long thread: the thread scrolls below it, at the top and scrolled; Dismiss and a send remove it', async () => {
		const scroller = $('.c-scroller')!;
		await showCheck();
		await tick();
		clear(scroller, 'thread at the bottom');
		scroller.scrollTop = 0;
		await tick();
		clear(scroller, 'thread at the top');
		scroller.scrollTop = 200;
		await tick();
		clear(scroller, 'thread scrolled');
		$<HTMLButtonElement>('.c-check button')!.click();
		await until(() => !$('.c-check') && $('.c-banners')!.hidden, 'dismissed');
		await showCheck();
		type('one more');
		enter();
		await until(() => !$('.c-check'), 'gone with the message');
		await idle();
	});

	test('hostile strings stay text: messages, titles, tool rows', async () => {
		const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
		type(evil);
		enter();
		await until(() => $$('.c-user .c-bubble').some((b) => b.textContent === evil), 'bubble text', 5000);
		await idle();
		await c().send(`!say ${evil}`);
		await idle();
		p.hub.rename(c().conversationId.peek(), evil);
		await until(() => $$('.c-hist-title').some((t) => t.textContent === evil), 'title shown as text');
		assert(!$('.c-thread img[src="x"]') && !$('.c-sidebar img[src="x"]') && !$('.c-thread script'), 'no element made from the strings');
		assert(!(window as any).__pwned, 'nothing ran');
	});

	test('history: rename inline (Enter commits, Esc cancels), search with snippet, remove', async () => {
		const id = c().conversationId.peek();
		await c().send('!say a unique zebra word');
		await idle();
		await p.hub.newConversation();
		await until(() => $('.c-empty'), 'new chat');
		const row = () => $$('.c-hist').find((r) => r.querySelector('.c-hist-open')?.getAttribute('title') !== null && r.textContent!.includes('<img'))!;
		await until(() => row(), 'row');
		$$<HTMLButtonElement>('.c-hist-act', row())[0]!.click();
		const field = await until(() => $<HTMLInputElement>('.c-rename'), 'rename field');
		field.value = 'Zebra talk';
		key(field, { key: 'Enter' });
		await until(() => $$('.c-hist-title').some((t) => t.textContent === 'Zebra talk'), 'renamed');
		const renamed = () => $$('.c-hist').find((r) => r.textContent!.includes('Zebra talk'))!;
		$$<HTMLButtonElement>('.c-hist-act', renamed())[0]!.click();
		const again = await until(() => $<HTMLInputElement>('.c-rename'), 'rename field again');
		again.value = 'Never mind';
		key(again, { key: 'Escape' });
		await until(() => !$('.c-rename') && $$('.c-hist-title').some((t) => t.textContent === 'Zebra talk'), 'Esc cancels');
		$<HTMLButtonElement>('.c-side-tools .c-icon-btn')!.click();
		const search = $<HTMLInputElement>('.c-search-input')!;
		search.value = 'zebra word';
		search.dispatchEvent(new Event('input'));
		await until(() => $('.c-result'), 'a result', 4000);
		assert($('.c-result-snippet')?.textContent?.includes('zebra'), 'snippet');
		// A delayed text search must not refill a closed (or reopened) panel.
		const list = transcripts.list;
		let release: (() => void) | undefined;
		let result!: ReturnType<typeof list>;
		transcripts.list = (prefix) => result = new Promise<void>((resolve) => { release = resolve; }).then(() => list(prefix));
		search.value = 'unique zebra';
		search.dispatchEvent(new Event('input'));
		await until(() => release, 'search pending');
		key(search, { key: 'Escape' });
		transcripts.list = list;
		release!();
		await result;
		await new Promise((r) => requestAnimationFrame(r));
		assert(!$('.c-result') && !search.value, 'no stale hit after Escape');
		await until(() => !$('.c-history')!.hidden, 'search closed');
		$<HTMLButtonElement>('.c-hist-open', renamed())!.click();
		await until(() => c().conversationId.peek() === id && $('.c-thread'), 'reopened');
		$$<HTMLButtonElement>('.c-hist-act', renamed())[1]!.click();
		await until(() => !$$('.c-hist-title').some((t) => t.textContent === 'Zebra talk'), 'removed from the list');
	});

	test('reload: the transcript comes back with the GenUI block in place', async () => {
		await p.hub.newConversation();
		await idle();
		await c().send(`!tool ui_render ${JSON.stringify({ document: { version: 1, id: 'kept', revision: 1, state: { n: 3 }, root: { id: 'r', type: 'text', text: { text: 'n is {n}' } } } })}`);
		await until(() => $('.c-block [data-id="r"]')?.textContent === 'n is 3', 'rendered', 5000);
		await idle();
		await new Promise((r) => setTimeout(r, 200)); // the transcript is saved after 10 ms here
		const keptBefore = (await transcripts.list('')).map(([k, v]) => `${k}:${v.items.length}/${v.documents.length}`).join(' ');
		uiErrors.push(`before close: ${keptBefore}; snap ${!!c().surfaces.snapshotOf('kept')?.document} sid ${c().sessionId.peek()} items ${c().items.peek().length}`);
		const key = world.device.id + ':' + c().sessionId.peek();
		p.close();
		const saved = (await transcripts.get(key))!;
		saved.items.unshift(...Array.from({ length: 5000 }, (_, i) => ({ kind: i % 2 ? 'agent' : 'user', text: String(i) })));
		await transcripts.put(key, saved);
		p = page(env, world.relay);
		await until(() => $('.c-block [data-id="r"]')?.textContent === 'n is 3', 'restored block', 8000).catch(async (e) => {
			const kept = (await transcripts.list('')).map(([k, v]) => `${k}:${v.items.length}/${v.documents.length}:${JSON.stringify(v.documents).slice(0, 200)}`).join(' ');
			e.message += ` kept ${kept}`;
			throw new Error(`${e.message}; now: ${c().items.peek().map((i) => i.kind).join(',')} ${c().conversationId.peek()} ${$$('.c-block').length} blocks: ${$('.c-block')?.textContent}; ids ${c().surfaces.ids().join()} el ${!!c().uiElement('kept')} ${c().uiElement('kept')?.isConnected} ${c().uiElement('kept')?.textContent}; errors ${uiErrors.join(' | ')}`);
		});
		const block = $('.c-block')!;
		equal(c().items.peek().length, saved.items.length, 'full transcript with the block after row 5000');
		const before = block.previousElementSibling;
		assert(before?.classList.contains('c-tool') || before?.classList.contains('c-agent') || before?.classList.contains('c-user'), 'in its place in the thread');
	});

	test('a 300-item thread renders once and updates by patching', async () => {
		const items = signal<readonly Item[]>([]);
		const busy = signal(false);
		const fake = {
			items,
			busy,
			// No conversation on a computer: the thread asks for no seams (chat-ui/seams.ts).
			conversationId: signal(''),
			waitingItem: signal(undefined),
			phase: signal('ready'),
			warming: signal(false),
			updating: signal(false),
			agentName: signal('Agent'),
			agent: signal(undefined),
			readAloud() {},
			textOf: () => '',
			openFile() {},
			opened: signal(0),
			cancel() {},
			uiElement: () => undefined,
			surfaces: { send: () => false },
			loading: signal(null),
			indicator: signal('ready'),
			retryLoad() {},
			reconnect() {},
		} as unknown as Conversation;
		const list: Item[] = [];
		for (let i = 0; i < 150; i++) list.push({ kind: 'user', id: 10_000 + i * 2, text: `Question ${i}` }, { kind: 'agent', id: 10_001 + i * 2, text: `Answer **${i}** with a [link](https://example.com) and \`code\`.\n\n- one\n- two` });
		list.push({ kind: 'tool', id: 99_999, callId: 'x', title: '<img src=x onerror=alert(1)> rm -rf', status: 'completed', toolKind: 'execute', content: [] });
		const host = document.createElement('div');
		host.style.cssText = 'height:600px;display:flex';
		document.body.append(host);
		const t0 = performance.now();
		items.set(list);
		// Every item (no window): what is measured here is the diffing.
		const view = createThread(p.ui.ctx, fake, { window: Infinity });
		host.append(view.el);
		await tick();
		const first = performance.now() - t0;
		const nodes = [...view.el.querySelectorAll('[data-item-id]')];
		equal(nodes.length, 301, 'all items');
		assert(!view.el.querySelector('img[src="x"]') && view.el.querySelector('.c-tool-title')!.textContent!.startsWith('<img'), 'a hostile tool title is text');
		// A block being written says so in the present; once written, in the past.
		const render = { kind: 'tool', id: 99_998, callId: 'r', title: 'mcp__webacp__ui_render', own: 'ui_render', status: 'in_progress', content: [] } as Item;
		items.set([...list, render]);
		await tick();
		const renderTitle = () => view.el.querySelector('[data-item-id="99998"] .c-tool-title')?.textContent;
		equal(renderTitle(), p.ui.ctx.s.ownRenderNow, 'a running render: present tense');
		items.set([...list, { ...render, status: 'failed' } as Item]);
		await tick();
		equal(renderTitle(), p.ui.ctx.s.ownRender, 'a finished render: past tense');
		items.set(list);
		await tick();
		busy.set(true);
		const t1 = performance.now();
		let text = 'A first paragraph.\n\nStreaming';
		items.set([...list, { kind: 'agent', id: 200_000, text }]);
		const growing = view.el.querySelector('[data-item-id="200000"] .c-agent-text')!;
		const firstBlock = growing.firstElementChild;
		for (let i = 0; i < 50; i++) {
			text += ' more words';
			items.set([...list, { kind: 'agent', id: 200_000, text }]);
		}
		const per = (performance.now() - t1) / 51;
		assert(view.el.querySelector('[data-item-id="200000"] .c-agent-text') === growing && growing.firstElementChild === firstBlock, 'the growing message kept its container and its finished first paragraph');
		const after = [...view.el.querySelectorAll('[data-item-id]')].slice(0, 301);
		assert(after.every((n, i) => n === nodes[i]), 'the 301 earlier nodes are the same objects');
		(window as any).__perf = { firstRender: Math.round(first), perUpdate: Math.round(per * 100) / 100 };
		console.log('300-item thread', JSON.stringify((window as any).__perf));
		assert(first < 2500, `first render ${first} ms`);
		assert(per < 25, `an update with 300 items took ${per} ms`);
		view.dispose();
		host.remove();
	});

	test('a long thread: only the recent part is rendered; "Show earlier" prepends without moving anything; a block outside the window takes a patch', async () => {
		const conv = new ConversationImpl(p.hub as unknown as HubImpl);
		const doc = { version: 1, id: 'far', revision: 1, title: 'Far away', state: { note: 'first' }, root: { id: 'root', type: 'column', children: [{ id: 'note', type: 'text', text: { bind: 'note' } }] } };
		conv.thread.push({ kind: 'user', text: 'Show me a block' });
		equal(conv.surfaces.host.applyDocument(doc).ok, true, 'the block rendered');
		const blockItem = conv.items.peek().find((i) => i.kind === 'ui')!;
		for (let i = 0; i < 100; i++) {
			conv.thread.push({ kind: 'user', text: `Question ${i}` });
			conv.thread.push({ kind: 'agent', text: `Answer ${i}\n\n${'Some words. '.repeat(8)}` });
		}
		const host = document.createElement('div');
		host.style.cssText = 'height:600px;display:flex';
		document.body.append(host);
		const view = createThread(p.ui.ctx, conv);
		host.append(view.el);
		await tick();
		await tick();
		const rendered = () => $$('[data-item-id]', view.el);
		const count = rendered().length;
		assert(count >= 60 && count <= 62, `the recent window: ${count} of ${conv.items.peek().length} items`);
		assert(!$('.c-block', view.el), 'the block is outside the window');
		assert(!$('.c-earlier', view.el)!.hidden, '"Show earlier messages" is there');
		// A patch for the block while it is not on screen: the engine still holds it.
		const patched = conv.surfaces.host.applyPatch({ type: 'patch', document: 'far', baseRevision: 1, operations: [{ op: 'setState', path: 'note', value: 'patched while away' }] });
		equal(patched.ok, true, 'the patch applied');
		const before = rendered();
		const anchor = before[0]!;
		const top = anchor.getBoundingClientRect().top;
		$<HTMLButtonElement>('.c-earlier-btn', view.el)!.click();
		const after = rendered();
		assert(after.length > count, `more items after "Show earlier": ${after.length}`);
		assert(Math.abs(anchor.getBoundingClientRect().top - top) <= 1, `the anchor stayed in place (${top} to ${anchor.getBoundingClientRect().top})`);
		assert(before.every((n) => after.includes(n)), 'the rendered items kept their nodes');
		equal(after.indexOf(anchor), after.length - count, 'prepended above');
		// The rest by revealing the block: its part opens and it shows the patched state.
		assert(view.reveal(blockItem.id), 'revealed');
		await until(() => $('.c-block [data-id="note"]', view.el)?.textContent === 'patched while away', 'the block, patched while it was away', 3000);
		assert($('.c-earlier', view.el)!.hidden, 'everything is rendered now');
		view.dispose();
		// Scrolling near the top of a long thread loads the earlier part by itself.
		const again = createThread(p.ui.ctx, conv);
		host.replaceChildren(again.el);
		await tick();
		await tick();
		const n = $$('[data-item-id]', again.el).length;
		const sc = $('.c-scroller', again.el)!;
		sc.scrollTop = 0;
		await until(() => $$('[data-item-id]', again.el).length > n, 'loaded near the top', 3000);
		assert(sc.scrollTop > 0, 'the view did not jump to the top of the new part');
		again.dispose();
		host.remove();
		conv.dispose();
	});

	test('a leftover sign-in from another issuer: the pairing view shows one "Sign in again" button, which signs in', async () => {
		let signIns = 0;
		const reason = 'This browser’s sign-in comes from sandbox, but the relay trusts production: sign in again to connect to your computers.';
		const link: AccountLink = {
			session: () => ({ address: '0x0000000000000000000000000000000000000001', token: 'x.e30.x', grant: null }),
			mismatch: () => reason,
			browserKey: () => Promise.reject(new Error('never asked while mismatched')),
			label: 'Chrome',
			signIn: () => void signIns++,
			revoked() {},
		};
		const other = page({ prefs: memoryPrefs(), session: memoryPrefs(), kv: memoryBackend(), fetch: world.fetch, socket: world.socket, location: { hash: () => '', replaceHash() {} } } as Partial<ChatEnv>, world.relay, link);
		try {
			const root = other.ui.el;
			await until(() => $('.c-pair-card .c-pair-go', root), 'the pairing view', 5000);
			await until(() => other.hub.accountView.peek().state === 'mismatch', 'mismatch');
			await until(() => $('.c-pair-signin', root), 'the sign-in button');
			const card = $('.c-pair-card', root)!;
			assert(card.textContent!.includes(reason), 'the reason is shown');
			const signInButtons = $$<HTMLButtonElement>('button', root).filter((b) => b.textContent === s.accountSignInAgain || b.textContent === s.signInAgain);
			equal(
				signInButtons.map((b) => b.textContent),
				[s.accountSignInAgain],
				'one sign-in button',
			);
			assert($('.c-owned', root)!.hidden, '"Your computers" stays hidden');
			assert(!$('.c-grant', root), 'no grant banner as well');
			assert($('.c-pair-go', root), 'pairing is still possible');
			signInButtons[0]!.click();
			equal(signIns, 1, 'signed in once');
		} finally {
			other.close();
		}
	});

	for (const late of [false, true]) {
		test(late ? 'settings: Programs times out without moving Advanced when it arrives' : 'settings: Programs is ready at first display after a short wait', async () => {
			await until(() => c().status.peek() === 'online' && p.hub.info.peek(), 'online');
			const original = p.hub.programKeys;
			const keys = await p.hub.programKeys();
			const pending = Promise.withResolvers<typeof keys>();
			let requested = 0;
			p.hub.programKeys = () => {
				requested ||= performance.now();
				return pending.promise;
			};
			const dialog = () => $<HTMLDialogElement>('dialog.c-settings[open]');
			const summary = () => $('.c-programs-summary')?.offsetHeight;
			try {
				$$<HTMLButtonElement>('.c-side-row').find((b) => b.textContent === s.settings)!.click();
				await until(() => requested, 'Programs requested');
				await tick();
				assert(!dialog(), 'do not show an incomplete dialog immediately');
				if (!late) pending.resolve(keys);
				const settings = (await until(dialog, 'settings opened even if Programs is still loading', 2000))!;
				if (late) assert(performance.now() - requested >= 390 && !summary(), 'opened after the 400 ms deadline');
				else assert(summary(), 'Programs already has content at first display');
				await Promise.all(settings.getAnimations().map((a) => a.finished));
				const advanced = $<HTMLDetailsElement>('.c-advanced', settings)!;
				const button = $('summary', advanced)!;
				button.scrollIntoView({ block: 'center' });
				const { top, left, width, height } = button.getBoundingClientRect();
				const target = () => document.elementFromPoint(left + width / 2, top + height / 2);
				assert(target() === button, 'the pointer is over Advanced');
				if (late) pending.resolve(keys);
				await until(summary, 'Programs filled in');
				await tick();
				const moved = button.getBoundingClientRect().top - top;
				assert(Math.abs(moved) <= 1 && target() === button, `Advanced moved by ${moved}px`);
				button.click();
				assert(advanced.open, 'Advanced opens at the original position');
			} finally {
				pending.resolve(keys);
				p.hub.programKeys = original;
				dialog()?.close();
				await until(() => !$('.c-settings'), 'settings closed');
			}
		});
	}

	test('an agent left running: offered with the time it is still kept, and only while the computer is there', async () => {
		await until(() => c().status.peek() === 'online' && p.hub.info.peek(), 'online');
		await p.hub.newConversation();
		await until(() => $('.c-empty') && c().phase.peek() === 'ready', 'new chat, its session made ready');
		await tick();
		const hub = p.hub as unknown as HubImpl;
		const info = hub.info.peek()!;
		const card = () => $<HTMLElement>('.c-resume');
		try {
			hub.offerResume.set(true);
			hub.info.set({ ...info, parked: [{ run: 99, agent: 'claude', sessions: ['gone'], parkedSeconds: 3000 }], limits: { ...info.limits, parkSeconds: 7200 } });
			const cc = c() as unknown as ConversationImpl;
			await until(() => card() && !card()!.hidden, 'offered', 3000).catch((e) => {
				throw new Error(`${e.message}: ${JSON.stringify({ card: !!card(), phase: cc.phase.peek(), warming: cc.warming.peek(), busy: cc.busy.peek(), items: cc.items.peek().length, restored: !!cc.restored.peek(), offer: hub.offerResume.peek(), parked: cc.parked.peek() })}`);
			});
			assert(/for about 1 hour more/.test(card()!.textContent!), card()!.textContent!);
			cc.status.set('offline');
			await until(() => card()!.hidden, 'not offered while the computer is offline');
			cc.status.set('online');
			await until(() => !card()!.hidden, 'offered again once it is back');
		} finally {
			const cc = c() as unknown as ConversationImpl;
			if (cc.status.peek() !== 'online') cc.status.set('online');
			hub.offerResume.set(false);
			hub.info.set(info);
		}
	});

	test('settings: a download’s progress moves its bar in place; a voice picker keeps its focus meanwhile', async () => {
		await until(() => c().status.peek() === 'online' && p.hub.info.peek(), 'online');
		const hub = p.hub as unknown as HubImpl;
		const info = hub.info.peek()!;
		const before = hub.computerSpeech.peek();
		hub.info.set({ ...info, speech: { ...(info.speech ?? {}), engine: 'webacp-speech' } } as typeof info);
		hub.computerSpeech.set({
			languages: [
				{ code: 'zh', name: '普通话', installed: true, download: 0, voice: 'a:1', recognizer: 'R', own: true, voices: [{ id: 'a:1', name: 'One', model: 'A' }, { id: 'a:2', name: 'Two', model: 'A' }] },
				{ code: 'ru', name: 'Русский', installed: false, download: 1e9, voice: '', recognizer: '', own: false, voices: [] },
			],
			installing: [{ lang: 'ru', done: 100, total: 1000 }],
		});
		const dialog = () => $<HTMLDialogElement>('dialog.c-settings[open]');
		try {
			$$<HTMLButtonElement>('.c-side-row').find((b) => b.textContent === s.settings)!.click();
			const settings = (await until(dialog, 'settings opened', 3000))!;
			const fold = $<HTMLDetailsElement>('.c-speech', settings)!;
			assert(fold && !fold.hidden, 'the computer’s languages are listed');
			fold.open = true;
			const [zh, ru] = $$('.c-speech-lang', fold);
			const bar = $<HTMLElement>('.c-speech-bar', ru)!;
			assert(bar.style.width === '10%', `bar at ${bar.style.width}`);
			const picker = $<HTMLSelectElement>('select', zh)!;
			await until(() => (picker.focus(), document.activeElement === picker), 'the picker takes focus once its fold is open', 2000);
			hub.speechProgress({ lang: 'ru', done: 600, total: 1000 });
			await tick();
			const [zh2, ru2] = $$('.c-speech-lang', fold);
			assert(zh2 === zh && ru2 === ru && $('.c-speech-bar', ru2) === bar, 'the rows are kept');
			assert((bar.style.width as string) === '60%' && ru.textContent!.includes('60%'), `bar moved to ${bar.style.width}`);
			assert(document.activeElement === picker, 'the picker keeps its focus');
			picker.value = 'a:2';
			picker.dispatchEvent(new Event('change'));
			await tick();
			assert($$('.c-speech-lang', fold)[0] === zh && document.activeElement === picker, 'picking a voice keeps the row and its focus');
		} finally {
			dialog()?.close();
			await until(() => !$('.c-settings'), 'settings closed');
			hub.info.set(info);
			hub.computerSpeech.set(before);
		}
	});

	test('narrow viewport (390 px iframe): the sidebar is a drawer, closes after a pick; the "+" sheet replaces the chips', async () => {
		let result: any = null;
		addEventListener('message', (e) => {
			if (e.origin === location.origin && e.data?.narrow) result = e.data.narrow;
		});
		const frame = document.createElement('iframe');
		frame.style.cssText = 'width:390px;height:700px;border:0';
		frame.src = `${location.pathname}?narrow=1`;
		document.body.append(frame);
		await until(() => result, 'iframe result', 15_000);
		frame.remove();
		equal(result, { closed: true, toggleVisible: true, opened: true, closedAgain: true, pickCloses: true, composerDocked: true, plusShown: true }, 'drawer');
	});
}
