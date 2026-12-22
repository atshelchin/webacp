// The widget block in the conversation (main page, trusted UI): the card around the
// sandboxed frame, the consent placeholder for external origins, loading / paused /
// error states, and the larger sheet and full screen. All text is set with
// textContent. The iframe element never moves in the DOM between modes (a <dialog>
// becomes modal around it; full screen is requested on its parent), so the widget's
// state survives; "Run again" deliberately starts a fresh frame.
import { type IconName, icon } from '../icons/icons.ts';
import { pickStrings, t } from '../i18n/i18n.ts';
import '../i18n/i18n-more.ts';
import type { Json, JsonObject } from '../core/protocol.ts';
import { allowDomains, isDomainAllowed, onAllowedDomainsChange } from './consent.ts';
import { type Running, pageFuse } from './fuse.ts';
import { type AppApiRequest, type AppApiResponse, type WidgetFrame, createFrame } from './frame.ts';
import { type LiveSlot, claimLive, releaseLive } from './manager.ts';
import type { WidgetMode } from './messages.ts';
import { scanUrls } from './scan.ts';
import { readTheme, watchTheme } from './theme.ts';

export interface CardSpec {
	html: string;
	title: string;
	data: Json | null;
	/** Declared external origins (validated by the component). */
	external: string[];
	height?: 'sm' | 'md' | 'lg' | 'xl';
}

export interface CardOptions {
	/** False: the app turned widgets off; nothing runs. */
	enabled: boolean;
	/** Built-in content (the model viewer): no "Show the code". */
	builtin?: boolean;
	/** Accessible name of the content (e.g. "3D model"). */
	kind?: string;
	onSet?(value: Json): void;
	onSend?(name: string, payload: JsonObject | undefined, label: string | undefined): void;
	onApi?(req: AppApiRequest): Promise<AppApiResponse>;
	/** Tests: replaces the real user-activation check of genui.send / genui.copy. */
	gesture?(iframe: HTMLIFrameElement): boolean;
	/** Tests: another host page than /widget.html. */
	hostUrl?: string;
}

export interface WidgetCard {
	el: HTMLElement;
	update(spec: CardSpec): void;
	destroy(): void;
}

type State = 'idle' | 'consent' | 'declined' | 'disabled' | 'loading' | 'live' | 'suspended' | 'error';

const HEIGHTS = { sm: 160, md: 320, lg: 480, xl: 640 } as const;
/** The page's strings (English, or Chinese once loaded: src/i18n/i18n.ts), read when a card is made. */
const strings = () => pickStrings('auto', document.documentElement.lang || navigator.language).s;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
	const e = document.createElement(tag);
	e.className = className;
	if (text !== undefined) e.textContent = text;
	return e;
}

function button(className: string, label: string, name?: IconName, onClick?: () => void, text = false): HTMLButtonElement {
	const b = el('button', className);
	b.type = 'button';
	if (name) b.append(icon(name, { size: text ? 16 : 17 }));
	if (text) b.append(label);
	else (b.title = label), b.setAttribute('aria-label', label);
	if (onClick) b.addEventListener('click', onClick);
	return b;
}

