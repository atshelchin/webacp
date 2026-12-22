// The chat page: [sidebar][main: header, banners, body, dock].
//
// The view pattern (follow it for new views):
// - A view is a function `createX(ctx, …) → { el, dispose }` that builds its DOM
//   once with the helpers in ./dom.ts (text only through textContent / text
//   nodes) and keeps it current with `effect`s from ../signal.ts, collected in a
//   `Scope` so `dispose()` undoes every effect, listener and timer.
// - Effects read engine signals with `.get()` (that subscribes) and patch only
//   the nodes they own; code that must not subscribe uses `.peek()`.
// - Thread items are views too (./items/*.ts, registered in ./items/index.ts):
//   `factory(item, place, ctx, conversation) → { el, update(item, place), dispose }`.
//   The thread diffs by item id and object identity and calls `update` only for
//   a changed item; a view patches itself in place and never rebuilds a growing
//   agent message (renderRich on the same container).
// - Page-wide services (toasts, confirm, image viewer, composer fill, settings)
//   come from the `Ctx` (./context.ts); views never reach for globals.
// - Dialogs and secondary views are chunks of their own, opened through ./lazy.ts
//   (`lazy(() => import(…))`, then `.open(ctx, trigger, …)`): the first load carries
//   only what the first screen shows.
import type { Conversation, HubOptions } from '../chat/types.ts';
import { isExtractableDocument } from '../chat/index.ts';
import { t } from '../i18n/i18n.ts';
import { type ReadonlySignal, signal } from '../signal.ts';
import { createComposer } from './composer.ts';
import type { ChatInputs, Ctx } from './context.ts';
import { Scope, type View, h, icon, permissionOrder, placeInOrder, touchDevice, withCode } from './dom.ts';
import { createEmpty } from './empty.ts';
import { createHeader } from './header.ts';
import { lazy } from './lazy.ts';
import { actsWithoutAsking, reassurance } from './pickers.ts';
import { createSidebar } from './sidebar.ts';
import { type ThreadView, createThread, threadSkeleton } from './thread.ts';
import type { ViewerImage } from './viewer.ts';

const viewer = lazy(() => import('./viewer.ts'));
const installView = lazy(() => import('./install.ts'));
const pairingView = lazy(() => import('./pairing.ts'));

const NARROW = '(max-width: 860px)';
const PHONE = '(max-width: 640px)';

/** `HubOptions.mountUi`: the element each GenUI block renders into, and a tick when one is made. */
export function blockMounter(): { mountUi: NonNullable<HubOptions['mountUi']>; uiMounts: ReadonlySignal<number> } {
	const uiMounts = signal(0);
	return {
		uiMounts,
		mountUi(_c, documentId) {
			const el = h('div', 'c-ui-body');
			el.dataset.document = documentId;
			// Called while the engine creates the surface: tell the views afterwards.
			queueMicrotask(() => uiMounts.update((n) => n + 1));
			return el;
		},
	};
}

export interface AppOptions extends ChatInputs {
	prefs: { getPref(key: string): string | null; setPref(key: string, value: string | null): void };
}

function media(query: string, scope: Scope): ReadonlySignal<boolean> {
	const m = matchMedia(query);
	const s = signal(m.matches);
	scope.on(m, 'change', () => s.set(m.matches));
	return s;
}