const host = (origin: string) => origin.replace(/^https?:\/\//, '');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function createWidgetCard(initial: CardSpec, o: CardOptions): WidgetCard {
	let spec = initial;
	let state: State = 'idle';
	let mode: WidgetMode = 'inline';
	let frame: WidgetFrame | null = null;
	let approvedOnce = false;
	let declined = false;
	let near = false;
	let height: number = (spec.height && HEIGHTS[spec.height]) || 0;
	let showingCode = false;
	let failure = '';
	let running: Running | null = null;
	/** It stopped the page the last time it ran: it waits for the person. */
	let held = false;
	let lastTheme = '';
	const s = strings();
	const slot: LiveSlot = { visible: false, seen: 0, suspend: () => suspend() };

	const root = el('div', 'g-widget');
	const panel = el('dialog', 'g-widget-panel');
	panel.setAttribute('open', '');
	const surface = el('div', 'g-widget-surface');
	const cover = el('div', 'g-widget-cover');
	const code = el('pre', 'g-widget-code');
	code.hidden = true;
	const exitFull = button('g-widget-exit', s.widgetExitFull, 'minimize', () => void document.exitFullscreen?.().catch(() => {}));
	surface.append(cover, code, exitFull);

	const bar = el('div', 'g-widget-bar');
	const badge = el('span', 'g-widget-badge');
	badge.title = s.widgetSandboxNote;
	badge.append(icon('shield', { size: 14 }), el('span', 'g-widget-badge-text', s.widgetSandbox));
	const titleEl = el('span', 'g-widget-title');
	const actions = el('div', 'g-widget-actions');
	const larger = button('g-widget-act g-widget-larger', s.widgetLarger, 'maximize', () => enterSheet());
	const full = button('g-widget-act', s.widgetFull, 'monitor', () => enterFullscreen());
	const rerun = button('g-widget-act', s.widgetRunAgain, 'refresh-cw', () => runAgain());
	const codeBtn = button('g-widget-act', s.widgetShowCode, 'code', () => toggleCode());
	const close = button('g-widget-act g-widget-close', s.widgetClose, 'x', () => exitSheet());
	if (o.builtin) codeBtn.hidden = true;
	actions.append(larger, full, rerun, codeBtn, close);
	bar.append(badge, titleEl, actions);
	panel.append(surface, bar);
	root.append(panel);

	const setState = (s: State) => {
		state = s;
		root.dataset.state = s;
		const running = s === 'loading' || s === 'live';
		larger.disabled = full.disabled = !running;
		rerun.disabled = !(running || s === 'error' || s === 'suspended');
		renderCover();
	};

	const setHeight = (h: number) => {
		if (h > 0) height = h;
		surface.style.setProperty('--g-widget-h', `${height || 180}px`);
	};

	function needsConsent(): boolean {
		return spec.external.length > 0 && !approvedOnce && !spec.external.every(isDomainAllowed);
	}

	/** Decides what the block shows now. */
	function evaluate(): void {
		titleEl.textContent = spec.title;
		titleEl.hidden = !spec.title;
		code.textContent = spec.html;
		if (!o.enabled) return destroyFrame(), setState('disabled');
		if (needsConsent()) return destroyFrame(), setState(declined ? 'declined' : 'consent');
		if (frame) return;
		if (state === 'suspended' || state === 'error') return renderCover();
		if (!near) return setState('idle');
		held = pageFuse().blown(spec.html);
		if (held) setState('suspended');
		else start();
	}

	function start(): void {
		destroyFrame();
		if (!o.enabled || needsConsent()) return evaluate();
		failure = '';
		held = false;
		claimLive(slot);
		running = pageFuse().run(spec.html);
		const theme = readTheme(root);
		lastTheme = JSON.stringify(theme);
		frame = createFrame({
			html: spec.html,
			title: spec.title || o.kind || s.widgetTitle,
			data: spec.data,
			theme,
			approved: [...spec.external],
			mode,
			visible: slot.visible,
			gesture: o.gesture,
			hostUrl: o.hostUrl,
			onReady() {},
			onLoaded: () => state === 'loading' && setState('live'),
			onAnswer: () => running?.beat(),
			onHeight: (h) => setHeight(h),
			onSet: (v) => o.onSet?.(v),
			onSend: (name, payload, label) => o.onSend?.(name, payload, label),
			onApi: o.onApi,
			onEscape: () => mode === 'sheet' && exitSheet(),
			onFail(reason) {
				failure =
					reason === 'navigated'
						? s.widgetNavigated
						: reason === 'unresponsive'
							? s.widgetUnresponsive
							: s.widgetNotStarted;
				destroyFrame(reason === 'unresponsive');
				setState('error');
			},
		});
		frame.iframe.hidden = showingCode;
		surface.prepend(frame.iframe);
		setState('loading');
	}

	function destroyFrame(hung = false): void {
		if (!frame) return;
		frame.destroy();
		frame = null;
		running?.end(hung);
		releaseLive(slot);
	}

	function suspend(): void {
		if (!frame) return;
		frame.destroy();
		frame = null;
		running?.end();
		if (mode !== 'inline') exitSheet();
		setState('suspended');
	}

	function runAgain(): void {
		if (!o.enabled || needsConsent()) return evaluate();
		start();
	}

	function renderCover(): void {
		cover.replaceChildren();
		cover.hidden = state === 'live' || showingCode;
		const note = (text: string, action?: HTMLButtonElement, iconName: IconName = 'info') => {
			const box = el('div', 'g-widget-note');
			box.append(icon(iconName, { size: 18 }), el('p', 'g-widget-note-text', text));
			if (action) box.append(action);
			cover.append(box);
		};
		switch (state) {
			case 'loading': {
				const spin = el('div', 'g-widget-loading');
				spin.setAttribute('role', 'status');
				spin.append(el('span', 'g-spinner-ring'), el('span', 'g-widget-loading-text', s.widgetStarting));
				cover.append(spin);
				return;
			}
			case 'idle':
				return;
			case 'disabled':
				return note(s.widgetOff, undefined, 'lock');
			case 'suspended':
				return note(held ? s.widgetHeld : s.widgetPaused, button('g-button', s.widgetRun, 'play', () => start(), true), 'pause');
			case 'error':
				return note(failure || s.widgetDidNotStart, button('g-button', s.widgetRunAgain, 'refresh-cw', () => start(), true), 'triangle-alert');
			case 'declined':
				return note(
					s.widgetDeclined,
					button('g-button', s.widgetReview, undefined, () => ((declined = false), evaluate(), focusConsent()), true),
					'shield',
				);
			case 'consent':
				return cover.append(consentCard());
		}
	}

	function consentCard(): HTMLElement {
		const origins = spec.external.filter((x) => !isDomainAllowed(x));
		const found = scanUrls(spec.html);
		const card = el('section', 'g-widget-consent');
		card.setAttribute('aria-label', s.widgetConsentLabel);
		const head = el('div', 'g-widget-consent-head');
		const what = origins.length === 1 ? host(origins[0]) : t(s.widgetOtherSites, { n: origins.length });
		head.append(icon('globe', { size: 20 }), el('h4', 'g-widget-consent-title', t(s.widgetWantsCode, { what })));
		const text = el('p', 'g-widget-consent-text', s.widgetConsentText);
		const details = el('details', 'g-widget-consent-details');
		details.append(el('summary', '', origins.length === 1 ? s.widgetLoadsOne : s.widgetLoadsMany));
		const list = el('ul', 'g-widget-consent-list');
		for (const origin of origins) {
			const li = el('li', '', origin);
			const urls = found.get(origin) ?? [];
			if (urls.length) {
				const sub = el('ul', '');
				for (const u of urls) sub.append(el('li', 'g-widget-consent-url', u));
				li.append(sub);
			}
			list.append(li);
		}
		const others = [...found.keys()].filter((x) => !spec.external.includes(x) && x !== location.origin);
		details.append(list);
		if (others.length) details.append(el('p', 'g-widget-consent-more', t(s.widgetAlsoMentions, { hosts: others.map(host).join(', ') })));
		const row = el('div', 'g-widget-consent-actions');
		const once = button('g-button', s.widgetAllowOnce, undefined, () => ((approvedOnce = true), evaluate()), true);
		once.dataset.variant = 'primary';
		once.classList.add('g-widget-allow-once');
		const always = button('g-button', origins.length === 1 ? t(s.widgetAlwaysOne, { host: host(origins[0]) }) : s.widgetAlwaysMany, undefined, () => (allowDomains(origins), evaluate()), true);
		always.dataset.variant = 'secondary';
		always.classList.add('g-widget-allow-always');
		const deny = button('g-button', s.widgetDontRun, undefined, () => ((declined = true), evaluate()), true);
		deny.dataset.variant = 'ghost';
		deny.classList.add('g-widget-deny');
		row.append(once, always, deny);
		card.append(head, text, details, row);
		// The default choice, without stealing focus from whatever the person is doing.
		queueMicrotask(() => {
			if (!document.activeElement || document.activeElement === document.body) once.focus({ preventScroll: true });
		});
		return card;
	}

	function focusConsent(): void {
		cover.querySelector<HTMLButtonElement>('.g-widget-allow-once')?.focus();
	}

	function toggleCode(): void {
		showingCode = !showingCode;
		code.hidden = !showingCode;
		if (frame) frame.iframe.hidden = showingCode;
		codeBtn.classList.toggle('g-widget-act-on', showingCode);
		codeBtn.setAttribute('aria-pressed', String(showingCode));
		const label = showingCode ? s.widgetShowWidget : s.widgetShowCode;
		codeBtn.title = label;
		codeBtn.setAttribute('aria-label', label);
		renderCover();
	}

	// ---- modes: the dialog turns modal around the same frame; full screen on its parent ----

	const tellMode = () => {
		root.dataset.mode = mode;
		frame?.post({ t: 'mode', mode });
	};

	function enterSheet(): void {
		if (mode !== 'inline' || !panel.isConnected) return;
		panel.close();
		panel.showModal();
		document.documentElement.classList.add('g-widget-modal-open');
		mode = 'sheet';
		tellMode();
		close.focus({ preventScroll: true });
	}

	function exitSheet(): void {
		if (document.fullscreenElement === surface) void document.exitFullscreen().catch(() => {});
		if (panel.matches(':modal')) {
			panel.close();
			panel.setAttribute('open', '');
		}
		if (!document.querySelector('.g-widget-panel:modal')) document.documentElement.classList.remove('g-widget-modal-open');
		mode = 'inline';
		tellMode();
	}

	function enterFullscreen(): void {
		if (!document.fullscreenEnabled || !surface.requestFullscreen) return enterSheet();
		surface.requestFullscreen({ navigationUI: 'hide' }).catch(() => enterSheet());
	}

	const onFullscreen = () => {
		if (document.fullscreenElement === surface) mode = 'fullscreen';
		else if (mode === 'fullscreen') mode = panel.matches(':modal') ? 'sheet' : 'inline';
		else return;
		tellMode();
	};
	document.addEventListener('fullscreenchange', onFullscreen);
	panel.addEventListener('cancel', (e) => (e.preventDefault(), exitSheet()));
	panel.addEventListener('click', (e) => {
		if (e.target !== panel || mode !== 'sheet') return;
		const r = panel.getBoundingClientRect();
		if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) exitSheet();
	});

	// ---- visibility: lazy start, live-frame cap, pausing loops off screen ----

	const nearObserver = new IntersectionObserver(
		(entries) => {
			near = entries[entries.length - 1].isIntersecting;
			if (near && state === 'idle') evaluate();
		},
		{ rootMargin: '400px 0px' },
	);
	const seenObserver = new IntersectionObserver((entries) => {
		const v = entries[entries.length - 1].isIntersecting || mode !== 'inline';
		slot.visible = v;
		if (v) slot.seen = performance.now();
		frame?.post({ t: 'visible', visible: v });
	});
	nearObserver.observe(root);
	seenObserver.observe(root);
	const onPageVisibility = () => frame?.post({ t: 'visible', visible: !document.hidden && slot.visible });
	document.addEventListener('visibilitychange', onPageVisibility);

	const unwatchTheme = watchTheme(() => {
		if (!frame) return;
		const theme = readTheme(root);
		const key = JSON.stringify(theme);
		if (key !== lastTheme) (lastTheme = key), frame.post({ t: 'theme', theme });
	});
	const unwatchConsent = onAllowedDomainsChange(() => (state === 'consent' || state === 'declined') && evaluate());

	setHeight(height);
	evaluate();

	return {
		el: root,
		update(next) {
			const prev = spec;
			spec = next;
			if (prev.html !== next.html || !same(prev.external, next.external)) {
				if (!same(prev.external, next.external)) (approvedOnce = false), (declined = false);
				destroyFrame();
				if (state === 'live' || state === 'loading' || held) state = 'idle';
				return evaluate();
			}
			if (prev.title !== next.title) {
				titleEl.textContent = next.title;
				titleEl.hidden = !next.title;
				if (frame) frame.iframe.title = next.title || o.kind || s.widgetTitle;
			}
			if (!same(prev.data, next.data)) frame?.post({ t: 'data', data: next.data });
		},
		destroy() {
			if (mode !== 'inline') exitSheet();
			destroyFrame();
			nearObserver.disconnect();
			seenObserver.disconnect();
			document.removeEventListener('fullscreenchange', onFullscreen);
			document.removeEventListener('visibilitychange', onPageVisibility);
			unwatchTheme();
			unwatchConsent();
			root.remove();
		},
	};
}