export function createApp(o: AppOptions): View & { ctx: Ctx } {
	const { hub, s } = o;
	const scope = new Scope();
	const narrow = media(NARROW, scope);
	const phone = media(PHONE, scope);
	const sidebarPref = o.prefs.getPref('sidebar') !== 'closed';
	const sidebarOpen = signal(!narrow.peek() && sidebarPref);

	const root = h('div', 'c-app');
	// Settings has the voices: the voice chunk comes with it.
	const settingsView = lazy(() => Promise.all([import('./settings.ts'), hub.speech()]).then(([m]) => m));
	const ctx: Ctx = {
		hub,
		s,
		lang: o.lang,
		app: o.app,
		account: o.account,
		capabilities: o.capabilities,
		uiMounts: o.uiMounts,
		started: o.started,
		appearance: o.appearance,
		setAppearance: o.setAppearance,
		language: o.language,
		setLanguage: o.setLanguage,
		toast: (text, tone = 'info') => o.toast(text, tone),
		confirm: (message, options) =>
			viewer.load().then(
				(v) => v.confirmDialog(s, message, options),
				() => (o.toast(s.lazyFailed, 'error'), false),
			),
		openImage: (src, alt, trigger) => {
			// Every image the conversation shows, in order: previous / next step through them.
			const seen = new Set<string>();
			const shown: ViewerImage[] = [];
			for (const img of body.querySelectorAll<HTMLImageElement>('.c-thread .c-thumb img, .c-thread .c-image-btn img, .c-thread .g-rich-img-button img')) {
				const at = img.getAttribute('src') ?? '';
				if (!at || seen.has(at)) continue;
				seen.add(at);
				shown.push({ src: at, alt: img.alt });
			}
			let index = shown.findIndex((x) => x.src === src);
			if (index < 0) {
				shown.splice(0, shown.length, { src, alt });
				index = 0;
			}
			if (alt) shown[index] = { src, alt };
			viewer.open(ctx, trigger, (v) => v.openImageViewer(shown, index, s));
		},
		openAttachment: (att, trigger) => {
			const canExtract = isExtractableDocument(att.mime ?? '', att.name) && (att.path || att.base64 || att.data);
			const extract = canExtract
				? (opts?: { pages?: string; sheet?: string; rows?: string; maxChars?: number }) => {
						const cur = hub.current.peek();
						if (!cur) return Promise.reject(new Error('No active conversation'));
						return cur.extractDocument({
							...(att.path ? { path: att.path } : { base64: att.base64 ?? att.data, name: att.name }),
							...(opts ?? {}),
						});
					}
				: undefined;
			viewer.open(ctx, trigger, (v) => v.openAttachmentViewer(att, s, extract ? { extract } : undefined));
		},
		fill: (text) => composer.fill(text),
		focusComposer: () => composer.focus(),
		openSettings: (trigger) => settingsView.open(ctx, trigger, (m) => m.openSettings(ctx)),
		warm: (el, what) => ({ settings: settingsView, viewer })[what].warm(el),
		picked: () => narrow.peek() && sidebarOpen.set(false),
		agentName: (c?: Conversation) => {
			const cv = c ?? hub.current.peek();
			return cv.agentName.peek() || cv.agent.peek()?.name || s.theAgent;
		},
		reveal: (text) => {
			if (shown?.key.startsWith('thread:')) (shown.view as ThreadView).revealText(text);
		},
	};

	const newChat = async () => {
		await hub.newConversation();
		ctx.picked();
		if (!touchDevice()) composer.focus();
	};
	const addComputer = () => {
		ctx.picked();
		void hub.beginPairing({ adding: true });
	};
	const toggleSidebar = () => {
		sidebarOpen.set(!sidebarOpen.peek());
		if (!narrow.peek()) o.prefs.setPref('sidebar', sidebarOpen.peek() ? null : 'closed');
	};

	// ---- frame --------------------------------------------------------------------
	const skip = h('a', 'c-skip', s.skipToComposer);
	skip.href = '#c-composer-input';
	const sidebar = createSidebar(ctx, { collapse: toggleSidebar, newChat: () => void newChat(), addComputer });
	scope.add(() => sidebar.dispose());
	const backdrop = h('button', 'c-backdrop');
	backdrop.type = 'button';
	backdrop.setAttribute('aria-label', s.closeSidebar);
	backdrop.tabIndex = -1;
	backdrop.addEventListener('click', () => sidebarOpen.set(false));
	const main = h('main', 'c-main');
	main.id = 'main';
	main.setAttribute('aria-label', s.mainLabel);
	const install = signal('');
	/** Bumped when a lazily loaded view's module arrives: the effects showing it run again. */
	const arrived = signal(0);
	const asked = new Set<object>();
	const whenLoaded = (l: { load(): Promise<unknown> }) => {
		if (asked.has(l)) return;
		asked.add(l);
		l.load().then(
			() => arrived.update((n) => n + 1),
			() => {
				// Said once; asked again a little later (the effect that needs it runs again).
				if (!failedOnce) o.toast(s.lazyFailed, 'error');
				failedOnce = true;
				asked.delete(l);
				scope.timeout(() => arrived.update((n) => n + 1), 3000);
			},
		);
	};
	let failedOnce = false;
	let installCard: { id: string; view: View } | null = null;
	scope.add(() => installCard?.view.dispose());
	const header = createHeader(ctx, { toggleSidebar, newChat: () => void newChat(), install: (id) => install.set(id) });
	scope.add(() => header.dispose());
	const banners = h('div', 'c-banners');
	const body = h('div', 'c-body');
	const dock = h('div', 'c-dock');
	const fine = h('p', 'c-fine', s.reassure);
	scope.effect(() => {
		const cv = hub.current.get();
		const free = actsWithoutAsking(ctx, cv);
		const calling = cv.voice.conversing.get();
		fine.toggleAttribute('data-call', calling);
		const words = !free && calling ? s.voicePermission : reassurance(ctx, cv);
		if (fine.textContent !== words) fine.textContent = words;
	});
	const composer = createComposer(ctx);
	scope.add(() => composer.dispose());
	dock.append(composer.el, fine);
	main.append(header.el, banners, body, dock);
	root.append(skip, sidebar.el, backdrop, main);

	// Files dropped anywhere on the conversation go into the message (the box shows it while
	// they are dragged); dropped anywhere else in the app they do nothing, never the browser
	// opening the file in place of the app. A file field in a block takes its own drop.
	// (Listened on the app's own element: a page that embeds it keeps its drops.)
	const ownDrop = (e: DragEvent) => !e.dataTransfer?.types.includes('Files') || (e.target instanceof HTMLInputElement && e.target.type === 'file');
	// Only while the message box is there to show them (not while pairing).
	const onConversation = (e: DragEvent) => main.contains(e.target as Node) && composer.el.getClientRects().length > 0;
	scope.on(root, 'dragover', (e: DragEvent) => {
		if (ownDrop(e)) return;
		e.preventDefault();
		const here = onConversation(e);
		e.dataTransfer!.dropEffect = here ? 'copy' : 'none';
		composer.dropping(here);
	});
	scope.on(root, 'dragleave', (e: DragEvent) => {
		if (!main.contains(e.relatedTarget as Node)) composer.dropping(false);
	});
	scope.on(root, 'drop', (e: DragEvent) => {
		composer.dropping(false);
		if (ownDrop(e)) return;
		e.preventDefault();
		if (onConversation(e)) void hub.current.peek().addFiles([...e.dataTransfer!.files]);
	});

	scope.effect(() => {
		const open = sidebarOpen.get();
		root.dataset.sidebar = open ? 'open' : 'closed';
		root.toggleAttribute('data-narrow', narrow.get());
		sidebar.el.toggleAttribute('inert', !open);
		backdrop.hidden = !(open && narrow.get());
	});
	scope.effect(() => {
		if (narrow.get()) sidebarOpen.set(false);
		else sidebarOpen.set(o.prefs.getPref('sidebar') !== 'closed');
	});

	// ---- banners: the check code after pairing, an agent to install ---------------------
	scope.effect(() => {
		const parts: HTMLElement[] = [];
		const check = hub.checkNotice.get();
		if (check) {
			// A no-break space: the six digits never wrap apart on a narrow screen.
			const words = t(s.checkNotice, { name: check.name ?? s.yourComputer, code: check.code.replace(/^(\d{3}) ?(\d{3})$/, '$1\u00a0$2') });
			const dismiss = h('button', 'c-link', s.dismiss);
			dismiss.type = 'button';
			dismiss.addEventListener('click', () => hub.dismissCheckNotice());
			const b = h('div', 'c-banner c-check', icon('shield-check', { size: 16 }), h('span', 'c-banner-text', words), dismiss);
			b.setAttribute('role', 'status');
			parts.push(b);
		}
		// Signed in before this browser's key was asked for: one confirmation in the wallet, only when a computer needs it.
		const view = hub.accountView.get();
		if (view.needsGrant && hub.device.get()?.via === 'account') {
			const go = h('button', 'c-link', s.signInAgain);
			go.type = 'button';
			go.addEventListener('click', () => hub.accountSignIn());
			const b = h('div', 'c-banner c-grant', icon('shield-check', { size: 16 }), h('span', 'c-banner-text', s.accountNeedsGrant), go);
			b.setAttribute('role', 'status');
			parts.push(b);
		}
		// WebACP's own membership (not this app's plan): calm, with where to get it.
		const webacp = view.webacp;
		if (webacp && !webacp.allowed && hub.device.get()?.via === 'account') {
			const text = h('span', 'c-banner-text', s.webacpUpgrade);
			const b = h('div', 'c-banner c-upgrade', icon('info', { size: 16 }), text);
			if (webacp.upgrade) {
				const a = h('a', 'c-link', s.webacpUpgradeLink);
				a.href = webacp.upgrade;
				a.target = '_blank';
				a.rel = 'noopener noreferrer';
				b.append(a);
			}
			b.setAttribute('role', 'status');
			parts.push(b);
		}
		// The computer was only paired and its own free week is over: it signs in, then membership.
		const over = hub.weekOver.get();
		if (over) {
			const acts = h('div', 'c-banner-acts');
			if (over.upgrade) {
				const a = h('a', 'c-link', s.webacpUpgradeLink);
				a.href = over.upgrade;
				a.target = '_blank';
				a.rel = 'noopener noreferrer';
				acts.append(a);
			}
			const again = h('button', 'c-link', s.webacpSignInDone);
			again.type = 'button';
			again.addEventListener('click', () => hub.current.peek().reconnect(true));
			acts.append(again);
			const b = h('div', 'c-banner c-upgrade c-week', icon('info', { size: 16 }), h('span', 'c-banner-text', withCode(s.webacpSignInSteps)), acts);
			b.setAttribute('role', 'status');
			parts.push(b);
		}
		const id = install.get();
		arrived.get();
		const card = installView.now();
		if (id && !card) whenLoaded(installView);
		if (installCard?.id !== id && (card || !id)) {
			installCard?.view.dispose();
			installCard = id && card ? { id, view: card.createInstallCard(ctx, id, () => install.set('')) } : null;
		}
		if (installCard) parts.push(installCard.view.el);
		// Only nodes out of place move: the install card keeps its buttons under the pointer.
		for (const n of [...banners.children]) if (!parts.includes(n as HTMLElement)) n.remove();
		placeInOrder(banners, parts);
		banners.hidden = !parts.length;
	});

	// ---- the body: pairing, the empty conversation, or the thread ----------------------
	let shown: { key: string; view: View & { slot?: HTMLElement } } | null = null;
	scope.effect(() => {
		const c = hub.current.get();
		const device = hub.device.get();
		const adding = hub.pairing.get().adding;
		// Before the pairing and this browser's copy of the conversation are read: the frame's grey shapes.
		const ready = hub.ready.get();
		const items = c.items.get().length;
		const starting = c.phase.get() === 'starting' && !c.warming.get();
		const loading = !!c.loading.get();
		arrived.get();
		const pairing = ready && (!device || adding);
		// The first computer: one page, no sidebar with nothing in it yet (an account keeps its menu there).
		root.toggleAttribute('data-first', ready && !device && !ctx.account);
		// The pairing view is a chunk: the frame's grey shapes until it is there.
		if (pairing && !pairingView.now()) whenLoaded(pairingView);
		const key = !ready || (pairing && !pairingView.now()) ? 'blank' : pairing ? 'pairing' : items === 0 && !starting && !loading ? `empty:${c.key}` : `thread:${c.key}`;
		if (shown?.key !== key) {
			const focused = document.activeElement;
			shown?.view.dispose();
			shown?.view.el.remove();
			const view: View & { slot?: HTMLElement } =
				key === 'blank' ? { el: h('div', 'c-blank', threadSkeleton(s.threadLoading).el), dispose() {} } : key === 'pairing' ? pairingView.now()!.createPairing(ctx) : key.startsWith('empty') ? createEmpty(ctx, c) : createThread(ctx, c);
			body.replaceChildren(view.el);
			shown = { key, view };
			root.dataset.view = key.split(':')[0];
			placeComposer(focused);
		}
	});
	function placeComposer(focused = document.activeElement) {
		const view = shown?.view;
		const inSlot = !!view?.slot && (!phone.peek() || hub.current.peek().voice.conversing.peek());
		const target = inSlot ? view!.slot! : dock;
		if (composer.el.parentNode !== target) target.prepend(composer.el);
		const kind = root.dataset.view;
		dock.hidden = kind === 'pairing' || kind === 'blank' || inSlot;
		fine.hidden = kind !== 'thread';
		// Moving the composer between the welcome slot and the dock blurs its
		// children, including the call controls that own M and Escape.
		if (focused instanceof HTMLElement && document.activeElement !== focused && composer.el.contains(focused)) {
			focused.focus({ preventScroll: true });
		}
	}
	scope.effect(() => {
		phone.get();
		hub.current.get().voice.conversing.get();
		placeComposer();
	});

	// ---- keys: 1–9 answer a waiting permission request; Esc closes the drawer --------
	scope.on(document, 'keydown', (e: KeyboardEvent) => {
		if (e.key === 'Escape' && narrow.peek() && sidebarOpen.peek() && !document.querySelector('dialog[open], .c-menu')) {
			sidebarOpen.set(false);
			return;
		}
		if (e.isComposing || document.querySelector('dialog[open]')) return;
		const target = e.target as HTMLElement;
		const field = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable;
		// Wide screens' shortcuts (as other chat apps): ⌘K search, ⌘⇧O new conversation, ⌘⇧S the sidebar, / the message box.
		const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
		const k = e.key.toLowerCase();
		if (mod && !e.shiftKey && k === 'k') {
			e.preventDefault();
			if (!sidebarOpen.peek()) sidebarOpen.set(true);
			return sidebar.search();
		}
		if (mod && e.shiftKey && k === 'o') {
			e.preventDefault();
			return void newChat();
		}
		if (mod && e.shiftKey && k === 's') {
			e.preventDefault();
			return toggleSidebar();
		}
		if (e.key === '/' && !mod && !e.shiftKey && !field && !document.querySelector('.c-menu, .c-call[data-open]')) {
			e.preventDefault();
			return composer.focus();
		}
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		const n = Number(e.key);
		if (!Number.isInteger(n) || n < 1 || n > 9) return;
		const waiting = hub.current.peek().waitingItem.peek();
		if (waiting?.kind !== 'permission' || waiting.answer !== undefined) return;
		// Never hijack digits while focus is inside any editable field (even an empty composer).
		if (field) return;
		const option = permissionOrder(waiting.options)[n - 1];
		if (!option) return;
		e.preventDefault();
		hub.current.peek().answerPermission(waiting.id, option.optionId);
	});

	// ---- the on-screen keyboard: size the app to what is visible ------------------------
	const vv = window.visualViewport;
	if (vv) {
		// Let CSS follow window resizes immediately. A fixed height from the
		// preceding frame can move the call buttons between hit test and tap.
		const dynamic = CSS.supports('height', '100dvh');
		const fit = () => {
			const height = dynamic && Math.abs(vv.height - window.innerHeight) < 1 ? '' : `${vv.height}px`;
			document.documentElement.style.setProperty('--app-height', height);
			if (vv.offsetTop) window.scrollTo(0, 0);
		};
		scope.on(vv, 'resize', fit);
		scope.on(vv, 'scroll', fit);
		fit();
		// iOS may send its last resize before the keyboard has finished moving (a second opening on
		// an iPhone kept the box behind the keyboard): measure again for a moment after focus moves.
		let settle: number[] = [];
		const follow = () => {
			for (const t of settle) clearTimeout(t);
			settle = [120, 320, 650].map((ms) => window.setTimeout(fit, ms));
		};
		scope.on(document, 'focusin', follow);
		scope.on(document, 'focusout', follow);
	}

	// ---- toasts from the engine ---------------------------------------------------------
	const seen = new Set<number>();
	scope.effect(() => {
		for (const item of hub.toasts.get()) {
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			o.toast(item.text, item.tone);
		}
	});

	return {
		el: root,
		ctx,
		dispose() {
			scope.dispose();
			shown?.view.dispose();
		},
	};

}

